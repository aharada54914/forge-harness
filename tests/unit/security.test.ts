import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runSandboxedCommand } from '../../src/packs/support.ts';
import { planAndValidateCloud } from '../../src/packs/cloud.ts';
import { runIsolationPreflight, scanAntiAlibi } from '../../src/security/hook-guard.ts';
import { harness, put, schema, tempRepo } from './fixtures.ts';

test('kernel sandbox permits a native write inside the worktree and denies a sibling write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-contract-'));
  const cwd = join(dir, 'work');
  mkdirSync(cwd);
  try {
    const invoke = (file: string) => runSandboxedCommand(['/usr/bin/touch', file], {cwd, requireOsSandbox: true});
    if (!['linux', 'darwin'].includes(process.platform) || !existsSync(process.platform === 'linux' ? '/usr/bin/bwrap' : '/usr/bin/sandbox-exec')) {
      await assert.rejects(invoke('inside'), {code: 'SANDBOX_UNAVAILABLE', exitCode: 2});
      return;
    }
    const control = await invoke('inside');
    assert.equal(control.exitCode, 0, control.stderr);
    assert.ok(existsSync(join(cwd, 'inside')));
    const denied = await invoke(join(dir, 'outside'));
    assert.notEqual(denied.exitCode, 0);
    assert.match(denied.stderr, /permitted|denied|read-only/i);
    assert.equal(existsSync(join(dir, 'outside')), false);
    const nested = join(cwd, 'stack');
    mkdirSync(nested);
    const protectedFile = join(nested, '.env.fixture');
    writeFileSync(protectedFile, 'synthetic sandbox fixture');
    const protectedRead = await runSandboxedCommand(['/usr/bin/wc', '-c', protectedFile], {cwd, requireOsSandbox: true});
    if (process.platform === 'linux') {
      assert.equal(protectedRead.exitCode, 0, protectedRead.stderr);
      assert.match(protectedRead.stdout.trimStart(), /^0\s/);
    } else {
      assert.notEqual(protectedRead.exitCode, 0);
      assert.match(protectedRead.stderr, /permitted|denied/i);
    }
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('Seatbelt verification runs in the source worktree with only scratch writable', {skip: process.platform !== 'darwin'}, async t => {
  const cwd = tempRepo(t);
  const command = ['test . -ef "$1" && test "$TMPDIR" = "$HOME"',
    'touch "$TMPDIR/output" && ! touch "$PWD/output"'].join(' && ');
  const result = await runSandboxedCommand(['/bin/sh', '-c', command, 'verify', cwd],
    {cwd, readOnlyWorktree:true, isolatedInputs:true});
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(existsSync(join(cwd, 'output')), false);
});

test('cloud validation isolates the project synth executable and preserves its verified output', async t => {
  const cwd = tempRepo(t);
  const intent = schema('cloud-intent').examples.find((entry: {provider: string}) => entry.provider === 'aws');
  put(cwd, intent.stack_path + '/cloud-intent.yaml', intent);
  put(cwd, 'package-lock.json', {});
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['add', '.'], { cwd });
  execFileSync('git', ['-c','user.name=test','-c','user.email=fixture@example.invalid','commit','-qm','cloud fixture'], { cwd });
  const outside = join(cwd, 'outside-synth-output');
  put(cwd, 'node_modules/aws-cdk/bin/cdk', [
    "const {spawnSync} = require('node:child_process');",
    "const {writeFileSync} = require('node:fs');",
    "const {join} = require('node:path');",
    "if (spawnSync('/usr/bin/touch', [" + JSON.stringify(outside) + "]).status === 0) process.exit(19);",
    "writeFileSync(join(process.argv.at(-1), 'unit.template.json'), '{}');",
  ].join('\n'));
  const result = await planAndValidateCloud(cwd, harness, {mode: 'validate'});
  assert.equal(existsSync(outside), false);
  if (!['linux', 'darwin'].includes(process.platform) || !existsSync(process.platform === 'linux' ? '/usr/bin/bwrap' : '/usr/bin/sandbox-exec')) {
    assert.ok(result.diagnostic.findings.some(f => f.code === 'CLOUD_SYNTH_FAILED'));
    return;
  }
  assert.equal(result.diagnostic.status, 'PASS', JSON.stringify(result.diagnostic.findings));
  assert.ok(existsSync(join(cwd, '.forge/synth', intent.unit_id, 'unit.template.json')));
});

test('sandboxed node test workers discover default and explicit files and inherit kernel isolation', async t => {
  const dir = tempRepo(t);
  const cwd = join(dir, 'app');
  mkdirSync(cwd);
  const file = 'application.test.js';
  const outside = join(dir, 'outside-node-test');
  put(cwd, file, [
    "const test = require('node:test'), assert = require('node:assert/strict');",
    "const {spawnSync} = require('node:child_process');",
    "test('application', () => {",
    "  assert.ok(process.permission);",
    "  const child = spawnSync('/usr/bin/touch', [" + JSON.stringify(outside) + "]);",
    "  assert.equal(child.error, undefined);",
    "  assert.notEqual(child.status, 0);",
    "});",
  ].join('\n'));
  const run = (paths: string[]) => runSandboxedCommand([process.execPath, '--test', ...paths], {cwd, requireOsSandbox: true});
  if (!['linux', 'darwin'].includes(process.platform) || !existsSync(process.platform === 'linux' ? '/usr/bin/bwrap' : '/usr/bin/sandbox-exec')) {
    await assert.rejects(run([]), {code:'SANDBOX_UNAVAILABLE', exitCode:2});
    return;
  }
  for (const paths of [[], [file]]) {
    const result = await run(paths);
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /tests 1/);
    assert.match(result.stdout, /pass 1/);
    assert.equal(existsSync(outside), false);
  }
});

test('preflight checks tracked environment paths without opening their contents', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'preflight-contract-'));
  const file = join(cwd, '.env.local');
  try {
    execFileSync('git', ['init', '-q'], {cwd});
    symlinkSync('absent-target', file);
    assert.ok(!runIsolationPreflight(cwd, {}).issues.some(i => i.includes('.env.local')));
    execFileSync('git', ['add', '-f', '--', '.env.local'], {cwd});
    assert.ok(runIsolationPreflight(cwd, {}).issues.some(i => i.includes('tracked environment file .env.local')));
    const live = runIsolationPreflight(cwd, {AWS_PROFILE: 'non-sandbox'});
    assert.ok(live.issues.some(i => i.includes('environment file present with active credentials')));
    assert.ok(live.issues.every(i => !i.includes('non-sandbox')));
  } finally { rmSync(cwd, {recursive: true, force: true}); }
});

test('scanner recognizes real casts, template expressions, directives and code blocks', () => {
  const lines = [
    'const s = "// @ts-ignore";',
    "const q = 'as any';",
    'const re = /[//]eslint-disable/;',
    'const t = `// workaround ${value as any}`;',
    'const n = (v as unknown) /* explanation */ as string;',
    '// @ts-expect-error CHG-002',
    '// @ts-expect-error',
    '/* biome-ignore lint */',
    '// workaround',
    '// const old = 5;',
    '// console.log(old);',
    '// return old;',
  ];
  assert.deepEqual(scanAntiAlibi('file.ts', lines.join('\n')).map(h => [h.line, h.rule]),
    [[4,'ALIBI_SUPPRESSION'],[5,'ALIBI_SUPPRESSION'],[7,'ALIBI_SUPPRESSION'],[8,'ALIBI_SUPPRESSION'],
      [9,'ALIBI_COMMENT'],[10,'COMMENTED_OUT_CODE'],[11,'COMMENTED_OUT_CODE'],[12,'COMMENTED_OUT_CODE']]);
});

test('diff scanner keeps lexical context and honors only unexpired path, rule and line matches', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'scan-contract-'));
  const cli = resolve(import.meta.dirname, '../../bin/forge.mjs');
  const file = join(cwd, 's.ts');
  const base = '// @ts-ignore\nconst text = `line\n';
  const run = () => {
    const result = spawnSync(process.execPath, [cli, 'comment-sicko', '--diff', '--json'], {cwd, encoding:'utf8'});
    return JSON.parse(result.stdout).findings.map((f: {line:number}) => f.line);
  };
  try {
    execFileSync('git', ['init', '-q'], {cwd});
    writeFileSync(file, base + 'end`;\n');
    execFileSync('git', ['add', 's.ts'], {cwd});
    execFileSync('git', ['-c','user.name=test','-c','user.email=test@invalid','commit','-qm','fixture'], {cwd});
    writeFileSync(file, base + '// eslint-disable\nend`;\nconst n = value as any;\n// @ts-ignore\n');
    assert.deepEqual(run(), [5, 6]);
    mkdirSync(join(cwd, '.forge'), {recursive:true});
    const waiver = {path:'s.ts', line:5, rule:'ALIBI_SUPPRESSION', expires_at:'2099-01-01T00:00:00Z'};
    writeFileSync(join(cwd, '.forge/waivers.json'), JSON.stringify([waiver, {...waiver,line:6,expires_at:'2000-01-01'}]));
    assert.deepEqual(run(), [6]);
  } finally { rmSync(cwd, {recursive:true,force:true}); }
});
