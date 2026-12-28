import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { nativeHarnessDefine, nativeStampMatches, writeNativeStamp } from '../../src/daemon/build-fast-client.ts';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { activeHookLauncher, entryMjs, renderHookFile } from '../../src/hostgen/sync.ts';

export const PORTABLE_HOOK_RULE =
  'Generated hooks must resolve the checkout at runtime from the hook file location or a relative path. ' +
  'Do not commit an absolute checkout path; forge manifest sync --check has to pass on any machine.';

const HOOKS = [
  '.forge/hooks/entry.mjs',
  '.forge/hooks/plugin-entry.mjs',
  '.forge/hooks/trust.json',
  '.claude/settings.json',
  '.codex/hooks.json',
  '.github/hooks/forge-hooks.json',
  '.agents/hooks.json',
  'hooks/hooks.json',
];

const ABSOLUTE_CHECKOUT = /\/Users\/|\/home\/|[A-Za-z]:[\\/]/g;

export function absoluteCheckoutLines(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(ABSOLUTE_CHECKOUT)) lines.push(source.slice(0, match.index).split('\n').length);
  return lines;
}

test('committed hook registrations contain no absolute checkout path', () => {
  const hits = HOOKS.flatMap(file =>
    absoluteCheckoutLines(readFileSync(file, 'utf8')).map(line => file + ':' + line));
  assert.deepEqual(hits, [], PORTABLE_HOOK_RULE);
});

test('the check flags the pre-fix self-hosted launcher', () => {
  const preFix = '/Users/jrmag/forge-harness/.forge/bin/forge-fast hook --host claude-code --cwd /Users/jrmag/forge-harness';
  assert.deepEqual(absoluteCheckoutLines(preFix), [1, 1], PORTABLE_HOOK_RULE);
});

test('a harness-local native client is not compiled with an absolute checkout path', () => {
  const harness = resolve('/work/forge-harness');
  const bin = join(harness, '.forge', 'bin', 'forge-fast');
  assert.equal(nativeHarnessDefine(harness, bin), undefined, PORTABLE_HOOK_RULE);
  const baked = `-DFORGE_HARNESS_ROOT=${JSON.stringify(harness)}`;
  assert.notEqual(baked, nativeHarnessDefine(harness, bin));
});

test('a native client installed into another repository still records that harness', () => {
  const harness = resolve('/work/forge-harness');
  const bin = join(resolve('/work/other'), '.forge', 'bin', 'forge-fast');
  assert.equal(nativeHarnessDefine(harness, bin), `-DFORGE_HARNESS_ROOT=${JSON.stringify(harness)}`);
});

test('doctor reports native-c only when the stamp matches the binary the hook will run', t => {
  const root = mkdtempSync(join(tmpdir(), 'forge-stamp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, '.forge', 'bin', 'forge-fast');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, 'binary-a');
  chmodSync(bin, 0o755);
  assert.equal(nativeStampMatches(bin), false);
  assert.equal(activeHookLauncher(root), 'node-esm');
  writeNativeStamp(bin);
  assert.equal(nativeStampMatches(bin), true);
  if (process.platform !== 'win32') assert.equal(activeHookLauncher(root), 'native-c');
  writeFileSync(bin, 'binary-b');
  chmodSync(bin, 0o755);
  assert.equal(nativeStampMatches(bin), false);
  assert.equal(activeHookLauncher(root), 'node-esm');
});

test('the launcher ignores stale native decisions and forwards warnings on stderr', { skip: process.platform === 'win32' }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'forge-old-client-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['bin', '.forge/bin', '.forge/hooks']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'bin/forge-hook.mjs'), '');
  const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const bin = join(root, '.forge/bin/forge-fast');
  const entry = join(root, '.forge/hooks/entry.mjs');
  for (const selfHosted of [true, false]) for (const client of [
    'exit 2', 'echo sensitive-input >&2', `printf '{"decision":"deny"}'; exit 2`, `printf '{"decision":"deny"}'`,
    `echo 'forge warning: HOOK_UNINSPECTED' >&2; if [ "$3" = antigravity ]; then echo '{"decision":"allow"}'; fi`,
  ]) {
    writeFileSync(bin, '#!/bin/sh\n' + client + '\n');
    chmodSync(bin, 0o755);
    writeNativeStamp(bin);
    writeFileSync(entry, entryMjs('.', sha(join(root, 'bin/forge-hook.mjs')), false, { path: bin, sha: sha(bin) }, selfHosted));
    for (const host of ['antigravity', 'codex']) {
      const result = spawnSync(process.execPath, [entry, '--host', host, '--cwd', root], { cwd: root, input: '{}', encoding: 'utf8' });
      assert.equal(result.status, 0);
      if (host === 'antigravity') assert.deepEqual(JSON.parse(result.stdout), {decision:'allow'});
      else assert.equal(result.stdout, '');
      if (client.includes('HOOK_UNINSPECTED')) assert.equal(result.stderr, 'forge warning: HOOK_UNINSPECTED\n');
      else assert.equal(result.stderr, 'forge warning: HOOK_LAUNCHER_ERROR\n');
    }
  }
});

test('missing Node only warns for POSIX PreToolUse registrations', {skip: process.platform === 'win32'}, () => {
  for (const host of ['claude-code', 'antigravity', 'codex', 'copilot'] as const) {
    const config = JSON.parse(renderHookFile(host, '/project', undefined, true, null));
    const entry = (config.hooks ?? config['forge-guard'])[host === 'copilot' ? 'preToolUse' : 'PreToolUse'][0];
    const command = entry.hooks?.[0].command ?? entry.bash ?? entry.command;
    const result = spawnSync('/bin/sh', ['-c', command], {encoding:'utf8', env:{PATH:'/missing'}});
    assert.equal(result.status, 0, host);
    assert.match(result.stderr, /HOOK_LAUNCHER_ERROR/);
    if (host === 'antigravity') assert.deepEqual(JSON.parse(result.stdout), {decision:'allow'});
    else assert.equal(result.stdout, '');
  }
});

test('Windows hook commands guard missing node before every phase', () => {
  for (const host of ['claude-code', 'antigravity', 'codex', 'copilot'] as const) {
    const config = JSON.parse(renderHookFile(host, 'C:\\project', undefined, false, null));
    const phases = host === 'copilot' ? ['preToolUse', 'postToolUse', 'agentStop'] : ['PreToolUse', 'PostToolUse', 'Stop'];
    for (const phase of phases) {
      const entries = (config.hooks ?? config['forge-guard'])[phase];
      const entry = entries[0].hooks?.[0] ?? entries[0];
      const ps = entry.powershell ?? entry.commandWindows?.split('"')[1] ??
        Buffer.from(entry.command.split(' -EncodedCommand ')[1], 'base64').toString('utf16le');
      assert.match(ps, /^\$PSModuleAutoLoadingPreference = 'None'; /);
      if (phase === phases[0]) assert.match(ps, /HOOK_LAUNCHER_ERROR.*exit 0$/);
      else assert.match(ps, /\$global:LASTEXITCODE = 2; & node .*; exit \$LASTEXITCODE$/);
    }
  }
});

test('PowerShell PreToolUse only warns on nonzero exits or missing node', t => {
  const shells = ['pwsh', 'powershell.exe'].filter(name =>
    !spawnSync(name, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']).error);
  if (!shells.length) return t.skip('Neither pwsh nor powershell.exe is installed');
  const cwd = mkdtempSync(join(tmpdir(), 'forge-powershell-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.forge/hooks'), {recursive:true});
  writeFileSync(join(cwd, '.forge/hooks/entry.mjs'), 'process.exit(Number(process.env.TEST_EXIT))');
  const command = JSON.parse(renderHookFile('copilot', cwd, undefined, true, null)).hooks.preToolUse[0].powershell;
  for (const shell of shells) for (const code of [0, 1, 2, undefined]) {
    const result: SpawnSyncReturns<string> = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', '$env:PATH = $env:TEST_PATH; ' + command], {
      cwd, encoding:'utf8', timeout:10000,
      env: {...process.env, TEST_PATH: code === undefined ? cwd : dirname(process.execPath), TEST_EXIT: String(code ?? 0)},
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, shell + result.stderr);
    if (code !== 0) assert.match(result.stderr, /HOOK_LAUNCHER_ERROR/);
    else assert.equal(result.stderr, '');
  }
  // Searching modules for a missing node takes over 20 seconds on Windows PowerShell and can run a planted function.
  mkdirSync(join(cwd, 'modules/Planted'), {recursive:true});
  writeFileSync(join(cwd, 'modules/Planted/Planted.psm1'), 'function node { $global:LASTEXITCODE = 0 }\nExport-ModuleMember -Function node\n');
  for (const shell of shells) {
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '$env:PATH = $env:TEST_PATH; $env:PSModulePath = $env:TEST_MODULES; ' + command], {
      cwd, encoding:'utf8', timeout:10000, env: {...process.env, TEST_PATH: cwd, TEST_MODULES: join(cwd, 'modules')},
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, shell + result.stderr);
    assert.match(result.stderr, /HOOK_LAUNCHER_ERROR/, shell + ' ran node from a module');
  }
});
