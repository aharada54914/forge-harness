import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runSandboxedCommand } from '../../src/packs/support.ts';
import { harness, put, tempRepo } from './fixtures.ts';

const windowsOnly = {skip: process.platform !== 'win32'};
const required = process.env.FORGE_TEST_REQUIRE_WINDOWS_SANDBOX === '1';

for (const long of [false, true]) test(
  'Windows protects files and permits scratch writes at ' + (long ? '600 characters' : 'a short path'), windowsOnly, async t => {
  const outer = tempRepo(t);
  let cwd = join(outer, "日本語 & project's checkout");
  if (long) {
    while (cwd.length < 500) cwd = join(cwd, 'a'.repeat(64));
    cwd = join(cwd, 'b'.repeat(599 - cwd.length));
    assert.equal(cwd.length, 600);
  }
  mkdirSync(cwd, {recursive:true});
  put(cwd, 'input.txt', 'visible');
  put(cwd, '.env.fixture', 'synthetic fixture');
  put(cwd, '.forge/cache/fixture', 'synthetic fixture');

  put(cwd, 'worker.cjs', `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    assert.equal(fs.readFileSync('input.txt', 'utf8'), 'visible');
    const scratch = path.join(process.env.TEMP, 'scratch.txt');
    fs.writeFileSync(scratch, 'writable');
    assert.equal(fs.readFileSync(scratch, 'utf8'), 'writable');
    for (const file of ['.env.fixture', '.forge/cache/fixture']) {
      assert.throws(() => fs.readFileSync(file), {code: /^(?:EACCES|EPERM|ENOENT)$/});
    }
    assert.throws(() => fs.writeFileSync('input.txt', 'unexpected'), {code: /^(?:EACCES|EPERM|EROFS)$/});
    assert.throws(() => fs.writeFileSync('../outside.txt', 'unexpected'), {code: /^(?:EACCES|EPERM|EROFS|ENOENT)$/});
    console.log('verified native child');
  `);
  put(cwd, 'application.test.cjs', `
    const assert = require('node:assert/strict');
    const { spawnSync } = require('node:child_process');
    require('node:test')('native subprocess', () => {
      const child = spawnSync(process.execPath, ['worker.cjs'], {encoding:'utf8'});
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.trim(), 'verified native child');
    });
  `);
  try {
    const result = await runSandboxedCommand([process.execPath, '--test', 'application.test.cjs'],
      {cwd, readOnlyWorktree:true, isolatedInputs:true, requireOsSandbox:true, timeoutMs:60_000});
    assert.equal(result.exitCode, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /(?:pass 1|passing 1)/i);
  } catch (error) {
    if (required || !(error instanceof Error) || !('code' in error) || error.code !== 'SANDBOX_UNAVAILABLE') throw error;
    t.skip('The OS rejected the native sandbox on this runner');
  }
  assert.equal(readFileSync(join(cwd, 'input.txt'), 'utf8'), 'visible');
  assert.equal(existsSync(join(outer, 'outside.txt')), false);
});

test('doctor reports the active Windows boundary for a registered project', windowsOnly, t => {
  const cwd = tempRepo(t);
  const cli = join(harness, 'bin/forge.mjs');
  const init = spawnSync(process.execPath, [cli, 'init', cwd, '--json'], {cwd, encoding:'utf8'});
  assert.equal(init.status, 0, init.stderr + init.stdout);
  for (const dir of ['.codex', '.claude', '.github/hooks']) rmSync(join(cwd, dir), {recursive:true, force:true});
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH','SystemRoot','SystemDrive','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','PATHEXT','COMSPEC']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const doctor = spawnSync(process.execPath, [cli, 'doctor', '--isolation-preflight', '--json'], {cwd, env, encoding:'utf8'});
  assert.ifError(doctor.error);
  const report = JSON.parse(doctor.stdout);
  if (doctor.status === 2 && !required) {
    assert.equal(report.ok, false);
    assert.equal(report.code, 'ISOLATION_BOUNDARY_UNAVAILABLE', JSON.stringify(report));
    return;
  }
  assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.issues, []);
});
