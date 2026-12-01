import * as tls from 'tls';
import * as net from 'net';
import log from '../../shared/logger';
import { TCP_KEEPALIVE } from '../../shared/constants';

export interface PooledConnection {
  socket: tls.TLSSocket;
  host: string;
  port: number;
  reused: boolean;
}

export interface ConnectionPoolOptions {
  /** Maximum idle sockets kept per peer (`host:port`). */
  maxIdlePerPeer?: number;
  /** Maximum total (active + idle) sockets per peer (`host:port`). */
  maxTotalPerPeer?: number;
  /** Idle socket eviction timeout in milliseconds. */
  idleTimeoutMs?: number;
  /** TLS connect/handshake timeout in milliseconds. */
  connectTimeoutMs?: number;
}

interface IdleEntry {
  socket: tls.TLSSocket;
  host: string;
  port: number;
  idleTimer: NodeJS.Timeout;
  onClose: () => void;
  onError: (err: Error) => void;
}

const DEFAULT_MAX_IDLE_PER_PEER = 4;
const DEFAULT_MAX_TOTAL_PER_PEER = 8;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

export function peerKey(host: string, port: number): string {
  return `${host}:${port}`;
}

function isSocketHealthy(socket: tls.TLSSocket): boolean {
  return !socket.destroyed && socket.writable && socket.readable;
}

function configureSocket(socket: tls.TLSSocket): void {
  socket.setKeepAlive(true, TCP_KEEPALIVE);
  try {
    socket.setNoDelay(true);
  } catch {
    // Ignore if unsupported on socket state.
  }
  try {
    (socket as any).setSendBufferSize?.(4 * 1024 * 1024);
  } catch {
    // Ignore kernel buffer tuning failures.
  }
  try {
    (socket as any).setRecvBufferSize?.(4 * 1024 * 1024);
  } catch {
    // Ignore kernel buffer tuning failures.
  }
  if ((socket as any)._writableState) {
    (socket as any)._writableState.highWaterMark = 4 * 1024 * 1024;
  }
}

/**
 * Manages a pool of persistent TLS connections to remote LightningShare peers,
 * keyed by `host:port`, eliminating repeated TCP + TLS handshakes across transfers.
 */
export class ConnectionPool {
  private readonly maxIdlePerPeer: number;
  private readonly maxTotalPerPeer: number;
  private readonly idleTimeoutMs: number;
  private readonly connectTimeoutMs: number;

  private idlePools: Map<string, IdleEntry[]> = new Map();
  private activeSockets: Map<tls.TLSSocket, string> = new Map();
  private closing = false;

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private errors = 0;

  constructor(options: ConnectionPoolOptions = {}) {
    this.maxIdlePerPeer = options.maxIdlePerPeer ?? DEFAULT_MAX_IDLE_PER_PEER;
    this.maxTotalPerPeer = options.maxTotalPerPeer ?? DEFAULT_MAX_TOTAL_PER_PEER;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  /**
   * Acquires a healthy TLS connection for the first reachable address in `addresses`.
   * Checks for a warm idle connection across all candidate addresses before dialing.
   */
  async acquireFromAddresses(
    addresses: string[],
    port: number,
    connectTimeoutMs = this.connectTimeoutMs,
  ): Promise<PooledConnection> {
    if (this.closing) {
      throw new Error('Connection pool is shutting down');
    }

    const candidates = addresses.filter(Boolean);
    if (candidates.length === 0) {
      throw new Error('No target addresses provided');
    }

    // 1. Prefer any already-warm idle socket for one of the candidate addresses.
    for (const host of candidates) {
      const warm = this.takeIdleSocket(host, port);
      if (warm) {
        this.hits++;
        this.activeSockets.set(warm, peerKey(host, port));
        log.debug(`[ConnPool] HIT ${host}:${port} (idle=${this.getIdleCount(peerKey(host, port))})`);
        return { socket: warm, host, port, reused: true };
      }
    }

    // 2. Otherwise dial candidates sequentially until one succeeds.
    let lastError: Error | null = null;
    for (const host of candidates) {
      try {
        return await this.dial(host, port, connectTimeoutMs);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw lastError || new Error('Failed to connect to any available address');
  }

  /**
   * Acquires a healthy TLS connection for a single `host:port`.
   */
  async acquire(
    host: string,
    port: number,
    connectTimeoutMs = this.connectTimeoutMs,
  ): Promise<PooledConnection> {
    return this.acquireFromAddresses([host], port, connectTimeoutMs);
  }

  /**
   * Returns a healthy, clean socket back to the idle pool for reuse.
   * Callers must detach any session-specific listeners before releasing.
   */
  release(socket: tls.TLSSocket | net.Socket, host: string, port: number): void {
    const tlsSocket = socket as tls.TLSSocket;
    const key = peerKey(host, port);
    this.activeSockets.delete(tlsSocket);

    if (this.closing || !isSocketHealthy(tlsSocket)) {
      this.destroySocket(tlsSocket);
      return;
    }

    const idleList = this.idlePools.get(key) || [];
    if (idleList.length >= this.maxIdlePerPeer) {
      this.evictions++;
      this.destroySocket(tlsSocket);
      return;
    }

    const entry: IdleEntry = {
      socket: tlsSocket,
      host,
      port,
      idleTimer: setTimeout(() => {
        this.removeIdleEntry(key, entry);
        this.evictions++;
        log.debug(`[ConnPool] Idle timeout closing ${key}`);
        if (!tlsSocket.destroyed) {
          tlsSocket.end();
        }
      }, this.idleTimeoutMs),
      onClose: () => {
        this.removeIdleEntry(key, entry);
      },
      onError: () => {
        this.errors++;
        this.removeIdleEntry(key, entry);
        this.destroySocket(tlsSocket);
      },
    };

    tlsSocket.once('close', entry.onClose);
    tlsSocket.once('error', entry.onError);

    idleList.push(entry);
    this.idlePools.set(key, idleList);
    log.debug(`[ConnPool] RELEASED ${key} (idle=${idleList.length})`);
  }

  /**
   * Destroys a socket and removes it from active/idle tracking (use on errors, cancels, or timeouts).
   */
  destroy(socket: tls.TLSSocket | net.Socket): void {
    const tlsSocket = socket as tls.TLSSocket;
    const key = this.activeSockets.get(tlsSocket);
    this.activeSockets.delete(tlsSocket);

    if (key) {
      const idleList = this.idlePools.get(key);
      if (idleList) {
        const entry = idleList.find((item) => item.socket === tlsSocket);
        if (entry) {
          this.removeIdleEntry(key, entry);
        }
      }
    } else {
      for (const [poolKey, idleList] of this.idlePools) {
        const entry = idleList.find((item) => item.socket === tlsSocket);
        if (entry) {
          this.removeIdleEntry(poolKey, entry);
          break;
        }
      }
    }

    this.destroySocket(tlsSocket);
  }

  /**
   * Evicts all idle connections (e.g. on network interface change).
   */
  evictAllIdle(): void {
    for (const [, idleList] of this.idlePools) {
      for (const entry of idleList) {
        clearTimeout(entry.idleTimer);
        entry.socket.off('close', entry.onClose);
        entry.socket.off('error', entry.onError);
        this.evictions++;
        this.destroySocket(entry.socket);
      }
    }
    this.idlePools.clear();
  }

  /**
   * Closes all idle and active sockets and prevents further acquisitions.
   */
  destroyAll(): void {
    this.closing = true;
    this.evictAllIdle();
    for (const socket of this.activeSockets.keys()) {
      this.destroySocket(socket);
    }
    this.activeSockets.clear();
  }

  getDiagnostics(): {
    totalConnections: number;
    idleConnections: number;
    activeConnections: number;
    hits: number;
    misses: number;
    evictions: number;
    errors: number;
    peers: Array<{ peer: string; idle: number; active: number }>;
  } {
    const peerStats = new Map<string, { idle: number; active: number }>();

    let idleConnections = 0;
    for (const [key, list] of this.idlePools) {
      idleConnections += list.length;
      const stat = peerStats.get(key) || { idle: 0, active: 0 };
      stat.idle += list.length;
      peerStats.set(key, stat);
    }

    for (const key of this.activeSockets.values()) {
      const stat = peerStats.get(key) || { idle: 0, active: 0 };
      stat.active += 1;
      peerStats.set(key, stat);
    }

    const activeConnections = this.activeSockets.size;
    return {
      totalConnections: idleConnections + activeConnections,
      idleConnections,
      activeConnections,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      errors: this.errors,
      peers: Array.from(peerStats.entries()).map(([peer, counts]) => ({
        peer,
        ...counts,
      })),
    };
  }

  private takeIdleSocket(host: string, port: number): tls.TLSSocket | null {
    const key = peerKey(host, port);
    const list = this.idlePools.get(key);
    if (!list || list.length === 0) return null;

    while (list.length > 0) {
      const entry = list.pop()!;
      clearTimeout(entry.idleTimer);
      entry.socket.off('close', entry.onClose);
      entry.socket.off('error', entry.onError);

      if (isSocketHealthy(entry.socket)) {
        if (list.length === 0) {
          this.idlePools.delete(key);
        }
        return entry.socket;
      }

      this.evictions++;
      this.destroySocket(entry.socket);
    }

    this.idlePools.delete(key);
    return null;
  }

  private removeIdleEntry(key: string, entry: IdleEntry): void {
    clearTimeout(entry.idleTimer);
    entry.socket.off('close', entry.onClose);
    entry.socket.off('error', entry.onError);

    const list = this.idlePools.get(key);
    if (!list) return;
    const idx = list.indexOf(entry);
    if (idx !== -1) {
      list.splice(idx, 1);
    }
    if (list.length === 0) {
      this.idlePools.delete(key);
    }
  }

  private getActiveCount(key: string): number {
    let count = 0;
    for (const activeKey of this.activeSockets.values()) {
      if (activeKey === key) count++;
    }
    return count;
  }

  private getIdleCount(key: string): number {
    return this.idlePools.get(key)?.length ?? 0;
  }

  private dial(
    host: string,
    port: number,
    connectTimeoutMs: number,
  ): Promise<PooledConnection> {
    const key = peerKey(host, port);
    const totalForPeer = this.getIdleCount(key) + this.getActiveCount(key);
    if (totalForPeer >= this.maxTotalPerPeer) {
      // Evict one idle socket if possible, otherwise proceed or reject
      const evicted = this.takeIdleSocket(host, port);
      if (evicted) {
        this.evictions++;
        this.destroySocket(evicted);
      }
    }

    this.misses++;
    log.info(`[ConnPool] DIAL ${key} (miss=${this.misses})`);

    return new Promise<PooledConnection>((resolve, reject) => {
      let settled = false;
      const socket = tls.connect({
        host,
        port,
        rejectUnauthorized: false,
      });

      configureSocket(socket);

      const cleanup = () => {
        socket.setTimeout(0);
        socket.off('secureConnect', onSecureConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
      };

      const onSecureConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.activeSockets.set(socket, key);
        log.info(`[ConnPool] TLS CONNECTED ${key}`);
        resolve({ socket, host, port, reused: false });
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.errors++;
        this.destroySocket(socket);
        reject(err);
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.errors++;
        reject(new Error(`Connection closed during TLS handshake to ${key}`));
      };

      socket.setTimeout(connectTimeoutMs, () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.errors++;
        this.destroySocket(socket);
        reject(new Error(`Connection timed out to ${key}`));
      });

      socket.once('secureConnect', onSecureConnect);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  private destroySocket(socket: tls.TLSSocket): void {
    try {
      if (!socket.destroyed) {
        socket.destroy();
      }
    } catch {
      // Ignore destroy errors.
    }
  }
}
