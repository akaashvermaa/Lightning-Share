import * as dgram from 'dgram';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import * as tls from 'tls';
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'events';
import log from '../../shared/logger';
import { DiscoveryMessage, Device, DeviceCapabilities } from '../../shared/types';
import {
  DISCOVERY_PORT,
  DISCOVERY_INTERVAL,
  DISCOVERY_TIMEOUT,
  MAX_TRANSFER_FRAME_SIZE,
  TRANSFER_PORT,
} from '../../shared/constants';
import { encodeFrame, decodeFrame } from '../transfer/protocol';
import mdns from 'multicast-dns';

const DATA_DIR = path.join(os.homedir(), '.lightningshare');
const DEVICE_ID_FILE = path.join(DATA_DIR, 'device-id');
const MDNS_SERVICE = '_lightningshare._tcp.local';
const MAX_PEER_ADDRESSES = 8;
const PROBE_TIMEOUT_MS = 1000;

function isPrivateOrLinkLocalAddress(ip: string): boolean {
  if (!ip || typeof ip !== 'string') return false;
  const cleanIp = ip.split('%')[0].trim();
  const ipVersion = net.isIP(cleanIp);

  if (ipVersion === 4) {
    const parts = cleanIp.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b] = parts;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
    return false;
  }

  if (ipVersion === 6) {
    const lower = cleanIp.toLowerCase();
    // Link-local (fe80::/10) or Unique Local Address (fc00::/7 -> fc.. / fd..)
    return /^fe[89ab][0-9a-f]:/.test(lower) || /^f[cd][0-9a-f]{2}:/.test(lower);
  }

  return false;
}

export class DiscoveryService extends EventEmitter {
  private deviceId: string;
  private deviceName: string;
  private socket4: dgram.Socket | null = null;
  private socket6: dgram.Socket | null = null;
  private broadcaster4: dgram.Socket | null = null;
  private broadcaster6: dgram.Socket | null = null;
  private broadcaster4Ready = false;
  private broadcaster6Ready = false;
  private mdnsInstance: any = null;
  private devices: Map<string, Device> = new Map();
  private refreshIntervalId: NodeJS.Timeout | null = null;
  private cleanupIntervalId: NodeJS.Timeout | null = null;
  private isRunning = false;
  private isCleaning = false;
  private localIps: string[] = [];

  constructor() {
    super();
    this.deviceId = this.loadOrCreateDeviceId();
    this.deviceName = os.hostname();
    this.updateLocalIps();
  }

  getDiagnostics(): any {
    return {
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      isRunning: this.isRunning,
      knownDevices: this.devices.size,
      interfaces: {
        ipv4: !!this.socket4,
        ipv6: !!this.socket6,
        mdns: !!this.mdnsInstance,
      },
    };
  }

  private loadOrCreateDeviceId(): string {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      if (fs.existsSync(DEVICE_ID_FILE)) {
        const id = fs.readFileSync(DEVICE_ID_FILE, 'utf8').trim();
        if (id) return id;
      }
    } catch (err) {
      log.warn('Failed to load device ID:', err);
    }
    const newId = uuidv4();
    try {
      fs.writeFileSync(DEVICE_ID_FILE, newId, 'utf8');
    } catch (err) {
      log.warn('Failed to persist device ID:', err);
    }
    return newId;
  }

  private updateLocalIps(): void {
    const interfaces = os.networkInterfaces();
    this.localIps = [];
    for (const name of Object.keys(interfaces)) {
      const netInterface = interfaces[name];
      if (!netInterface) continue;
      for (const info of netInterface) {
        if (!info.internal) {
          this.localIps.push(info.address);
        }
      }
    }
  }

  private getCapabilities(): DeviceCapabilities {
    return {
      version: '1.0.0',
      protocolVersion: 1,
      tls: true,
      compression: true,
      chunkVersion: 1,
      os: process.platform,
      architecture: process.arch,
      appVersion: '1.0.0'
    };
  }

  async start(): Promise<void> {
    if (this.isRunning) return;

    this.updateLocalIps();
    log.info(`Discovery starting with IPs: ${this.localIps.join(', ')}`);

    this.socket4 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.broadcaster4 = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    this.socket6 = dgram.createSocket({ type: 'udp6', reuseAddr: true });
    this.broadcaster6 = dgram.createSocket({ type: 'udp6', reuseAddr: true });

    this.mdnsInstance = mdns();

    this.broadcaster4Ready = false;
    this.broadcaster6Ready = false;

    this.broadcaster4.on('error', (err) => {
      log.error('Broadcaster4 error:', err);
      this.broadcaster4Ready = false;
      try { this.broadcaster4?.close(); } catch {}
      this.broadcaster4 = null;
    });
    this.broadcaster6.on('error', (err) => {
      log.error('Broadcaster6 error:', err);
      this.broadcaster6Ready = false;
      try { this.broadcaster6?.close(); } catch {}
      this.broadcaster6 = null;
    });

    await Promise.all([
      this.bindSocket(this.socket4, 'udp4'),
      this.bindSocket(this.socket6, 'udp6')
    ]);

    try {
      this.broadcaster4.bind(() => {
        try {
          this.broadcaster4?.setBroadcast(true);
          this.broadcaster4Ready = true;
        } catch (err) {
          log.warn('Failed to enable IPv4 broadcast:', err);
        }
      });
    } catch (err) {
      log.warn('Failed to bind IPv4 broadcaster:', err);
      this.broadcaster4Ready = false;
      this.broadcaster4 = null;
    }

    try {
      this.broadcaster6.bind(() => {
        try {
          this.broadcaster6?.setBroadcast(true);
        } catch {
          // IPv6 sockets may not support SO_BROADCAST on all platforms.
        }
        this.broadcaster6Ready = true;
      });
    } catch (err) {
      log.warn('Failed to bind IPv6 broadcaster:', err);
      this.broadcaster6Ready = false;
      this.broadcaster6 = null;
    }

    this.setupMdns();

    this.isRunning = true;
    this.refresh();

    this.refreshIntervalId = setInterval(() => {
      this.refresh();
    }, DISCOVERY_INTERVAL);

    this.startCleanup();

    log.info('Discovery service started');
  }

  private async bindSocket(socket: dgram.Socket, type: 'udp4' | 'udp6'): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      let bound = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const failAndClear = (err: unknown) => {
        log.error(`Discovery socket error (${type}):`, err);
        if (!bound) {
          try { socket.close(); } catch {}
          if (type === 'udp4') this.socket4 = null;
          else this.socket6 = null;
        }
        done();
      };

      socket.on('error', failAndClear);

      socket.on('message', (msg, rinfo) => {
        this.handleMessage(msg, rinfo.address, type);
      });

      try {
        socket.bind(DISCOVERY_PORT, type === 'udp6' ? '::' : '0.0.0.0', () => {
          bound = true;
          try {
            socket.setBroadcast(true);
          } catch {
            // IPv6 sockets may not support SO_BROADCAST on all platforms.
          }
          log.info(`Discovery listener bound to port ${DISCOVERY_PORT} (${type})`);
          done();
        });
      } catch (err) {
        failAndClear(err);
      }
    });
  }

  private setupMdns(): void {
    if (!this.mdnsInstance) return;

    this.mdnsInstance.on('query', (query: any) => {
      if (query.questions.some((q: any) => q.name === MDNS_SERVICE)) {
        this.mdnsInstance.respond({
          answers: [{
            name: MDNS_SERVICE,
            type: 'TXT',
            data: Buffer.from(JSON.stringify(this.createDiscoveryMessage()))
          }]
        });
      }
    });

    this.mdnsInstance.on('response', (response: any) => {
      for (const answer of response.answers) {
        if (answer.name === MDNS_SERVICE && answer.type === 'TXT') {
          try {
            const data = answer.data.toString();
            this.handleMessage(Buffer.from(data), 'mdns-discovered', 'mdns');
          } catch (err) {
            log.warn('Failed to parse mDNS response:', err);
          }
        }
      }
    });
  }

  private createDiscoveryMessage(
    type: 'announce' | 'bye' = 'announce',
    isReply = false,
  ): DiscoveryMessage {
    return {
      type,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      port: TRANSFER_PORT,
      addresses: this.localIps,
      ...(isReply ? { isReply: true } : {}),
      capabilities: this.getCapabilities()
    };
  }

  refresh(): void {
    if (!this.isRunning) return;

    const message = this.createDiscoveryMessage();
    const buffer = Buffer.from(JSON.stringify(message));

    // Broadcast IPv4
    if (this.broadcaster4 && this.broadcaster4Ready) {
      const broadcast4Addresses = this.getBroadcastAddresses4();
      for (const address of broadcast4Addresses) {
        this.broadcaster4.send(buffer, DISCOVERY_PORT, address, (err) => {
          if (err) log.warn(`Failed to broadcast to ${address}:`, err.message);
        });
      }
    }

    // Broadcast IPv6 (ff02::1 is all nodes on local network)
    if (this.broadcaster6 && this.broadcaster6Ready) {
      this.broadcaster6.send(buffer, DISCOVERY_PORT, 'ff02::1', (err) => {
        if (err) log.warn(`Failed to broadcast IPv6 to ff02::1:`, err.message);
      });
    }

    // mDNS query and advertise
    this.mdnsInstance?.query({
      questions: [{ name: MDNS_SERVICE, type: 'TXT' }]
    });
    this.mdnsInstance?.respond({
      answers: [{
        name: MDNS_SERVICE,
        type: 'TXT',
        data: buffer
      }]
    });
  }

  private getBroadcastAddresses4(): string[] {
    const addresses: string[] = ['255.255.255.255'];
    const interfaces = os.networkInterfaces();

    for (const name of Object.keys(interfaces)) {
      const netInterface = interfaces[name];
      if (!netInterface) continue;

      for (const info of netInterface) {
        if (info.family === 'IPv4' && !info.internal) {
          const broadcastIp = this.calculateBroadcastAddress(info.address, info.netmask);
          if (broadcastIp && !addresses.includes(broadcastIp)) {
            addresses.push(broadcastIp);
          }
        }
      }
    }
    return addresses;
  }

  private calculateBroadcastAddress(ip: string, netmask: string): string | null {
    const ipParts = ip.split('.').map(Number);
    const maskParts = netmask.split('.').map(Number);
    if (ipParts.length !== 4 || maskParts.length !== 4) return null;

    const broadcastParts: number[] = [];
    for (let i = 0; i < 4; i++) {
      broadcastParts.push(ipParts[i] | (~maskParts[i] & 255));
    }
    return broadcastParts.join('.');
  }

  private startCleanup(): void {
    this.cleanupIntervalId = setInterval(() => {
      void this.cleanupExpiredDevices();
    }, Math.max(2000, Math.floor(DISCOVERY_TIMEOUT / 3)));
  }

  private async cleanupExpiredDevices(): Promise<void> {
    if (this.isCleaning) return;
    this.isCleaning = true;

    try {
      const now = Date.now();
      const expired = Array.from(this.devices.entries()).filter(
        ([, device]) => now - device.lastSeen > DISCOVERY_TIMEOUT,
      );

      if (expired.length === 0) return;

      await Promise.allSettled(
        expired.map(async ([deviceId, device]) => {
          // Probe candidate addresses concurrently with a short timeout and verify deviceId
          // so a DHCP IP reassignment or non-LightningShare service cannot keep a ghost alive.
          const probeResults = await Promise.allSettled(
            device.addresses.slice(0, MAX_PEER_ADDRESSES).map(async (ip) => {
              const rtt = await this.measureRtt(ip, device.port, deviceId);
              if (rtt === undefined) {
                throw new Error('Probe failed');
              }
              return { ip, rtt };
            }),
          );

          const hit = probeResults.find(
            (res): res is PromiseFulfilledResult<{ ip: string; rtt: number }> => res.status === 'fulfilled',
          );

          if (hit) {
            device.lastSeen = Date.now();
            device.rtt = hit.value.rtt;
            this.sendUnicastAnnounce(hit.value.ip);
            return;
          }

          if (Date.now() - device.lastSeen > DISCOVERY_TIMEOUT) {
            this.devices.delete(deviceId);
            this.emit('device-left', deviceId);
            log.info(`Device timed out: ${device.name} (${deviceId})`);
          }
        }),
      );
    } finally {
      this.isCleaning = false;
    }
  }

  private sendUnicastAnnounce(targetIp: string): void {
    if (!this.isRunning || !isPrivateOrLinkLocalAddress(targetIp)) return;
    const buffer = Buffer.from(JSON.stringify(this.createDiscoveryMessage('announce', true)));
    const isV6 = targetIp.includes(':');
    if (isV6) {
      if (!this.broadcaster6 || !this.broadcaster6Ready) return;
      this.broadcaster6.send(buffer, DISCOVERY_PORT, targetIp, (err) => {
        if (err) log.debug(`Unicast announce to ${targetIp} failed:`, err.message);
      });
    } else {
      if (!this.broadcaster4 || !this.broadcaster4Ready) return;
      this.broadcaster4.send(buffer, DISCOVERY_PORT, targetIp, (err) => {
        if (err) log.debug(`Unicast announce to ${targetIp} failed:`, err.message);
      });
    }
  }

  private async measureRtt(
    ip: string,
    port: number,
    expectedDeviceId?: string,
  ): Promise<number | undefined> {
    if (!isPrivateOrLinkLocalAddress(ip)) return undefined;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;

    return new Promise((resolve) => {
      let settled = false;
      const start = Date.now();
      let buffer = Buffer.alloc(0);

      const socket = tls.connect({
        host: ip,
        port,
        rejectUnauthorized: false,
      });

      const finish = (rtt: number | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (!socket.destroyed) socket.destroy();
        resolve(rtt);
      };

      const timeout = setTimeout(() => finish(undefined), PROBE_TIMEOUT_MS);

      socket.once('secureConnect', () => {
        try {
          socket.write(encodeFrame({ type: 'ping' }));
        } catch {
          finish(undefined);
        }
      });

      socket.on('data', (data: Buffer) => {
        buffer = Buffer.concat([buffer, data]);
        while (buffer.length >= 4) {
          const messageLength = buffer.readUInt32BE(0);
          if (messageLength > MAX_TRANSFER_FRAME_SIZE) {
            finish(undefined);
            return;
          }
          if (buffer.length < 4 + messageLength) break;

          const messageData = buffer.slice(4, 4 + messageLength);
          buffer = buffer.slice(4 + messageLength);

          try {
            const msg = decodeFrame(messageData);
            if (msg.type === 'pong') {
              if (expectedDeviceId && msg.deviceId !== expectedDeviceId) {
                finish(undefined);
                return;
              }
              finish(Date.now() - start);
              return;
            }
          } catch {
            finish(undefined);
            return;
          }
        }
      });

      socket.on('error', () => finish(undefined));
      socket.on('close', () => finish(undefined));
    });
  }

  private async handleMessage(msg: Buffer, sourceIp: string, method: 'udp4' | 'udp6' | 'mdns'): Promise<void> {
    try {
      const message: DiscoveryMessage = JSON.parse(msg.toString());

      if (!message.deviceId || message.deviceId === this.deviceId) return;
      if (!Number.isInteger(message.port) || message.port < 1 || message.port > 65535) return;

      if (message.type === 'bye') {
        const device = this.devices.get(message.deviceId);
        if (device) {
          this.devices.delete(message.deviceId);
          this.emit('device-left', message.deviceId);
          log.info(`Device left: ${message.deviceName} (${message.deviceId})`);
        }
        return;
      }

      let device = this.devices.get(message.deviceId);
      const isNew = !device;

      if (!device) {
        device = {
          id: message.deviceId,
          name: message.deviceName,
          addresses: [],
          port: message.port,
          lastSeen: Date.now(),
          isLocal: this.localIps.includes(sourceIp),
          discoveryMethods: [],
          capabilities: message.capabilities
        };
        this.devices.set(message.deviceId, device);
      }

      device.lastSeen = Date.now();
      device.name = message.deviceName;
      device.port = message.port;
      
      if (message.capabilities) {
        device.capabilities = message.capabilities;
      }

      if (
        sourceIp !== 'mdns-discovered' &&
        isPrivateOrLinkLocalAddress(sourceIp) &&
        !device.addresses.includes(sourceIp) &&
        device.addresses.length < MAX_PEER_ADDRESSES
      ) {
        device.addresses.push(sourceIp);
        device.isLocal = device.isLocal || this.localIps.includes(sourceIp);
      }

      if (Array.isArray(message.addresses)) {
        for (const addr of message.addresses) {
          if (device.addresses.length >= MAX_PEER_ADDRESSES) break;
          if (
            typeof addr === 'string' &&
            isPrivateOrLinkLocalAddress(addr) &&
            !device.addresses.includes(addr)
          ) {
            device.addresses.push(addr);
          }
        }
      }

      if (!device.discoveryMethods.includes(method)) {
        device.discoveryMethods.push(method);
      }

      if (isNew || device.rtt === undefined) {
        // Measure RTT if we have a valid IP
        const ipToMeasure = device.addresses[0];
        if (ipToMeasure) {
          const rtt = await this.measureRtt(ipToMeasure, message.port, message.deviceId);
          if (rtt !== undefined) {
            device.rtt = rtt;
          }
        }
      }

      if (isNew) {
        this.emit('device-discovered', device);
        log.info(`Device discovered: ${device.name} (methods: ${device.discoveryMethods.join(', ')}, rtt: ${device.rtt}ms)`);
        // Immediately reply once (marked isReply: true) so the newly discovered peer learns about us
        // without triggering a reply loop.
        if (!message.isReply) {
          if (sourceIp !== 'mdns-discovered' && isPrivateOrLinkLocalAddress(sourceIp)) {
            this.sendUnicastAnnounce(sourceIp);
          } else if (device.addresses[0]) {
            this.sendUnicastAnnounce(device.addresses[0]);
          }
        }
      } else {
        this.emit('device-updated', device);
      }
    } catch (err) {
      log.warn('Failed to parse discovery message:', err);
    }
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;

    const byeMessage = this.createDiscoveryMessage('bye');
    const buffer = Buffer.from(JSON.stringify(byeMessage));

    if (this.broadcaster4) {
      if (this.broadcaster4Ready) {
        for (const address of this.getBroadcastAddresses4()) {
          this.broadcaster4.send(buffer, DISCOVERY_PORT, address);
        }
      }
      this.broadcaster4Ready = false;
      try { this.broadcaster4.close(); } catch {}
      this.broadcaster4 = null;
    }

    if (this.broadcaster6) {
      if (this.broadcaster6Ready) {
        this.broadcaster6.send(buffer, DISCOVERY_PORT, 'ff02::1');
      }
      this.broadcaster6Ready = false;
      try { this.broadcaster6.close(); } catch {}
      this.broadcaster6 = null;
    }

    if (this.mdnsInstance) {
      this.mdnsInstance.respond({
        answers: [{
          name: MDNS_SERVICE,
          type: 'TXT',
          data: buffer
        }]
      });
      this.mdnsInstance.destroy();
      this.mdnsInstance = null;
    }

    if (this.refreshIntervalId) {
      clearInterval(this.refreshIntervalId);
      this.refreshIntervalId = null;
    }

    if (this.cleanupIntervalId) {
      clearInterval(this.cleanupIntervalId);
      this.cleanupIntervalId = null;
    }

    if (this.socket4) {
      this.socket4.close();
      this.socket4 = null;
    }

    if (this.socket6) {
      this.socket6.close();
      this.socket6 = null;
    }

    this.isRunning = false;
    log.info('Discovery service stopped');
  }

  getDeviceId(): string {
    return this.deviceId;
  }

  setDeviceName(name: string): void {
    this.deviceName = name;
  }

  getDevices(): Device[] {
    return Array.from(this.devices.values());
  }

  updateLocalIp(ip: string): void {
    this.updateLocalIps();
    if (this.isRunning) {
      this.refresh();
    }
  }
}
