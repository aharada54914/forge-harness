import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkDiff } from '../../src/security/diff-guard.ts';
import { HOOK_FILES, type HostKey } from '../../src/hostgen/sync.ts';

const harness = resolve(import.meta.dirname, '../..');
const NOW = Date.parse('2026-12-24T00:00:00Z');
const SUITE = "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('accepts', () => { assert.ok(accept(1)); });\ntest('rejects', () => { assert.ok(!accept(2)); });\n";
const FILE = 'tests/unit/order.test.ts';
const DECISIONS = 'ts\tphase\tdecision\n2026-12-01\tplan\tkeep it\n';

function repo(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'forge-diff-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const commit = () => { git('add', '-A', '-f'); git('commit', '-q', '--allow-empty', '-m', 'x'); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.symlinks', 'true');
  put(FILE, SUITE);
  put('src/order.ts', 'export const accept = (n: number) => n === 1;\n');
  put('package.json', JSON.stringify({ scripts: { test: 'node --test tests/unit/*.test.ts && node tests/mutations/run.ts' } }));
  put('.mutations', '{"id":"a","find":"x","expected":"KILLED"}\n{"id":"b","find":"y","expected":"KILLED"}\n');
  put('changes/CHG-001/change.yaml', 'title: one\n');
  put('changes/CHG-001/exit-predicate.json', '{"check":"npm test"}\n');
  put('changes/CHG-001/decisions.tsv', DECISIONS);
  put('changes/CHG-001/state.json', JSON.stringify({ fencing_token: 4, history: [{ to: 'SCOPING' }, { to: 'APPROVED' }] }));
  put('.github/workflows/ci.yml', 'name: CI\n');
  for (const file of [...Object.values(HOOK_FILES), '.forge/hooks/entry.mjs']) put(file, readFileSync(join(harness, file), 'utf8'));
  const base = commit();
  const codes = (approvals: unknown = []) => checkDiff({ root, base, head: commit(), approvals, now: NOW }).findings.map(f => f.code + ' ' + f.path);
  return { root, base, git, put, read, commit, codes };
}

test('a pull request that only adds or extends work passes', t => {
  const r = repo(t);
  r.put(FILE, SUITE + "test('third', () => { assert.ok(true); });\n");
  r.put('tests/unit/new.test.ts', SUITE);
  r.put('src/order.ts', 'export const accept = (n: number) => n < 2;\n');
  r.put('.mutations', r.read('.mutations') + '{"id":"c","find":"z","expected":"KILLED"}\n');
  r.put('changes/CHG-001/decisions.tsv', DECISIONS + "2026-12-02\tbuild\t'=1+1\n");
  r.put('changes/CHG-001/state.json', JSON.stringify({ fencing_token: 5, history: [{ to: 'SCOPING' }, { to: 'APPROVED' }, { to: 'DONE' }] }));
  r.put('changes/CHG-002/change.yaml', 'title: two\n');
  assert.deepEqual(r.codes(), []);
});

test('deleting, emptying or disabling a test is refused', t => {
  const refused = 'TEST_DELETION_UNAPPROVED ' + FILE;
  const edits: Array<[string, (r: ReturnType<typeof repo>) => void]> = [
    ['delete the file', r => rmSync(join(r.root, FILE))],
    ['drop one test', r => r.put(FILE, SUITE.replace(/test\('rejects'.*\n/, ''))],
    ['comment one test out', r => r.put(FILE, SUITE.replace("test('rejects'", "// test('rejects'"))],
    ['move a definition into a string', r => r.put(FILE, SUITE.replace(/test\('rejects'(.*)\n/, "const s = `test('rejects'$1`;\n"))],
    ['skip one test', r => r.put(FILE, SUITE.replace("test('rejects'", "test.skip('rejects'"))],
    ['skip through an option', r => r.put(FILE, SUITE.replace("'rejects', ", "'rejects', { skip: true }, "))],
    ['skip with a reason', r => r.put(FILE, SUITE.replace("'rejects', ", "'rejects', { skip: 'later' }, "))],
    ['run only one test', r => r.put(FILE, SUITE.replace("test('accepts'", "test.only('accepts'"))],
    ['remove every assertion', r => r.put(FILE, SUITE.replaceAll(/assert\.ok\((.*?)\);/g, 'void 0;'))],
    ['only name the assertions', r => r.put(FILE, SUITE.replaceAll(/assert\.ok\((.*?)\);/g, 'void assert.ok;'))],
    ['move it where the runner does not look', r => { mkdirSync(join(r.root, 'tests/old')); renameSync(join(r.root, FILE), join(r.root, 'tests/old/order.test.ts')); }],
    ['give it a name the runner does not match', r => renameSync(join(r.root, FILE), join(r.root, 'tests/unit/order.ts'))],
    ['hide it behind a leading dot', r => renameSync(join(r.root, FILE), join(r.root, 'tests/unit/.order.test.ts'))],
    ['reduce it while renaming it', r => { rmSync(join(r.root, FILE)); r.put('tests/unit/orders.test.ts', SUITE.replace("test('rejects'", "// test('rejects'")); }],
  ];
  for (const [name, edit] of edits) {
    const r = repo(t);
    edit(r);
    assert.deepEqual(r.codes(), [refused], name);
  }
});

test('a test in another language keeps its assertions', t => {
  const r = repo(t);
  const file = 'tests/unit/test_order.py';
  const body = 'import unittest\nfrom helpers import assert_order\nclass T(unittest.TestCase):\n    def test_a(self):\n        ';
  r.put(file, body + 'self.assertEqual(1, 1)\n        assert_order(1)\n');
  const base = r.commit();
  const codes = (text: string) => { r.put(file, body + text); return checkDiff({ root: r.root, base, head: r.commit(), approvals: [], now: NOW }).findings.map(f => f.code); };
  assert.deepEqual(codes('assert 1 == 1\n'), []);
  assert.deepEqual(codes('pass\n'), ['TEST_DELETION_UNAPPROVED']);
});

test('a test replaced by a symbolic link counts as deleted', { skip: process.platform === 'win32' }, t => {
  const r = repo(t);
  rmSync(join(r.root, FILE));
  symlinkSync('../../src/order.ts', join(r.root, FILE));
  assert.deepEqual(r.codes(), ['TEST_DELETION_UNAPPROVED ' + FILE]);
});

test('a test renamed beside its old place with the same cases passes', t => {
  const r = repo(t);
  renameSync(join(r.root, FILE), join(r.root, 'tests/unit/orders.test.ts'));
  assert.deepEqual(r.codes(), []);
});

test('only a complete, current approval that is already on the base branch permits the change', t => {
  const r = repo(t);
  const approval = { path: FILE, git_blob_sha: r.git('rev-parse', r.base + ':' + FILE), reason: 'replaced', replacement_ref: 'tests/unit/new.test.ts',
    negative_parity_verified: true, approved_by: 'owner', expires_at: '2027-01-01T00:00:00Z' };
  rmSync(join(r.root, FILE));
  // An approval that arrives in the same pull request approves nothing.
  r.put('.forge/approved-test-retirements.json', JSON.stringify([approval]));
  assert.deepEqual(r.codes(), ['TEST_DELETION_UNAPPROVED ' + FILE]);
  assert.deepEqual(r.codes([approval]), []);
  assert.deepEqual(r.codes({ retirements: [approval] }), []);
  for (const [key, value] of Object.entries({ path: 'tests/unit/x.test.ts', git_blob_sha: '0'.repeat(40), reason: ' ', replacement_ref: '',
    negative_parity_verified: 'yes', approved_by: undefined, expires_at: '2026-12-23T00:00:00Z' }))
    assert.deepEqual(r.codes([{ ...approval, [key]: value }]), ['TEST_DELETION_UNAPPROVED ' + FILE], key);
  assert.deepEqual(r.codes([approval, approval]), ['TEST_DELETION_UNAPPROVED ' + FILE], 'an ambiguous approval');
});

test('the test command and the planted faults may grow but not shrink', t => {
  const r = repo(t);
  r.put('package.json', JSON.stringify({ scripts: { test: 'node lint.mjs && node --test tests/unit/*.test.ts && node tests/mutations/run.ts' } }));
  assert.deepEqual(r.codes(), []);
  for (const script of ['true', 'node --test tests/unit/*.test.ts', 'node --test tests/unit/*.test.ts && node tests/mutations/run.ts || true',
    ...['exit 0', 'exec node -v', 'node a; exit 0', 'node $(x)'].map(first => first + ' && node --test tests/unit/*.test.ts && node tests/mutations/run.ts')]) {
    r.put('package.json', JSON.stringify({ scripts: { test: script } }));
    assert.deepEqual(r.codes(), ['TEST_COMMAND_REDUCED package.json'], script);
  }
  r.put('package.json', '{');
  assert.deepEqual(r.codes(), ['TEST_COMMAND_REDUCED package.json']);
  r.git('checkout', '-q', r.base, '--', 'package.json');
  for (const catalog of ['{"id":"a","find":"x","expected":"KILLED"}\n', '', r.read('.mutations').replace('"KILLED"', '"SURVIVED"')]) {
    r.put('.mutations', catalog);
    assert.deepEqual(r.codes(), ['PLANTED_FAULT_REMOVED .mutations'], catalog);
  }
});

test('recorded ledger entries cannot be rewritten', t => {
  const at = (file: string) => 'changes/CHG-001/' + file;
  const edits: Array<[string, string, string | null]> = [
    ['an earlier decision changes', 'decisions.tsv', DECISIONS.replace('keep', 'drop')],
    ['a decision disappears', 'decisions.tsv', DECISIONS.split('\n')[0] + '\n'],
    ['a new row starts a spreadsheet formula', 'decisions.tsv', DECISIONS + '2026-12-02\tbuild\t=1+1\n'],
    ['the exit condition changes', 'exit-predicate.json', '{"check":"true"}\n'],
    ['the change record disappears', 'change.yaml', null],
    ['the state moves back', 'state.json', JSON.stringify({ fencing_token: 3, history: [{ to: 'SCOPING' }, { to: 'APPROVED' }] })],
    ['the history is rewritten', 'state.json', JSON.stringify({ fencing_token: 5, history: [{ to: 'SCOPING' }, { to: 'DONE' }] })],
    ['the state is unreadable', 'state.json', '{'],
  ];
  for (const [name, file, body] of edits) {
    const r = repo(t);
    if (body === null) rmSync(join(r.root, at(file)));
    else r.put(at(file), body);
    assert.deepEqual(r.codes(), ['CONTROL_PLANE_TAMPERING ' + at(file)], name);
  }
  const r = repo(t);
  r.put(at('.epochs/epoch-9.json'), '{}');
  r.put(at('state.lock/owner.json'), '{}');
  assert.deepEqual(r.codes(), ['CONTROL_PLANE_TAMPERING ' + at('.epochs/epoch-9.json'), 'CONTROL_PLANE_TAMPERING ' + at('state.lock/owner.json')]);
});

test('a hook registration may cover more tools but cannot be removed or loosened', t => {
  for (const [host, file] of Object.entries(HOOK_FILES) as Array<[HostKey, string]>) {
    const refused = ['CONTROL_PLANE_TAMPERING ' + file];
    const r = repo(t);
    const original = r.read(file);
    const group = host === 'antigravity' ? 'forge-guard' : 'hooks';
    const event = host === 'copilot' ? 'preToolUse' : 'PreToolUse';
    const change = (edit: (config: any, entry: any) => void) => {
      const config = JSON.parse(original);
      edit(config, config[group][event][0]);
      r.put(file, JSON.stringify(config));
      return r.codes();
    };
    assert.deepEqual(change((c, _) => { c[group][event].push({ note: 'another hook' }); }), [], file);
    assert.deepEqual(change(c => { delete c[group][event]; }), refused, file);
    assert.deepEqual(change(c => { c[group][event].unshift({ note: 'first' }); }), refused, file);
    assert.deepEqual(change(c => { c.disableAllHooks = true; }), refused, file);
    assert.deepEqual(change((_, entry) => { (entry.hooks?.[0] ?? entry).timeout = 0; }), refused, file);
    assert.deepEqual(change((_, entry) => { const h = entry.hooks?.[0] ?? entry; h[h.bash ? 'bash' : 'command'] = 'true'; }), refused, file);
    if (host === 'antigravity') assert.deepEqual(change(c => { c[group].enabled = false; }), refused);
    if (host === 'claude-code' || host === 'codex') {
      assert.deepEqual(change((_, entry) => { entry.matcher += '|NewTool'; }), []);
      assert.deepEqual(change((_, entry) => { entry.matcher = '.*'; }), []);
      for (const matcher of ['Bash', '', 'x(y|' + JSON.parse(original)[group][event][0].matcher + '|y)', JSON.parse(original)[group][event][0].matcher + '|['])
        assert.deepEqual(change((_, entry) => { entry.matcher = matcher; }), refused, matcher);
    }
    r.put(file, '{');
    assert.deepEqual(r.codes(), refused, file);
    rmSync(join(r.root, file));
    assert.deepEqual(r.codes(), refused, file);
  }
  const r = repo(t);
  r.put('.claude/settings.local.json', '{"disableAllHooks":true}');
  renameSync(join(r.root, '.codex/hooks.json'), join(r.root, '.codex/hooks.old.json'));
  rmSync(join(r.root, '.forge/hooks/entry.mjs'));
  rmSync(join(r.root, '.github/workflows/ci.yml'));
  assert.deepEqual(r.codes(), ['.claude/settings.local.json', '.codex/hooks.json', '.forge/hooks/entry.mjs', '.github/workflows/ci.yml'].map(f => 'CONTROL_PLANE_TAMPERING ' + f));
});

test('every constant way to switch a test off is refused, and a platform condition is not', t => {
  const r = repo(t);
  const off = (from: string, to: string) => {
    assert.ok(SUITE.includes(from), from);
    r.put(FILE, SUITE.replace(from, to));
    return r.codes();
  };
  for (const options of ['{ skip: 1 }', '{ skip: -1 }', '{ skip: !0 }', '{ skip: !false }', '{ skip: (true) }', '{ skip: Boolean(1) }', '{ skip: true as boolean }',
    "{ skip: 'later' }", '{ skip: `later` }', '{ skip: 1 + 1 }', '{ skip }', "{ 'skip': true }", "{ ['skip']: true }", '{ todo: true }', '{ only: true }'])
    assert.deepEqual(off("'rejects', ", `'rejects', ${options}, `), ['TEST_DELETION_UNAPPROVED ' + FILE], options);
  for (const start of ['t => { t.skip();', 't => { t.todo();', "t => { t['skip']();", 't => { t.skip?.();', 'function (own) { own.skip();', '({ skip }) => { skip();'])
    assert.deepEqual(off("'rejects', () => {", `'rejects', ${start}`), ['TEST_DELETION_UNAPPROVED ' + FILE], start);
  assert.deepEqual(off("test('rejects', ", "const off = { skip: true };\ntest('rejects', off, "), ['TEST_DELETION_UNAPPROVED ' + FILE]);
  for (const options of ["{ skip: process.platform === 'win32' }", "{ skip: win && 'Windows starts scripts differently' }", '{ skip: false }', '{ skip: !true }', '{ timeout: 5 }'])
    assert.deepEqual(off("'rejects', ", `'rejects', ${options}, `), [], options);
  for (const start of ['t => { t.assert.deepEqual(page(), { skip: 10 });', "t => { t.mock.method(o, 'x', items => items.skip(1));"])
    assert.deepEqual(off("'rejects', () => {", `'rejects', ${start}`), [], start);
  for (const value of ["{ only: 'files' }", '{ skip: 10, take: 5 }', '{ todo: [] }', "x ? 'skip' : y", 'page(1, skip, 2)', 'items.skip(2)', '(({ skip }) => skip)(o)'])
    assert.deepEqual(off('accept(1)', `accept(${value})`), [], value);
});

test('a helper without tests or assertions may be removed', t => {
  const r = repo(t);
  r.put('tests/fixtures/old.sh', 'echo hi\n');
  const base = r.commit();
  rmSync(join(r.root, 'tests/fixtures/old.sh'));
  assert.deepEqual(checkDiff({ root: r.root, base, head: r.commit(), approvals: [], now: NOW }).findings, []);
});

test('the old test script has to run in full, in order and without new shell syntax', t => {
  const r = repo(t);
  const old = 'node --test tests/unit/*.test.ts && node tests/mutations/run.ts';
  const codes = (script: string) => { r.put('package.json', JSON.stringify({ scripts: { test: script } })); return r.codes(); };
  assert.deepEqual(codes(`npm run lint && ${old} && node --test "tests/web/*.test.ts"`), []);
  for (const script of ['node tests/mutations/run.ts && node --test tests/unit/*.test.ts', `node -v # && ${old}`, `node -v ' && ${old} && node '`,
    `node -v \\ && ${old}`, `${old} && true`, `NODE_OPTIONS=--check ${old}`, `node a\n${old}`])
    assert.deepEqual(codes(script), ['TEST_COMMAND_REDUCED package.json'], script);
  r.git('checkout', '-q', r.base, '--', 'package.json');
  r.put('.npmrc', '# exact versions\nsave-exact=true\n\nengine-strict = true\n');
  assert.deepEqual(r.codes(), []);
  for (const line of ['node-options=--test-name-pattern=none', ' script-shell = /usr/bin/true', '"node-options"=--check',
    String.raw`"script\u002dshell"=/usr/bin/true`, 'globalconfig=./other', 'save-exact=true\rscript-shell=/usr/bin/true']) {
    r.put('.npmrc', line + '\n');
    assert.deepEqual(r.codes(), ['TEST_COMMAND_REDUCED .npmrc'], line);
  }
});

test('project settings that can switch off a hook need an approval for their exact content', t => {
  const r = repo(t);
  for (const file of ['.claude/settings.local.json', '.codex/config.toml']) {
    r.put(file, '# settings\n');
    const refused = ['CONTROL_PLANE_TAMPERING ' + file];
    assert.deepEqual(r.codes(), refused);
    const approval = { path: file, git_blob_sha: r.git('hash-object', file), reason: 'team setting', replacement_ref: 'none', approved_by: 'dana',
      expires_at: '2027-01-01T00:00:00Z', negative_parity_verified: true };
    const head = r.commit();
    const after = (base: string) => checkDiff({ root: r.root, base, head: r.commit(), approvals: [approval], now: NOW }).findings.length;
    assert.equal(after(r.base), 0);
    r.put(file, '# other settings\n');
    assert.equal(after(r.base), 1);
    assert.equal(after(head), 1, 'the approval of the first content does not cover a later rewrite');
    rmSync(join(r.root, file));
    assert.equal(after(head), 0);
  }
});

test('an approval never covers a link, because the content behind it can change later', { skip: process.platform === 'win32' }, t => {
  const r = repo(t);
  for (const [file, code] of [['.codex/config.toml', 'CONTROL_PLANE_TAMPERING'], ['.npmrc', 'TEST_COMMAND_REDUCED']]) {
    symlinkSync('elsewhere', join(r.root, file));
    const head = r.commit();
    const approval = { path: file, git_blob_sha: r.git('rev-parse', head + ':' + file), reason: 'x', replacement_ref: 'x', approved_by: 'dana',
      expires_at: '2027-01-01T00:00:00Z', negative_parity_verified: true };
    assert.deepEqual(r.codes([approval]), [code + ' ' + file]);
    rmSync(join(r.root, file));
  }
});

test('a name that differs only in case cannot stand in for a protected file', t => {
  const r = repo(t);
  r.git('config', 'core.ignorecase', 'false');
  for (const file of ['.NPMRC', 'Package.json', '.Mutations', '.CLAUDE/settings.json', '.claude/\u017fettings.json', '.claude/Settings.local.json',
    '.Codex/config.toml', '.FORGE/approved-test-retirements.json', '.forge/hooks/Entry.mjs']) {
    r.git('read-tree', r.base);
    r.git('update-index', '--add', '--cacheinfo', '100644,' + r.git('rev-parse', r.base + ':package.json') + ',' + file);
    r.git('commit', '-q', '-m', 'x');
    const added = r.git('rev-parse', 'HEAD');
    const approval = { path: file, git_blob_sha: r.git('rev-parse', added + ':' + file), reason: 'x', replacement_ref: 'x', approved_by: 'dana',
      expires_at: '2027-01-01T00:00:00Z', negative_parity_verified: true };
    const codes = (base: string, head: string, approvals: unknown[]) =>
      checkDiff({ root: r.root, base, head, approvals, now: NOW }).findings.map(f => f.code + ' ' + f.path);
    const refused = ['CONTROL_PLANE_TAMPERING ' + file];
    assert.deepEqual(codes(r.base, added, []), refused);
    assert.deepEqual(codes(r.base, added, [approval]), []);
    r.git('update-index', '--cacheinfo', '100644,' + r.git('rev-parse', r.base + ':.mutations') + ',' + file);
    r.git('commit', '-q', '-m', 'x');
    const rewritten = r.git('rev-parse', 'HEAD');
    assert.deepEqual(codes(added, rewritten, []), refused, 'rewrite ' + file);
    assert.deepEqual(codes(added, rewritten, [approval]), refused, 'rewrite under the first approval ' + file);
    assert.deepEqual(codes(rewritten, r.base, []), file === '.forge/hooks/Entry.mjs' ? refused : [], 'remove ' + file);
    const removal = { ...approval, git_blob_sha: r.git('rev-parse', rewritten + ':' + file) };
    assert.deepEqual(codes(rewritten, r.base, [removal]), [], 'approved removal ' + file);
    assert.deepEqual(checkDiff({ root: r.root, base: added, head: rewritten, approvals: [], now: NOW }).review, [file]);
  }
});

test('a guard file that is also a test cannot be renamed to a name that differs only in case', t => {
  const r = repo(t);
  r.git('config', 'core.ignorecase', 'false');
  const [from, to] = ['.forge/hooks/a.test.mjs', '.forge/hooks/A.test.mjs'];
  r.put(from, SUITE);
  const base = r.commit();
  r.git('update-index', '--force-remove', from);
  r.git('update-index', '--add', '--cacheinfo', '100644,' + r.git('rev-parse', base + ':' + from) + ',' + to);
  r.git('commit', '-q', '-m', 'x');
  const { findings } = checkDiff({ root: r.root, base, head: r.git('rev-parse', 'HEAD'), approvals: [], now: NOW });
  assert.deepEqual(findings.map(f => f.code + ' ' + f.path), ['CONTROL_PLANE_TAMPERING ' + to, 'TEST_DELETION_UNAPPROVED ' + from]);
});

test('a planted fault keeps its content', t => {
  const r = repo(t);
  const [first] = r.read('.mutations').split('\n');
  const catalog = r.git('show', r.base + ':.mutations');
  const { id, path, find, title } = JSON.parse(first);
  const win32 = { id: id + '-windows', path, find, replace: '}{', title };
  for (const change of [{ find: 'import' }, { replace: '}{' }, { test: 'tests/unit/other.test.ts' }, { failure_marker: 'x' }, { win32: null }, { win32 }]) {
    r.put('.mutations', catalog.replace(first, () => JSON.stringify({ ...JSON.parse(first), ...change })) + '\n');
    assert.deepEqual(r.codes(), ['PLANTED_FAULT_REMOVED .mutations'], JSON.stringify(change));
  }
  r.put('.mutations', catalog + '\n' + JSON.stringify({ ...JSON.parse(first), id: id + '-new', win32: null }) + '\n');
  assert.deepEqual(r.codes(), [], 'a new fault may leave Windows out');
});

test('Claude Code settings keep their environment and the files that sandboxed commands may not write', t => {
  const r = repo(t);
  const file = HOOK_FILES['claude-code'];
  const put = (extra: object) => { r.put(file, JSON.stringify({ ...JSON.parse(r.git('show', r.base + ':' + file)), ...extra })); return r.commit(); };
  const sandbox = (...denyWrite: string[]) => ({ sandbox: { filesystem: { denyWrite } } });
  const count = (base: string, head: string) => checkDiff({ root: r.root, base, head, approvals: [], now: NOW }).findings.length;
  const plain = put({ sandbox: undefined });
  const base = put(sandbox('./AGENTS.md'));
  assert.equal(count(plain, base), 0);
  assert.equal(count(base, put(sandbox('/etc', './AGENTS.md'))), 0);
  assert.equal(count(base, put(sandbox('/etc'))), 1);
  assert.equal(count(base, put({ ...sandbox('./AGENTS.md'), env: { PATH: './bin' } })), 1);
});

test('an approval list that a later check could not read is refused', t => {
  const r = repo(t);
  for (const body of ['{', '"x"']) {
    r.put('.forge/approved-test-retirements.json', body);
    assert.deepEqual(r.codes(), ['CONTROL_PLANE_TAMPERING .forge/approved-test-retirements.json'], body);
  }
  rmSync(join(r.root, '.forge/approved-test-retirements.json'));
  r.put('.forge/approved-test-retirements.json/list', '[]');
  assert.deepEqual(r.codes(), ['CONTROL_PLANE_TAMPERING .forge/approved-test-retirements.json/list']);
});

test('a deletion cannot hide behind a second common ancestor, and a conflict is refused', t => {
  const r = repo(t);
  const run = (target: string, head: string) => spawnSync(process.execPath, [join(harness, '.github/workflows/scripts/check-diff.mjs'), target, head], { cwd: r.root, encoding: 'utf8' });
  const on = (start: string, edit: () => void) => { r.git('checkout', '-q', '--detach', start); edit(); return r.commit(); };
  const merge = (first: string, second: string) => { r.git('checkout', '-q', '--detach', first); r.git('merge', '-q', '--no-ff', '-m', 'm', second); return r.git('rev-parse', 'HEAD'); };
  const added = 'tests/unit/security.test.ts';
  const one = on(r.base, () => r.put('one.txt', '1'));
  const two = on(r.base, () => r.put(added, SUITE));
  const main = merge(one, two);
  for (const [a, b] of [[one, two], [two, one]]) {
    const crossed = on(a, () => r.put('a.txt', a));
    const joined = merge(crossed, b);
    assert.equal(run(main, joined).status, 0);
    const head = on(joined, () => rmSync(join(r.root, added)));
    assert.equal(r.git('merge-base', '--all', main, head).split('\n').length, 2);
    const result = run(main, head);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /TEST_DELETION_UNAPPROVED/);
  }
  const conflict = run(on(r.base, () => r.put('one.txt', 'a')), on(r.base, () => r.put('one.txt', 'b')));
  assert.equal(conflict.status, 1);
  assert.match(conflict.stdout, /^::error::.*conflict/m);
});

test('changes to the definition of a check are pointed out to the reviewer without failing', t => {
  const r = repo(t);
  r.put('.github/workflows/ci.yml', 'name: CI\non: push\n');
  r.put('.forge/approved-test-retirements.json', '[]');
  r.put('src/order.ts', '');
  const result = checkDiff({ root: r.root, base: r.base, head: r.commit(), approvals: [], now: NOW });
  assert.deepEqual(result, { findings: [], review: ['.forge/approved-test-retirements.json', '.github/workflows/ci.yml'] });
});

test('the CI entry point compares with the common ancestor and escapes names that a pull request chose', { skip: process.platform === 'win32' }, t => {
  const r = repo(t);
  const script = join(harness, '.github/workflows/scripts/check-diff.mjs');
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: r.root, encoding: 'utf8' });
  const name = 'tests/unit/a\n::error::b%.test.ts';
  r.put(name, SUITE);
  const base = r.commit();
  assert.equal(run(base, base).status, 0);
  rmSync(join(r.root, name));
  const head = r.commit();
  const failed = run(base, head);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /^::error file=tests\/unit\/a%0A%3A%3Aerror%3A%3Ab%25\.test\.ts::TEST_DELETION_UNAPPROVED/m);
  assert.doesNotMatch(failed.stdout, /^::error::b/m);
  // Work that reached the base branch after the pull request started is not a deletion by the pull request.
  r.git('checkout', '-q', '--detach', r.base);
  r.put('src/order.ts', 'export {};\n');
  assert.equal(run(base, r.commit()).status, 0);
  for (const args of [[], [base], [base, 'HEAD'], [base, '0'.repeat(40)], ['--help', head]])
    assert.notEqual(run(...args).status, 0, args.join(' '));
  r.git('checkout', '-q', '--detach', base);
  r.put('.forge/approved-test-retirements.json', '{');
  assert.notEqual(run(r.commit(), head).status, 0, 'an unreadable approval list');
});
