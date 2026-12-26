import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { evaluatePreToolHook } from '../../src/security/hook-guard.ts';

const root = join(import.meta.dirname, '../..');
const GUIDES = ['README.md', 'extensions/forge-playbooks/README.md', 'formal/PROOF_REPORT.md',
  ...readdirSync(join(root, 'docs')).filter(name => name.endsWith('.md')).map(name => 'docs/' + name)];
// These register a plugin with the host itself, so the guides tell the reader to run them outside a Forge project.
const HOST_SETUP = /^(?:codex|claude) plugin /;

function documentedCommands(text: string) {
  return [...text.replaceAll('\r\n', '\n').matchAll(/^```(sh|bash|powershell)\n([\s\S]*?)^```/gm)]
    .flatMap(([, language, body]) => body.replace(/\\\n/g, '\\\0').split('\n')
      .map(line => ({ tool: language === 'powershell' ? 'PowerShell' : 'Bash', command: line.replaceAll('\0', '\n').trim() })))
    .filter(({ command }) => command && !command.startsWith('#') && !HOST_SETUP.test(command));
}

const quiet = (tool: string, command: string) => evaluatePreToolHook(
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } }), { cwd: root, env: {} }).code === undefined;

test('an agent may run every command in the guides, one call per line', () => {
  let total = 0;
  const flagged: string[] = [];
  for (const guide of GUIDES) {
    for (const { tool, command } of documentedCommands(readFileSync(join(root, guide), 'utf8'))) {
      total++;
      if (!quiet(tool, command)) flagged.push(`${guide}: ${command}`);
    }
  }
  assert.ok(total > 80, `only ${total} commands were read`);
  assert.deepEqual(flagged, []);
});

test('a flagged command and a continued line are both reported', () => {
  const commands = documentedCommands('```sh\ncd /path/to/project\nforge verify \\\n  --change CHG-001\n```\n');
  assert.deepEqual(commands.map(c => c.command), ['cd /path/to/project', 'forge verify \\\n  --change CHG-001']);
  assert.ok(commands.every(c => !quiet(c.tool, c.command)));
});

test('replay runs a property file with the given seed and run count, and rejects a bad call', () => {
  const replay = (...args: string[]) => spawnSync(process.execPath, [join(root, 'tests/properties/replay.ts'), ...args],
    { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, FORGE_PBT_SEED: '', FORGE_PBT_RUNS: '' } });
  const file = 'tests/fixtures/replay-target.ts';
  const run = replay('--seed', '123', '--runs', '7', file);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /seed=123 runs=7/);
  for (const args of [[file], ['--seed', 'x', file], ['--seed', '1', '--runs', '0', file], ['--seed', '1']]) {
    const bad = replay(...args);
    assert.equal(bad.status, 2, args.join(' '));
    assert.match(bad.stderr, /Usage/);
  }
});
