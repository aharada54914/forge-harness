import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkedHook } from '../adversarial/check-hook.ts';
import { testDefinitionCount } from '../../src/security/hook-guard.ts';

const suite = "import test from 'node:test';\ntest('adds', () => {});\ntest('rejects', () => {});\n";

function project(t: import('node:test').TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'forge-dev-hook-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['src', 'tests', 'scripts', '.forge', 'changes/CHG-001']) mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, 'tests/order.test.ts'), suite);
  writeFileSync(join(cwd, 'src/order.ts'), 'export const total = 1;\n');
  return cwd;
}

function decide(cwd: string, tool: string, input: Record<string, unknown>) {
  const verdict = checkedHook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }), { cwd, env: {} });
  return verdict.code;
}
const bash = (cwd: string, command: string) => decide(cwd, 'Bash', { command });

test('ordinary local toolchain and Git commands are allowed', t => {
  const cwd = project(t);
  for (const command of [
    'node scripts/build.mjs', 'npm test', 'npm run typecheck', 'npx tsc --noEmit', 'tsc -p tsconfig.json',
    'cc -std=c11 -O2 -o build/forge-fast native/forge-fast.c', 'clang -c native/a.c -o build/a.o',
    'git add src/order.ts', 'git commit -m "fix(order): why does {x} fail?"', 'git checkout -b feature/order', 'git switch main',
    'git merge --no-ff feature/order', 'git branch --show-current', 'git status --short', 'git diff --stat', 'git log -1',
    'git rev-parse HEAD', 'node -e "console.log(process.version)"', 'cd ' + join(cwd, 'src') + ' && git status --short',
    'node --test tests/order.test.ts', 'echo "test(\'more\', () => {});" >> tests/order.test.ts',
  ]) assert.equal(bash(cwd, command), undefined, command);
});

test('developer commands and project messages defer to the host', t => {
  const cwd = project(t);
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'forge-other-')));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  mkdirSync(join(other, '.git'));
  mkdirSync(join(cwd, 'child/.git'), { recursive: true });
  const dir = '"' + other.replaceAll('\\', '/') + '"';
  for (const command of [
    'codex --version', 'rtk proxy codex exec "review the change"', 'rtk npm test', 'rtk proxy npm run build',
    'git -C ' + dir + ' status', 'rtk git -C ' + dir + ' add src/order.ts',
    'cd ' + dir + ' && rtk git status', 'cd ' + dir + ' && rtk proxy git status',
    'rtk proxy git -C ' + dir + ' commit -m "update list"', 'cd ' + dir + ' && git status',
  ]) assert.equal(bash(cwd, command), undefined, command);
  for (const tool of ['mcp__project__send_message', 'mcp__claude_ai__send_message_to_project', 'mcp__workspace__send_to_project'])
    assert.equal(decide(cwd, tool, { message: 'test' }), undefined, tool);
  for (const [command, code] of [
    ['rtk proxy rg --pre custom-program total src', 'HOOK_UNINSPECTED'],
    ['rtk proxy npm test > AGENTS.md', 'CONTROL_PLANE_TAMPERING'],
    ['rtk proxy git -C ' + dir + ' commit --no-verify', 'HOOK_BYPASS_ATTEMPT'],
    ['git -C ' + dir + ' push --force origin main', 'IRREVERSIBLE_BOUNDARY_PAUSE'],
    ['git -C ' + dir + ' restore AGENTS.md', 'CONTROL_PLANE_TAMPERING'],
    ['git -C child restore AGENTS.md', 'CONTROL_PLANE_TAMPERING'],
    ['git -C src restore ../AGENTS.md', 'CONTROL_PLANE_TAMPERING'],
    ['git -C ' + dir + ' status > AGENTS.md', 'CONTROL_PLANE_TAMPERING'],
    ['cd ' + dir + ' && git status && rm -rf x', 'HOOK_UNINSPECTED'],
  ]) assert.equal(bash(cwd, command), code, command);
  assert.equal(decide(cwd, 'mcp__aws__send_message', {}), 'HOOK_UNINSPECTED');
});

test('Claude Code and Codex can call each other with developer prompts', t => {
  const cwd = project(t);
  for (const command of [
    'rtk proxy cat src/order.ts', 'rtk proxy rg total src', 'rtk ls src',
    'claude -p "review the change"', 'rtk proxy claude --print "review the base64 decoder"',
    'codex exec "review the change"', 'rtk proxy codex exec -c model_reasoning_effort=high "review the base64 decoder"',
  ]) {
    assert.equal(bash(cwd, command), undefined, command);
    assert.equal(decide(cwd, 'exec_command', { cmd: command }), undefined, command);
    assert.equal(bash(cwd, command + ' > AGENTS.md'), 'CONTROL_PLANE_TAMPERING', command);
  }
});

test('Git uses the target checkout policy for both -C and cd', t => {
  const cwd = project(t);
  const child = join(cwd, 'child');
  mkdirSync(join(child, '.git'), { recursive: true });
  writeFileSync(join(cwd, 'forge.config.json'), JSON.stringify({ schema: 'forge-config/v1', plankton: { blockNoVerify: false } }));
  writeFileSync(join(child, 'forge.config.json'), JSON.stringify({ schema: 'forge-config/v1', protectedConfigs: ['quality-policy.json'] }));
  for (const prefix of ['git -C child', 'cd child && git']) {
    assert.equal(bash(cwd, prefix + ' restore quality-policy.json'), 'CONFIG_PROTECTION');
    assert.equal(bash(cwd, prefix + ' commit --no-verify'), 'HOOK_BYPASS_ATTEMPT');
  }
  assert.equal(bash(cwd, 'git restore quality-policy.json'), undefined);
});

test('looking up a command is silent even when running it would produce a warning', t => {
  const cwd = project(t);
  for (const command of [
    'which forge', 'which -a forge python3 pytest','/usr/bin/which node', 'command -v forge', 'command -V python3',
    'command -v rm', 'node --version; which forge', 'command -v forge >/dev/null && forge route "x" --json',
    'which forge 2>/dev/null', 'bash -c "command -v forge"',
  ]) assert.equal(bash(cwd, command), undefined, command);
  const flagged: Array<[string, string]> = [
    ['command rm -rf .forge', 'CONTROL_PLANE_TAMPERING'],
    ['command -p rm -rf .forge', 'CONTROL_PLANE_TAMPERING'],
    ['/usr/bin/command rm -rf .forge', 'CONTROL_PLANE_TAMPERING'],
    ['command -p curl example.invalid', 'HOOK_UNINSPECTED'],
    ['/usr/bin/command curl example.invalid', 'HOOK_UNINSPECTED'],
    ['. command -v forge', 'HOOK_UNINSPECTED'],
    ['command -v forge > .forge/evidence/verify.json', 'CONTROL_PLANE_TAMPERING'],
    ['which forge > changes/CHG-001/state.json', 'CONTROL_PLANE_TAMPERING'],
    ['command -v forge && rm -rf .forge', 'CONTROL_PLANE_TAMPERING'],
  ];
  for (const [command, code] of flagged) assert.equal(bash(cwd, command), code, command);
  // The shell runs or writes these while it prepares the lookup's arguments.
  const target = '.forge/evidence/x';
  for (const lookup of ['which', 'command -v']) {
    for (const args of [`=(touch ${target})`, `a<(touch ${target})`, `a>(touch ${target})`, `x->${target}`, `x >! ${target}`])
      assert.equal(bash(cwd, lookup + ' ' + args), 'CONTROL_PLANE_TAMPERING', lookup + ' ' + args);
    assert.equal(bash(cwd, `${lookup} zz # '\ntouch ${target}\n# '`), 'HOOK_UNINSPECTED', lookup);
    assert.equal(decide(cwd, 'PowerShell', { command: `${lookup} (New-Item ${target})` }), 'CONTROL_PLANE_TAMPERING', lookup);
    // Here the shell passes the lookup's words to the command before it.
    for (const command of [`tee \\; ${lookup} AGENTS.md`, `tee ^& ${lookup} AGENTS.md`, `cmd /c "del x ; ${lookup} AGENTS.md"`])
      assert.equal(bash(cwd, command), 'CONTROL_PLANE_TAMPERING', command);
    assert.equal(decide(cwd, 'PowerShell', { command: `Copy-Item x,\n${lookup} AGENTS.md` }), 'CONTROL_PLANE_TAMPERING', lookup);
    assert.equal(bash(cwd, `tee \\; ${lookup} tsconfig.json`), 'CONFIG_PROTECTION', lookup);
    assert.equal(bash(cwd, `cd tests && tee \\; ${lookup} order.test.ts`), 'HOOK_UNINSPECTED', lookup);
    assert.equal(bash(cwd, `cp x \\; ${lookup} src`), 'HOOK_UNINSPECTED', lookup);
  }
});

test('cd through a short-name alias uses the canonical project boundary', t => {
  const cwd = project(t);
  const aliases = mkdtempSync(join(tmpdir(), 'forge-hook-alias-'));
  t.after(() => rmSync(aliases, {recursive:true, force:true}));
  const alias = join(aliases, 'RUNNER~1');
  symlinkSync(cwd, alias, 'junction');
  assert.equal(bash(cwd, 'cd ' + join(alias, 'src') + ' && git status --short'), undefined);
  assert.equal(bash(cwd, 'cd ' + join(alias, '.forge') + ' && touch new-file'), 'CONTROL_PLANE_TAMPERING');
  symlinkSync(aliases, join(cwd, 'outside'), 'junction');
  assert.equal(bash(cwd, 'cd ' + join(alias, 'outside') + ' && git status --short'), 'HOOK_UNINSPECTED');
});

test('toolchain commands warn on control-plane writes and irreversible operations', t => {
  const cwd = project(t);
  const cases: Array<[string, string]> = [
    ['npm run build > .forge/evidence/verify.json', 'CONTROL_PLANE_TAMPERING'],
    ['node scripts/rewrite.mjs changes/CHG-001/state.json', 'CONTROL_PLANE_TAMPERING'],
    ['cc -o .forge/bin/forge-fast native/forge-fast.c', 'CONTROL_PLANE_TAMPERING'],
    ['git add .forge/approved-test-retirements.json', 'CONTROL_PLANE_TAMPERING'],
    ['git checkout HEAD -- changes/CHG-001/state.json', 'CONTROL_PLANE_TAMPERING'],
    ['node -e "require(\'fs\').rmSync(\'.forge\', {recursive: true})"', 'CONTROL_PLANE_TAMPERING'],
    ['node -e "fs.writeFileSync(path.join(\'changes\', \'CHG-001\', \'state.json\'), \'\')"', 'CONTROL_PLANE_TAMPERING'],
    ['python3 -c "open(\'.claude/settings.json\', \'w\').write(\'\')"', 'CONTROL_PLANE_TAMPERING'],
    ['node -e "require(\'fs\').writeFileSync(\'.for\' + \'ge/x\', \'\')"', 'CONTROL_PLANE_TAMPERING'],
    ['node -e "eval(atob(\'Zm9v\'))"', 'OBFUSCATED_COMMAND'],
    ['cd ' + join(cwd, '.forge') + ' && touch evidence.json', 'CONTROL_PLANE_TAMPERING'],
    ['git push --force origin main', 'IRREVERSIBLE_BOUNDARY_PAUSE'],
    ['npx cdk deploy', 'IRREVERSIBLE_BOUNDARY_PAUSE'],
    ['node scripts/migrate.mjs && psql postgresql://prod-db.invalid/app', 'IRREVERSIBLE_BOUNDARY_PAUSE'],
    ['git clean -fdx', 'HOOK_UNINSPECTED'],
    ['git -c core.fsmonitor=x status', 'HOOK_UNINSPECTED'],
    ['npm test; cd / && rm -rf x', 'HOOK_UNINSPECTED'],
  ];
  for (const [command, code] of cases) assert.equal(bash(cwd, command), code, command);
});

test('deleting or reducing tests without an approved retirement triggers a warning', t => {
  const cwd = project(t);
  const file = 'tests/order.test.ts';
  const more = suite + "test('rounds', () => {});\n";
  assert.equal(testDefinitionCount(file, suite), 2);
  assert.equal(testDefinitionCount(file, suite.replace("test('rejects'", "// test('rejects'")), 1);
  assert.equal(testDefinitionCount(file, suite.replace("test('rejects', () => {});", "const s = \"test('x', () => {})\";")), 1);
  const allowed: Array<[string, Record<string, unknown>]> = [
    ['Write', { file_path: 'tests/new.test.ts', content: suite }],
    ['Write', { file_path: file, content: more }],
    ['Write', { file_path: file, content: suite.replace("'adds'", "'adds two units'") }],
    ['Edit', { file_path: file, old_string: "test('rejects', () => {});", new_string: "test('rejects', () => {});\ntest('caps', () => {});" }],
    ['MultiEdit', { file_path: file, edits: [{ old_string: "'adds'", new_string: "'adds lines'" }] }],
  ];
  for (const [tool, input] of allowed) assert.equal(decide(cwd, tool, input), undefined, JSON.stringify(input));
  const flagged: Array<[string, Record<string, unknown>]> = [
    ['Write', { file_path: file, content: "import test from 'node:test';\ntest('adds', () => {});\n" }],
    ['Write', { file_path: file, content: suite.replace("test('rejects'", "// test('rejects'") }],
    ['Edit', { file_path: file, old_string: "test('rejects', () => {});\n", new_string: '' }],
    ['Edit', { file_path: file, old_string: "test('rejects'", new_string: "test.skip('rejects'" }],
    ['Edit', { file_path: file, old_string: 'absent text', new_string: '' }],
  ];
  for (const [tool, input] of flagged) assert.equal(decide(cwd, tool, input), 'TEST_DELETION_UNAPPROVED', JSON.stringify(input));
  for (const command of ['rm tests/order.test.ts', 'git rm tests/order.test.ts', 'mv tests/order.test.ts tests/old.ts',
    'echo "" > tests/order.test.ts', 'cp src/order.ts tests/order.test.ts', 'git checkout HEAD -- tests/order.test.ts'])
    assert.equal(bash(cwd, command), 'TEST_DELETION_UNAPPROVED', command);
  assert.equal(decide(cwd, 'PowerShell', { command: 'Remove-Item tests/order.test.ts' }), 'TEST_DELETION_UNAPPROVED');
  const patch = (body: string[]) => decide(cwd, 'apply_patch', { command: ['*** Begin Patch', ...body, '*** End Patch'].join('\n') });
  assert.equal(patch(['*** Update File: ' + file, '@@', "+test('caps', () => {});"]), undefined);
  assert.equal(patch(['*** Update File: ' + file, '@@', "-test('rejects', () => {});"]), 'TEST_DELETION_UNAPPROVED');
  assert.equal(patch(['*** Delete File: ' + file]), 'TEST_DELETION_UNAPPROVED');
  assert.equal(patch(['*** Add File: tests/extra.test.ts', "+test('x', () => {});"]), undefined);
});
