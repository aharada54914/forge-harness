#!/usr/bin/env node
import { fork } from 'node:child_process';
import { enableCompileCache } from 'node:module';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const evaluator = process.send && process.argv[2] === '--evaluate';
const args = process.argv.slice(evaluator ? 3 : 2);
const hostIndex = args.indexOf('--host');
const hostName = hostIndex < 0 ? undefined : args[hostIndex + 1];
const host = hostName === 'agy' ? 'antigravity' : hostName === 'claude' ? 'claude-code' : hostName;

async function evaluate() {
  if (process.platform !== 'win32' || import.meta.dirname.length < 200) enableCompileCache({
    directory: resolve(import.meta.dirname, '..', '.forge', 'cache', `compile-cache-${process.platform}-${process.arch}-${process.version}`),
    portable: true,
    readOnly: process.argv.includes('--check'),
  });
  const { evaluatePreToolHook } = await import('../src/security/hook-guard.ts');
  const { HOST_IDS } = await import('../src/contracts.ts');
  const { values } = parseArgs({ args, options: { host: { type: 'string' }, cwd: { type: 'string' } } });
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
  return evaluatePreToolHook(Buffer.concat(chunks).toString('utf8'), { cwd, forceHost: host });
}

function deny(reason) {
  const verdict = host === 'antigravity' ? { decision: 'deny', reason }
    : host === 'codex' ? { permissionDecision: 'deny', reason }
    : host === 'copilot' ? { permissionDecision: 'deny', permissionDecisionReason: reason }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  return { stdout: JSON.stringify(verdict) + '\n', stderr: reason === 'hook_timeout' ? 'HOOK_FAIL_CLOSED: hook_timeout\n' : '',
    exitCode: host === 'antigravity' ? 0 : 2 };
}

async function supervise() {
  const raw = process.env.FORGE_HOOK_TIMEOUT_MS ?? '';
  const ms = /^[\t-\r ]*\+?[0-9]+$/.test(raw) ? Number(raw) : 0;
  const deadline = ms >= 1 && ms <= 600000 ? ms : 5000;
  if (performance.now() >= deadline) return deny('hook_timeout');

  let timer;
  try {
    // A worker blocked in a synchronous syscall can prevent process exit. Only the supervisor writes to the host.
    const verdict = await new Promise(settle => {
      const child = fork(import.meta.filename, ['--evaluate', ...args], {
        execArgv: [], stdio: ['inherit', 'ignore', 'ignore', 'ipc'], windowsHide: true,
      });
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        child.unref();
        child.channel?.unref();
        settle(deny('hook_timeout'));
      }, Math.max(1, Math.ceil(deadline - performance.now())));
      child.once('message', settle);
      child.once('error', () => settle());
      child.once('close', () => settle());
    });
    // IPC and the timer may become ready on the same event-loop turn.
    if (performance.now() >= deadline) return deny('hook_timeout');
    return verdict ?? deny('hook_fallback_error');
  } catch { return deny('hook_fallback_error'); }
  finally { clearTimeout(timer); }
}

if (evaluator) {
  try {
    const verdict = await evaluate();
    process.send(verdict, () => process.exit(verdict.exitCode));
  } catch { process.exit(2); }
} else {
  const verdict = await supervise();
  process.stdout.write(verdict.stdout);
  process.stderr.write(verdict.stderr);
  process.exitCode = verdict.exitCode;
}
