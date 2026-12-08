import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** A binary that lives in the harness tree finds that tree from its own path. */
export function nativeHarnessDefine(harnessRoot: string, outBinPath: string): string | undefined {
  const harness = path.resolve(harnessRoot);
  if (path.resolve(outBinPath, '..', '..', '..') === harness) return undefined;
  return `-DFORGE_HARNESS_ROOT=${JSON.stringify(harness)}`;
}

export function writeNativeStamp(binPath: string): void {
  const digest = createHash('sha256').update(fs.readFileSync(binPath)).digest('hex');
  fs.writeFileSync(binPath + '.sha', digest + '\n');
}

export function nativeStampMatches(binPath: string): boolean {
  let stamp: string;
  try { stamp = fs.readFileSync(binPath + '.sha', 'utf8').trim(); } catch { return false; }
  return stamp === createHash('sha256').update(fs.readFileSync(binPath)).digest('hex');
}

export function buildNativeFastClient(harnessRoot: string, outBinPath: string): { built: boolean; binPath: string; reason?: string } {
  if (process.platform === 'win32') return { built: false, binPath: outBinPath, reason: 'native client is POSIX-only' };
  const src = path.join(harnessRoot, 'native', 'forge-fast.c');
  if (!fs.existsSync(src)) return { built: false, binPath: outBinPath, reason: `missing ${src}` };
  if (fs.existsSync(outBinPath) && fs.statSync(outBinPath).mtimeMs >= fs.statSync(src).mtimeMs) {
    writeNativeStamp(outBinPath);
    return { built: true, binPath: outBinPath };
  }
  const cc = fs.existsSync('/usr/bin/cc') ? '/usr/bin/cc' : 'cc';
  const args = ['-std=c11', '-O3', '-Wall', '-Wextra', '-Werror'];
  const define = nativeHarnessDefine(harnessRoot, outBinPath);
  if (define) args.push(define);
  fs.mkdirSync(path.dirname(outBinPath), { recursive: true });
  const tmp = `${outBinPath}.tmp-${process.pid}`;
  try {
    execFileSync(cc, [...args, src, '-o', tmp], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    fs.renameSync(tmp, outBinPath);
    writeNativeStamp(outBinPath);
    return { built: true, binPath: outBinPath };
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    const stderr = (e as { stderr?: Buffer }).stderr?.toString('utf8').trim();
    return { built: false, binPath: outBinPath, reason: stderr || (e as Error).message };
  }
}
