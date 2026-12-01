import * as http from 'http';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import express, { Request, Response, NextFunction } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { exec } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import log from '../shared/logger';
import { DiscoveryService } from '../services/discovery';
import { TransferService } from '../services/transfer';
import { FileService } from '../services/file';
import { BenchmarkService } from '../services/benchmark';
import { networkMonitor } from '../services/network';
import { validateRelativePath } from '../shared/pathValidation';
import { pickNativeEntries } from './nativePicker';
import {
  Device,
  FileInfo,
  TransferSession,
  IncomingTransfer,
  AppSettings,
} from '../shared/types';
import { DEFAULT_APP_SETTINGS } from '../shared/constants';
import { certificateManager } from '../services/transfer/certificate';

const PORT = parseInt(process.env.PORT || '51236', 10);
const CONTROL_HOST = process.env.HOST || '127.0.0.1';
const IS_DEV = process.env.NODE_ENV !== 'production';
const STREAM_TEMP_DIR = path.join(os.tmpdir(), 'lightningshare-stream');
const MAX_STREAM_FILES = 10_000;
const MAX_STREAM_TOTAL_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB
const MAX_CONCURRENT_STREAM_SESSIONS = 4;
const MIN_FREE_DISK_HEADROOM = 100 * 1024 * 1024; // 100 MB
const STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let activeStreamSessions = 0;

let discoveryService: DiscoveryService;
let transferService: TransferService;
let fileService: FileService;
let benchmarkService: BenchmarkService;

let settings: AppSettings = { ...DEFAULT_APP_SETTINGS, deviceName: os.hostname() };

const pendingFileData = new Map<string, { resolve: (p: string) => void; reject: (e: Error) => void }>();
const sessionTempFiles = new Map<string, string[]>();
const pickedTokens = new Map<string, { files: FileInfo[]; createdAt: number }>();
const PICKED_TOKEN_TTL_MS = 60 * 60 * 1000;

function isAllowedPort(port: string): boolean {
  if (port === String(PORT)) return true;
  if (IS_DEV && port === '5173') return true;
  return false;
}

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return false;
    }
    return isAllowedPort(parsed.port);
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return false;
    }
    return isAllowedPort(parsed.port);
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but is owned by another user; ESRCH means it does not exist.
    return err?.code === 'EPERM';
  }
}

async function unlinkTempFiles(paths: string[]): Promise<void> {
  await Promise.allSettled(
    paths
      .filter(Boolean)
      .map((filePath) => fs.promises.unlink(filePath).catch(() => {})),
  );
}

async function cleanupSessionTempFiles(sessionId: string): Promise<void> {
  const paths = sessionTempFiles.get(sessionId);
  if (!paths || paths.length === 0) return;
  sessionTempFiles.delete(sessionId);
  await unlinkTempFiles(paths);
  log.debug(`[StreamWS] Cleaned up ${paths.length} temp file(s) for session ${sessionId}`);
}

async function cleanupStaleStreamTempFiles(): Promise<void> {
  try {
    await fs.promises.mkdir(STREAM_TEMP_DIR, { recursive: true });
    const entries = await fs.promises.readdir(STREAM_TEMP_DIR);
    if (entries.length === 0) return;

    let swept = 0;
    const now = Date.now();
    await Promise.allSettled(
      entries.map(async (name) => {
        const fullPath = path.join(STREAM_TEMP_DIR, name);
        const pidMatch = /^(\d+)-/.exec(name);
        if (pidMatch) {
          const ownerPid = parseInt(pidMatch[1], 10);
          if (ownerPid === process.pid || isProcessAlive(ownerPid)) {
            return; // Belongs to a live instance; do not delete.
          }
        } else {
          const stat = await fs.promises.stat(fullPath).catch(() => null);
          if (stat && now - stat.mtimeMs < STALE_TEMP_MAX_AGE_MS) {
            return;
          }
        }
        await fs.promises.rm(fullPath, { recursive: true, force: true }).catch(() => {});
        swept++;
      }),
    );
    if (swept > 0) {
      log.info(`[StreamWS] Swept ${swept} stale temp item(s) on startup`);
    }
  } catch (err) {
    log.warn('[StreamWS] Failed to sweep stale temp files:', err);
  }
}

async function initializeServices(): Promise<void> {
  fileService = new FileService();
  benchmarkService = new BenchmarkService();
  transferService = new TransferService(fileService);
  transferService.setBandwidthLimit(settings.bandwidthLimit || 0);
  transferService.setCompressionEnabled(settings.compressionEnabled);
  discoveryService = new DiscoveryService();

  await transferService.waitUntilReady();

  networkMonitor.start();

  networkMonitor.on('network-change', (event) => {
    log.info(`Network change: ${event.type} on ${event.interface}`);
    broadcastWS('network-change', {
      type: event.type,
      interface: event.interface,
      address: event.address,
      oldAddress: event.oldAddress,
    });

    if (event.type === 'changed' || event.type === 'added') {
      discoveryService.updateLocalIp(event.address || '');
      transferService.handleNetworkChange(event.address);
    }
  });

  await discoveryService.start();

  // Wire local device identity into the transfer service so outgoing requests
  // correctly identify the sender (not the target device).
  transferService.setLocalDevice(
    discoveryService.getDeviceId(),
    settings.deviceName,
  );

  log.info('Services initialized');
}

let wss: WebSocketServer;

function broadcastWS(event: string, data: any): void {
  const message = JSON.stringify({ event, data });
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

function verifyWSClient(
  info: { origin: string; req: http.IncomingMessage },
  cb: (res: boolean, code?: number, message?: string) => void,
): void {
  const host = info.req.headers.host;
  if (!isAllowedHost(host)) {
    log.warn(`[WS] Rejected upgrade from disallowed host: ${host || '(none)'}`);
    cb(false, 403, 'Forbidden host');
    return;
  }

  const origin = info.req.headers.origin || info.origin;
  if (!isAllowedOrigin(origin)) {
    log.warn(`[WS] Rejected upgrade from disallowed origin: ${origin || '(none)'}`);
    cb(false, 403, 'Forbidden origin');
    return;
  }
  cb(true);
}

function setupWSServer(): WebSocketServer {
  wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws) => {
    log.info('WebSocket client connected');

    ws.on('message', async (raw, isBinary) => {
      if (isBinary) {
        return;
      }

      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'upload-chunk') {
          await handleWSUploadChunk(ws, msg);
        }
      } catch (err) {
        log.error('WS message error:', err);
      }
    });

    ws.on('close', () => {
      log.info('WebSocket client disconnected');
    });
  });

  return wss;
}

// ---------------------------------------------------------------------------
// /ws-stream — streaming upload channel.
// The browser sends:
//   1. {type:'start', deviceId, fileCount}          → server replies {type:'ready', sessionId}
//   2. {type:'manifest-entry', sessionId, fileId,
//         path, size, mtime, mimeType}               → server prepares a temp file slot
//   3. Binary frames: [4B idLen][idBytes][4B chunkIdx][payload]  → appended to temp file
//   4. {type:'file-complete', sessionId, fileId}     → file fully received; hand to TransferService
//   5. {type:'manifest-done', sessionId}             → all files received; start P2P session
// ---------------------------------------------------------------------------
interface StreamEntry {
  fileId: string;
  relativePath: string;
  size: number;
  mtime?: number;
  ctime?: number;
  permissions?: number;
  hidden?: boolean;
  readonly?: boolean;
  isDirectory: boolean;
  mimeType: string;
  tempPath: string;
  bytesReceived: number;
  writeStream: fs.WriteStream | null;
}

function setupStreamWSServer(): WebSocketServer {
  const streamWss = new WebSocketServer({ noServer: true });

  streamWss.on('connection', (ws) => {
    log.info('[StreamWS] Client connected');

    if (activeStreamSessions >= MAX_CONCURRENT_STREAM_SESSIONS) {
      log.warn(`[StreamWS] Rejected connection: max concurrent sessions (${MAX_CONCURRENT_STREAM_SESSIONS}) reached`);
      ws.send(JSON.stringify({ type: 'error', error: 'Too many concurrent upload sessions' }));
      ws.close();
      return;
    }

    activeStreamSessions++;
    let sessionCounted = true;
    let sessionId: string | null = null;
    let deviceId: string | null = null;
    let transferStarted = false;
    let totalDeclaredBytes = 0;
    const entries = new Map<string, StreamEntry>();
    const seenPaths = new Set<string>();
    const completedFiles: FileInfo[] = [];

    const releaseSessionSlot = () => {
      if (sessionCounted) {
        sessionCounted = false;
        activeStreamSessions = Math.max(0, activeStreamSessions - 1);
      }
    };

    const allocateTempPath = (relativePath: string): string => {
      const rawExt = path.extname(relativePath);
      const safeExt = rawExt.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16);
      return path.join(STREAM_TEMP_DIR, `${process.pid}-${uuidv4()}${safeExt}`);
    };

    const sendJSON = (obj: any) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
      }
    };

    let messageChain = Promise.resolve();
    ws.on('message', (raw, isBinary) => {
      messageChain = messageChain.then(() => handleStreamMessage(raw, isBinary));
    });

    const handleStreamMessage = async (raw: any, isBinary: boolean) => {
      try {
        if (isBinary) {
          // Binary chunk frame: [4B fileIdLen][fileIdBytes][4B chunkIndex][payload]
          const buf = raw as Buffer;
          if (buf.byteLength < 8) return;

          const idLen = buf.readUInt32BE(0);
          if (buf.byteLength < 4 + idLen + 4) return;

          const fileId = buf.slice(4, 4 + idLen).toString('utf8');
          const payload = buf.slice(4 + idLen + 4);

          const entry = entries.get(fileId);
          if (!entry) {
            log.warn(`[StreamWS] Binary chunk for unknown fileId ${fileId}`);
            return;
          }

          if (entry.bytesReceived + payload.byteLength > entry.size) {
            sendJSON({ type: 'error', error: `Received bytes exceed declared size for ${entry.relativePath}` });
            ws.close();
            return;
          }

          if (!entry.writeStream) {
            await fs.promises.mkdir(STREAM_TEMP_DIR, { recursive: true });
            entry.tempPath = allocateTempPath(entry.relativePath);
            entry.writeStream = fs.createWriteStream(entry.tempPath, { flags: 'a' });
          }

          const canContinue = entry.writeStream.write(payload);
          entry.bytesReceived += payload.byteLength;
          if (!canContinue) {
            // Pause WebSocket reads until the disk write stream drains so memory stays bounded.
            ws.pause();
            await new Promise<void>((resolve, reject) => {
              const stream = entry.writeStream!;
              const onDrain = () => {
                stream.off('error', onError);
                resolve();
              };
              const onError = (err: Error) => {
                stream.off('drain', onDrain);
                reject(err);
              };
              stream.once('drain', onDrain);
              stream.once('error', onError);
            });
            if (ws.readyState === WebSocket.OPEN) {
              ws.resume();
            }
          }
          return;
        }

        // Control message
        const msg = JSON.parse((raw as Buffer).toString());

        if (msg.type === 'start') {
          deviceId = msg.deviceId;
          sessionId = uuidv4();
          log.info(`[StreamWS] Session started: ${sessionId} → device ${deviceId}`);
          sendJSON({ type: 'ready', sessionId });
          return;
        }

        if (msg.type === 'manifest-entry') {
          if (entries.size >= MAX_STREAM_FILES) {
            sendJSON({ type: 'error', error: `File count exceeds limit (${MAX_STREAM_FILES})` });
            ws.close();
            return;
          }

          const declaredSize = Number(msg.size);
          if (!Number.isFinite(declaredSize) || declaredSize < 0) {
            sendJSON({ type: 'error', error: 'Invalid file size in manifest' });
            ws.close();
            return;
          }

          if (totalDeclaredBytes + declaredSize > MAX_STREAM_TOTAL_BYTES) {
            sendJSON({ type: 'error', error: 'Total upload size exceeds limit' });
            ws.close();
            return;
          }

          const validPath = validateRelativePath(msg.path);
          if (!validPath) {
            log.warn(`[StreamWS] Rejected invalid relative path: ${String(msg.path)}`);
            sendJSON({ type: 'error', error: `Invalid relative path: ${String(msg.path)}` });
            ws.close();
            return;
          }

          const dedupeKey = process.platform === 'win32' ? validPath.toLowerCase() : validPath;
          if (seenPaths.has(dedupeKey)) {
            sendJSON({ type: 'error', error: `Duplicate path in manifest: ${validPath}` });
            ws.close();
            return;
          }

          // Check free disk space when statfs is available.
          if (typeof (fs.promises as any).statfs === 'function') {
            try {
              await fs.promises.mkdir(STREAM_TEMP_DIR, { recursive: true });
              const fsStats = await (fs.promises as any).statfs(STREAM_TEMP_DIR);
              const freeBytes = BigInt(fsStats.bavail) * BigInt(fsStats.bsize);
              const requiredBytes = BigInt(totalDeclaredBytes + declaredSize + MIN_FREE_DISK_HEADROOM);
              if (freeBytes < requiredBytes) {
                sendJSON({ type: 'error', error: 'Insufficient disk space for upload' });
                ws.close();
                return;
              }
            } catch {
              // Ignore statfs errors on unsupported filesystems.
            }
          }

          seenPaths.add(dedupeKey);
          totalDeclaredBytes += declaredSize;

          const entry: StreamEntry = {
            fileId: msg.fileId,
            relativePath: validPath,
            size: declaredSize,
            mtime: msg.mtime,
            ctime: msg.ctime,
            permissions: msg.permissions,
            hidden: msg.hidden,
            readonly: msg.readonly,
            isDirectory: !!msg.isDirectory,
            mimeType: msg.mimeType,
            tempPath: '',
            bytesReceived: 0,
            writeStream: null,
          };
          entries.set(msg.fileId, entry);
          log.debug(`[StreamWS] Manifest entry: ${validPath} (${declaredSize} bytes) isDir=${entry.isDirectory}`);
          return;
        }

        if (msg.type === 'file-complete') {
          const entry = entries.get(msg.fileId);
          if (!entry) return;

          // Flush & close write stream
          await new Promise<void>((resolve) => {
            if (entry.writeStream) {
              entry.writeStream.end(resolve);
            } else {
              resolve();
            }
          });
          entry.writeStream = null;

          if (!entry.isDirectory && entry.bytesReceived !== entry.size) {
            log.warn(`[StreamWS] Size mismatch for ${entry.relativePath}: expected ${entry.size}, got ${entry.bytesReceived}`);
            sendJSON({
              type: 'error',
              error: `Size mismatch for ${entry.relativePath}: expected ${entry.size}, received ${entry.bytesReceived}`,
            });
            ws.close();
            return;
          }

          // Handle zero-byte files (no binary frames)
          // Do NOT create temp paths for directories
          if (!entry.tempPath && !entry.isDirectory) {
            await fs.promises.mkdir(STREAM_TEMP_DIR, { recursive: true });
            entry.tempPath = allocateTempPath(entry.relativePath);
            await fs.promises.writeFile(entry.tempPath, Buffer.alloc(0));
          }

          const fileInfo: FileInfo = {
            id: entry.fileId,
            name: entry.relativePath,
            path: entry.tempPath,
            size: entry.bytesReceived,
            isDirectory: entry.isDirectory,
            mimeType: entry.mimeType,
            mtime: entry.mtime,
            ctime: entry.ctime,
            permissions: entry.permissions,
            hidden: entry.hidden,
            readonly: entry.readonly,
          };
          completedFiles.push(fileInfo);
          log.debug(`[StreamWS] File completed: ${entry.relativePath} → ${entry.tempPath}`);
          return;
        }

        if (msg.type === 'manifest-done') {
          if (!deviceId || !sessionId || completedFiles.length === 0) {
            sendJSON({ type: 'error', error: 'No files received' });
            return;
          }

          const device = discoveryService.getDevices().find((d) => d.id === deviceId);
          if (!device) {
            sendJSON({ type: 'error', error: `Device ${deviceId} not found` });
            return;
          }

          try {
            const session = await transferService.createSession(device, completedFiles, 'sending');
            if (!session) {
              sendJSON({ type: 'error', error: 'Failed to create transfer session' });
              return;
            }
            const tempPaths = completedFiles.map((f) => f.path).filter(Boolean);
            if (tempPaths.length > 0) {
              sessionTempFiles.set(session.id, tempPaths);
            }
            transferStarted = true;
            await transferService.startSession(session.id);
            sendJSON({ type: 'transfer-started', sessionId: session.id });
            log.info(`[StreamWS] Transfer session started: ${session.id}`);
          } catch (err) {
            log.error('[StreamWS] Transfer start error:', err);
            sendJSON({ type: 'error', error: (err as Error).message });
          }
          return;
        }

      } catch (err) {
        log.error('[StreamWS] Message error:', err);
        ws.resume();
      }
    };

    ws.on('close', () => {
      releaseSessionSlot();
      log.info('[StreamWS] Client disconnected');
      const abandonedPaths: string[] = [];
      for (const entry of entries.values()) {
        if (entry.writeStream) {
          entry.writeStream.destroy();
          entry.writeStream = null;
        }
        if (!transferStarted && entry.tempPath) {
          abandonedPaths.push(entry.tempPath);
        }
      }
      if (abandonedPaths.length > 0) {
        void unlinkTempFiles(abandonedPaths);
      }
    });
  });

  return streamWss;
}


async function handleWSUploadChunk(ws: WebSocket, msg: any): Promise<void> {
  const { uploadId, chunkIndex, data, isLast } = msg;
  log.debug(`Upload chunk ${chunkIndex} for ${uploadId}, size=${data?.length || 0}`);
  if (isLast) {
    const pending = pendingFileData.get(uploadId);
    if (pending) {
      pendingFileData.delete(uploadId);
    }
  }
}

function createApp(): express.Express {
  const app = express();
  app.use(express.json());

  app.use((req, res, next) => {
    if (!isAllowedHost(req.headers.host)) {
      log.warn(`[HTTP] Rejected request with disallowed Host header: ${req.headers.host || '(none)'}`);
      return res.status(403).json({ error: 'Forbidden host' });
    }

    const origin = req.headers.origin;
    if (origin) {
      if (!isAllowedOrigin(origin)) {
        log.warn(`[HTTP] Rejected request from disallowed origin: ${origin}`);
        return res.status(403).json({ error: 'Forbidden origin' });
      }
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Vary', 'Origin');
    }
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }
    next();
  });

  // --- Server info (health check + connection info) ---
  app.get('/api/server-info', (_req, res) => {
    const interfaces = os.networkInterfaces();
    const addresses: string[] = [];
    for (const name of Object.keys(interfaces)) {
      const netInterface = interfaces[name];
      if (!netInterface) continue;
      for (const info of netInterface) {
        if (info.family === 'IPv4' && !info.internal) {
          addresses.push(info.address);
        }
      }
    }
    res.json({
      running: true,
      port: PORT,
      deviceName: settings.deviceName,
      deviceId: discoveryService?.getDeviceId() || '',
      localIp: addresses[0] || '127.0.0.1',
      allAddresses: addresses,
      url: `http://${addresses[0] || 'localhost'}:${PORT}`,
      timestamp: Date.now(),
    });
  });

  app.get('/api/diagnostics', (_req, res) => {
    res.json(buildDiagnosticsReport());
  });

  app.get('/api/diagnostics/export', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="lightningshare-diagnostics.json"');
    res.send(JSON.stringify(buildDiagnosticsReport(), null, 2));
  });

  // --- Device info ---
  app.get('/api/device-id', (_req, res) => {
    res.json({ id: discoveryService.getDeviceId() });
  });

  app.get('/api/device-name', (_req, res) => {
    res.json({ name: settings.deviceName });
  });

  app.post('/api/device-name', (req, res) => {
    const { name } = req.body;
    if (name) {
      settings.deviceName = name;
      discoveryService.setDeviceName(name);
      transferService.setLocalDevice(discoveryService.getDeviceId(), name);
    }
    res.json({ success: true });
  });

  app.get('/api/devices', (_req, res) => {
    res.json(discoveryService.getDevices());
  });

  let lastManualRefreshAt = 0;
  const MANUAL_REFRESH_COOLDOWN_MS = 1500;
  app.post('/api/devices/refresh', (_req, res) => {
    const now = Date.now();
    if (now - lastManualRefreshAt >= MANUAL_REFRESH_COOLDOWN_MS) {
      lastManualRefreshAt = now;
      discoveryService.refresh();
    }
    res.json(discoveryService.getDevices());
  });

  app.get('/api/local-ip', (_req, res) => {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      const netInterface = interfaces[name];
      if (!netInterface) continue;
      for (const info of netInterface) {
        if (info.family === 'IPv4' && !info.internal) {
          return res.json({ ip: info.address });
        }
      }
    }
    res.json({ ip: '127.0.0.1' });
  });

  // --- Settings ---
  app.get('/api/settings', (_req, res) => {
    res.json(settings);
  });

  app.post('/api/settings', (req, res) => {
    settings = { ...settings, ...req.body };
    transferService.setBandwidthLimit(settings.bandwidthLimit || 0);
    transferService.setCompressionEnabled(settings.compressionEnabled);
    res.json(settings);
  });

  app.get('/api/download-path', async (_req, res) => {
    if (settings.downloadPath) return res.json({ path: settings.downloadPath });
    const downloadsPath = path.join(os.homedir(), 'Downloads');
    if (!fs.existsSync(downloadsPath)) {
      fs.mkdirSync(downloadsPath, { recursive: true });
    }
    settings.downloadPath = downloadsPath;
    res.json({ path: downloadsPath });
  });

  app.post('/api/download-path', (req, res) => {
    const { downloadPath } = req.body;
    if (downloadPath) {
      settings.downloadPath = downloadPath;
    }
    res.json({ path: settings.downloadPath });
  });

  // --- Browse directories (for save location picker) ---
  app.get('/api/browse-dirs', (req, res) => {
    const dirPath = (req.query.path as string) || os.homedir();
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory())
        .filter((e) => !e.name.startsWith('.') && !e.name.startsWith('$'))
        .map((e) => ({
          name: e.name,
          path: path.join(dirPath, e.name),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      res.json({
        current: dirPath,
        parent: path.dirname(dirPath) !== dirPath ? path.dirname(dirPath) : null,
        dirs,
      });
    } catch (err) {
      res.status(400).json({ error: 'Cannot read directory' });
    }
  });

  app.get('/api/quick-dirs', (_req, res) => {
    const home = os.homedir();
    const candidates = [
      { label: 'Desktop', path: path.join(home, 'Desktop') },
      { label: 'Downloads', path: path.join(home, 'Downloads') },
      { label: 'Documents', path: path.join(home, 'Documents') },
      { label: 'Home', path: home },
    ];
    const valid = candidates.filter((c) => {
      try { return fs.existsSync(c.path) && fs.statSync(c.path).isDirectory(); }
      catch { return false; }
    });
    res.json(valid);
  });

  // --- Native OS file/folder picker (zero-copy direct disk streaming) ---
  app.post('/api/pick-native', async (req, res) => {
    const mode = req.body?.mode === 'folder' ? 'folder' : 'files';
    try {
      // Prune expired tokens
      const now = Date.now();
      for (const [tok, entry] of pickedTokens) {
        if (now - entry.createdAt > PICKED_TOKEN_TTL_MS) {
          pickedTokens.delete(tok);
        }
      }

      const files = await pickNativeEntries(mode, fileService);
      if (files.length === 0) {
        return res.json({ cancelled: true, token: null, files: [] });
      }

      const token = uuidv4();
      pickedTokens.set(token, { files, createdAt: now });
      res.json({
        cancelled: false,
        token,
        files: files.map((f) => ({
          ...f,
          path: '', // Never expose raw server filesystem paths to browser
        })),
      });
    } catch (err) {
      log.error('Native picker error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/transfer/start-native', async (req, res) => {
    const { deviceId, token, fileIds } = req.body as {
      deviceId?: string;
      token?: string;
      fileIds?: string[];
    };
    if (!deviceId || !token) {
      return res.status(400).json({ success: false, error: 'Missing deviceId or token' });
    }

    const picked = pickedTokens.get(token);
    if (!picked) {
      return res.status(404).json({ success: false, error: 'Picker token expired or invalid' });
    }

    const device = discoveryService.getDevices().find((d) => d.id === deviceId);
    if (!device) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }

    const selectedSet = Array.isArray(fileIds) ? new Set(fileIds) : null;
    const filesToSend = selectedSet
      ? picked.files.filter((f) => selectedSet.has(f.id))
      : picked.files;

    if (filesToSend.length === 0) {
      return res.status(400).json({ success: false, error: 'No files selected' });
    }

    pickedTokens.delete(token);

    try {
      const session = await transferService.createSession(device, filesToSend, 'sending');
      if (!session) {
        return res.status(500).json({ success: false, error: 'Failed to create session' });
      }
      await transferService.startSession(session.id);
      res.json({ success: true, sessionId: session.id });
    } catch (err) {
      log.error('Native transfer start error:', err);
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // --- File selection (returns FileInfo from already-uploaded files) ---
  app.post('/api/select-files', (req, res) => {
    const files = req.body as FileInfo[];
    res.json(files);
  });

  // --- Transfer operations ---
  app.post('/api/transfer/start', async (req, res) => {
    const { deviceId, files } = req.body as { deviceId: string; files: FileInfo[] };
    const device = discoveryService.getDevices().find((d) => d.id === deviceId);
    if (!device) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }
    try {
      const session = await transferService.createSession(device, files, 'sending');
      if (!session) {
        return res.status(500).json({ success: false, error: 'Failed to create session' });
      }
      await transferService.startSession(session.id);
      res.json({ success: true, sessionId: session.id });
    } catch (err) {
      log.error('Transfer start error:', err);
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  app.post('/api/transfer/accept', async (req, res) => {
    const { sessionId, downloadPath: customPath } = req.body;
    log.info(`[ACCEPT] Request received: sessionId=${sessionId}, downloadPath=${customPath}`);
    if (!sessionId) {
      log.error('[ACCEPT] Missing sessionId');
      return res.status(400).json({ success: false, error: 'Missing sessionId' });
    }
    try {
      const downloadPath = customPath || settings.downloadPath || path.join(os.homedir(), 'Downloads');
      try {
        await fs.promises.mkdir(downloadPath, { recursive: true });
        const pathStats = await fs.promises.stat(downloadPath);
        if (!pathStats.isDirectory()) {
          throw new Error('The selected save path is not a directory');
        }
      } catch (error) {
        const message = `Cannot initialize save directory: ${(error as Error).message}`;
        log.error(`[ACCEPT] ${message}`);
        return res.status(400).json({ success: false, error: message });
      }
      settings.downloadPath = downloadPath;
      log.info(`[ACCEPT] Calling transferService.acceptSession...`);
      await transferService.acceptSession(sessionId, downloadPath);
      log.info(`[ACCEPT] acceptSession completed OK`);
      res.json({ success: true, downloadPath });
    } catch (err) {
      log.error('[ACCEPT] Error:', err);
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  app.post('/api/transfer/reject', async (req, res) => {
    const { sessionId } = req.body;
    log.info(`[REJECT] Request received: sessionId=${sessionId}`);
    if (!sessionId) {
      log.error('[REJECT] Missing sessionId');
      return res.status(400).json({ success: false, error: 'Missing sessionId' });
    }
    try {
      await transferService.rejectSession(sessionId);
      log.info(`[REJECT] rejectSession completed OK`);
      res.json({ success: true });
    } catch (err) {
      log.error('[REJECT] Error:', err);
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  app.post('/api/transfer/cancel', async (req, res) => {
    const { sessionId } = req.body;
    await transferService.cancelSession(sessionId);
    res.json({ success: true });
  });

  app.post('/api/transfer/pause', async (req, res) => {
    const { sessionId } = req.body;
    await transferService.pauseSession(sessionId);
    res.json({ success: true });
  });

  app.post('/api/benchmark/run', async (req, res) => {
    try {
      const downloadPath = settings.downloadPath || path.join(os.homedir(), 'Downloads');
      const results = await benchmarkService.runBenchmark(downloadPath);
      res.json(results);
    } catch (err) {
      log.error('Benchmark error:', err);
      res.status(500).json({ error: 'Failed to run benchmark' });
    }
  });

  app.post('/api/transfer/resume', async (req, res) => {
    const { sessionId } = req.body;
    await transferService.resumeSession(sessionId);
    res.json({ success: true });
  });

  app.post('/api/transfer/clear-history', (req, res) => {
    transferService.clearHistory();
    res.json({ success: true });
  });

  app.get('/api/transfer/sessions', (_req, res) => {
    const sessions = transferService.getSessions();
    res.json(sessions.map(serializeSession));
  });

  app.get('/api/transfer/sessions/:id', (req, res) => {
    const session = transferService.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json(serializeSession(session));
  });

  // --- OS shell operations ---
  app.post('/api/open-file', (req, res) => {
    const { filePath } = req.body;
    if (!filePath) return res.status(400).json({ error: 'Missing filePath' });

    const cmd = process.platform === 'win32'
      ? `start "" "${filePath}"`
      : process.platform === 'darwin'
      ? `open "${filePath}"`
      : `xdg-open "${filePath}"`;

    exec(cmd, (err) => {
      if (err) {
        log.error('Open file error:', err);
        return res.status(500).json({ error: err.message });
      }
      res.json({ success: true });
    });
  });

  app.post('/api/show-in-folder', (req, res) => {
    const { filePath } = req.body;
    if (!filePath) return res.status(400).json({ error: 'Missing filePath' });

    const cmd = process.platform === 'win32'
      ? `explorer /select,"${filePath}"`
      : process.platform === 'darwin'
      ? `open -R "${filePath}"`
      : `xdg-open "${path.dirname(filePath)}"`;

    exec(cmd, (err) => {
      if (err) {
        log.error('Show in folder error:', err);
        return res.status(500).json({ error: err.message });
      }
      res.json({ success: true });
    });
  });

  // --- Static file serving (production) ---
  if (!IS_DEV) {
    const rendererDir = path.resolve(__dirname, '../../renderer');
    app.use(express.static(rendererDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(rendererDir, 'index.html'));
    });
  }

  return app;
}

function serializeSession(session: TransferSession): any {
  const internal = session as any;
  return {
    ...session,
    acknowledgedChunks: Array.from(session.acknowledgedChunks),
    speedHistory: session.speedHistory,
    fileResume: internal.fileResume
      ? Object.fromEntries(Object.entries(internal.fileResume).map(([fileId, state]: [string, any]) => [
        fileId,
        {
          acknowledgedChunks: Array.from(state.acknowledgedChunks || []),
          contiguousBytes: state.contiguousBytes || 0,
          completed: Boolean(state.completed),
        },
      ]))
      : undefined,
  };
}

function buildDiagnosticsReport(): any {
  return {
    generatedAt: new Date().toISOString(),
    app: {
      version: '1.0.0',
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
    },
    process: {
      memory: process.memoryUsage(),
      cpu: process.cpuUsage(),
      resource: process.resourceUsage(),
    },
    network: Object.fromEntries(
      Object.entries(os.networkInterfaces()).map(([name, entries]) => [
        name,
        (entries || []).map(entry => ({
          address: entry.address,
          family: entry.family,
          internal: entry.internal,
        })),
      ]),
    ),
    discovery: discoveryService.getDiagnostics(),
    tls: certificateManager.getDiagnostics(),
    connectionPool: transferService.getConnectionPoolDiagnostics(),
    eventLoopLag: transferService.getEventLoopLagDiagnostics(),
    transfers: transferService.getDiagnostics(),
  };
}

function setupServiceEventBridge(): void {
  discoveryService.on('device-discovered', (device: Device) => {
    broadcastWS('device-discovered', device);
  });

  discoveryService.on('device-updated', (device: Device) => {
    broadcastWS('device-discovered', device);
  });

  discoveryService.on('device-left', (deviceId: string) => {
    broadcastWS('device-left', deviceId);
  });

  transferService.on('session-updated', (session: TransferSession) => {
    broadcastWS('session-updated', serializeSession(session));
    if (['cancelled', 'failed', 'declined'].includes(session.status)) {
      void cleanupSessionTempFiles(session.id);
    }
  });

  transferService.on('session-completed', (session: TransferSession) => {
    broadcastWS('session-completed', serializeSession(session));
    void cleanupSessionTempFiles(session.id);
  });

  transferService.on('session-error', (sessionId: string, error: string) => {
    broadcastWS('session-error', { sessionId, error });
    void cleanupSessionTempFiles(sessionId);
  });

  transferService.on('incoming-transfer', (transfer: IncomingTransfer) => {
    if (settings.autoAcceptFromTrusted && settings.trustedDevices?.includes(transfer.deviceId)) {
      log.info(`[Auto-Accept] Accepting transfer ${transfer.sessionId} from trusted device ${transfer.deviceId}`);
      const downloadPath = settings.downloadPath || path.join(os.homedir(), 'Downloads');
      fs.promises.mkdir(downloadPath, { recursive: true })
        .then(() => transferService.acceptSession(transfer.sessionId, downloadPath))
        .catch(err => log.error('[Auto-Accept] Failed:', err));
    } else {
      broadcastWS('incoming-transfer', transfer);
    }
  });
}

async function main(): Promise<void> {
  log.info('LightningShare starting...');

  process.on('uncaughtException', (error) => {
    log.error('Uncaught exception:', error);
  });

  process.on('unhandledRejection', (reason) => {
    log.error('Unhandled rejection:', reason);
  });

  await cleanupStaleStreamTempFiles();
  await initializeServices();
  setupServiceEventBridge();
  transferService.recoverPersistedSessions();

  const app = createApp();
  const server = http.createServer(app);

  const wsServer = setupWSServer();
  const streamWsServer = setupStreamWSServer();

  server.on('upgrade', (request, socket, head) => {
    const host = request.headers.host;
    if (!isAllowedHost(host)) {
      log.warn(`[WS] Rejected upgrade from disallowed host: ${host || '(none)'}`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = request.headers.origin;
    if (!isAllowedOrigin(origin)) {
      log.warn(`[WS] Rejected upgrade from disallowed origin: ${origin || '(none)'}`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(request.url || '/', `http://${host}`).pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname === '/ws') {
      wsServer.handleUpgrade(request, socket, head, (ws) => {
        wsServer.emit('connection', ws, request);
      });
    } else if (pathname === '/ws-stream') {
      streamWsServer.handleUpgrade(request, socket, head, (ws) => {
        streamWsServer.emit('connection', ws, request);
      });
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });


  server.listen(PORT, CONTROL_HOST, () => {
    log.info(`Server listening on http://${CONTROL_HOST}:${PORT}`);
    if (process.env.NODE_ENV !== 'test' && !IS_DEV) {
      const url = `http://127.0.0.1:${PORT}`;
      const cmd = process.platform === 'win32'
        ? `start "" "${url}"`
        : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
      exec(cmd);
    }
  });

  process.on('SIGINT', async () => {
    log.info('Shutting down...');
    networkMonitor.stop();
    if (discoveryService) await discoveryService.stop();
    if (transferService) await transferService.stop();
    server.close();
    process.exit(0);
  });
}

main().catch((err) => {
  log.error('Failed to start:', err);
  process.exit(1);
});
