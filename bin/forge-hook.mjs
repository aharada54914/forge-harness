#!/usr/bin/env node
import { fork } from 'node:child_process';
import { enableCompileCache, flushCompileCache } from 'node:module';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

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

function warning(code) {
  const stdout = host === 'antigravity' ? '{"decision":"allow"}\n' : '';
  return { stdout, stderr: `forge warning: ${code}\n`, code, exitCode: 0 };
}

function budget() {
  const raw = process.env.FORGE_HOOK_TIMEOUT_MS ?? '';
  const ms = /^[\t-\r ]*\+?[0-9]+$/.test(raw) ? Number(raw) : 0;
  return ms >= 1 && ms <= 600000 ? ms : 5000;
}

function supervise() {
  let child, timer, answered = false;
  function finish(verdict) {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    // Evaluation is complete before send. Never wait for child exit handlers or blocked syscalls.
    if (child) {
      try {
        child.unref();
        child.channel?.unref();
        child.kill('SIGKILL');
      } catch { verdict = warning('hook_fallback_error'); }
    }
    if (verdict.code) {
      import('../src/security/hook-warning.ts')
        .then(({recordHookWarning}) => recordHookWarning(host ?? verdict.detectedHost ?? 'claude-code', verdict.code))
        .catch(() => {}); // The evaluator installation itself may be missing.
    }
    process.exitCode = 0;
    process.stdout.write(verdict.stdout);
    process.stderr.write(verdict.stderr);
  }
  const fail = () => finish(warning('hook_fallback_error'));
  process.on('uncaughtException', fail);
  try {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) process.on(signal, fail);

    const deadline = budget();
    const timeout = () => finish(warning('hook_timeout'));
    if (performance.now() >= deadline) return timeout();

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      const name = process.platform === 'win32' ? key.toUpperCase() : key;
      if (name === 'NODE_CHANNEL_SERIALIZATION_MODE' || name === 'WATCH_REPORT_DEPENDENCIES') delete env[key];
    }
    child = fork(import.meta.filename, ['--evaluate', ...args], {
      env, execArgv: ['--disallow-code-generation-from-strings'], stdio: ['inherit', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    timer = setTimeout(timeout, Math.max(1, Math.ceil(deadline - performance.now())));
    child.on('message', msg => {
      if (typeof msg?.stdout !== 'string' || typeof msg.stderr !== 'string' || msg.exitCode !== 0) return;
      if (performance.now() >= deadline) timeout();
      else if ((msg.stdout === '' || msg.stdout === '{"decision":"allow"}\n') &&
        (msg.stderr === '' || /^forge warning: [a-zA-Z0-9_]+\n$/.test(msg.stderr))) finish(msg);
      else fail();
    });
    child.on('error', fail);
    child.once('close', () => performance.now() >= deadline ? timeout() : fail());
  } catch { fail(); }
}

if (!isMainThread) {
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), workerData);
} else if (evaluator) {
  // A killed supervisor cannot end this process, so end with it.
  process.once('disconnect', () => process.exit(2));
  try {
    // A blocked evaluator never sees the disconnect, so a second thread ends it after the supervisor's deadline.
    if (process.permission?.has('worker') !== false) {
      // Without NODE_OPTIONS or execArgv, so preloads made for the main thread cannot stop it.
      new Worker(new URL(import.meta.url), { env: {}, execArgv: [],
        workerData: Math.max(1, budget() + 250 - performance.now()) }).unref();
    }
    const verdict = await evaluate();
    // The supervisor kills this process once it has the answer, so the exit-time cache write never runs.
    flushCompileCache();
    process.send(verdict, () => process.exit(verdict.exitCode));
  } catch { process.exit(2); }
} else {
  supervise();
}
