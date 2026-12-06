import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readState } from '../../src/ledger/epoch-store.ts';
import { readDecisionRows } from '../../src/ledger/worktree-digest.ts';
import { validateAgainstSchemaFile } from '../../src/pure/schema-validator.ts';
import { parseYaml } from '../../src/packs/yaml.ts';
import { adrBlockers } from '../../src/overdrive/adr-brief.ts';
import { harness, put, readyToShip, tempRepo } from './fixtures.ts';

const entry = join(harness, 'bin/forge.mjs');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FORGE_TLA2TOOLS_JAR'));

function forge(root: string, args: string[], expected: number) {
  const child = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', input: '', env, timeout: 120000 });
  assert.equal(child.status, expected, args.join(' ') + '\n' + child.stdout + '\n' + child.stderr);
  return JSON.parse(child.stdout);
}

const codes = (r: { diagnostic?: { findings: { code: string }[] }; findings?: { code: string }[] }) =>
  (r.diagnostic?.findings ?? r.findings ?? []).map(f => f.code);

function gitRepo(t: TestContext) {
  const root = tempRepo(t);
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Pharmacist');
  git('config', 'user.email', 'rx@localhost');
  writeFileSync(join(root, '.gitignore'), '/changes/\n/.forge/\n');
  git('add', '-A');
  git('commit', '-qm', 'Baseline');
  return root;
}

const pharmacy = (machine: Record<string, unknown> = {}) => ({
  schema: 'domain-graph/v1',
  meta: { version: '1.0.0', tier: 'standard', status: 'Draft' },
  contexts: [{
    id: 'dispensing', name: 'Dispensing', responsibility: 'Prescription intake and dispensing.',
    terms: [{ canonical: 'Prescription', definition: 'A signed order to dispense medicine.' }],
    aggregates: [{ id: 'prescription', root: 'Prescription', invariants: ['A voided prescription is never dispensed.'], data_classifications: ['PII'], retention_policy: '5y' }],
  }],
  concepts: [{ id: 'prescription', context_id: 'dispensing', definition: 'The order a pharmacist dispenses against.' }],
  relations: [],
  state_machines: [{
    id: 'prescription', aggregate_id: 'prescription', initial: 'DRAFT', formal_verification: 'optional',
    states: ['DRAFT', 'ISSUED', 'DISPENSED', 'VOIDED'],
    transitions: [
      { from: 'DRAFT', event: 'issue', to: 'ISSUED' },
      { from: 'ISSUED', event: 'dispense', to: 'DISPENSED', guard: 'stock-available' },
      { from: 'DRAFT', event: 'void', to: 'VOIDED' },
      { from: 'ISSUED', event: 'void', to: 'VOIDED' },
    ],
    terminal_states: ['DISPENSED', 'VOIDED'],
    ...machine,
  }],
});

test('domain validate proves AG EF Terminal and names the abandonment trap with a witness path', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  assert.deepEqual(codes(forge(root, ['domain', 'validate'], 0)), []);
  const base = pharmacy().state_machines[0];
  put(root, 'domain/domain.yaml', pharmacy({
    states: [...base.states, 'ON_HOLD'], transitions: [...base.transitions, { from: 'ISSUED', event: 'hold', to: 'ON_HOLD' }],
  }));
  const trapped = forge(root, ['domain', 'validate'], 1);
  const finding = trapped.findings.find((f: { code: string }) => f.code === 'DOMAIN_TERMINAL_UNREACHABLE');
  assert.match(finding.message, /"prescription".*"ON_HOLD".*DRAFT -> ISSUED -> ON_HOLD/);
  put(root, 'domain/domain.yaml', pharmacy({ terminal_states: ['ARCHIVED'] }));
  assert.ok(codes(forge(root, ['domain', 'validate'], 1)).includes('DOMAIN_UNKNOWN_STATE'));
});

test('domain codegen fails closed on a draft graph, generates pure modules, and detects drift byte for byte', async t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  assert.deepEqual(codes(forge(root, ['domain', 'codegen'], 2)), ['DOMAIN_NOT_LOCKED']);
  assert.equal(existsSync(join(root, 'domain/generated')), false);
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 1)), ['DOMAIN_CODEGEN_DRIFT']);
  const generated = forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  assert.deepEqual(generated.files.map((f: { path: string }) => f.path), ['domain/generated/prescription.machine.ts', 'domain/generated/index.ts']);
  forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 0);
  const file = join(root, 'domain/generated/prescription.machine.ts');
  const source = readFileSync(file, 'utf8');
  assert.doesNotMatch(source, /^import |\/\/|\/\*/m);
  const machine = await import(pathToFileURL(file).href);
  assert.deepEqual(machine.PRESCRIPTION_TERMINAL_STATES, ['DISPENSED', 'VOIDED']);
  assert.deepEqual(machine.transitionPrescription({ status: 'DRAFT' }, { type: 'issue' }), { ok: true, state: { status: 'ISSUED' } });
  assert.deepEqual(machine.transitionPrescription({ status: 'ISSUED' }, { type: 'dispense' }),
    { ok: false, code: 'GUARD_REJECTED', from: 'ISSUED', event: 'dispense' });
  assert.deepEqual(machine.transitionPrescription({ status: 'ISSUED' }, { type: 'dispense' }, { 'stock-available': () => true }),
    { ok: true, state: { status: 'DISPENSED' } });
  assert.deepEqual(machine.transitionPrescription({ status: 'VOIDED' }, { type: 'issue' }),
    { ok: false, code: 'INVALID_TRANSITION', from: 'VOIDED', event: 'issue' });
  writeFileSync(file, source.replace("'ISSUED'", "'ISSUEd'"));
  const drift = forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 1);
  assert.deepEqual(drift.diagnostic.findings.map((f: { file: string }) => f.file), ['domain/generated/prescription.machine.ts']);
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  put(root, 'domain/generated/handwritten.ts', 'export const x = 1;\n');
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 1)), ['DOMAIN_CODEGEN_DRIFT']);
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  assert.equal(existsSync(join(root, 'domain/generated/handwritten.ts')), false);
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--out', '../escape', '--allow-draft'], 2)), ['DOMAIN_CODEGEN_OUT_OF_REPO']);
});

test('verify --scope ddd includes the generated-code drift gate', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  const clean = forge(root, ['verify', '--scope', 'ddd'], 0);
  assert.deepEqual(clean.checks.map((c: { name: string }) => c.name), ['domain', 'domain-codegen']);
  put(root, 'domain/generated/index.ts', 'export {};\n');
  const drifted = forge(root, ['verify', '--scope', 'ddd'], 1);
  assert.equal(drifted.checks.find((c: { name: string }) => c.name === 'domain-codegen').exitCode, 1);
});

test('audit-boundary passes generated modules and catches the pharmacy repository-layer state leak', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  put(root, 'src/app/service.ts', "import { transitionPrescription } from '../../domain/generated/index.ts';\nexport const issue = () => transitionPrescription({ status: 'DRAFT' }, { type: 'issue' });\n");
  const clean = forge(root, ['domain', 'audit-boundary'], 0);
  assert.equal(clean.alignment.matched.length, 4);
  assert.deepEqual(clean.alignment.missing_in_code, []);
  put(root, 'src/repositories/prescription-repository.ts', [
    "import type { Pool } from 'pg';",
    'export async function pending(db: Pool) {',
    "  return db.query(\"SELECT * FROM prescriptions WHERE status = 'DRAFT' AND clinic_id = $1\", [1]);",
    '}',
    'export function voidIt(rx: { status: string }) {',
    "  rx.status = 'VOIDED';",
    '}',
    "export const label = 'status DRAFT is shown as a badge';",
  ].join('\n'));
  put(root, 'src/repositories/prescription-repository.test.ts', "export const q = \"UPDATE rx SET status = 'VOIDED'\";\n");
  const leak = forge(root, ['domain', 'audit-boundary'], 1);
  const scattered = leak.diagnostic.findings.filter((f: { code: string }) => f.code === 'SCATTERED_STATE_TRANSITION');
  assert.deepEqual(scattered.map((f: { file: string; line: number }) => [f.file, f.line]),
    [['src/repositories/prescription-repository.ts', 3], ['src/repositories/prescription-repository.ts', 6]]);
});

test('audit-boundary flags impure domain code and transitions that disagree with domain.yaml', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  put(root, 'src/domain/prescription.ts', [
    "import type { Pool } from 'pg';",
    "import { readFileSync } from 'node:fs';",
    "export const PRESCRIPTION_MACHINE_ID = 'prescription' as const;",
    "export type Rx = { status: 'DRAFT' | 'ISSUED' | 'DISPENSED' | 'VOIDED' | 'ON_HOLD' };",
    'export function next(state: Rx, event: { type: string }) {',
    '  switch (state.status) {',
    "    case 'DRAFT':",
    "      if (event.type === 'issue') return { status: 'ISSUED', at: Date.now() };",
    "      if (event.type === 'void') return { status: 'VOIDED' };",
    '      break;',
    "    case 'ISSUED':",
    "      if (event.type === 'hold') return { ok: true, state: { status: 'ON_HOLD' } };",
    "      if (event.type === 'void') return { ok: false, code: 'NO' };",
    '  }',
    '  return state;',
    '}',
    'export const seed = () => process.env.SEED ?? readFileSync;',
  ].join('\n'));
  const audit = forge(root, ['domain', 'audit-boundary'], 1);
  const found = codes(audit).sort();
  assert.deepEqual(found, ['IMPURE_DOMAIN_CALL', 'IMPURE_DOMAIN_CALL', 'IMPURE_DOMAIN_IMPORT', 'MISSING_CODE_TRANSITION', 'MISSING_CODE_TRANSITION',
    'UNDOCUMENTED_CODE_TRANSITION']);
  assert.deepEqual(audit.alignment.undocumented_in_code.map((t: { from: string; event: string; to: string; line: number }) => [t.from, t.event, t.to, t.line]),
    [['ISSUED', 'hold', 'ON_HOLD', 12]]);
  assert.deepEqual(audit.alignment.missing_in_code.map((t: { event: string; from: string }) => t.from + ':' + t.event), ['ISSUED:dispense', 'ISSUED:void']);
  assert.deepEqual(audit.alignment.matched.map((t: { event: string; from: string }) => t.from + ':' + t.event), ['DRAFT:issue', 'DRAFT:void']);
});

const RX_TLA = (extra = '') => [
  '---- MODULE Rx ----',
  'VARIABLE state',
  'Init == state = "DRAFT"',
  'Issue == state = "DRAFT" /\\ state\' = "ISSUED"',
  'Hold == state = "ISSUED" /\\ state\' = "ON_HOLD"',
  'Dispense == state = "ISSUED" /\\ state\' = "DISPENSED"',
  'Next == Issue \\/ Hold \\/ Dispense',
  'TypeOK == state \\in {"DRAFT", "ISSUED", "ON_HOLD", "DISPENSED"}',
  extra,
  '====',
  '',
].join('\n');

test('statechart --terminal reports mid-flow abandonment as BROKEN_UNSOUND with a witness path', t => {
  const root = tempRepo(t);
  put(root, 'specs/rx.tla', RX_TLA());
  put(root, 'specs/rx.cfg', 'INIT Init\nNEXT Next\nINVARIANT TypeOK\nCHECK_DEADLOCK FALSE\n');
  assert.equal(forge(root, ['domain', 'statechart', 'specs/rx.tla'], 0).verdict, 'PASS');
  const trapped = forge(root, ['statechart', 'specs/rx.tla', '--terminal', 'DISPENSED'], 1);
  assert.equal(trapped.verdict, 'BROKEN_UNSOUND');
  assert.deepEqual(trapped.violations, ['TerminalReachability']);
  assert.match(trapped.markdown, /終端に到達不能 \(TerminalReachability\): ON_HOLD — 経路 DRAFT → ISSUED → ON_HOLD/);
  assert.match(trapped.mermaid, /BROKEN_UNSOUND 検査失敗 TerminalReachability/);
  assert.equal(forge(root, ['statechart', 'specs/rx.tla', '--terminal', 'DISPENSED,ON_HOLD'], 0).verdict, 'PASS');
  put(root, 'domain/domain.yaml', pharmacy({ id: 'rx' }));
  assert.deepEqual(forge(root, ['statechart', 'specs/rx.tla'], 1).violations, ['TerminalReachability']);
  put(root, 'specs/declared.tla', RX_TLA('TERMINAL_STATES == {"DISPENSED"}').replace('MODULE Rx', 'MODULE Declared'));
  assert.deepEqual(forge(root, ['statechart', 'specs/declared.tla'], 1).violations, ['Deadlock', 'TerminalReachability']);
});

test('statechart resource exhaustion fails closed as RESOURCE_EXHAUSTED and never PASS', t => {
  const root = tempRepo(t);
  put(root, 'specs/wide.tla', [
    '---- MODULE Wide ----', 'VARIABLES x, y', 'Init == x \\in 0..300 /\\ y \\in 0..300', "Next == x' = x /\\ y' = y",
    'TypeOK == x >= 0', '====', '',
  ].join('\n'));
  const r = forge(root, ['domain', 'statechart', 'specs/wide.tla'], 2);
  assert.equal(r.verdict, 'RESOURCE_EXHAUSTED');
  assert.deepEqual(codes(r), ['VERIFICATION_RESOURCE_EXHAUSTED']);
  assert.equal(r.gateCalibrationVerified, false);
});

test('Mini-ADR ledger: provisional work continues, one-way doors wait, overrides block verify until reconciled', t => {
  const root = gitRepo(t);
  assert.equal(forge(root, ['plan', 'Void prescriptions safely'], 0).changeId, 'CHG-001');
  const rejected = forge(root, ['adr', 'record', 'CHG-001', '--question', 'Delete history?', '--option', 'drop:Drop', '--option', 'keep:Keep',
    '--irreversible', '--provisional', 'drop'], 2);
  assert.equal(rejected.code, 'IRREVERSIBLE_DECISION_REQUIRES_HUMAN');
  const soft = forge(root, ['adr', 'record', 'CHG-001', '--question', '取消は論理削除か', '--option', 'soft:論理削除:VOIDED へ遷移',
    '--option', 'hard:物理削除', '--provisional', 'soft', '--blast-radius', 'src/domain, db'], 0);
  assert.deepEqual([soft.adr.adr_id, soft.adr.status, soft.adr.options[1].summary, soft.adr.blast_radius], ['ADR-001', 'provisional', '物理削除', ['src/domain', 'db']]);
  const door = forge(root, ['adr', 'record', 'CHG-001', '--question', 'Drop the legacy table?', '--option', 'drop:Drop', '--option', 'keep:Keep', '--irreversible'], 0);
  assert.deepEqual([door.adr.status, door.adr.provisional_choice, door.awaiting_human], ['blocked', null, true]);
  assert.equal(readState(root, 'CHG-001').open_questions_count, 1);
  const ledger = parseYaml(readFileSync(join(root, 'changes/CHG-001/assumptions.yaml'), 'utf8'));
  assert.equal(validateAgainstSchemaFile('mini-adr.schema.json', ledger, harness).valid, true);
  assert.deepEqual(readDecisionRows(root, 'CHG-001').filter(r => r.decision.startsWith('ADR-')).map(r => r.evidence),
    ['changes/CHG-001/assumptions.yaml#ADR-001', 'changes/CHG-001/assumptions.yaml#ADR-002']);
  assert.equal(forge(root, ['adr', 'list'], 0).changes[0].items.length, 2);

  const status = forge(root, ['status'], 0);
  assert.equal(status.error, null);
  assert.deepEqual(status.data.spec_decisions, [
    { decision_id: 'CHG-001:ADR-001', question: '[CHG-001] 取消は論理削除か (仮採用: soft)', options: ['soft: 論理削除', 'hard: 物理削除'], status: 'local-draft-selected' },
    { decision_id: 'CHG-001:ADR-002', question: '[CHG-001] Drop the legacy table?', options: ['drop: Drop', 'keep: Keep'], status: 'open' },
  ]);
  assert.match(status.data.quality_summary.evidence_digests['assumptions/CHG-001'], /^[a-f0-9]{64}$/);

  const ledgerRow = () => forge(root, ['verify'], 1).checks.find((c: { name: string }) => c.name === 'ledger:CHG-001');
  assert.match(ledgerRow().detail, /ADR_BLOCKED_ON_HUMAN: ADR-002/);
  assert.equal(forge(root, ['adr', 'resolve', 'CHG-001', '--id', 'ADR-002', '--choice', 'nope', '--by', 'alice'], 2).code, 'INVALID_ADR_CHOICE');
  assert.equal(forge(root, ['adr', 'resolve', 'CHG-001', '--id', 'ADR-002', '--choice', 'keep', '--by', 'alice'], 0).adr.status, 'overridden');
  assert.equal(readState(root, 'CHG-001').open_questions_count, 0);
  assert.equal(forge(root, ['adr', 'resolve', 'CHG-001', '--id', 'ADR-001', '--choice', 'hard', '--by', 'alice'], 0).adr.status, 'overridden');
  assert.deepEqual(adrBlockers(root, harness, 'CHG-001').map(m => m.split(' ')[0] + ' ' + m.split(' ')[1]),
    ['ADR_OVERRIDE_UNRECONCILED: ADR-001', 'ADR_OVERRIDE_UNRECONCILED: ADR-002']);

  const brief = forge(root, ['brief', 'CHG-001'], 0);
  assert.deepEqual([brief.path, brief.open_adrs, brief.overridden_adrs], ['changes/CHG-001/brief.md', 0, 2]);
  assert.equal(readFileSync(join(root, brief.path), 'utf8'), brief.markdown);
  for (const heading of ['# PR レビュー解説: CHG-001 — Void prescriptions safely', '## 変更の目的・完了条件・影響範囲', '## 状態遷移・進行フロー',
    '## 仕様の相談（小粒 ADR / 仮採用一覧）', '## 検証・独立レビュー証跡サマリ', '```mermaid\nflowchart LR', '  class SCOPING current', '| ADR-001 | 取消は論理削除か |'])
    assert.ok(brief.markdown.includes(heading), heading);
  assert.equal(forge(root, ['brief', 'CHG-001', '--out', '../outside.md'], 2).code, 'INVALID_BRIEF_PATH');

  assert.equal(forge(root, ['adr', 'reconcile', 'CHG-001', '--id', 'ADR-001'], 0).adr.provisional_choice, 'hard');
  assert.equal(forge(root, ['adr', 'reconcile', 'CHG-001', '--id', 'ADR-001'], 2).code, 'ADR_NOT_OVERRIDDEN');
  forge(root, ['adr', 'reconcile', 'CHG-001', '--id', 'ADR-002'], 0);
  assert.equal(ledgerRow().exitCode, 0);
  assert.deepEqual(forge(root, ['status'], 0).data.spec_decisions, []);
});

test('brief draws the affected domain state machine and an empty ADR ledger', t => {
  const root = gitRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['plan', 'Dispense'], 0);
  const md = forge(root, ['brief', 'CHG-001', '--out', 'docs/briefs/chg-001.md'], 0).markdown;
  assert.ok(md.includes('記録された未決論点はありません'));
  assert.ok(md.includes('### ドメイン状態機械: prescription'));
  assert.ok(md.includes('  s1 --> s2: dispense [stock-available]'));
  assert.ok(md.includes('  s3 --> [*]'));
  assert.ok(existsSync(join(root, 'docs/briefs/chg-001.md')));
});

test('review WIP cap redirects new feature intake while hotfixes and resumes proceed', t => {
  const root = gitRepo(t);
  readyToShip(root, 'CHG-001');
  const capped = forge(root, ['overdrive', 'Add refill reminders', '--check', 'node --test', '--max-review-wip', '1'], 0);
  assert.deepEqual(capped, {
    status: 'BACKPRESSURE', code: 'REVIEW_WIP_CAP_REACHED', exitCode: 0, active_review_wip: 1, max_review_wip: 1, waiting_changes: ['CHG-001'],
    redirected_lane: 'wfi-and-hardening', recommended_commands: ['forge wfi show', 'forge domain audit-boundary', 'npm test'],
  });
  assert.equal(existsSync(join(root, 'changes/CHG-002')), false);
  assert.equal(forge(root, ['overdrive', 'x', '--max-review-wip', '0'], 2).code, 'INVALID_ARGUMENT');
  put(root, '.forge/config.json', { maxReviewWip: 1 });
  assert.equal(forge(root, ['change', '--kind', 'refactor', 'Tidy repositories'], 0).status, 'BACKPRESSURE');
  assert.equal(forge(root, ['hotfix', 'start', 'INC-7'], 0).state, 'HOTFIX_EXPEDITED');
  put(root, '.forge/config.json', { maxReviewWip: 3 });
  assert.equal(forge(root, ['plan', 'Below the cap'], 0).state, 'SCOPING');
  put(root, '.forge/config.json', { maxReviewWip: 'many' });
  assert.equal(forge(root, ['plan', 'Bad config'], 2).code, 'INVALID_REVIEW_WIP');
});
