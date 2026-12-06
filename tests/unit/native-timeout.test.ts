import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('the native hook enforces a total deadline and kills a hung hook process group', { skip: process.platform === 'win32' }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'forge-native-timeout-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'forge-fast');
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-DFORGE_HARNESS_ROOT=' + JSON.stringify(root),
    resolve(import.meta.dirname, '../../native/forge-fast.c'), '-o', binary], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  mkdirSync(join(root, 'bin'));
  const pidFile = join(root, 'sleep.pid');
  const hung = [
    "import { spawn } from 'node:child_process';",
    "import { closeSync, writeFileSync } from 'node:fs';",
    "const sleeper = spawn('/bin/sleep', ['10'], { stdio: 'ignore' });",
    'writeFileSync(' + JSON.stringify(pidFile) + ', String(sleeper.pid));',
  ];
  const scripts = {
    // Holds stdout open: the read loop must stop at the deadline.
    'open pipes': [...hung, 'setTimeout(() => {}, 10000);'],
    // Closes both pipes and keeps running: the non-blocking reaper must stop at the deadline.
    'closed pipes': [...hung, 'closeSync(1); closeSync(2);', 'setTimeout(() => {}, 10000);'],
  };
  const env = { ...process.env, FORGE_HOOK_TIMEOUT_MS: '150' };
  for (const [label, body] of Object.entries(scripts)) {
    writeFileSync(join(root, 'bin/forge-hook.mjs'), body.join('\n'));
    for (const host of ['claude-code', 'antigravity', 'codex']) {
      rmSync(pidFile, { force: true });
      const started = performance.now();
      const result = spawnSync(binary, ['hook', '--host', host], { cwd: root, input: '{}', encoding: 'utf8', env, timeout: 8000 });
      const elapsed = performance.now() - started;
      assert.equal(result.signal, null, label);
      assert.ok(elapsed < 3000, `${label}/${host} took ${Math.round(elapsed)} ms`);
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
      const sleeper = Number(readFileSync(pidFile, 'utf8'));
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
