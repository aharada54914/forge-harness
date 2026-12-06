import { lstatSync, realpathSync } from 'node:fs';
import { ForgeError } from '../contracts.ts';

export function privateSocketDirectory(dir: string): boolean {
  if (!dir.startsWith('/') || dir.includes('\0') || Buffer.byteLength(dir + '/k-000000000000.sock') >= 104) return false;
  try {
    const st = lstatSync(dir);
    return realpathSync.native(dir) === dir && st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o777) === 0o700;
  } catch { return false; }
}

export function socketDirectory(): string {
  const dir = process.env.FORGE_SOCKET_DIR;
  if (dir === undefined) return '/tmp/forge-uid' + process.getuid!();
  if (!privateSocketDirectory(dir)) throw new ForgeError('DAEMON_SOCKET_UNTRUSTED', 2, 'Invalid FORGE_SOCKET_DIR');
  return dir;
}
