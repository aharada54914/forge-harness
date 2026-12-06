import { execFile, execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT_CODES, ForgeError, HOST_IDS, type HostId } from '../contracts.ts';
import { socketDirectory } from './socket-directory.ts';
import { sha256Hex } from '../pure/jcs.ts';
import { evaluatePreToolHook, fileCacheStats } from '../security/hook-guard.ts';

/**
 * Warm kernel daemon: newline-delimited JSON RPC over a per-repo UNIX socket. The socket lives at
 * /tmp/forge-uid<uid>/k-<12 hex of sha256(realpath)>.sock because macOS sockaddr_un.sun_path is 104 bytes;
 * its path is published in <repo>/.forge/run/socket.path for the native client.
 * Requests with "frame":"raw" get `<exit>\n<stdout bytes>\n<stderr bytes>\n<stdout><stderr>` and the
 * connection is closed, which keeps the C client parser trivial.
 */

export interface DaemonRequest {
  op: string;
  payload?: unknown;
}
export interface DaemonResponse {
  exitCode: number;
  stdout: string;
  stderr?: string;
}
type Handler = (req: DaemonRequest) => Promise<DaemonResponse>;

interface WireRequest extends DaemonRequest {
  frame?: 'raw' | 'json';
  cwd?: string;
  host?: string;
  stdin?: string;
}

const IDLE_SHUTDOWN_MS = 15 * 60 * 1000;
export const MAX_FRAME_BYTES = 512 * 1024;
const MAX_CONNECTIONS = 64;
const RESPONSE_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 300;
const START_TIMEOUT_MS = 5_000;
const THIS_FILE = fileURLToPath(import.meta.url);

export function getSocketPath(cwd: string): string {
  const hash = sha256Hex(fs.realpathSync.native(cwd)).slice(0, 12);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\forge-${sha256Hex(userInfo().homedir).slice(0, 16)}-${hash}`
    : path.join(socketDirectory(), `k-${hash}.sock`);
}

function pointerFile(root: string): string {
  return path.join(root, '.forge', 'run', 'socket.path');
}

function assertPrivateDirectory(dir: string): void {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o700) {
    throw new ForgeError('DAEMON_SOCKET_UNTRUSTED', EXIT_CODES.BLOCKED, `unsafe socket directory ${dir}`);
  }
}

function assertOwnSocket(socketPath: string): void {
  if (process.platform === 'win32') return;
  assertPrivateDirectory(path.dirname(socketPath));
  const st = fs.lstatSync(socketPath);
  if (!st.isSocket() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0) {
    throw new ForgeError('DAEMON_SOCKET_UNTRUSTED', EXIT_CODES.BLOCKED, `unsafe socket ${socketPath}`);
  }
}

/** Hold the mkdir lock through close so a terminating server cannot unlink a successor. */
function acquireSocketLock(dir: string): () => void {
  const owner = path.join(dir, `${process.pid}-${randomUUID()}`);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const entries = fs.readdirSync(dir);
    const prior = entries.length === 1 && /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]);
    if (!prior) throw new ForgeError('DAEMON_BIND_BUSY', EXIT_CODES.BLOCKED, dir);
    try {
      process.kill(Number(prior[1]), 0);
      throw new ForgeError('DAEMON_ALREADY_RUNNING', EXIT_CODES.BLOCKED, dir);
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw probe;
    }
    // Only the process that unlinks this unique dead owner's token may reclaim its directory.
    fs.unlinkSync(path.join(dir, prior[0]));
    fs.rmdirSync(dir);
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  try {
    fs.writeFileSync(owner, '', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    fs.rmdirSync(dir);
    throw e;
  }
  return () => {
    fs.unlinkSync(owner);
    fs.rmdirSync(dir);
  };
}

// Node's named-pipe listen API cannot supply a DACL at creation. Use Windows PowerShell
// and the framework pipe constructor so every listening instance has its ACL from birth.
// The loopback leg is authenticated with a fresh secret passed over inherited stdin.
const PIPE_BROKER = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.dll,System.Core.dll -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
public static class ForgePrivatePipe {
  public static void Run(string name, int port, string secret) {
    var sid = WindowsIdentity.GetCurrent().User;
    var acl = new PipeSecurity();
    acl.SetAccessRuleProtection(true, false);
    acl.SetOwner(sid);
    acl.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
    var network = new SecurityIdentifier(WellKnownSidType.NetworkSid, null);
    acl.AddAccessRule(new PipeAccessRule(network, PipeAccessRights.FullControl, AccessControlType.Deny));
    var slots = new Semaphore(64, 64);
    bool ready = false;
    for (;;) {
      slots.WaitOne();
      var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 64, PipeTransmissionMode.Byte,
        PipeOptions.Asynchronous, 4096, 4096, acl);
      var installed = pipe.GetAccessControl();
      if (!installed.AreAccessRulesProtected || !sid.Equals(installed.GetOwner(typeof(SecurityIdentifier))))
        throw new UnauthorizedAccessException("Unexpected named pipe owner or DACL");
      foreach (PipeAccessRule rule in installed.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
        if (rule.AccessControlType == AccessControlType.Allow && !sid.Equals(rule.IdentityReference))
          throw new UnauthorizedAccessException("Unexpected named pipe trustee");
      }
      if (!ready) {
        Console.WriteLine("READY"); Console.Out.Flush(); ready = true;
        new Thread(delegate() { Console.ReadLine(); Environment.Exit(0); }) { IsBackground = true }.Start();
      }
      pipe.WaitForConnection();
      ThreadPool.QueueUserWorkItem(delegate {
        try {
          using (pipe)
          using (var tcp = new TcpClient())
          using (var timer = new Timer(delegate { pipe.Dispose(); tcp.Close(); }, null, 10000, Timeout.Infinite)) {
            tcp.Connect("127.0.0.1", port);
            using (var stream = tcp.GetStream()) {
              byte[] token = System.Text.Encoding.ASCII.GetBytes(secret + "\n");
              stream.Write(token, 0, token.Length);
              byte[] block = new byte[16384];
              int bytes = 0, n;
              do {
                n = pipe.Read(block, 0, block.Length);
                if (n == 0 || (bytes += n) > 524288) return;
                stream.Write(block, 0, n);
              } while (Array.IndexOf(block, (byte)10, 0, n) < 0);
              tcp.Client.Shutdown(SocketShutdown.Send);
              stream.CopyTo(pipe);
              pipe.Flush();
              pipe.WaitForPipeDrain();
            }
          }
        } catch (Exception) {
          // A peer closed, timed out, or the authenticated backend refused its request.
        } finally { slots.Release(); }
      });
    }
  }
}
'@
[ForgePrivatePipe]::Run([Console]::ReadLine(), [int][Console]::ReadLine(), [Console]::ReadLine())
`;

async function startWindowsPipe(socketPath: string, port: number, secret: string, onExit: () => void): Promise<() => void> {
  const program = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(program, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(PIPE_BROKER, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  await new Promise<void>((resolve, reject) => {
    let ready = false;
    let output = '';
    const timeout = setTimeout(() => { child.kill(); reject(new Error('private pipe startup timeout')); }, START_TIMEOUT_MS);
    const fail = (error: Error) => { clearTimeout(timeout); reject(error); };
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stderr.resume();
    child.on('exit', () => { if (ready) onExit(); else fail(new Error('private pipe startup failed')); });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.trim() === 'READY') {
        clearTimeout(timeout);
        ready = true;
        resolve();
      }
    });
    child.stdin.write(`${path.win32.basename(socketPath)}\n${port}\n${secret}\n`);
  });
  return () => { child.stdin.end(); child.kill(); };
}

function parseResponse(line: string): DaemonResponse {
  const r = JSON.parse(line) as Partial<DaemonResponse>;
  if (!Number.isInteger(r.exitCode) || typeof r.stdout !== 'string') throw new Error('malformed daemon response');
  return { exitCode: r.exitCode as number, stdout: r.stdout, stderr: typeof r.stderr === 'string' ? r.stderr : '' };
}

function queryDaemon(socketPath: string, req: DaemonRequest, timeoutMs: number): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    try {
      assertOwnSocket(socketPath);
    } catch (e) {
      reject(e);
      return;
    }
    const frame = Buffer.from(`${JSON.stringify({ ...req, frame: 'json' })}\n`);
    if (frame.length > MAX_FRAME_BYTES) { reject(new Error('oversize daemon request')); return; }
    const conn = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    let received = 0;
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error('daemon timeout'));
    }, timeoutMs);
    const finish = (fn: () => void): void => {
      clearTimeout(timer);
      fn();
    };
    conn.on('connect', () => conn.write(frame, (error) => { if (error) conn.destroy(error); }));
    conn.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_FRAME_BYTES) return conn.destroy(new Error('oversize daemon response'));
      chunks.push(chunk);
    });
    conn.on('end', () => finish(() => {
      try {
        resolve(parseResponse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    }));
    conn.on('error', (e) => finish(() => reject(e)));
    conn.on('close', () => finish(() => reject(new Error('daemon closed the connection'))));
  });
}

async function ping(socketPath: string): Promise<boolean> {
  try {
    const r = await queryDaemon(socketPath, { op: 'ping' }, PING_TIMEOUT_MS);
    return r.exitCode === 0 && r.stdout.startsWith('pong');
  } catch {
    return false;
  }
}

export async function queryDaemonOrFallback(
  cwd: string,
  req: { op: string; payload?: unknown },
  fallbackFn: () => Promise<{ exitCode: number; stdout: string; stderr?: string }>,
): Promise<{ exitCode: number; stdout: string; stderr?: string }> {
  let socketPath: string;
  try {
    socketPath = getSocketPath(cwd);
  } catch {
    return fallbackFn();
  }
  try {
    return await queryDaemon(socketPath, req, RESPONSE_TIMEOUT_MS);
  } catch {
    // Cold, stale, untrusted or hung daemon: the in-process path is always authoritative.
    return fallbackFn();
  }
}

export async function ensureDaemonRunning(cwd: string, harnessRoot: string): Promise<string> {
  const socketPath = getSocketPath(cwd);
  if (await ping(socketPath)) return socketPath;
  const child = spawn(process.execPath, [THIS_FILE, '--serve', fs.realpathSync.native(cwd), '--harness-root', harnessRoot], {
    detached: true,
    env: process.env.FORGE_SOCKET_DIR ? {...process.env, FORGE_SOCKET_DIR:path.dirname(socketPath)} : process.env,
    stdio: 'ignore',
    cwd,
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    if (await ping(socketPath)) return socketPath;
  }
  throw new ForgeError('DAEMON_START_TIMEOUT', EXIT_CODES.UNKNOWN, `kernel daemon did not answer on ${socketPath}`);
}

function toHostId(host: unknown): HostId | undefined {
  if (host === 'claude') return 'claude-code';
  return HOST_IDS.includes(host as HostId) ? (host as HostId) : undefined;
}

/** A batch evaluates independent read-only requests in order. Host verdict bytes are preserved. */
export async function runKernelBatch(root: string, payload: unknown, handler: Handler): Promise<DaemonResponse> {
  if (!Array.isArray(payload) || !payload.length || payload.length > 256) {
    throw new ForgeError('INVALID_BATCH', EXIT_CODES.BLOCKED, 'Expected 1 to 256 operations');
  }
  const entries = payload.map((entry: unknown, index) => {
    const invalid = () => new ForgeError('INVALID_BATCH', EXIT_CODES.BLOCKED, `Invalid batch operation at index ${index}`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid();
    const { op, host, payload: hookBody } = entry as Record<string, unknown>;
    const keys = Object.keys(entry);
    if (op === 'hook') {
      const forceHost = toHostId(host);
      if ((host !== undefined && !forceHost) || !hookBody || typeof hookBody !== 'object' ||
          Array.isArray(hookBody) || keys.some(k => !['op','host','payload'].includes(k))) throw invalid();
      return { op, forceHost, stdin: JSON.stringify(hookBody) } as const;
    }
    if (op === 'verify' && keys.length === 2 && (entry as {force?: unknown}).force === true) {
      return { op, payload: { args: ['--force'] } } as const;
    }
    if ((op !== 'doctor' && op !== 'verify' && op !== 'sync-check' && op !== 'spec-drift' && op !== 'spec-baseline') || keys.length !== 1) throw invalid();
    return { op } as const;
  });
  const rows: DaemonResponse[] = [];
  let exitCode = 0;
  for (const entry of entries) {
    let response: DaemonResponse;
    if (entry.op === 'hook') {
      const verdict = evaluatePreToolHook(entry.stdin, {cwd: root, forceHost: entry.forceHost});
      if (!verdict.allowed) exitCode = Math.max(exitCode, EXIT_CODES.BLOCKED);
      response = verdict;
    } else {
      response = await handler(entry);
    }
    const { stdout, stderr = '' } = response;
    rows.push({ exitCode: response.exitCode, stdout, stderr });
    exitCode = Math.max(exitCode, response.exitCode);
  }
  return { exitCode, stdout: JSON.stringify(rows) + '\n', stderr: '' };
}

function encodeRaw(res: DaemonResponse): Buffer {
  const out = Buffer.from(res.stdout, 'utf8');
  const err = Buffer.from(res.stderr ?? '', 'utf8');
  return Buffer.concat([Buffer.from(`${res.exitCode}\n${out.length}\n${err.length}\n`, 'ascii'), out, err]);
}

export async function startKernelDaemonServer(
  cwd: string,
  harnessRoot: string,
  handler: Handler,
): Promise<{ socketPath: string; close: () => Promise<void> }> {
  const root = fs.realpathSync.native(cwd);
  const socketPath = getSocketPath(root);
  const posix = process.platform !== 'win32';
  const runDir = path.dirname(pointerFile(root));
  const ipcDir = posix ? path.dirname(socketPath) : runDir;
  fs.mkdirSync(ipcDir, { mode: 0o700, recursive: true });
  if (posix) assertPrivateDirectory(ipcDir);
  const release = acquireSocketLock(posix ? `${socketPath}.lock` : path.join(runDir, 'kernel-pipe.lock'));
  let stopPipeBroker: (() => void) | undefined;
  const brokerSecret = posix ? '' : randomBytes(32).toString('hex') + '\n';
  const started = Date.now();
  let requests = 0;
  let pendingRequests = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  const connections = new Set<net.Socket>();

  const hook = (req: WireRequest): DaemonResponse => {
    const payload = (req.payload ?? {}) as { stdin?: unknown; host?: unknown; cwd?: unknown };
    const stdin = typeof req.stdin === 'string' ? req.stdin : typeof payload.stdin === 'string' ? payload.stdin : '';
    const hookCwd = typeof req.cwd === 'string' ? req.cwd : typeof payload.cwd === 'string' ? payload.cwd : root;
    const forceHost = toHostId(req.host ?? payload.host);
    if ((req.host ?? payload.host) && !forceHost) throw new Error('invalid host');
    if (fs.realpathSync.native(hookCwd) !== root) throw new Error('incorrect hook root');
    const r = evaluatePreToolHook(stdin, { cwd: root, forceHost });
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  };

  const dispatch = async (req: WireRequest): Promise<DaemonResponse> => {
    switch (req.op) {
      case 'ping':
        return { exitCode: EXIT_CODES.PASS, stdout: 'pong\n', stderr: '' };
      case 'hook':
        return hook(req);
      case 'batch':
        return handler({ op: 'batch', payload: req.stdin === undefined ? req.payload : JSON.parse(req.stdin) });
      case 'daemon-status':
        return {
          exitCode: EXIT_CODES.PASS,
          stdout: `${JSON.stringify({
            pid: process.pid,
            cwd: root,
            harness_root: harnessRoot,
            socket_path: socketPath,
            uptime_ms: Date.now() - started,
            requests,
            idle_shutdown_ms: IDLE_SHUTDOWN_MS,
            file_cache: fileCacheStats(),
          })}\n`,
          stderr: '',
        };
      case 'shutdown':
        return { exitCode: EXIT_CODES.PASS, stdout: 'bye\n', stderr: '' };
      default:
        return handler({ op: req.op, payload: req.payload });
    }
  };

  const respond = async (line: string, conn: net.Socket): Promise<void> => {
    requests++;
    armIdle();
    let req: WireRequest | undefined;
    let res: DaemonResponse;
    try {
      req = JSON.parse(line) as WireRequest;
      if (typeof req?.op !== 'string') throw new Error('op must be a string');
      if (req.cwd !== undefined && fs.realpathSync.native(req.cwd) !== root) throw new Error('incorrect daemon root');
      res = await dispatch(req);
    } catch (e) {
      if (req?.op === 'hook') {
        // Never fail open: an empty payload yields the host-specific HOOK_FAIL_CLOSED deny.
        const deny = evaluatePreToolHook('', { cwd: root, forceHost: toHostId(req.host ?? (req.payload as WireRequest | null)?.host) });
        res = { exitCode: deny.exitCode, stdout: deny.stdout, stderr: deny.stderr };
      } else {
        const known = e instanceof ForgeError;
        res = {
          exitCode: known ? e.exitCode : EXIT_CODES.UNKNOWN,
          stdout: '',
          stderr: `${known ? e.message : `DAEMON_REQUEST_FAILED: ${(e as Error).message}`}\n`,
        };
      }
    }
    if (conn.destroyed) return;
    const response = req?.frame === 'raw' ? encodeRaw(res) : Buffer.from(`${JSON.stringify(res)}\n`);
    if (response.length > MAX_FRAME_BYTES) {
      conn.destroy();
      return;
    }
    conn.write(response, (error) => {
      if (error) { conn.destroy(); return; }
      conn.end(() => {
        if (req?.op === 'shutdown') void close();
      });
    });
  };

  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    connections.add(conn);
    const deadline = setTimeout(() => conn.destroy(), RESPONSE_TIMEOUT_MS);
    conn.setTimeout(RESPONSE_TIMEOUT_MS, () => conn.destroy());
    conn.on('close', () => { clearTimeout(deadline); connections.delete(conn); });
    conn.on('error', () => conn.destroy());
    let received = 0;
    const chunks: Buffer[] = [];
    let dispatched = false;
    conn.on('end', () => { if (!dispatched) conn.destroy(); });
    conn.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (dispatched || received > MAX_FRAME_BYTES + brokerSecret.length) { conn.destroy(); return; }
      chunks.push(chunk);
      if (chunk.indexOf(10, Math.max(0, brokerSecret.length - (received - chunk.length))) < 0) return;
      const frame = Buffer.concat(chunks, received);
      if (!frame.subarray(0, brokerSecret.length).equals(Buffer.from(brokerSecret)) ||
          frame.indexOf(10, brokerSecret.length) !== frame.length - 1) { conn.destroy(); return; }
      if (pendingRequests >= MAX_CONNECTIONS) { conn.destroy(); return; }
      pendingRequests++;
      dispatched = true;
      void respond(frame.toString('utf8', brokerSecret.length, frame.length - 1), conn).catch(() => conn.destroy()).finally(() => { pendingRequests--; });
    });
  });
  server.maxConnections = MAX_CONNECTIONS;

  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve, reject) => {
      clearTimeout(idleTimer);
      stopPipeBroker?.();
      for (const c of connections) c.destroy();
      server.close(() => {
        try {
          if (fs.existsSync(pointerFile(root)) && fs.readFileSync(pointerFile(root), 'utf8').trim() === socketPath) {
            fs.unlinkSync(pointerFile(root));
          }
        } catch (e) { reject(e); }
        try { release(); resolve(); } catch (e) { reject(e); }
      });
    });
    return closing;
  };

  function armIdle(): void {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => void close(), IDLE_SHUTDOWN_MS);
    idleTimer.unref();
  }

  try {
    if (posix && fs.existsSync(socketPath)) {
      if (await ping(socketPath)) throw new ForgeError('DAEMON_ALREADY_RUNNING', EXIT_CODES.BLOCKED, root);
      assertOwnSocket(socketPath);
      fs.unlinkSync(socketPath);
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      const ready = () => { server.off('error', reject); resolve(); };
      if (posix) server.listen(socketPath, ready);
      else server.listen(0, '127.0.0.1', ready);
    });
    if (posix) {
      fs.chmodSync(socketPath, 0o600);
      assertOwnSocket(socketPath);
    } else {
      stopPipeBroker = await startWindowsPipe(socketPath, (server.address() as net.AddressInfo).port, brokerSecret.trim(), () => void close());
    }
    fs.mkdirSync(runDir, { mode: 0o700, recursive: true });
    const tmp = `${pointerFile(root)}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tmp, `${socketPath}\n`, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, pointerFile(root));
    } finally { fs.rmSync(tmp, { force: true }); }
  } catch (e) {
    if (server.listening) await close();
    else release();
    throw e;
  }
  armIdle();
  return { socketPath, close };
}

// ---------------------------------------------------------------------------------------------------
// Default handler for a detached daemon: delegate non-builtin ops to the forge CLI.
// ---------------------------------------------------------------------------------------------------

const OP_ARGV: Record<string, string[]> = {
  ping: ['ping'],
  'daemon-status': ['daemon', 'status', '--json'],
  shutdown: ['daemon', 'stop', '--json'],
  doctor: ['doctor', '--json'],
  'sync-check': ['manifest', 'sync', '--check', '--json'],
  'spec-baseline': ['spec-baseline', '--json'],
  'spec-drift': ['spec-baseline', '--check', '--json'],
  verify: ['verify', '--json'],
  status: ['status', '--json'],
};

export function daemonCliArgs(req: DaemonRequest): string[] | undefined {
  if (!Object.hasOwn(OP_ARGV, req.op)) return undefined;
  const extra = (req.payload as { args?: unknown } | null)?.args ?? [];
  if (!Array.isArray(extra) || !extra.every((arg): arg is string => typeof arg === 'string')) return undefined;
  return [...OP_ARGV[req.op], ...extra];
}

function cliHandler(cwd: string, harnessRoot: string): Handler {
  let inProcess: Handler | null | undefined;
  return async (req) => {
    if (inProcess === undefined) {
      inProcess = null;
      const cli = path.join(harnessRoot, 'src', 'cli.ts');
      if (fs.existsSync(cli)) {
        const mod = (await import(pathToFileURL(cli).href)) as { handleDaemonRequest?: unknown };
        if (typeof mod.handleDaemonRequest === 'function') inProcess = mod.handleDaemonRequest as Handler;
      }
    }
    if (inProcess) return inProcess(req);
    const argv = daemonCliArgs(req);
    if (!argv) return { exitCode: EXIT_CODES.BLOCKED, stdout: '', stderr: `INVALID_RPC: ${req.op}\n` };
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [path.join(harnessRoot, 'bin', 'forge.mjs'), ...argv],
        { cwd, timeout: RESPONSE_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_FRAME_BYTES, windowsHide: true },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : EXIT_CODES.UNKNOWN) : EXIT_CODES.PASS;
          resolve({ exitCode: code, stdout, stderr });
        },
      );
    });
  };
}

export function buildNativeFastClient(harnessRoot: string, outBinPath: string): { built: boolean; binPath: string; reason?: string } {
  if (process.platform === 'win32') return { built: false, binPath: outBinPath, reason: 'native client is POSIX-only' };
  const src = path.join(harnessRoot, 'native', 'forge-fast.c');
  if (!fs.existsSync(src)) return { built: false, binPath: outBinPath, reason: `missing ${src}` };
  if (fs.existsSync(outBinPath) && fs.statSync(outBinPath).mtimeMs >= fs.statSync(src).mtimeMs) {
    return { built: true, binPath: outBinPath };
  }
  const cc = fs.existsSync('/usr/bin/cc') ? '/usr/bin/cc' : 'cc';
  const args = ['-std=c11', '-O3', '-Wall', '-Wextra', '-Werror'];
  const absRoot = path.resolve(harnessRoot);
  args.push(`-DFORGE_HARNESS_ROOT=${JSON.stringify(absRoot)}`);
  fs.mkdirSync(path.dirname(outBinPath), { recursive: true });
  const tmp = `${outBinPath}.tmp-${process.pid}`;
  try {
    execFileSync(cc, [...args, src, '-o', tmp], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    fs.renameSync(tmp, outBinPath);
    return { built: true, binPath: outBinPath };
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    const stderr = (e as { stderr?: Buffer }).stderr?.toString('utf8').trim();
    return { built: false, binPath: outBinPath, reason: stderr || (e as Error).message };
  }
}

// `node src/daemon/kernel-daemon.ts --serve <cwd> --harness-root <dir>` (spawned by ensureDaemonRunning).
if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE && process.argv[2] === '--serve') {
  const cwd = process.argv[3];
  const rootIdx = process.argv.indexOf('--harness-root');
  const harnessRoot = rootIdx > 0 ? process.argv[rootIdx + 1] : path.resolve(path.dirname(THIS_FILE), '..', '..');
  const { close } = await startKernelDaemonServer(cwd, harnessRoot, cliHandler(cwd, harnessRoot));
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, () => void close().then(() => process.exit(0)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE && process.argv[2] === '--build-native') {
  const root = path.resolve(path.dirname(THIS_FILE), '..', '..');
  if (process.platform === 'win32') {
    console.log('Using the Node hook on Windows.');
  } else {
    const result = buildNativeFastClient(root, path.resolve('.forge/bin/forge-fast'));
    if (!result.built) { console.error(result.reason); process.exitCode = 1; }
  }
}
