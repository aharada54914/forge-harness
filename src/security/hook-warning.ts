import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { HOST_IDS, type HostId } from '../contracts.ts';

export function recordHookWarning(host: HostId, code: string): void {
  // The host may run outside a project. Never persist tool input, paths or diagnostic text.
  if (!HOST_IDS.includes(host) || !/^[a-zA-Z0-9_]{1,80}$/.test(code)) return;
  try {
    const home = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
    if (!home || !isAbsolute(home)) return;
    const dir = join(home, '.forge');
    mkdirSync(dir, {recursive:true, mode:0o700});
    if (!lstatSync(dir).isDirectory()) return;
    const log = join(dir, 'hook-warnings.jsonl');
    const file = lstatSync(log, {throwIfNoEntry:false});
    if (file && !file.isFile()) return;
    const fd = openSync(log, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
      constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (stat.isFile() && stat.nlink === 1) writeSync(fd, JSON.stringify({time:new Date().toISOString(), host, code}) + '\n');
    } finally { closeSync(fd); }
  } catch { /* stderr still carries the warning when the profile is read-only. */ }
}
