import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { ALLOW_CASES, WARNING_CASES, HOSTS, encodePolicyCase, parseHostDecision, preparePolicyFixtures, type PolicyCase } from './cases.ts';

const harness = resolve(import.meta.dirname, '../..');
const hook = join(harness, 'bin/forge-hook.mjs');
const cli = join(harness, 'bin/forge.mjs');

test('PreToolUse decision matrix, 20 warnings and 20 silent controls across four host protocols', async t => {
  assert.equal(WARNING_CASES.length, 20);
  assert.equal(ALLOW_CASES.length, 20);
  assert.equal(new Set([...WARNING_CASES, ...ALLOW_CASES].map(c => c.id)).size, 40);
  const cwd = mkdtempSync(join(tmpdir(), 'forge-policy-'));
  let daemonStarted = false;
  t.after(() => {
    try { if (daemonStarted) command('daemon', 'stop'); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  preparePolicyFixtures(cwd);

  function invoke(executable: string, args: string[], input = '') {
    const child = spawnSync(executable, args, { cwd, input, encoding: 'utf8', timeout: 15000 });
    if (child.error) throw child.error;
    assert.equal(child.signal, null);
    return child;
  }
  function command(...args: string[]) {
    const result = invoke(process.execPath, [cli, ...args, '--json']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }

  const native = join(cwd, '.forge/bin/forge-fast');
  let start = 0;
  if (process.platform !== 'win32') {
    command('build-fast');
    command('daemon', 'start');
    daemonStarted = true;
    start = command('daemon', 'status').requests;
  }
  const encoded = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
  const primary = WARNING_CASES.find(c => c.id === 'powershell-enc')!;
  assert.ok(primary.action.kind === 'shell');
  const syntaxControls: PolicyCase[] = [
    { id: 'short-e', code: primary.code, action: { kind: 'shell', command: primary.action.command.replace(' -enc ', ' -e ') } },
    ...['-e', '-enc', '-EncodedCommand'].map(flag => ({
      id: 'unicode-' + flag, code: 'ALLOW', action: { kind: 'shell' as const,
        command: 'pwsh ' + flag + ' ' + encoded('Write-Output "注文"') },
    })),
    { id: 'single-quoted-backtick', code: 'ALLOW', action: { kind: 'shell',
      command: 'pwsh -enc ' + encoded("Write-Output 'literal`!'") } },
    { id: 'invalid-base64', code: 'OBFUSCATED_COMMAND', action: { kind: 'shell', command: 'pwsh -enc !' } },
    { id: 'odd-utf16', code: 'OBFUSCATED_COMMAND', action: { kind: 'shell', command: 'pwsh -enc QQ==' } },
    { id: 'unpaired-surrogate', code: 'OBFUSCATED_COMMAND', action: { kind: 'shell', command: 'pwsh -enc ANg=' } },
  ];
  const samples = [...WARNING_CASES, ...ALLOW_CASES, ...syntaxControls];
  for (const host of HOSTS) {
    await t.test(host, () => {
      for (const sample of samples) {
        const input = encodePolicyCase(host, sample);
        const expected = sample.code === 'ALLOW' ? '' : 'forge warning: ' + sample.code;
        // Standalone auto-detection exercises the host envelope. The native client supplies the host explicitly.
        const results = [invoke(process.execPath, [hook], input)];
        if (process.platform !== 'win32') results.push(invoke(native, ['hook', '--host', host, '--cwd', cwd], input));
        for (const { status, stdout, stderr } of results) {
          const label = host + '/' + sample.id;
          assert.equal(parseHostDecision(host, status, stdout), 'allow', label);
          assert.equal(stderr.trimEnd(), expected, label);
        }
      }
    });
  }
  if (process.platform !== 'win32') {
    assert.equal(command('daemon', 'status').requests - start, HOSTS.length * samples.length + 1, 'every native decision reached the server');
  }
});

test('the commands registered by init enforce all four host protocols', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'forge registered hooks '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const init = spawnSync(process.execPath, [cli, 'init', cwd, '--json'], { cwd, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const config = (path: string) => JSON.parse(readFileSync(join(cwd, path), 'utf8'));
  const windows = process.platform === 'win32';
  const enforce = () => {
    const codex = config('.codex/hooks.json').hooks.PreToolUse[0].hooks[0];
    const copilot = config('.github/hooks/forge-hooks.json').hooks.preToolUse[0];
    assert.match(codex.commandWindows, /powershell\.exe -NoProfile -NonInteractive -Command .*entry\.mjs.*exit 0/);
    const commands = {
      'claude-code': config('.claude/settings.json').hooks.PreToolUse[0].hooks[0].command,
      codex: windows ? codex.commandWindows : codex.command,
      copilot: windows ? copilot.powershell : copilot.bash,
      antigravity: config('.agents/hooks.json')['forge-guard'].PreToolUse[0].command,
    };
    for (const host of HOSTS) {
      const command = commands[host];
      // Windows commands are encoded PowerShell, so only POSIX commands name their launcher in the clear.
      if (!windows) assert.match(command, /\.forge\/hooks\/entry\.mjs/);
      for (const sample of [ALLOW_CASES[0], WARNING_CASES[0]]) {
        const shell = windows ? (host === 'copilot' ? 'powershell.exe' : 'cmd.exe') : '/bin/sh';
        const args = windows ? (host === 'copilot' ? ['-NoProfile', '-Command', command] : ['/d', '/s', '/c', command]) : ['-c', command];
        const child = spawnSync(shell, args, { cwd, input: encodePolicyCase(host, sample), encoding: 'utf8', timeout: 15000,
          windowsVerbatimArguments: shell === 'cmd.exe' });
        assert.equal(child.error, undefined);
        assert.equal(parseHostDecision(host, child.status, child.stdout), 'allow');
        assert.equal(child.stderr.trimEnd(), sample.code === 'ALLOW' ? '' : 'forge warning: ' + sample.code, host);
      }
    }
  };
  assert.equal(existsSync(join(cwd, '.forge/bin/forge-fast')), false, 'init never builds the C client');
  enforce();
  if (windows) return;
  for (const args of [['build-fast'], ['manifest', 'sync']]) {
    const optIn = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, encoding: 'utf8' });
    assert.equal(optIn.status, 0, optIn.stdout + optIn.stderr);
  }
  assert.match(config('.forge/hooks/trust.json').fastBin, /\.forge\/bin\/forge-fast$/);
  enforce();
});
