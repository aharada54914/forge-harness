import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readState } from '../../src/ledger/epoch-store.ts';
import { assertDecisionCellsSafe, readDecisionRows } from '../../src/ledger/worktree-digest.ts';
import { validateAgainstSchemaFile } from '../../src/pure/schema-validator.ts';
import { parseYaml } from '../../src/packs/yaml.ts';
import { adrBlockers, readAdrLedger, recordAdr, type MiniAdr } from '../../src/overdrive/adr-brief.ts';
import { scrubSecrets, sha256 } from '../../src/packs/support.ts';
import { lockDomain, renderStatechart, writeStatechartEvidence } from '../../src/packs/ddd.ts';
import { harness, ledgerThrough, put, readyToShip, tempRepo } from './fixtures.ts';

const entry = join(harness, 'bin/forge.mjs');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FORGE_TLA2TOOLS_JAR'));

function forge(root: string, args: string[], expected: number, commandEnv: NodeJS.ProcessEnv = env) {
  const child = spawnSync(process.execPath, [entry, ...args, '--json'], { cwd: root, encoding: 'utf8', input: '', env: commandEnv, timeout: 120000 });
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
  assert.deepEqual(machine.PRESCRIPTION__TERMINAL_STATES, ['DISPENSED', 'VOIDED']);
  assert.deepEqual(machine.transitionPrescription({ status: 'DRAFT' }, { type: 'issue' }), { ok: true, state: { status: 'ISSUED' } });
  assert.deepEqual(machine.transitionPrescription({ status: 'ISSUED' }, { type: 'dispense' }),
    { ok: false, code: 'GUARD_REJECTED', from: 'ISSUED', event: 'dispense' });
  assert.deepEqual(machine.transitionPrescription({ status: 'ISSUED' }, { type: 'dispense' }, { 'stock-available': true }),
    { ok: true, state: { status: 'DISPENSED' } });
  assert.deepEqual(machine.transitionPrescription({ status: 'ISSUED' }, { type: 'dispense' }, { 'stock-available': false }),
    { ok: false, code: 'GUARD_REJECTED', from: 'ISSUED', event: 'dispense' });
  assert.deepEqual(machine.transitionPrescription({ status: 'VOIDED' }, { type: 'issue' }),
    { ok: false, code: 'INVALID_TRANSITION', from: 'VOIDED', event: 'issue' });
  assert.match(source, /export interface PrescriptionGuards \{\n {2}readonly 'stock-available': boolean;\n\}/);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.forge/domain-codegen.json'), 'utf8')), {
    schema: 'forge-domain-codegen/v1', out_dir: 'domain/generated', domain_content_sha256: machine.PRESCRIPTION__DOMAIN_SHA256,
    files: ['index.ts', 'prescription.machine.ts'],
  });
  writeFileSync(file, source.replace("'ISSUED'", "'ISSUEd'"));
  const drift = forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 1);
  assert.deepEqual(drift.diagnostic.findings.map((f: { file: string }) => f.file), ['domain/generated/prescription.machine.ts']);
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  put(root, 'domain/generated/handwritten.ts', 'export const x = 1;\n');
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 1)), ['DOMAIN_CODEGEN_DRIFT']);
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--allow-draft'], 2)), ['DOMAIN_CODEGEN_UNMANAGED_FILE']);
  assert.equal(readFileSync(join(root, 'domain/generated/handwritten.ts'), 'utf8'), 'export const x = 1;\n');
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--out', '../escape', '--allow-draft'], 2)), ['DOMAIN_CODEGEN_OUT_OF_REPO']);
});

test('codegen deletes only stale machine files its manifest recorded and refuses to touch hand-written code', t => {
  const root = tempRepo(t);
  const base = pharmacy().state_machines[0];
  put(root, 'domain/domain.yaml', { ...pharmacy(), state_machines: [base, { ...base, id: 'refill' }] });
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  assert.equal(existsSync(join(root, 'domain/generated/refill.machine.ts')), false);
  put(root, 'domain/generated/orphan.machine.ts', 'export const kept = 1;\n');
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--allow-draft'], 2)), ['DOMAIN_CODEGEN_UNMANAGED_FILE']);
  assert.equal(existsSync(join(root, 'domain/generated/orphan.machine.ts')), true);
});

test('codegen and brief refuse an --out whose existing ancestor is a symlink leaving the repository', t => {
  const root = gitRepo(t);
  const outside = tempRepo(t);
  symlinkSync(outside, join(root, 'escape'), 'junction');
  symlinkSync(join(root, '.git'), join(root, 'gitlink'), 'junction');
  put(root, 'domain/domain.yaml', pharmacy());
  for (const out of ['escape/generated', 'escape', 'gitlink/hooks', '.git/x', '.env.local/x'])
    assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--out', out, '--allow-draft'], 2)), ['DOMAIN_CODEGEN_OUT_OF_REPO'], out);
  assert.deepEqual(readdirSync(outside), []);
  forge(root, ['plan', 'Dispense'], 0);
  for (const out of ['escape/brief.md', 'gitlink/brief.md', 'notes.txt'])
    assert.equal(forge(root, ['brief', 'CHG-001', '--out', out], 2).code, 'INVALID_BRIEF_PATH', out);
  assert.deepEqual(readdirSync(outside), []);
  mkdirSync(join(root, 'docs'), { recursive: true });
  symlinkSync(join(root, 'docs'), join(root, 'docs-link'), 'junction');
  forge(root, ['brief', 'CHG-001', '--out', 'docs-link/inside.md'], 0);
  assert.ok(existsSync(join(root, 'docs/inside.md')));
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

test('verify keeps failing after the generated directory is deleted, following the out_dir recorded in the manifest', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['domain', 'codegen', '--allow-draft', '--out', 'src/domain/gen'], 0);
  assert.equal(JSON.parse(readFileSync(join(root, '.forge/domain-codegen.json'), 'utf8')).out_dir, 'src/domain/gen');
  forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 0);
  assert.equal(forge(root, ['verify', '--scope', 'ddd'], 0).checks.find((c: { name: string }) => c.name === 'domain-codegen').exitCode, 0);
  rmSync(join(root, 'src/domain/gen'), { recursive: true });
  const gone = forge(root, ['verify', '--scope', 'ddd'], 1).checks.find((c: { name: string }) => c.name === 'domain-codegen');
  assert.deepEqual(gone.detail.findings.map((f: { code: string; file: string }) => [f.code, f.file]), [['DOMAIN_CODEGEN_DRIFT', 'src/domain/gen']]);
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 1)), ['DOMAIN_CODEGEN_DRIFT']);
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  rmSync(join(root, 'src/domain/gen/prescription.machine.ts'));
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--check', '--allow-draft'], 1)), ['DOMAIN_CODEGEN_DRIFT']);
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  rmSync(join(root, '.forge/domain-codegen.json'));
  forge(root, ['domain', 'codegen', '--check', '--allow-draft', '--out', 'src/domain/gen'], 1);
});

test('verify --scope all reports both gates when the generated domain loses its source', t => {
  const root = gitRepo(t);
  forge(root, ['manifest', 'sync', '--force'], 0);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  rmSync(join(root, 'domain/domain.yaml'));
  for (const manifest of [true, false]) {
    if (!manifest) rmSync(join(root, '.forge/domain-codegen.json'));
    const { checks } = forge(root, ['verify', '--scope', 'all'], 2);
    for (const name of ['domain', 'domain-codegen']) {
      const check = checks.find((c: { name: string }) => c.name === name);
      assert.equal(check.exitCode, 2);
      assert.deepEqual(codes(check.detail), ['DOMAIN_FILE_MISSING']);
    }
  }
});

test('first codegen leaves a hand-written index and the rest of the output untouched', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  const path = put(root, 'domain/generated/index.ts', 'export const handwritten = true;');
  assert.deepEqual(codes(forge(root, ['domain', 'codegen', '--allow-draft'], 2)), ['DOMAIN_CODEGEN_UNMANAGED_FILE']);
  assert.equal(readFileSync(path, 'utf8'), 'export const handwritten = true;');
  assert.deepEqual(readdirSync(join(root, 'domain/generated')), ['index.ts']);
  assert.ok(!existsSync(join(root, '.forge/domain-codegen.json')));
});

test('the codegen manifest is not hidden by the local workflow git excludes', t => {
  const root = gitRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['plan', 'Generate code'], 0);
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  writeFileSync(join(root, '.gitignore'), '');
  const ignored = (path: string) => spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-q', path]).status;
  assert.equal(ignored('.forge/evidence/x.json'), 0);
  assert.equal(ignored('.forge/domain-codegen.json'), 1);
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

test('audit-boundary fails closed on a broken graph, missing domain code, a dead transition table and dynamic targets', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  const none = forge(root, ['domain', 'audit-boundary'], 1);
  assert.deepEqual(codes(none), Array(4).fill('MISSING_CODE_TRANSITION'));
  assert.match(none.diagnostic.findings[0].message, /no executable reducer/);

  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  forge(root, ['domain', 'audit-boundary'], 0);
  put(root, 'domain/domain.yaml', pharmacy({ terminal_states: ['DISPENSED'] }));
  assert.deepEqual(codes(forge(root, ['domain', 'audit-boundary'], 1)), ['DOMAIN_TERMINAL_UNREACHABLE']);
  put(root, 'domain/domain.yaml', { ...pharmacy(), state_machines: [{ ...pharmacy().state_machines[0], aggregate_id: 'ghost' }] });
  assert.deepEqual(codes(forge(root, ['domain', 'audit-boundary'], 1)), ['DOMAIN_UNKNOWN_AGGREGATE_REF']);
  put(root, 'domain/domain.yaml', pharmacy());

  rmSync(join(root, 'domain/generated'), { recursive: true });
  const rows = pharmacy().state_machines[0].transitions.map(r => `  { from: '${r.from}', event: '${r.event}', to: '${r.to}' },`);
  put(root, 'src/domain/table.ts', ['export const PRESCRIPTION__MACHINE_ID = \'prescription\';', 'export const PRESCRIPTION__TRANSITIONS = [', ...rows, '] as const;', ''].join('\n'));
  const dead = forge(root, ['domain', 'audit-boundary'], 1);
  assert.deepEqual(codes(dead), Array(4).fill('MISSING_CODE_TRANSITION'));
  assert.deepEqual(dead.alignment.matched, []);
  put(root, 'src/domain/step.ts', 'import { PRESCRIPTION__TRANSITIONS } from \'./table.ts\';\n' +
    'export const step = (s: { status: string }, e: { type: string }) => ({ status: PRESCRIPTION__TRANSITIONS.find(r => r.from === s.status && r.event === e.type)?.to });\n');
  assert.equal(forge(root, ['domain', 'audit-boundary'], 0).alignment.matched.length, 4);
  rmSync(join(root, 'src/domain'), { recursive: true });

  put(root, 'src/domain/handwritten.ts', [
    "export const PRESCRIPTION_MACHINE_ID = 'prescription';",
    "const ISSUED = 'ISSUED';",
    'export function next(state: { status: string }, event: { type: string }, target: string) {',
    "  if (state.status === 'DRAFT' && event.type === 'issue') return { status: ISSUED };",
    "  if (state.status === 'ISSUED' && event.type === 'dispense') return { status: 'DISPENSED' };",
    "  if (state.status === 'DRAFT' && event.type === 'void') return { status: event.type === 'void' ? 'VOIDED' : state.status };",
    "  if (state.status === 'ISSUED' && event.type === 'void') return { status: target };",
    '  return state;',
    '}',
  ].join('\n'));
  const audit = forge(root, ['domain', 'audit-boundary'], 1);
  assert.deepEqual(codes(audit).sort(), ['MISSING_CODE_TRANSITION', 'UNANALYZABLE_DYNAMIC_TRANSITION']);
  assert.equal(audit.diagnostic.findings.find((f: { code: string }) => f.code === 'UNANALYZABLE_DYNAMIC_TRANSITION').line, 7);
  assert.deepEqual(audit.alignment.missing_in_code.map((m: { from: string; event: string }) => m.from + ':' + m.event), ['ISSUED:void']);
});

test('audit-boundary follows the declaring module of each executable transition table', t => {
  const root = tempRepo(t);
  const machine = (id: string) => pharmacy({ id, initial: 'OPEN', states: ['OPEN', 'DONE'], terminal_states: ['DONE'],
    transitions: [{ from: 'OPEN', event: 'finish', to: 'DONE' }] }).state_machines[0];
  const machines = [machine('a'), machine('b')];
  put(root, 'domain/domain.yaml', { ...pharmacy(), state_machines: machines });
  const table = (id: string, name: string) => `export const ID_MACHINE_ID = '${id}';\nexport const ${name} = ${JSON.stringify(machines[0].transitions)};\n`;
  const reducer = (name: string) => `export const step = (s, e) => ({ status: ${name}.find(r => r.from === s.status && r.event === e.type)?.to });`;
  put(root, 'src/domain/a.ts', table('a', 'SHARED__TRANSITIONS') + reducer('SHARED__TRANSITIONS'));
  put(root, 'src/domain/b.ts', table('b', 'SHARED__TRANSITIONS'));
  const audit = (exit: number) => forge(root, ['domain', 'audit-boundary'], exit);
  const initial = audit(1);
  assert.deepEqual(codes(initial), ['MISSING_CODE_TRANSITION']);
  const triple = { from: 'OPEN', event: 'finish', to: 'DONE' };
  assert.deepEqual(initial.alignment.matched, [{ machine_id: 'a', ...triple }]);
  assert.deepEqual(initial.alignment.missing_in_code, [{ machine_id: 'b', ...triple }]);

  put(root, 'src/domain/b-table.ts', table('b', 'B__TRANSITIONS'));
  const step = (binding: string) => put(root, 'src/domain/reducer.ts', binding + '\n' + reducer('rows'));
  step("import { B__TRANSITIONS as rows } from './b-table.ts';");
  assert.equal(audit(0).alignment.matched.length, 2);
  put(root, 'src/domain/tables/index.ts', "export { B__TRANSITIONS as transitions } from '../b-table.js';");
  step("import { transitions as rows } from './tables';");
  assert.equal(audit(0).alignment.matched.length, 2);
  for (const binding of ["import type { B__TRANSITIONS as rows } from './b-table';",
    "import { type B__TRANSITIONS as rows } from './b-table';", "import { B__TRANSITIONS as rows } from './missing';",
    "import { B__TRANSITIONS as rows } from '/src/domain/b-table.ts';"]) {
    step(binding);
    assert.deepEqual(audit(1).alignment.missing_in_code, initial.alignment.missing_in_code);
  }
  put(root, 'src/domain/b-table.ts', table('b', 'B__TRANSITIONS').replace('export const B__', 'const B__'));
  step("import { B__TRANSITIONS as rows } from './b-table';");
  assert.deepEqual(audit(1).alignment.missing_in_code, initial.alignment.missing_in_code);
  put(root, 'src/domain/b-table.ts', table('b', 'B__TRANSITIONS'));
  put(root, 'src/domain/tables/index.ts', "export type { B__TRANSITIONS as transitions } from '../b-table.js';");
  step("import { transitions as rows } from './tables';");
  assert.deepEqual(audit(1).alignment.missing_in_code, initial.alignment.missing_in_code);
});

test('counting invoice transitions cannot replace transitionInvoice', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy({ id: 'invoice' }));
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  assert.equal(forge(root, ['domain', 'audit-boundary'], 0).alignment.matched.length, 4);
  const file = join(root, 'domain/generated/invoice.machine.ts');
  const table = readFileSync(file, 'utf8').split('export function transitionInvoice(')[0];
  writeFileSync(file, table + 'export const count = () => INVOICE__TRANSITIONS.length;');
  assert.deepEqual(codes(forge(root, ['domain', 'audit-boundary'], 1)), Array(4).fill('MISSING_CODE_TRANSITION'));
});

test('audit-boundary names every impure global and every ORM or SQL state predicate', t => {
  const root = tempRepo(t);
  put(root, 'domain/domain.yaml', pharmacy());
  forge(root, ['domain', 'codegen', '--allow-draft'], 0);
  const impure = ['globalThis.fetch("/x")', 'performance.now()', 'crypto.randomUUID()', 'globalThis.crypto.randomBytes(8)', 'setTimeout(() => 0, 1)',
    'setInterval(() => 0, 1)', 'new XMLHttpRequest()', 'new WebSocket("ws://x")', 'Date()', 'window.Math.random()'];
  put(root, 'src/domain/clock.ts', impure.map((call, i) => `export const effect${i} = () => ${call};`).join('\n') + '\n');
  const calls = forge(root, ['domain', 'audit-boundary'], 1).diagnostic.findings;
  assert.deepEqual(calls.map((f: { code: string; line: number }) => [f.code, f.line]), impure.map((_, i) => ['IMPURE_DOMAIN_CALL', i + 1]));
  rmSync(join(root, 'src/domain'), { recursive: true });
  put(root, 'src/repositories/orm.ts', [
    "export const drafts = (db: any) => db.rx.findMany({ where: { status: 'DRAFT', clinic: 1 } });",
    "export const voidAll = (db: any) => db.rx.updateMany({ data: { status: 'VOIDED' } });",
    "export const both = (db: any) => db.rx.update({ set: { status: { in: ['ISSUED'] } } });",
    "export const report = 'SELECT clinic FROM rx GROUP BY clinic HAVING status = \\'ISSUED\\'';",
    "export const harmless = (db: any) => db.rx.findMany({ where: { status: 'UNKNOWN' }, select: { status: true } });",
  ].join('\n'));
  const leaks = forge(root, ['domain', 'audit-boundary'], 1).diagnostic.findings;
  assert.deepEqual(leaks.map((f: { code: string; line: number }) => [f.code, f.line]), [1, 2, 3, 4].map(line => ['SCATTERED_STATE_TRANSITION', line]));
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

const tla = (name: string, vars: string, body: string[]) => [`---- MODULE ${name} ----`, `VARIABLES ${vars}`, ...body, '====', ''].join('\n');
const NO_DEADLOCK = 'INIT Init\nNEXT Next\nINVARIANT TypeOK\nCHECK_DEADLOCK FALSE\n';

test('statechart AG EF Terminal follows cycles: Open -> Waiting -> Open with Open -> Done passes', async t => {
  const root = tempRepo(t);
  const spec = put(root, 'specs/loop.tla', tla('Loop', 'state', [
    'Init == state = "Open"', 'Wait == state = "Open" /\\ state\' = "Waiting"', 'Back == state = "Waiting" /\\ state\' = "Open"',
    'Close == state = "Open" /\\ state\' = "Done"', 'Next == Wait \\/ Back \\/ Close', 'TypeOK == state \\in {"Open", "Waiting", "Done"}',
  ]));
  put(root, 'specs/loop.cfg', NO_DEADLOCK);
  const pass = await renderStatechart(spec, { terminalStates: ['Done'] });
  assert.deepEqual([pass.verdict, pass.violations, pass.terminal_states, pass.state_var], ['PASS', [], ['Done'], 'state']);
  const trapped = await renderStatechart(spec, { terminalStates: ['Never'] });
  assert.deepEqual([trapped.verdict, trapped.violations], ['BROKEN_UNSOUND', ['TerminalReachability']]);
  assert.match(trapped.markdown, /終端に到達不能 \(TerminalReachability\): Waiting — 経路 Open → Waiting/);
});

test('statechart resolves the state variable explicitly on multi-variable models and fails closed when it cannot', async t => {
  const root = tempRepo(t);
  const body = (v: string) => [
    `Init == ${v} = "Open" /\\ n = 0`, `Wait == ${v} = "Open" /\\ ${v}' = "Waiting" /\\ n' = 1 - n`, `Back == ${v} = "Waiting" /\\ ${v}' = "Open" /\\ n' = n`,
    `Close == ${v} = "Open" /\\ n = 1 /\\ ${v}' = "Done" /\\ n' = n`, 'Next == Wait \\/ Back \\/ Close', `TypeOK == ${v} \\in {"Open", "Waiting", "Done"}`,
  ];
  const named = put(root, 'specs/named.tla', tla('Named', 'n, state', body('state')));
  put(root, 'specs/named.cfg', NO_DEADLOCK);
  const r = await renderStatechart(named, { terminalStates: ['Done'] });
  assert.deepEqual([r.verdict, r.state_var], ['PASS', 'state']);
  const phase = put(root, 'specs/phase.tla', tla('Phase', '\n  phase,\n  retries', body('phase').map(line => line.replace(/\bn\b/g, 'retries'))));
  put(root, 'specs/phase.cfg', NO_DEADLOCK);
  assert.equal(forge(root, ['statechart', 'specs/phase.tla', '--terminal', 'Done', '--state-var', 'phase'], 0).state_var, 'phase');
  const ambiguous = await renderStatechart(phase, { terminalStates: ['Done'] });
  assert.deepEqual([ambiguous.verdict, ambiguous.exitCode], ['INVALID_INPUT', 2]);
  assert.match(ambiguous.findings[0].message, /requires --state-var or state_var/);
  assert.equal((await renderStatechart(phase, { terminalStates: ['Done'], stateVar: 'phase' })).verdict, 'PASS');
  assert.equal((await renderStatechart(phase, { terminalStates: ['Done'], stateVar: 'retries' })).verdict, 'BROKEN_UNSOUND');
  assert.equal((await renderStatechart(phase, { terminalStates: ['Done'], stateVar: 'missing' })).verdict, 'INVALID_INPUT');
  assert.equal((await renderStatechart(phase, {})).verdict, 'PASS');
  put(root, 'domain/domain.yaml', pharmacy({ id: 'phase', state_var: 'phase', terminal_states: ['VOIDED'] }));
  const cli = forge(root, ['domain', 'statechart', 'specs/phase.tla', '--terminal', 'Done'], 0);
  assert.equal(cli.state_var, 'phase');
  assert.equal(JSON.parse(readFileSync(join(root, '.forge/evidence/statechart/phase.json'), 'utf8')).state_var, 'phase');
  assert.equal(forge(root, ['domain', 'statechart', 'specs/phase.tla', '--terminal', 'Done', '--state-var', 'retries'], 1).verdict, 'BROKEN_UNSOUND');
});

const RX_LOCKABLE = tla('Rx', 'state', [
  'Init == state = "DRAFT"', 'Issue == state = "DRAFT" /\\ state\' = "ISSUED"', 'Dispense == state = "ISSUED" /\\ state\' = "DISPENSED"',
  'VoidDraft == state = "DRAFT" /\\ state\' = "VOIDED"', 'VoidIssued == state = "ISSUED" /\\ state\' = "VOIDED"',
  'Next == Issue \\/ Dispense \\/ VoidDraft \\/ VoidIssued', 'TypeOK == state \\in {"DRAFT", "ISSUED", "DISPENSED", "VOIDED"}',
]);
const RX_MUTANTS = [
  { id: 'lost', find: 'state\' = "DISPENSED"', replace: 'state\' = "LOST"', expected_violated_invariant: 'TypeOK' },
  { id: 'bogus-init', find: 'Init == state = "DRAFT"', replace: 'Init == state = "BOGUS"', expected_violated_invariant: 'TypeOK' },
  { id: 'stuck', find: 'Next == Issue \\/ Dispense \\/ VoidDraft \\/ VoidIssued', replace: 'Next == Issue \\/ VoidDraft', expected_violated_invariant: 'TerminalReachability' },
].map(m => JSON.stringify(m)).join('\n') + '\n';

test('lock binds statechart evidence to the declared terminal_states and state_var', async t => {
  const root = tempRepo(t);
  const graph = pharmacy({ id: 'rx', formal_verification: 'required' });
  put(root, 'domain/domain.yaml', { ...graph, meta: { ...graph.meta, tier: 'full' }, contexts: [{ ...graph.contexts[0], events: ['PrescriptionIssued'] }] });
  const spec = put(root, 'specs/rx.tla', RX_LOCKABLE);
  put(root, 'specs/rx.cfg', NO_DEADLOCK);
  const mutations = put(root, 'specs/rx.mutations', RX_MUTANTS);
  const blockers = () => codes(lockDomain(root, harness, { overdrive: true })).filter(c => c !== 'DOMAIN_REVIEW_MISSING');
  assert.deepEqual(blockers(), ['DOMAIN_STATECHART_UNVERIFIED']);
  const unverified = () => {
    const left = blockers();
    assert.ok(left.every(c => c === 'DOMAIN_STATECHART_UNVERIFIED'), left.join(','));
    return left.length > 0;
  };
  const evidence = async (terminalStates: string[]) => {
    const r = await renderStatechart(spec, { mutationsPath: mutations, terminalStates });
    assert.deepEqual([r.verdict, r.gateCalibrationVerified], ['PASS', true]);
    writeStatechartEvidence(root, 'rx', r);
  };
  await evidence(['VOIDED', 'DISPENSED']);
  const receipt = JSON.parse(readFileSync(join(root, '.forge/evidence/statechart/rx.json'), 'utf8'));
  assert.deepEqual([receipt.terminal_states, receipt.state_var], [['DISPENSED', 'VOIDED'], 'state']);
  assert.equal(unverified(), false);
  await evidence(['DISPENSED', 'VOIDED', 'DRAFT']);
  assert.equal(unverified(), true);
  await evidence(['DISPENSED', 'VOIDED']);
  const path = join(root, '.forge/evidence/statechart/rx.json');
  const { terminal_states: _terminal, ...unbound } = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify(unbound));
  assert.equal(unverified(), true);
  writeFileSync(path, JSON.stringify({ ...unbound, terminal_states: ['DISPENSED', 'VOIDED'], state_var: null }));
  assert.equal(unverified(), true);
  writeFileSync(path, JSON.stringify({ ...unbound, terminal_states: ['DISPENSED', 'VOIDED'], state_var: 'state' }));
  assert.equal(unverified(), false);
  put(root, '.forge/evidence/statechart/rx.json', { ...receipt, checker: 'lean' });
  assert.equal(unverified(), true);
  const declared = pharmacy({ id: 'rx', formal_verification: 'required', state_var: 'state' });
  put(root, 'domain/domain.yaml', { ...declared, meta: { ...declared.meta, tier: 'full' }, contexts: [{ ...declared.contexts[0], events: ['PrescriptionIssued'] }] });
  await evidence(['DISPENSED', 'VOIDED']);
  assert.equal(unverified(), false);
  const explicit = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...explicit, state_var: 'retries' }));
  assert.equal(unverified(), true);
});

test('a mutant that exhausts the checker makes the whole run RESOURCE_EXHAUSTED and is still written as evidence', t => {
  const root = tempRepo(t);
  put(root, 'specs/rx.tla', RX_LOCKABLE);
  put(root, 'specs/rx.cfg', NO_DEADLOCK);
  put(root, 'specs/rx.mutations', RX_MUTANTS + JSON.stringify({ id: 'wide', find: 'Init == state = "DRAFT"',
    replace: 'Init == state \\in 0..60000', expected_violated_invariant: 'TypeOK' }) + '\n');
  const r = forge(root, ['domain', 'statechart', 'specs/rx.tla', '--mutations', 'specs/rx.mutations', '--terminal', 'DISPENSED,VOIDED'], 2);
  assert.deepEqual([r.verdict, codes(r)], ['RESOURCE_EXHAUSTED', ['VERIFICATION_RESOURCE_EXHAUSTED']]);
  const receipt = JSON.parse(readFileSync(r.evidencePath, 'utf8'));
  assert.deepEqual([receipt.verdict, receipt.exit_code, receipt.gate_calibration_verified], ['RESOURCE_EXHAUSTED', 2, false]);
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
  assert.equal(forge(root, ['adr', 'reconcile', 'CHG-001', '--id', 'ADR-001'], 0).adr.status, 'accepted');
  forge(root, ['adr', 'reconcile', 'CHG-001', '--id', 'ADR-002'], 0);
  assert.equal(ledgerRow().exitCode, 0);
  assert.deepEqual(forge(root, ['status'], 0).data.spec_decisions, []);
});

// Use the fixture's Antigravity hook and enclosing sandbox independently of the developer's editor.
function isolatedForge(root: string) {
  forge(root, ['init', root], 0);
  for (const dir of ['.claude', '.codex', '.github/hooks']) rmSync(join(root, dir), { recursive: true, force: true });
  const fixtureEnv = Object.fromEntries(Object.entries(env).filter(([key]) => /^(PATH|HOME|TMPDIR|FORGE_PEER_RUNTIME|FORGE_OS_SANDBOX_.*|FORGE_SANDBOX_.*)$/.test(key)));
  return {fixtureEnv, cli: (args: string[], expected = 0) => forge(root, args, expected, fixtureEnv)};
}

test('unblock resumes a governed tier-0 change without issuing an autonomous grant', { skip: process.platform === 'win32' }, t => {
  const root = gitRepo(t);
  const {cli} = isolatedForge(root);
  const id = 'CHG-001';
  ledgerThrough(root, id, ['SCOPING', 'SPEC_APPROVED', 'IMPLEMENTING', 'BLOCKED']);
  assert.equal(cli(['unblock', id, '--reverify']).state, 'SELF_CHECKING');
  const resumed = readState(root, id);
  assert.equal(resumed.execution_mode, 'governed');
  assert.equal(resumed.autonomy_grant, undefined);
});

test('governed hotfix recovery remains blocked when approval is missing or stale', { skip: process.platform === 'win32' }, t => {
  const root = gitRepo(t);
  const {cli} = isolatedForge(root);
  for (const [id, targetSha, expected] of [
    ['CHG-001', '', 'APPROVAL_REQUIRED'], ['CHG-002', 'f'.repeat(40), 'APPROVAL_STALE'],
  ] as const) {
    ledgerThrough(root, id, ['HOTFIX_EXPEDITED', 'BLOCKED'], {
      risk_tier: 'tier-2', change_kind: 'hotfix', hotfix_justification: 'Restore the service',
      ...(targetSha && {approval: {mechanism: 'signed-tag', approver: 'operator', approved_at: '2026-01-01T00:00:00Z', target_sha: targetSha, verified: true}}),
    });
    const result = cli(['unblock', id, '--reverify'], 2);
    assert.equal(result.code, expected);
    const run = readState(root, id);
    assert.equal(run.state, 'BLOCKED');
    assert.equal(run.autonomy_grant, undefined);
  }
});

test('an irreversible ADR at SPEC_APPROVED resumes through approval and stops at IMPLEMENTING', { skip: process.platform === 'win32' }, t => {
  const root = gitRepo(t);
  const id = 'CHG-001';
  const {cli, fixtureEnv} = isolatedForge(root);
  cli(['plan', 'Review irreversible choice', '--risk-tier', 'tier-0']);
  const fixture = pathToFileURL(join(harness, 'tests/unit/fixtures.ts')).href;
  const prepare = spawnSync(process.execPath, ['--input-type=module', '-e', 'import { approveTierZero } from ' + JSON.stringify(fixture) +
    '; approveTierZero(process.cwd(), "CHG-001");'], { cwd: root, env: fixtureEnv, encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stderr);
  assert.equal(readState(root, id).state, 'SPEC_APPROVED');
  cli(['adr', 'record', id, '--question', 'Drop?', '--option', 'drop:Drop', '--option', 'keep:Keep', '--irreversible']);
  const paused = cli(['overdrive', '--resume', id], 2);
  assert.deepEqual([paused.state, paused.code], ['BLOCKED', 'IRREVERSIBLE_DECISION_REQUIRES_HUMAN']);
  cli(['adr', 'resolve', id, '--id', 'ADR-001', '--choice', 'keep', '--by', 'alice']);
  cli(['adr', 'reconcile', id, '--id', 'ADR-001']);
  assert.equal(cli(['unblock', id, '--reverify']).state, 'SCOPING');
  const resumed = cli(['overdrive', '--resume', id]);
  assert.equal(resumed.state, 'IMPLEMENTING');
  assert.deepEqual(resumed.run.history.slice(-4).map((e: { to: string }) => e.to), ['BLOCKED', 'SCOPING', 'SPEC_APPROVED', 'IMPLEMENTING']);
  for (const phase of ['IMPLEMENTING', 'SELF_CHECKING']) {
    const {adr} = cli(['adr', 'record', id, '--question', 'Pick a format during ' + phase + '?', '--option', 'a:First', '--option', 'b:Second', '--provisional', 'a']);
    cli(['adr', 'resolve', id, '--id', adr.adr_id, '--choice', 'b', '--by', 'alice']);
    const before = readState(root, id);
    const waiting = cli(['overdrive', '--resume', id], 2);
    assert.deepEqual([waiting.state, waiting.code, waiting.run.fencing_token], [phase, 'ADR_OVERRIDE_UNRECONCILED', before.fencing_token]);
    cli(['adr', 'reconcile', id, '--id', adr.adr_id]);
    assert.equal(cli(['overdrive', '--resume', id], 2).code, 'GATE_EVIDENCE_REQUIRED');
    assert.equal(readState(root, id).state, 'SELF_CHECKING');
  }
});

test('ADR retries repair projections after a ledger-only write at every step', t => {
  const root = gitRepo(t);
  const id = 'CHG-001';
  forge(root, ['plan', 'Record decisions'], 0);
  const options = [{ id: 'keep', label: 'Keep', summary: 'Keep' }, { id: 'drop', label: 'Drop', summary: 'Drop' }];
  const blocked: MiniAdr = { adr_id: 'ADR-001', question: 'Delete history?', options, blast_radius: [], provisional_choice: null,
    crosses_irreversible_door: true, status: 'blocked', created_at: '2026-01-01T00:00:00Z' };
  const ledgerOnly = (...items: MiniAdr[]) => put(root, 'changes/CHG-001/assumptions.yaml', { schema: 'forge-mini-adr/v1', change_id: id, items });
  const retry = (args: string[], expected: MiniAdr, count: number, rows: number, decision: string) => {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(forge(root, ['adr', ...args], 0).adr, expected);
      assert.equal(readState(root, id).open_questions_count, count);
      const trail = readDecisionRows(root, id).filter(row => row.evidence.endsWith('#ADR-001'));
      assert.equal(trail.length, rows);
      assert.deepEqual([trail.at(-1)?.decision, trail.at(-1)?.result], [decision, expected.status]);
      assert.equal(readAdrLedger(root, harness, id).items.filter(x => x.adr_id === 'ADR-001').length, 1);
    }
  };
  ledgerOnly(blocked);
  retry(['record', id, '--question', blocked.question, '--option', 'keep:Keep', '--option', 'drop:Drop', '--irreversible'], blocked, 1, 1, 'ADR-001 awaits a human decision');
  const resolved: MiniAdr = { ...blocked, status: 'overridden', human_choice: 'keep', decided_by: 'alice', decided_at: blocked.created_at };
  ledgerOnly(resolved);
  retry(['resolve', id, '--id', 'ADR-001', '--choice', 'keep', '--by', 'alice'], resolved, 0, 2, 'ADR-001 overridden by alice: keep');
  const reconciled: MiniAdr = { ...resolved, status: 'accepted', provisional_choice: 'keep' };
  ledgerOnly(reconciled, { ...blocked, adr_id: 'ADR-002', question: 'Archive?' });
  retry(['reconcile', id, '--id', 'ADR-001'], reconciled, 1, 3, 'ADR-001 reconciled to keep');
  assert.equal(readAdrLedger(root, harness, id).items.length, 2);
});

test('secret-like ADR IDs and choices are refused before persistence and redacted on legacy reads', t => {
  const root = gitRepo(t);
  const id = 'CHG-001';
  forge(root, ['plan', 'Choose a policy'], 0);
  const secret = 'sk-live-' + '1234567890abcdef12345678';
  const error = forge(root, ['adr', 'record', id, '--question', 'Keep?', '--option', secret + ':Secret', '--option', 'keep:Keep', '--provisional', secret], 2);
  assert.equal(error.code, 'INVALID_ADR_OPTION');
  assert.ok(!JSON.stringify(error).includes(secret));
  const options = [{ id: secret, label: 'Secret', summary: 'One' }, { id: 'keep', label: 'Keep', summary: 'Two' }];
  assert.throws(() => recordAdr(root, harness, id, { question: 'Keep?', options, provisional: secret }), { code: 'INVALID_ADR_OPTION', exitCode: 2 });
  assert.ok(!existsSync(join(root, 'changes/CHG-001/assumptions.yaml')));
  const stored = forge(root, ['adr', 'record', id, '--question', 'Keep?', '--option', 'drop:Drop', '--option', 'keep:Keep', '--provisional', 'drop'], 0).adr;
  assert.equal(forge(root, ['adr', 'resolve', id, '--id', stored.adr_id, '--choice', secret, '--by', 'alice'], 2).code, 'INVALID_ADR_OPTION');
  assert.ok(!readFileSync(join(root, 'changes/CHG-001/assumptions.yaml'), 'utf8').includes(secret));
  put(root, 'changes/CHG-001/assumptions.yaml', { schema: 'forge-mini-adr/v1', change_id: id,
    items: [{ ...stored, options, provisional_choice: secret, human_choice: secret }] });
  for (const result of [readAdrLedger(root, harness, id), forge(root, ['brief', id], 0), forge(root, ['adr', 'list'], 0)])
    assert.ok(!JSON.stringify(result).includes(secret));
});

test('scrubbed samples from every secret pattern are safe decision cells', () => {
  const samples = [
    'sk-test-' + 'a'.repeat(20), 'AKIA' + 'A'.repeat(16), 'token=sample-token', 'Bearer sample-token',
    'postgres://admin:s3cr3t@db.internal:5432/rx', 'ghp_' + 'a'.repeat(20), 'xoxb-' + 'a'.repeat(12),
    ['eyJabcdefgh', 'eyJabcdefgh', 'abcdefgh'].join('.'),
    '-----BEGIN PRIVATE KEY-----\nsample\n-----END PRIVATE KEY-----', 'credential="sample token"',
  ];
  for (const sample of samples) {
    const safe = scrubSecrets(sample);
    assert.ok(safe.includes('[REDACTED]'));
    assert.doesNotThrow(() => assertDecisionCellsSafe([safe]));
  }
  for (const password of ['s3cr3t', '[REDACTED]extra']) {
    assert.throws(() => assertDecisionCellsSafe([`postgres://admin:${password}@db/rx`]), { code: 'SECRET_DETECTED' });
  }
});

test('ADR commands redact connection strings and retries preserve both files byte for byte', t => {
  const root = gitRepo(t);
  const id = 'CHG-001';
  forge(root, ['plan', 'Choose database'], 0);
  const uri = 'postgres://admin:s3cr3t@db.internal:5432/rx';
  const redacted = uri.replace('s3cr3t', '[REDACTED]');
  const files = () => ['assumptions.yaml', 'decisions.tsv'].map(name => readFileSync(join(root, 'changes', id, name), 'utf8'));
  const steps = [
    ['record', id, '--question', 'Use ' + uri, '--context', 'Store ' + uri, '--option', 'a:First', '--option', 'b:Second', '--provisional', 'a'],
    ['resolve', id, '--id', 'ADR-001', '--choice', 'b', '--by', 'alice'],
    ['reconcile', id, '--id', 'ADR-001'],
  ];
  const statuses = ['provisional', 'overridden', 'accepted'];
  for (const [index, args] of steps.entries()) {
    const run = () => forge(root, ['adr', ...args], 0).adr;
    const item = run();
    assert.deepEqual([item.question, item.context, item.status], ['Use ' + redacted, 'Store ' + redacted, statuses[index]]);
    const saved = files();
    for (const contents of saved) {
      assert.ok(contents.includes(redacted));
      assert.ok(!contents.includes('s3cr3t'));
    }
    assert.deepEqual(readAdrLedger(root, harness, id).items, [item]);
    const rows = readDecisionRows(root, id).filter(row => row.evidence.endsWith('#ADR-001'));
    assert.deepEqual(rows.map(row => [row.why, row.result]), statuses.slice(0, index + 1).map(status => [item.question, status]));
    assert.deepEqual(run(), item);
    assert.deepEqual(files(), saved);
  }
});

test('ADR row rejection precedes ledger writes for record, resolve and reconcile', t => {
  const root = gitRepo(t);
  const id = 'CHG-001';
  const dir = join(root, 'changes', id);
  forge(root, ['plan', 'Choose database'], 0);
  const rejected = (args: string[]) => {
    const snapshot = () => ['assumptions.yaml', 'decisions.tsv', 'state.json'].map(name => {
      const path = join(dir, name);
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    });
    const before = snapshot();
    assert.equal(forge(root, ['adr', ...args], 1).code, 'SECRET_DETECTED');
    assert.deepEqual(snapshot(), before);
  };
  const incompleteKey = 'Incomplete PEM: -----BEGIN PRIVATE KEY-----';
  const record = ['record', id, '--option', 'a:First', '--option', 'b:Second', '--irreversible', '--question'];
  rejected([...record, incompleteKey]);
  forge(root, ['adr', ...record, 'Choose?'], 0);
  const resolve = ['resolve', id, '--id', 'ADR-001', '--choice', 'b', '--by'];
  rejected([...resolve, incompleteKey]);
  forge(root, ['adr', ...resolve, 'alice'], 0);
  const ledger = readAdrLedger(root, harness, id);
  ledger.items[0].question = incompleteKey;
  put(root, 'changes/CHG-001/assumptions.yaml', ledger);
  rejected(['reconcile', id, '--id', 'ADR-001']);
});

test('brief marks only audited decision trails with changed bytes as stale', t => {
  const root = gitRepo(t);
  const id = 'CHG-001';
  const { run } = forge(root, ['plan', 'Audit decisions'], 0);
  const receipt = { audited_run_ids: [run.run_id], audit_status: 'AUDITED', decisions_tsv_sha256: sha256(readFileSync(join(root, 'changes/CHG-001/decisions.tsv'))) };
  const audit = (r: typeof receipt) => put(root, 'changes/CHG-001/trail-audit.json', r);
  const stale = () => forge(root, ['brief', id], 0).markdown.includes('· 要再検証（decisions.tsv 更新済み）');
  audit(receipt);
  assert.equal(stale(), false);
  forge(root, ['adr', 'record', id, '--question', 'Keep?', '--option', 'keep:Keep', '--option', 'drop:Drop', '--provisional', 'keep'], 0);
  assert.equal(stale(), true);
  audit({ ...receipt, audit_status: 'UNAUDITED' });
  assert.equal(stale(), false);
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
  const capped = forge(root, ['overdrive', 'Add refill reminders', '--check', 'node --test', '--max-review-wip', '1'], 2);
  assert.deepEqual(capped, {
    status: 'BACKPRESSURE', code: 'REVIEW_WIP_CAP_REACHED', exitCode: 2, active_review_wip: 1, max_review_wip: 1, waiting_changes: ['CHG-001'],
    redirected_lane: 'wfi-and-hardening', recommended_commands: ['forge wfi show', 'forge domain audit-boundary', 'npm test'],
  });
  assert.equal(existsSync(join(root, 'changes/CHG-002')), false);
  assert.equal(forge(root, ['overdrive', 'x', '--max-review-wip', '0'], 2).code, 'INVALID_ARGUMENT');
  put(root, '.forge/config.json', { maxReviewWip: 1 });
  assert.equal(forge(root, ['change', '--kind', 'refactor', 'Tidy repositories'], 2).status, 'BACKPRESSURE');
  assert.equal(forge(root, ['hotfix', 'start', 'INC-7'], 0).state, 'HOTFIX_EXPEDITED');
  put(root, '.forge/config.json', { maxReviewWip: 3 });
  assert.equal(forge(root, ['plan', 'Below the cap'], 0).state, 'SCOPING');
  put(root, '.forge/config.json', { maxReviewWip: 'many' });
  assert.equal(forge(root, ['plan', 'Bad config'], 2).code, 'INVALID_REVIEW_WIP');
});
