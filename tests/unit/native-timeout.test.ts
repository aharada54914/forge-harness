import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { socketDirectory } from '../../src/daemon/socket-directory.ts';

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function buildClient(t: import('node:test').TestContext, pipeBuf?: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'forge-native-timeout-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'forge-fast');
  const source = resolve(import.meta.dirname, '../../native/forge-fast.c');
  let translationUnit = source;
  if (pipeBuf !== undefined) {
    // Compile the real client against a wider atomic-write limit even on macOS.
    if (process.platform === 'darwin') writeFileSync(join(root, 'limits.h'), '#pragma once\n#include_next <limits.h>\n#undef PIPE_BUF\n#define PIPE_BUF ' + pipeBuf + '\n');
    translationUnit = join(root, 'client.c');
    writeFileSync(translationUnit, '#include ' + JSON.stringify(source) +
      '\n_Static_assert(PIPE_BUF == ' + pipeBuf + ', "test pipe limit");\n');
  }
  const build = spawnSync('cc', ['-std=c11', '-O3', '-Wall', '-Wextra', '-Werror', '-DFORGE_HARNESS_ROOT=' + JSON.stringify(root),
    '-I', root, translationUnit, '-o', binary], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  // Exclude the OS first-launch scan of each newly linked unsigned binary from the hook timer.
  assert.equal(spawnSync(binary, []).status, 2);
  return { root, binary };
}

test('the native hook enforces a total deadline and kills a hung hook process group', { skip: process.platform === 'win32' }, t => {
  const { root, binary } = buildClient(t);
  mkdirSync(join(root, 'bin'));
  const pidFile = join(root, 'sleep.pid');
  const hung = [
    "import { spawn } from 'node:child_process';",
    "import { closeSync, writeFileSync } from 'node:fs';",
    "const sleeper = spawn('/bin/sleep', ['10'], { stdio: 'ignore' });",
    'writeFileSync(' + JSON.stringify(pidFile) + ', JSON.stringify([process.pid, sleeper.pid]));',
  ];
  const scripts = {
    // Holds stdout open: the read loop must stop at the deadline.
    'open pipes': [...hung, 'setTimeout(() => {}, 10000);'],
    // Closes both pipes and keeps running: the non-blocking reaper must stop at the deadline.
    'closed pipes': [...hung, 'closeSync(1); closeSync(2);', 'setTimeout(() => {}, 10000);'],
  };
  const budget = 350;
  const env = { ...process.env, FORGE_HOOK_TIMEOUT_MS: String(budget) };
  for (const [label, body] of Object.entries(scripts)) {
    writeFileSync(join(root, 'bin/forge-hook.mjs'), body.join('\n'));
    for (const host of ['claude-code', 'antigravity', 'codex']) {
      rmSync(pidFile, { force: true });
      const started = performance.now();
      const result = spawnSync(binary, ['hook', '--host', host], { cwd: root, input: '{}', encoding: 'utf8', env, timeout: 8000 });
      const elapsed = performance.now() - started;
      assert.equal(result.signal, null, label);
      assert.ok(elapsed < budget + 50, `${label}/${host} took ${Math.round(elapsed)} ms`);
      if (host === 'antigravity') {
        assert.equal(result.status, 0, label);
        assert.equal(result.stdout, '{"decision":"deny","reason":"hook_fallback_timeout"}\n');
      } else {
        assert.equal(result.status, 2, label);
        const body = JSON.parse(result.stdout);
        assert.equal(body.hookSpecificOutput?.permissionDecision ?? body.permissionDecision, 'deny');
        assert.match(result.stdout, /hook_fallback_timeout/);
        assert.match(result.stderr, /^HOOK_FAIL_CLOSED: hook_fallback_timeout/);
      }
      const [hook, sleeper] = JSON.parse(readFileSync(pidFile, 'utf8'));
      assert.equal(alive(hook), false, `${label}/${host} did not reap the direct hook child`);
      const until = Date.now() + 2000;
      while (alive(sleeper) && Date.now() < until) spawnSync('/bin/sleep', ['0.05']);
      assert.equal(alive(sleeper), false, `${label}/${host} left the hook's child process running`);
    }
  }
  // A prompt hook is unaffected by the deadline.
  writeFileSync(join(root, 'bin/forge-hook.mjs'), "process.stdout.write('{\"decision\":\"allow\"}\\n');");
  const quick = spawnSync(binary, ['hook', '--host', 'antigravity'], { cwd: root, input: '{}', encoding: 'utf8', env });
  assert.equal(quick.status, 0);
  assert.equal(quick.stdout, '{"decision":"allow"}\n');
});

test('a connected daemon that stalls returns a host-specific timeout within the hook budget', { skip: process.platform === 'win32' }, async t => {
  const { root, binary } = buildClient(t);
  const dir = socketDirectory();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const path = join(dir, 'k-' + randomBytes(6).toString('hex') + '.sock');
  const server = createServer({ allowHalfOpen: true });
  t.after(() => server.close());
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
  mkdirSync(join(root, '.forge/run'), { recursive: true });
  writeFileSync(join(root, '.forge/run/socket.path'), path, { mode: 0o600 });
  for (const host of ['antigravity', 'codex']) {
    const started = performance.now();
    const connected = once(server, 'connection', { signal: AbortSignal.timeout(3000) });
    const child = spawn(binary, ['hook', '--host', host], { cwd: root,
      env: { ...process.env, FORGE_HOOK_TIMEOUT_MS: '150' }, timeout: 3000 });
    const exited = once(child, 'close');
    const chunks: Buffer[] = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stdin.end('{}');
    const [socket] = await connected;
    try {
      const [code, signal] = await exited;
      const elapsed = performance.now() - started;
      assert.equal(signal, null);
      assert.equal(code, host === 'antigravity' ? 0 : 2);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), host === 'antigravity'
        ? { decision: 'deny', reason: 'hook_timeout' } : { permissionDecision: 'deny', reason: 'hook_timeout' });
      // A busy machine can delay the client, while one that ignored its deadline would run until the 3 s limit.
      assert.ok(elapsed >= 100 && elapsed < 550, `${host} took ${elapsed} ms`);
    } finally {
      socket.destroy();
    }
  }
});

test('a client that wakes up after its deadline still denies', { skip: process.platform === 'win32' }, async t => {
  const { root, binary } = buildClient(t);
  const dir = socketDirectory();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const path = join(dir, 'k-' + randomBytes(6).toString('hex') + '.sock');
  const server = createServer({ allowHalfOpen: true });
  t.after(() => server.close());
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
  mkdirSync(join(root, '.forge/run'), { recursive: true });
  writeFileSync(join(root, '.forge/run/socket.path'), path, { mode: 0o600 });
  for (const host of ['antigravity', 'codex']) {
    const connected = once(server, 'connection', { signal: AbortSignal.timeout(3000) });
    const child = spawn(binary, ['hook', '--host', host], { cwd: root,
      env: { ...process.env, FORGE_HOOK_TIMEOUT_MS: '600' }, timeout: 3000 });
    const exited = once(child, 'close');
    let stdout = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stdin.end('{}');
    const [socket] = await connected;
    try {
      child.kill('SIGSTOP');
      await new Promise(resolve => setTimeout(resolve, 700));
      child.kill('SIGCONT');
      assert.deepEqual(await exited, [host === 'antigravity' ? 0 : 2, null]);
      if (host === 'antigravity') assert.equal(stdout, '{"decision":"deny","reason":"hook_timeout"}\n');
    } finally {
      socket.destroy();
    }
  }
});

test('Antigravity daemon replies must contain one bounded verdict before stdout delivery', {skip:process.platform === 'win32'}, async t => {
  const {root,binary} = buildClient(t, 4096);
  const dir = socketDirectory();
  mkdirSync(dir,{mode:0o700,recursive:true});
  const path = join(dir,'k-' + randomBytes(6).toString('hex') + '.sock');
  let reply = '';
  const server = createServer({allowHalfOpen:true}, socket => {
    socket.resume();
    socket.on('end', () => socket.end('0\n' + Buffer.byteLength(reply) + '\n0\n' + reply));
  });
  server.listen(path);
  await once(server,'listening');
  t.after(() => server.close());
  chmodSync(path,0o600);
  mkdirSync(join(root,'.forge/run'),{recursive:true});
  writeFileSync(join(root,'.forge/run/socket.path'),path,{mode:0o600});
  const allow = '{"decision":"allow"}';
  const frame = (bytes: number) => {
    const empty = JSON.stringify({decision:'deny', reason:''}) + '\n';
    return JSON.stringify({decision:'deny', reason:'x'.repeat(bytes - Buffer.byteLength(empty))}) + '\n';
  };
  const exact = frame(512);
  const oversized = frame(513);
  assert.equal(Buffer.byteLength(exact), 512);
  assert.equal(Buffer.byteLength(oversized), 513);
  const fallback = '{"decision":"deny","reason":"hook_fallback_error"}\n';
  for (const [input, expected] of [[allow, allow], [exact, exact], [oversized, fallback], ['{}', fallback],
    [allow + '{}', fallback], [frame(65536), fallback]]) {
    reply = input;
    const child = spawn(binary,['hook','--host','antigravity'],{cwd:root,timeout:3000});
    const exit = once(child,'close');
    const output: Buffer[] = [];
    child.stdout.on('data',chunk => output.push(chunk));
    child.stdin.end('{}');
    assert.equal((await exit)[0],0);
    assert.deepEqual(Buffer.concat(output), Buffer.from(expected));
  }
});

test('a full stdout pipe cannot extend the hook deadline', {skip: process.platform === 'win32'}, t => {
  const { root, binary } = buildClient(t);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/forge-hook.mjs'), 'console.log(JSON.stringify({decision:"allow"}))');
  // The read end stays open and idle. Pass the child a blocking, already-full write end.
  const script = `
import os, subprocess, sys, time
r, w = os.pipe()
os.set_blocking(w, False)
for size in [4096, 1]:
    try:
        while True: os.write(w, b'x' * size)
    except BlockingIOError: pass
os.set_blocking(w, True)
start = time.monotonic()
p = subprocess.run([sys.argv[1], 'hook', '--host', sys.argv[2]], stdout=w, input=b'{}')
assert p.returncode == 2, p.returncode
assert time.monotonic() - start < 0.22
`;
  for (const host of ['antigravity','codex']) {
    const result = spawnSync('python3',['-c',script,binary,host], {cwd:root, encoding:'utf8', timeout:3000,
      env:{...process.env, FORGE_HOOK_TIMEOUT_MS:'150'}});
    assert.equal(result.status,0,result.stderr);
  }
});
