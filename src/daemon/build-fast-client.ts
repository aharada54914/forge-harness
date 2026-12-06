import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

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
