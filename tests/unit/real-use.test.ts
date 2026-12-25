// Each case reproduces a stop that a real project met while it used Forge.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildDashboardSnapshot } from '../../src/dashboard/render.ts';
import { syncHostAdapters } from '../../src/hostgen/sync.ts';
import { reviewContract } from '../../src/ledger/codex-review.ts';
import { staleMutants, uncoveredChanges } from '../../src/ledger/gate-calibration.ts';
import { rejectedReview, validPerspectiveReview } from '../../src/ledger/quality-evidence.ts';
import { runIsolationPreflight } from '../../src/security/hook-guard.ts';
import { calibrationHarness, harness, put, tempRepo } from './fixtures.ts';

const cli = join(harness, 'bin/forge.mjs');
const git = (root: string, ...args: string[]) => execFileSync('git',
  ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', ...args], {encoding:'utf8'}).trim();
const forge = (root: string, ...args: string[]) => {
  const child = spawnSync(process.execPath, [cli, ...args, '--json'], {cwd:root, encoding:'utf8', timeout:60000});
  return {status:child.status, out:JSON.parse(child.stdout)};
};

test('a new clone replaces the committed files that Forge generated, and keeps every other edit', t => {
  const root = tempRepo(t);
  git(root, 'init', '-qb', 'main');
  assert.equal(syncHostAdapters(root, harness).ok, true);
  const older = ['.forge/hooks/entry.mjs', '.claude/agents/spec-reviewer-a.md', '.claude/skills/forge-gate/SKILL.md'];
  const generated = older.map(file => readFileSync(join(root, file), 'utf8'));
  // An earlier Forge version wrote these files at another installation path, and a person committed them.
  for (const file of older) appendFileSync(join(root, file), '\n// earlier version\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Forge files');
  const newClone = () => rmSync(join(root, '.forge/cache'), {recursive:true, force:true});
  newClone();
  assert.deepEqual(syncHostAdapters(root, harness).errors ?? [], []);
  assert.deepEqual(older.map(file => readFileSync(join(root, file), 'utf8')), generated);

  // Git on Windows can write the same committed text with CRLF.
  git(root, 'checkout', '-q', '--', '.');
  newClone();
  writeFileSync(join(root, older[1]), readFileSync(join(root, older[1]), 'utf8').replaceAll('\n', '\r\n'));
  assert.deepEqual(syncHostAdapters(root, harness).errors ?? [], []);

  git(root, 'checkout', '-q', '--', '.');
  for (const file of older) {
    newClone();
    appendFileSync(join(root, file), '\n// not committed\n');
    assert.ok(syncHostAdapters(root, harness).errors?.includes(file + ': UNMANAGED_FILE_CONFLICT'), file);
    git(root, 'checkout', '-q', '--', file);
  }
  put(root, 'AGENTS.md', '# Rules of this project\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Own rules');
  newClone();
  assert.ok(syncHostAdapters(root, harness).errors?.includes('AGENTS.md: UNMANAGED_FILE_CONFLICT'));
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), '# Rules of this project\n');
});

test('a change whose ledger stayed in another clone is reported and does not fail verify or the dashboard', t => {
  const origin = tempRepo(t);
  git(origin, 'init', '-qb', 'main');
  put(origin, 'README.md', 'fixture');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'Fixture');
  assert.equal(forge(origin, 'change', 'Price every unit', '--change', 'CHG-001', '--kind', 'feature', '--check', 'node --version').status, 0);
  git(origin, 'add', 'changes/CHG-001/change.yaml', 'changes/CHG-001/exit-predicate.json');
  git(origin, 'commit', '-qm', 'Record the change');
  const clone = join(tempRepo(t), 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  const ledger = (root: string) => forge(root, 'verify').out.checks.find((c: {name:string}) => c.name === 'ledger:CHG-001');

  assert.equal(ledger(clone).exitCode, 0);
  assert.match(ledger(clone).detail, /^NOT_RECORDED_HERE/);
  const snapshot = buildDashboardSnapshot(clone, harness);
  assert.equal(snapshot.error, null);
  assert.deepEqual(snapshot.data!.items.map(i => [i.id, i.state, i.run_id]), [['CHG-001', 'MERGED', null]]);

  // A ledger that lost only a part is damage, not another clone.
  rmSync(join(origin, 'changes/CHG-001/state.json'));
  assert.equal(ledger(origin).exitCode, 1);
  // Nor does an uncommitted declaration count as a change of another clone.
  put(clone, 'changes/CHG-002/change.yaml', readFileSync(join(clone, 'changes/CHG-001/change.yaml'), 'utf8').replaceAll('CHG-001', 'CHG-002'));
  assert.equal(forge(clone, 'verify').out.checks.find((c: {name:string}) => c.name === 'ledger:CHG-002').exitCode, 1);
  // Nor one that was edited after the commit.
  appendFileSync(join(clone, 'changes/CHG-001/change.yaml'), '# edited\n');
  assert.equal(ledger(clone).exitCode, 1);
});

test('the dashboard calls a change of another clone merged only when the default branch holds its declaration', t => {
  const origin = tempRepo(t);
  git(origin, 'init', '-qb', 'main');
  const declare = (root: string, id: string, extra = '') => put(root, `changes/${id}/change.yaml`, `title: Price every unit\nchange_kind: ${extra ? 'hotfix' : 'feature'}\nrisk_tier: tier-1\n${extra}`);
  declare(origin, 'CHG-001');
  declare(origin, 'CHG-002', 'hotfix_reconciliation_debt: {reconciled: false}\n');
  declare(origin, 'CHG-003', 'hotfix_reconciliation_debt: {reconciled: true}\n');
  declare(origin, 'CHG-004');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'Merged changes');
  const clone = join(tempRepo(t), 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  // The same number can name another change on this branch.
  put(clone, 'changes/CHG-004/change.yaml', 'title: Another change\nchange_kind: feature\nrisk_tier: tier-1\n');
  declare(clone, 'CHG-005');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-qm', 'Changes of this branch');
  declare(clone, 'CHG-006');
  const states = () => Object.fromEntries(buildDashboardSnapshot(clone, harness).data!.items.map(i => [i.id, i.state]));

  assert.deepEqual(states(), {
    'CHG-001': 'MERGED', 'CHG-002': 'UNKNOWN', 'CHG-003': 'MERGED', 'CHG-004': 'UNKNOWN', 'CHG-005': 'UNKNOWN', 'CHG-006': 'UNKNOWN',
  });
  git(clone, 'remote', 'set-head', 'origin', '--delete');
  assert.equal(states()['CHG-001'], 'UNKNOWN');
});

test('the preflight asks the launching host for its hook, and every installed host when none is named', t => {
  const root = tempRepo(t);
  git(root, 'init', '-qb', 'main');
  assert.equal(syncHostAdapters(root, harness).ok, true);
  const bypasses = (env: NodeJS.ProcessEnv) => runIsolationPreflight(root, env).issues.filter(i => i.startsWith('HOOK_BYPASS_DETECTED'));
  // Codex confirms trust in its own user configuration, which this fixture does not have.
  assert.deepEqual(bypasses({CLAUDECODE:'1'}), []);
  // The Codex plugin sets the first name inside Claude Code, and a person sets the second one.
  assert.deepEqual(bypasses({CLAUDECODE:'1', CODEX_COMPANION_SESSION_ID:'x', CODEX_HOME:'/x'}), []);
  assert.match(bypasses({CODEX_SANDBOX:'1'}).join(' '), /codex:/);
  // In a plain terminal Codex counts only when its program is there to start.
  const bin = tempRepo(t), PATH = process.env.PATH;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = bin;
  assert.deepEqual(bypasses({}), []);
  chmodSync(put(bin, process.platform === 'win32' ? 'codex.exe' : 'codex', ''), 0o755);
  assert.match(bypasses({}).join(' '), /codex:/);
  assert.match(bypasses({CODEX_HOME:'/x'}).join(' '), /codex:/);
  process.env.PATH = PATH;
  assert.match(bypasses({CLAUDECODE:'1', CODEX_SANDBOX:'1'}).join(' '), /codex:/);
  rmSync(join(root, '.claude/settings.json'));
  assert.match(bypasses({CLAUDECODE:'1'}).join(' '), /claude-code: no PreToolUse hook configuration found/);
});

const review = (extra: object) => ({role:'spec-reviewer-a', review_inputs_sha256:'d', verdict:'PASS',
  digest_before:'a'.repeat(64), digest_after:'a'.repeat(64),
  perspectives:Object.fromEntries(['P1','P2','P3','P4','P5','P6'].map(p => [p, {status:'PASS', reason:'ok'}])), ...extra});
const withPerspective = (key: string, value: unknown, extra = {}) => {
  const row = review(extra);
  return {...row, perspectives:{...row.perspectives, [key]:value}};
};

test('a specification review accepts a justified N/A and a NOTE, and stops at a BLOCKER', () => {
  const passes = (row: Record<string, unknown>, phase = 'spec') => validPerspectiveReview(row, 'spec-reviewer-a', phase, 'd');
  assert.ok(passes(review({})));
  assert.ok(passes(withPerspective('P6', {status:'N/A', reason:'The project has no domain model.'})));
  assert.ok(passes(review({findings:[{perspective:'P2', severity:'NOTE', message:'Name the constant.'}]})));

  assert.equal(passes(withPerspective('P6', {status:'N/A', reason:' '})), false);
  assert.equal(passes(withPerspective('P6', 'N/A')), false);
  for (const key of ['P1', 'P3']) assert.equal(passes(withPerspective(key, {status:'N/A', reason:'Not needed.'})), false, key);
  assert.equal(passes(review({findings:[{perspective:'P3', severity:'BLOCKER', message:'No test.'}]})), false);
  assert.equal(passes(review({findings:[{perspective:'P3', message:'No severity.'}]})), false);
  for (const findings of [{perspective:'P3', severity:'BLOCKER', message:'No test.'}, 'BLOCKER: no test', [null],
    {severity:'NOTE', items:[{perspective:'P3', severity:'BLOCKER', message:'No test.'}]}]) assert.equal(passes(review({findings})), false);
  assert.ok(passes(review({findings:null})));
  const gate = review({perspectives:Object.fromEntries(['G1','G2','G3','G4','G5'].map(g => [g, g === 'G2' ? {status:'N/A', reason:'None.'} : 'PASS']))});
  assert.equal(passes(gate, 'gate'), false);
});

test('a rejected review names each failed perspective and every blocking finding', () => {
  const text = rejectedReview(withPerspective('P3', {status:'FAIL', reason:'x'}, {verdict:'FAIL', findings:[
    {perspective:'P3', severity:'BLOCKER', message:'No keyboard check.'},
    {perspective:'P5', severity:'BLOCKER', message:'Consent is missing.'},
    {perspective:'P2', severity:'NOTE', message:'Rename it.'}]}), 'spec');
  assert.match(rejectedReview(review({verdict:'FAIL', findings:'No test at all.'}), 'spec'), /No test at all\./);
  for (const part of ['P3', 'No keyboard check.', 'Consent is missing.']) assert.ok(text.includes(part), text);
  assert.ok(!text.includes('Rename it.'));
  assert.match(reviewContract('spec').join('\n'), /P2, P4, P5, P6 may be N\/A/);
  assert.doesNotMatch(reviewContract('gate').join('\n'), /N\/A/);
});

const row = {id:'units', gate_id:'pricing', check_command:'npm test', path:'src/pricing.mjs', find:'a * b', replace:'a + b',
  test:'tests/pricing.test.mjs', title:'prices every unit', failure_marker:'FAILED prices every unit', expected:'KILLED'};
const syntax = {...row, id:'syntax', find:'return a *', replace:'return ) a *', expected:'INVALID_MUTANT'};

test('a mutant whose text moved to another file is named, and changed files without a mutant are listed', t => {
  const root = tempRepo(t);
  git(root, 'init', '-qb', 'main');
  put(root, '.mutations', [row, syntax].map(r => JSON.stringify(r)).join('\n') + '\n');
  put(root, 'src/pricing.mjs', 'export function price(a, b) { return a * b; }\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Fixture');
  const base = git(root, 'rev-parse', 'HEAD');
  assert.deepEqual(staleMutants(root), []);
  assert.deepEqual(uncoveredChanges(root, base), []);

  put(root, 'src/save.mjs', 'export const save = () => fetch("/");\n');
  put(root, 'src/save.test.mjs', 'export {};\n');
  put(root, 'changes/CHG-001/change.yaml', 'status: Open\n');
  put(root, 'notes.md', 'text\n');
  appendFileSync(join(root, 'src/pricing.mjs'), 'export const zero = 0;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Save the order');
  assert.deepEqual(uncoveredChanges(root, base), ['src/save.mjs']);

  put(root, 'src/draft.mjs', 'export {};\n');
  put(root, 'src/save.mjs', 'export const save = () => fetch("/orders");\n');
  assert.deepEqual(uncoveredChanges(root, base), ['src/draft.mjs', 'src/save.mjs']);
  assert.throws(() => uncoveredChanges(root, 'f'.repeat(40)));

  put(root, 'src/pricing.mjs', "export { price } from './rules.mjs';\n");
  assert.deepEqual(staleMutants(root), ['units (src/pricing.mjs)', 'syntax (src/pricing.mjs)']);
});

test('calibration runs one baseline for each command and rejects a stale catalog before any run',
  {skip: process.platform === 'linux' && !existsSync('/usr/bin/bwrap')}, t => {
  const install = calibrationHarness(t);
  const root = tempRepo(t);
  git(root, 'init', '-qb', 'main');
  put(root, '.gitignore', '.forge/\n');
  put(root, 'package.json', {type:'module', scripts:{test:'node tests/pricing.test.mjs'}});
  put(root, 'src/pricing.mjs', 'export function price(a, b) { return a * b; }\nexport function total(a, b) { return a - -b; }\n');
  put(root, 'tests/pricing.test.mjs', "import {price, total} from '../src/pricing.mjs';\n" +
    "for (const [name, ok] of [['prices every unit', price(3, 4) === 12], ['adds', total(1, 2) === 3]]) if (!ok) { console.log('FAILED ' + name); process.exitCode = 1; }\n" +
    "console.log('ran at ' + process.hrtime.bigint());\n");
  const rows = [row, {...row, id:'total', find:'a - -b', replace:'a - b', title:'adds', failure_marker:'FAILED adds'}, syntax];
  put(root, '.mutations', rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'Fixture');
  const run = (command = 'gate-calibration') => spawnSync(process.execPath, [join(install, 'bin/forge.mjs'), command, '--json'], {cwd:root, encoding:'utf8', timeout:120000});
  // `forge init` builds the helper that the sandbox needs.
  assert.equal(run('init').status, 0);

  const measured = run();
  assert.equal(measured.status, 0, measured.stdout + measured.stderr);
  const {trials, killed} = JSON.parse(measured.stdout) as {killed:number; trials:{baseline_output_sha256:string}[]};
  assert.equal(killed, 2);
  // The output holds a clock value, so equal digests come from one run.
  assert.equal(new Set(trials.map(x => x.baseline_output_sha256)).size, 1);

  put(root, 'src/pricing.mjs', 'export const price = (a, b) => b * a;\nexport function total(a, b) { return a - -b; }\n');
  const stale = run();
  assert.equal(stale.status, 2);
  assert.match(stale.stdout, /STALE_MUTANT[^"]*units \(src\/pricing\.mjs\)[^"]*syntax/);
});
