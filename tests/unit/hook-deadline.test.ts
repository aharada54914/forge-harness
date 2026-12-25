import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    // The evaluator must start inside the budget, and on a slow Windows machine two Node processes can need more than 450 ms.
    await stalled(script, cwd, host, '1500');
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

function runFixture(t: TestContext, body: string, env = {}, flags: string[] = [], host = 'codex') {
  const { cwd, script } = fixture(t, body);
  return spawnSync(process.execPath, [...flags, script, '--host', host], {
    cwd, input: '{}', encoding: 'utf8', timeout: 2500, killSignal: 'SIGKILL', env: { ...process.env, ...env },
  });
}

for (const [key, value] of [['NODE_CHANNEL_SERIALIZATION_MODE', 'advanced'], ['WATCH_REPORT_DEPENDENCIES', '1']]) {
  test('the evaluator strips ' + key, t => {
    const result = runFixture(t, `if (process.env.${key}) throw Error('leaked');`,
      { [process.platform === 'win32' ? key.toLowerCase() : key]: value });
    assert.deepEqual([result.status, result.stdout], [0, '{"decision":"allow"}\n']);
  });
}

test('unrelated IPC messages cannot replace a valid answer', t => {
  const preload = "if(process.send)for(const m of [{unrelated:true},null,{stdout:0,stderr:'',exitCode:0},{stdout:'',stderr:null,exitCode:2},{stdout:'',stderr:'',exitCode:1}])process.send(m)";
  const result = runFixture(t, '', { NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(preload) });
  assert.deepEqual([result.status, result.stdout], [0, '{"decision":"allow"}\n']);
});

test('an invalid IPC reply alone still denies on exit', t => {
  const result = runFixture(t, "return {stdout:'',stderr:'',exitCode:1};");
  assert.deepEqual([result.status, result.stdout], [2, '{"permissionDecision":"deny","reason":"hook_fallback_error"}\n']);
});

test('a supervisor exception produces one host-specific denial', t => {
  const result = runFixture(t, '', {}, ['--import', 'data:text/javascript,setImmediate(()=>{throw Error()})'], 'agy');
  assert.deepEqual([result.status, result.stdout], [0, '{"decision":"deny","reason":"hook_fallback_error"}\n']);
});

test('a late supervisor exception cannot append a second answer', t => {
  const result = runFixture(t, '', {}, ['--import', 'data:text/javascript,process.once("beforeExit",()=>{throw Error()})']);
  assert.deepEqual([result.status, result.stdout], [0, '{"decision":"allow"}\n']);
});

test('the hook evaluator disallows code generation from strings', t => {
  const result = runFixture(t, "try { Function('return 1')(); } catch (e) { if (e instanceof EvalError) return {stdout:'blocked',stderr:'',exitCode:0}; }");
  assert.equal(result.stdout, 'blocked');
});

test('an evaluator stuck on exit cannot hold a valid answer', t => {
  const result = runFixture(t, "process.on('exit', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000));");
  assert.deepEqual([result.status, result.stdout], [0, '{"decision":"allow"}\n']);
});

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(signal + ' ends the evaluator too', {skip: process.platform === 'win32'}, async t => {
    const { cwd, script } = fixture(t, `
      writeFileSync('pid', String(process.pid));
      process.kill(process.ppid, '${signal}');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);`);
    const result = spawnSync(process.execPath, [script, '--host', 'codex'], { cwd, input: '{}', encoding: 'utf8', timeout: 3000 });
    const pid = Number(readFileSync(join(cwd, 'pid')));
    for (let i = 0; i < 30; i++) {
      try { process.kill(pid, 0); } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
        assert.deepEqual([result.signal, result.status, result.stdout], [null, 2, '{"permissionDecision":"deny","reason":"hook_fallback_error"}\n']);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    process.kill(pid, 'SIGKILL');
    assert.fail('evaluator survived ' + signal);
  });
}

for (const [state, body, budget] of [
  ['idle', 'return new Promise(resolve => setTimeout(resolve, 5000));', '5000'],
  ['looping', 'while (true) {}', '1500'],
  ['stuck in a system call', "openSync('fifo', 'r');", '1500'],
] as const) {
  test(`an evaluator that is ${state} ends when its supervisor is killed`, { skip: process.platform === 'win32' && body.includes('fifo') }, async t => {
    const { cwd, script } = fixture(t, `
      writeFileSync('pid', String(process.pid));
      process.kill(process.ppid, 'SIGKILL');
      ${body}`);
    if (body.includes('fifo')) assert.equal(spawnSync('mkfifo', ['fifo'], { cwd }).status, 0);
    const result = spawnSync(process.execPath, [script, '--host', 'codex'], { cwd, input: '{}', encoding: 'utf8', timeout: 3000,
      env: { ...process.env, FORGE_HOOK_TIMEOUT_MS: budget } });
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, '', 'the supervisor answered before it was killed');
    assert.deepEqual([result.signal, result.status], process.platform === 'win32' ? [null, 1] : ['SIGKILL', null]);
    const pid = Number(readFileSync(join(cwd, 'pid')));
    for (let i = 0; i < 150; i++) {
      try { process.kill(pid, 0); } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    process.kill(pid, 'SIGKILL');
    assert.fail('evaluator survived its supervisor');
  });
}

// Windows ends a child with its parent, so only an evaluator whose parent lives shows that the watchdog works there.
test('a looping evaluator ends itself after the deadline', async t => {
  const { cwd, script } = fixture(t, 'while (true) {}');
  const start = performance.now();
  const child = fork(script, ['--evaluate', '--host', 'codex'], { cwd, execArgv: [], timeout: 5000, killSignal: 'SIGKILL',
    env: { ...process.env, FORGE_HOOK_TIMEOUT_MS: '1500' }, stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
  child.stdin!.end('{}');
  await once(child, 'exit');
  assert.ok(existsSync(join(cwd, 'entered')), 'the evaluator never started');
  assert.equal(child.killed, false, 'the evaluator outlived its deadline');
  assert.ok(performance.now() - start >= 1500, 'the evaluator ended before its deadline');
});

test('a preload that a thread cannot run keeps the verdict', t => {
  const result = runFixture(t, `return new Promise(resolve => setTimeout(resolve, 250, { stdout: '{"decision":"allow"}\\n', stderr: '', exitCode: 0 }));`,
    { NODE_OPTIONS: '--import=data:text/javascript,process.chdir(process.cwd())' });
  assert.deepEqual([result.status, result.stdout], [0, '{"decision":"allow"}\n']);
});

test('a stalled supervisor still reports the timeout', t => {
  const stall = 'data:text/javascript,setTimeout(()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000),200)';
  const result = runFixture(t, 'while (true) {}', { FORGE_HOOK_TIMEOUT_MS: '450' }, ['--import', stall]);
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, timeout('codex'), 'HOOK_FAIL_CLOSED: hook_timeout\n']);
});

test('invalid IPC cannot suppress the deadline', async t => {
  const {cwd, script} = fixture(t, "process.send({unrelated:true}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);");
  await stalled(script, cwd, 'copilot');
});

test('an ended evaluator leaves its compile cache for the next hook', t => {
  const { cwd, script } = fixture(t, "process.on('exit', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000));");
  const env = { ...process.env };
  delete env.NODE_DISABLE_COMPILE_CACHE;
  const result = spawnSync(process.execPath, [script, '--host', 'codex'], { cwd, input: '{}', encoding: 'utf8', timeout: 2500, env });
  assert.equal(result.status, 0);
  const cache = join(cwd, '.forge', 'cache');
  assert.ok(existsSync(cache) && readdirSync(cache, { recursive: true, withFileTypes: true }).some(entry => entry.isFile()));
});
