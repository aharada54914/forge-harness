import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DaemonResponse } from './kernel-daemon.ts';

type Stamp = { mtimeMs: number; ctimeMs: number; size: number; ino: number };
type WatchList = Map<string, Stamp | undefined>;
type Entry = { inputs: WatchList; result: DaemonResponse };

function unchanged(inputs: WatchList): boolean {
  for (const [path, saved] of inputs) {
    const now = lstatSync(path, {throwIfNoEntry: false});
    if (now?.mtimeMs !== saved?.mtimeMs || now?.size !== saved?.size ||
        now?.ino !== saved?.ino || now?.ctimeMs !== saved?.ctimeMs) return false;
  }
  return true;
}

/** Collect actual dependencies on a miss. Directory stamps detect additions and replacements. */
export class DaemonCheckCache {
  private entries = new Map<string, Entry>();

  async get(root: string, op: string, check: (watch: (path: string) => void) => DaemonResponse | Promise<DaemonResponse>) {
    const key = root + '\0' + op;
    const prior = this.entries.get(key);
    if (prior && unchanged(prior.inputs)) return prior.result;
    this.entries.delete(key);
    const inputs: WatchList = new Map();
    const roots = new Set([resolve(root), resolve(import.meta.dirname, '../..')]);
    let cacheable = true;
    const watch = (file: string) => {
      let path = resolve(file);
      while (!inputs.has(path)) {
        const stamp = lstatSync(path, {throwIfNoEntry: false});
        // Following a symbolic link would also require observing its external target.
        if (stamp?.isSymbolicLink()) cacheable = false;
        inputs.set(path, stamp);
        if (roots.has(path) || dirname(path) === path) break;
        path = dirname(path);
      }
    };
    const result = await check(watch);
    if (cacheable && result.exitCode === 0 && unchanged(inputs)) this.entries.set(key, {inputs, result});
    return result;
  }
}
