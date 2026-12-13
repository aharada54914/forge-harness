#!/usr/bin/env node
import { enableCompileCache } from 'node:module';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const args = process.argv.slice(2);
const hostIndex = args.indexOf('--host');
const hostName = hostIndex < 0 ? undefined : args[hostIndex + 1];
const host = hostName === 'agy' ? 'antigravity' : hostName === 'claude' ? 'claude-code' : hostName;

try {
  if (process.platform !== 'win32' || import.meta.dirname.length < 200) enableCompileCache({
    directory: resolve(import.meta.dirname, '..', '.forge', 'cache', `compile-cache-${process.platform}-${process.arch}-${process.version}`),
    portable: true,
    readOnly: process.argv.includes('--check'),
  });
  const { evaluatePreToolHook } = await import('../src/security/hook-guard.ts');
  const { HOST_IDS } = await import('../src/contracts.ts');
  const { values } = parseArgs({ options: { host: { type: 'string' }, cwd: { type: 'string' } } });
  if (host !== undefined && !HOST_IDS.includes(host)) throw new Error('Unknown hook host');
  const cwd = realpathSync.native(values.cwd ?? process.cwd());
  if (!statSync(cwd).isDirectory()) throw new Error('Invalid project directory');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error('Invalid input size');
    chunks.push(chunk);
  }
  const verdict = evaluatePreToolHook(Buffer.concat(chunks).toString('utf8'), { cwd, forceHost: host });
  process.stdout.write(verdict.stdout);
  process.stderr.write(verdict.stderr);
  process.exitCode = verdict.exitCode;
} catch {
  const reason = 'hook_fallback_error';
  const verdict = host === 'antigravity' ? { decision: 'deny', reason }
    : host === 'codex' ? { permissionDecision: 'deny', reason }
    : host === 'copilot' ? { permissionDecision: 'deny', permissionDecisionReason: reason }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  process.stdout.write(JSON.stringify(verdict) + '\n');
  process.exitCode = host === 'antigravity' ? 0 : 2;
}
