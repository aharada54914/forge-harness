#!/usr/bin/env node
import { enableCompileCache } from 'node:module';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

enableCompileCache({
  directory: resolve(import.meta.dirname, '..', '.forge', 'cache', `compile-cache-${process.platform}-${process.arch}-${process.version}`),
  portable: true,
  readOnly: process.argv.includes('--check'),
});
const { evaluatePreToolHook } = await import('../src/security/hook-guard.ts');
const { HOST_IDS } = await import('../src/contracts.ts');
let cwd = process.cwd();
let forceHost;
let raw = '';
try {
  const { values } = parseArgs({ options: { host: { type: 'string' }, cwd: { type: 'string' } } });
  const host = values.host === 'claude' ? 'claude-code' : values.host === 'agy' ? 'antigravity' : values.host;
  if (host !== undefined && !HOST_IDS.includes(host)) throw new Error('Unknown hook host');
  forceHost = host;
  cwd = realpathSync.native(values.cwd ?? cwd);
  if (!statSync(cwd).isDirectory()) throw new Error('Invalid project directory');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) break;
    chunks.push(chunk);
  }
  if (bytes <= 4 * 1024 * 1024) raw = Buffer.concat(chunks).toString('utf8');
} catch {
  // Invalid arguments or truncated input take the guard's host-specific deny path.
}
const verdict = evaluatePreToolHook(raw, { cwd, forceHost });
process.stdout.write(verdict.stdout);
process.stderr.write(verdict.stderr);
process.exitCode = verdict.exitCode;
