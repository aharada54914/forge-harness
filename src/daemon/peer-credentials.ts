import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { ForgeError } from '../contracts.ts';

const harness = resolve(import.meta.dirname, '../..');
const install = join(harness, '.forge/bin');
const addon = 'forge-peercred.node';
const checker = 'forge-peercred-check';
const outputs = [addon, checker];
const load = createRequire(import.meta.url);
const buildFlags = ['-std=c11', '-O3', '-Wall', '-Wextra', '-Werror'];
const refused = () => new ForgeError('DAEMON_SOCKET_UNTRUSTED', 2, 'Unable to authenticate the connected UNIX socket.');

function privateDirectory(dir: string) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o700 ||
      realpathSync.native(dir) !== dir) throw refused();
}

// This namespace is outside every sandbox write grant. A broker passes only the leaf
// token, never an executable path supplied by the project or a nested request.
const namespace = () => join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', 'forge-credentials-' + process.getuid!());
function runtimeDirectory(): string {
  const token = process.env.FORGE_PEER_RUNTIME;
  if (token === undefined) return install;
  if (!/^runtime-[a-zA-Z0-9]{6}$/.test(token)) throw refused();
  const dir = join(namespace(), token);
  privateDirectory(dir);
  return dir;
}

function nativeFile(dir: string, name: string) {
  const file = join(dir, name);
  const st = lstatSync(file);
  if (!st.isFile() || st.uid !== 0 && st.uid !== process.getuid!() ||
      (st.mode & 0o022) || realpathSync.native(file) !== file) throw refused();
  return file;
}

export function ensurePeerCredentialBinaries() {
  if (process.platform === 'win32') return;
  const dir = runtimeDirectory();
  if (dir !== install) {
    for (const name of outputs) nativeFile(dir,name);
    return;
  }
  mkdirSync(install, {recursive:true});
  if (realpathSync.native(install) !== install) throw refused();
  const header = join(harness, 'native/forge-peercred.h');
  for (const name of outputs) {
    const shared = name === addon;
    const source = join(harness, 'native', shared ? 'forge-peercred.c' : 'forge-peercred-check.c');
    const out = join(install, name);
    const st = lstatSync(out, {throwIfNoEntry:false});
    if (st) nativeFile(install,name);
    if (st && st.mtimeMs >= Math.max(statSync(header).mtimeMs, statSync(source).mtimeMs)) continue;
    const flags = shared ? ['-fPIC', '-shared', ...(process.platform === 'darwin' ? ['-Wl,-undefined,dynamic_lookup'] : [])] : [];
    const tmp = out + '.' + randomUUID();
    try {
      execFileSync('/usr/bin/cc', [...buildFlags, ...flags, source, '-o', tmp], {timeout:30000, stdio:'pipe'});
      chmodSync(tmp, 0o755);
      renameSync(tmp, out);
    } finally { rmSync(tmp, {force:true}); }
  }
}

export interface PeerRuntime { dir: string; token: string; close: () => void }

/** Give kernel-sandboxed processes read-only native code without exposing .forge/bin. */
export function stagePeerRuntime(): PeerRuntime | undefined {
  if (process.platform === 'win32') return;
  const source = runtimeDirectory();
  if (source !== install) return {dir:source, token:basename(source), close() {}};
  // --permission cannot run /usr/bin/cc, so it uses existing binaries.
  if (!process.permission || outputs.some(name => !existsSync(join(source,name)))) ensurePeerCredentialBinaries();
  const parent = namespace();
  if (!existsSync(parent)) mkdirSync(parent, {recursive:true, mode:0o700});
  privateDirectory(parent);
  const dir = mkdtempSync(join(parent, 'runtime-'));
  try {
    for (const name of outputs) {
      copyFileSync(nativeFile(source,name),join(dir,name));
    }
    return {dir, token:basename(dir), close:() => rmSync(dir, {recursive:true,force:true})};
  } catch (error) { rmSync(dir, {recursive:true,force:true}); throw error; }
}

export function nativeSeatbeltStatus(): number {
  const dir = runtimeDirectory();
  if (!process.permission) {
    if (dir === install) ensurePeerCredentialBinaries();
    return load(nativeFile(dir, addon)).seatbeltActive();
  }
  const probe = spawnSync(nativeFile(dir, checker), ['--seatbelt'], {stdio:'ignore', timeout:2000});
  return probe.status === 0 ? 1 : probe.status === 1 ? 0 : -1;
}

let peerUid: ((fd: number) => number) | undefined;

/** Authenticate this connection before consuming or sending its first frame. */
export function assertSocketPeerUid(socket: Socket): void {
  if (process.platform === 'win32') return; // The named-pipe broker enforces the Windows ACL.
  try {
    const fd = (socket as Socket & {_handle?: {fd?: number}})._handle?.fd;
    if (typeof fd !== 'number' || !Number.isSafeInteger(fd) || fd < 0) throw refused();
    if (process.permission) {
      const result = spawnSync(nativeFile(runtimeDirectory(),checker), [], {
        stdio:['ignore','ignore','ignore',fd], timeout:2000, killSignal:'SIGKILL',
      });
      if (!result.error && result.status === 0) return;
    } else {
      peerUid ??= (load(nativeFile(runtimeDirectory(),addon)) as {peerUid:(fd:number) => number}).peerUid;
      if (peerUid(fd) === process.getuid!()) return;
    }
  } catch { /* Includes a missing binary or unusable descriptor. */ }
  socket.destroy();
  throw refused();
}
