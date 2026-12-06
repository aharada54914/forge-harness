import { chmodSync, lstatSync, realpathSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { assertSocketPeerUid } from '../daemon/peer-credentials.ts';
import { ForgeError } from '../contracts.ts';
import type { CmdResult, SandboxOptions } from './support.ts';

export const unavailable = (reason: string) => new ForgeError('SANDBOX_UNAVAILABLE', 2, reason);
const requestLimit = 512 * 1024;
const responseLimit = 13 * 1024 * 1024;

export interface NestedCommand {
  argv: string[];
  opts: SandboxOptions;
  temp: string;
  path: string;
}

// One bounded JSON frame per connection, terminated by a half-close.
function receive(socket: Socket, limit: number): Promise<unknown> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    socket.once('error', fail);
    socket.once('close', () => fail(unavailable('Broker connection closed.')));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) socket.destroy(unavailable('Oversize broker frame.'));
      else chunks.push(chunk);
    });
    socket.once('end', () => {
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { fail(unavailable('Invalid broker frame.')); }
    });
  });
}

function validRequest(value: unknown): value is NestedCommand {
  if (!value || typeof value !== 'object') return false;
  const {argv,opts,temp,path} = value as NestedCommand;
  const clean = (s: unknown) => typeof s === 'string' && !s.includes('\0');
  const strings = (s: unknown) => Array.isArray(s) && s.length <= 1024 && s.every(clean);
  return strings(argv) && argv.length > 0 && clean(temp) && clean(path) && !!opts && typeof opts === 'object' &&
    clean(opts.cwd) && [opts.allowedWriteDir,opts.input].every(s => s === undefined || clean(s)) &&
    [opts.allowedReadDirs,opts.allowedReadFiles,opts.denyWriteDirs].every(s => s === undefined || strings(s)) &&
    [opts.readOnlyWorktree,opts.isolatedInputs,opts.allowLocalhost,opts.denyLoopback].every(b => b === undefined || typeof b === 'boolean') &&
    !opts.allowModelCliAccess && (!opts.env || typeof opts.env === 'object' && Object.values(opts.env).every(clean)) &&
    (opts.timeoutMs === undefined || Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs > 0);
}

export async function serveNestedCommands(file: string, execute: (req: NestedCommand, signal: AbortSignal) => Promise<CmdResult>) {
  const abort = new AbortController();
  const sockets = new Set<Socket>();
  const pending = new Set<Promise<void>>();
  const server = createServer({allowHalfOpen:true}, socket => {
    try { assertSocketPeerUid(socket); } catch { return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    const task = (async () => {
      try {
        const req = await receive(socket, requestLimit);
        if (!validRequest(req) || abort.signal.aborted) throw unavailable('Invalid broker request.');
        socket.setTimeout(0);
        const result = await execute(req, abort.signal);
        socket.end(JSON.stringify({result}));
      } catch {
        socket.end(JSON.stringify({error:'Nested sandbox request refused.'}));
      }
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  server.maxConnections = 32;
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(file, ok); });
  try { chmodSync(file, 0o600); } catch (error) { server.close(); throw error; }
  return async () => {
    abort.abort();
    for (const socket of sockets) socket.destroy();
    const stopped = new Promise<void>(ok => server.close(() => ok()));
    await Promise.allSettled([...pending, stopped]);
  };
}

export function validBrokerSocket(file: string): boolean {
  try {
    const st = lstatSync(file);
    return file.startsWith('/') && Buffer.byteLength(file) < 104 && realpathSync.native(file) === file &&
      st.isSocket() && st.uid === process.getuid!() && (st.mode & 0o777) === 0o600;
  } catch { return false; }
}

export async function requestNestedCommand(file: string, req: NestedCommand): Promise<CmdResult> {
  if (!validBrokerSocket(file)) throw unavailable('Invalid Seatbelt broker socket.');
  const socket = createConnection({path:file, allowHalfOpen:true});
  socket.setTimeout((req.opts.timeoutMs ?? 600000) + 10000, () => socket.destroy(unavailable('Broker connection timed out.')));
  try {
    await once(socket, 'connect');
    assertSocketPeerUid(socket);
    socket.end(JSON.stringify(req));
    const reply = await receive(socket, responseLimit) as {result?: CmdResult};
    if (!reply?.result) throw unavailable('The parent refused this nested command.');
    return reply.result;
  } catch { throw unavailable('Seatbelt broker unavailable or request refused.'); }
  finally { socket.destroy(); }
}
