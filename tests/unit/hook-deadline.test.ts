import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IDS } from '../../src/contracts.ts';
import { evaluatePreToolHook } from '../../src/security/hook-guard.ts';

const hook = resolve(import.meta.dirname, '../../bin/forge-hook.mjs');
const hosts = [...HOST_IDS, undefined];
const args = (host?: string) => host ? ['--host', host] : [];

function fixture(t: TestContext, body: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'forge deadline '));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const script = join(cwd, 'bin/forge-hook.mjs');
  mkdirSync(join(cwd, 'bin'));
  mkdirSync(join(cwd, 'src/security'), { recursive: true });
  copyFileSync(hook, script);
  writeFileSync(join(cwd, 'src/contracts.ts'), 'export const HOST_IDS = ' + JSON.stringify(HOST_IDS));
  writeFileSync(join(cwd, 'src/security/hook-guard.ts'), `
    import { openSync, writeFileSync } from 'node:fs';
    export function evaluatePreToolHook() {
      writeFileSync('entered', 'yes');
      ${body}
      return { stdout: '{"decision":"allow"}\\n', stderr: '', exitCode: 0 };
    }`);
  return { cwd, script };
}

function timeout(host?: string) {
  const reason = 'hook_timeout';
  const deny = host === 'antigravity' ? { decision: 'deny', reason }
    : host === 'codex' ? { permissionDecision: 'deny', reason }
    : host === 'copilot' ? { permissionDecision: 'deny', permissionDecisionReason: reason }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  return JSON.stringify(deny) + '\n';
}

async function stalled(script: string, cwd: string, host?: string, budget = '450', input = true) {
  const start = performance.now();
  const child = spawn(process.execPath, [script, ...args(host)], { cwd, timeout: 2500, killSignal: 'SIGKILL',
    env: { ...process.env, FORGE_HOOK_TIMEOUT_MS: budget } });
  const exit = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => stdout += chunk);
  child.stderr.on('data', chunk => stderr += chunk);
  if (input) child.stdin.end('{}');
  else child.stdin.write('{');
  const [status, signal] = await exit;
  const elapsed = performance.now() - start;
  assert.equal(signal, null, 'external watchdog killed the hook');
  assert.equal(stdout, timeout(host));
  assert.match(stdout, /^[ -~]+\n$/);
  assert.ok(Buffer.byteLength(stdout) <= 512);
  assert.equal(stderr, 'HOOK_FAIL_CLOSED: hook_timeout\n');
  assert.equal(status, host === 'antigravity' ? 0 : 2);
  assert.ok(elapsed >= Number(budget) - 60 && elapsed < Number(budget) + 400, `elapsed ${elapsed} ms`);
}

test('an open stdin cannot outlive the hook budget (strtoll accepts leading whitespace, sign and zeros)', async () => {
  await stalled(hook, process.cwd(), 'codex', ' \t+00350', false);
});

test('a blocked evaluator cannot publish a partial verdict or prevent a host-specific timeout', async t => {
  const { cwd, script } = fixture(t, `process.stdout.write('{"decision":"allow"}\\n'); while (true) {}`);
  for (const host of hosts) {
    rmSync(join(cwd, 'entered'), { force: true });
    await stalled(script, cwd, host);
    assert.equal(readFileSync(join(cwd, 'entered'), 'utf8'), 'yes');
  }
});

test('a synchronous FIFO open cannot keep the hook alive', { skip: process.platform === 'win32' }, async t => {
  const { cwd, script } = fixture(t, "openSync('fifo', 'r');");
  assert.equal(spawnSync('mkfifo', ['fifo'], { cwd }).status, 0);
  await stalled(script, cwd, 'antigravity');
  assert.equal(readFileSync(join(cwd, 'entered'), 'utf8'), 'yes');
});

test('the budget includes Node startup, even before the entry module runs', () => {
  const preload = 'data:text/javascript,Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250)';
  const result = spawnSync(process.execPath, ['--import', preload, hook, '--host', 'agy'], {
    input: '{"tool_name":"Read"}', encoding: 'utf8', timeout: 3000, env: { ...process.env, FORGE_HOOK_TIMEOUT_MS: '180' } });
  assert.equal(result.stdout, timeout('antigravity'));
  assert.equal(result.status, 0);
});

test('invalid timeout values fall back to the default and evaluation errors still deny', t => {
  const { cwd, script } = fixture(t, "throw new Error('evaluation failed');");
  for (const value of ['0', '-1', '1 ', '1.0', '0x1', '1e0', '']) {
    const result = spawnSync(process.execPath, [script, '--host', 'codex'], { cwd, input: '{}', encoding: 'utf8',
      timeout: 3000, env: { ...process.env, FORGE_HOOK_TIMEOUT_MS: value } });
    assert.equal(result.stdout, '{"permissionDecision":"deny","reason":"hook_fallback_error"}\n', value);
    assert.equal(result.stderr, '');
    assert.equal(result.status, 2);
  }
});

test('timely decisions preserve both streams and exit codes with explicit and detected hosts', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'forge project '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const host of hosts) for (const command of ['aws cloudformation execute-change-set', 'git push --force origin main']) {
    const input = JSON.stringify({ toolCall: { name: 'Bash', args: { command } } });
    const env = { ...process.env, CI: 'true', GITHUB_ACTIONS: 'true', FORGE_HOOK_TIMEOUT_MS: '5000' };
    const expected = evaluatePreToolHook(input, { cwd, forceHost: host, env });
    const result = spawnSync(process.execPath, [hook, ...args(host), '--cwd', cwd], { input, env, timeout: 7000 });
    assert.deepEqual(result.stdout, Buffer.from(expected.stdout));
    assert.deepEqual(result.stderr, Buffer.from(expected.stderr));
    assert.equal(result.status, expected.exitCode);
  }
});
