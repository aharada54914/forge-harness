import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type TS from 'typescript';
import type { WorkflowState } from '../../src/contracts.ts';
import { buildDashboardSnapshot } from '../../src/dashboard/render.ts';
import { readState } from '../../src/ledger/epoch-store.ts';
import { adrBlockers, parseAdrOption, readAdrLedger, reconcileAdr, recordAdr, resolveAdr, writeBrief, type AdrStatus } from '../../src/overdrive/adr-brief.ts';
import { reviewIntake, unblockTarget } from '../../src/overdrive/engine.ts';
import { lockDomain, renderStatechart, terminalTraps, writeStatechartEvidence } from '../../src/packs/ddd.ts';
import { auditDomainBoundary, runDomainCodegen } from '../../src/packs/domain-codegen.ts';
import { jcsSha256, sha256Hex } from '../../src/pure/jcs.ts';
import { harness, ledgerThrough, put, schema, tempRepo } from '../unit/fixtures.ts';
import { array, bool, constant, elements, int, oneOf, property, propertyAsync, record, subarray, tuple } from './shrinking-pbt.ts';

interface Rule { from: string; event: string; to: string; guard?: string }
interface Machine { id: string; initial: string; states: string[]; transitions: Rule[] }

const STATE_POOL = ['DRAFT', 'IN REVIEW', "it's held", '承認済み', 'DONE', 'x-y', 'A$b'];
const EVENT_POOL = ['submit', 'approve', 'cancel', 're-open', 'go back', "o'k"];
const GUARD_POOL = ['stock-available', 'ok', 'has budget'];

const maybeGuard = oneOf(constant<string | undefined>(undefined), elements<string | undefined>(...GUARD_POOL));
const machineArb = (id: string) => subarray(STATE_POOL, { minLength: 2 }).chain(states => {
  const pick = elements(...states);
  const spine = array(tuple(int(0, 1_000), elements(...EVENT_POOL), maybeGuard), { minLength: states.length - 1, maxLength: states.length - 1 });
  const extra = array(tuple(pick, elements(...EVENT_POOL), pick, maybeGuard), { maxLength: 8 });
  return tuple(spine, extra).map(([links, more]): Machine => {
    const rules: Rule[] = [
      ...links.map(([parent, event, guard], i) => ({ from: states[parent % (i + 1)], event, to: states[i + 1], ...(guard && { guard }) })),
      ...more.map(([from, event, to, guard]) => ({ from, event, to, ...(guard && { guard }) })),
    ];
    const seen = new Set<string>();
    const transitions = rules.filter(r => {
      const key = JSON.stringify([r.from, r.event, r.to]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { id, initial: states[0], states, transitions };
  });
});
const machinesArb = subarray(['order', 'rx-claim', 'refill'], { minLength: 1 }).chain(ids => tuple<Machine[]>(...ids.map(machineArb)));

const graphOf = (machines: readonly Machine[]) => ({
  schema: 'domain-graph/v1',
  meta: { version: '1.0.0', tier: 'standard', status: 'Draft' },
  contexts: [{
    id: 'dispensing', name: 'Dispensing', responsibility: 'Prescription intake and dispensing.',
    terms: [{ canonical: 'Prescription', definition: 'A signed order to dispense medicine.' }],
    aggregates: [{ id: 'prescription', root: 'Prescription', invariants: ['A voided prescription is never dispensed.'], data_classifications: ['Public'] }],
  }],
  concepts: [{ id: 'prescription', context_id: 'dispensing', definition: 'The order a pharmacist dispenses against.' }],
  relations: [],
  state_machines: machines.map(m => ({ ...m, aggregate_id: 'prescription', formal_verification: 'optional' })),
});

const pascal = (id: string) => id.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join('');
const codes = (findings: readonly { code: string }[]) => findings.map(f => f.code);

const ts: typeof TS = createRequire(import.meta.url)('typescript');
const libCache = new Map<string, TS.SourceFile | undefined>();
const typecheck = (dir: string, names: readonly string[]) => {
  const options: TS.CompilerOptions = {
    strict: true, noEmit: true, erasableSyntaxOnly: true, allowImportingTsExtensions: true, noUnusedLocals: true,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ESNext, types: [],
  };
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (file, language, onError, fresh) => {
    if (file.startsWith(dir)) return read(file, language, onError, fresh);
    if (!libCache.has(file)) libCache.set(file, read(file, language, onError, fresh));
    return libCache.get(file);
  };
  const program = ts.createProgram(names.map(n => join(dir, n)), options, host);
  return ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
};

type Outcome = { ok: true; state: { status: string } } | { ok: false; code: 'INVALID_TRANSITION' | 'GUARD_REJECTED'; from: string; event: string };
const oracle = (m: Machine, status: string, event: string, guards: Record<string, boolean> | undefined): Outcome => {
  const candidates = m.transitions.filter(t => t.from === status && t.event === event);
  const taken = candidates.find(t => t.guard === undefined || guards?.[t.guard] === true);
  if (taken) return { ok: true, state: { status: taken.to } };
  return { ok: false, code: candidates.length ? 'GUARD_REJECTED' : 'INVALID_TRANSITION', from: status, event };
};

test('P1: generated machines typecheck as erasable TypeScript, decide exactly the declared guarded transitions, and expose any byte edit as drift', async t => {
  const relatedMachines = elements('order', 'rx-claim', 'refill').chain(id =>
    tuple(machineArb(id), machineArb(id + '-terminal'), machineArb(id + '-states')));
  await propertyAsync(t, tuple(relatedMachines, array(bool(), { minLength: 3, maxLength: 3 }), int(0, 1_000_000), int(1, 255)), async ([machines, guardBits, at, flip]) => {
    const root = tempRepo(t);
    put(root, 'domain/domain.yaml', graphOf(machines));
    const generated = runDomainCodegen(root, harness, { allowDraft: true });
    assert.deepEqual(codes(generated.diagnostic.findings), []);
    assert.equal(generated.diagnostic.exit_code, 0);
    const dir = join(root, 'domain/generated');
    put(root, 'package.json', { type: 'module' });
    put(root, 'consumer.ts', "export * from './domain/generated/index.ts';\n");
    assert.deepEqual(typecheck(root, ['consumer.ts']), []);
    const exports = await import(pathToFileURL(join(dir, 'index.ts')).href);
    const guards = Object.freeze(Object.fromEntries(GUARD_POOL.map((g, i) => [g, guardBits[i]])));
    for (const m of machines) {
      const source = readFileSync(join(dir, `${m.id}.machine.ts`), 'utf8');
      assert.doesNotMatch(source, /^import |\/\/|\/\*/m);
      const prefix = m.id.toUpperCase().replaceAll('-', '_');
      assert.equal(exports[`${prefix}__MACHINE_ID`], m.id);
      assert.deepEqual(exports[`${prefix}__STATES`], m.states);
      assert.deepEqual(exports[`${prefix}__TERMINAL_STATES`], []);
      const step = exports[`transition${pascal(m.id)}`] as (...args: unknown[]) => Outcome;
      const hasGuards = m.transitions.some(r => r.guard !== undefined);
      for (const status of m.states)
        for (const event of new Set(m.transitions.map(r => r.event)))
          for (const supplied of hasGuards ? [undefined, guards] : [undefined]) {
            const first = step(Object.freeze({ status }), Object.freeze({ type: event }), supplied);
            assert.deepEqual(first, oracle(m, status, event, supplied));
            assert.deepEqual(step({ status }, { type: event }, supplied && { ...supplied }), first);
          }
    }

    assert.deepEqual(codes(runDomainCodegen(root, harness, { allowDraft: true, check: true }).diagnostic.findings), []);
    const names = generated.files.map(f => f.path);
    const target = names[at % names.length];
    const bytes = readFileSync(join(root, target));
    bytes[at % bytes.length] ^= flip;
    writeFileSync(join(root, target), bytes);
    const drift = runDomainCodegen(root, harness, { allowDraft: true, check: true }).diagnostic;
    assert.equal(drift.exit_code, 1);
    assert.deepEqual(drift.findings.map(f => [f.code, f.file]), [['DOMAIN_CODEGEN_DRIFT', target]]);
  }, { runs: 25 });
});

test('P1: codegen rejects colliding export names and invalid machine IDs before writing files', t => {
  // The public schema rejects underscores first. Admit them in a fixture to exercise the codegen collision check itself.
  const underscoreHarness = tempRepo(t);
  const domainSchema = schema('domain-graph');
  domainSchema.$defs.stateMachine.properties.id.pattern = '^[a-z][a-z0-9_-]*$';
  put(underscoreHarness, 'schemas/domain-graph.schema.json', domainSchema);
  property(t, tuple(elements('a', 'order', 'rx'), elements('b', 'item', 'line'), bool()), ([left, right, reverse]) => {
    const root = tempRepo(t);
    const base = { initial: 'Open', states: ['Open', 'Done'], transitions: [{ from: 'Open', event: 'close', to: 'Done' }] };
    for (const [separator, schemaRoot, code] of [
      ['--', harness, 'DOMAIN_CODEGEN_COLLISION'],
      ['_', harness, 'DOMAIN_SCHEMA_VIOLATION'],
      ['_', underscoreHarness, 'DOMAIN_CODEGEN_COLLISION'],
    ]) {
      const ids = [left + '-' + right, left + separator + right];
      if (reverse) ids.reverse();
      put(root, 'domain/domain.yaml', graphOf(ids.map(id => ({ ...base, id }))));
      const result = runDomainCodegen(root, schemaRoot, { allowDraft: true });
      assert.equal(result.diagnostic.exit_code, 1);
      assert.deepEqual([...new Set(codes(result.diagnostic.findings))], [code]);
      assert.deepEqual(result.files, []);
      assert.equal(existsSync(join(root, 'domain/generated')), false);
      assert.equal(existsSync(join(root, '.forge/domain-codegen.json')), false);
    }
  }, { runs: 25 });
});

test('P1: output names require ownership in the selected directory and generated artifacts require a source', t => {
  property(t, tuple(machineArb('invoice'), bool(), elements('index.ts', 'invoice.machine.ts'), elements('missing', 'other', 'invalid', 'partial')),
    ([machine, custom, name, manifest]) => {
      const root = tempRepo(t);
      put(root, 'domain/domain.yaml', graphOf([machine]));
      const outDir = custom ? 'src/gen' : 'domain/generated';
      const file = put(root, outDir + '/' + name, 'hand-written');
      const record = { schema: 'forge-domain-codegen/v1', out_dir: outDir, files: [name], domain_content_sha256: '0'.repeat(64) };
      if (manifest !== 'missing') put(root, '.forge/domain-codegen.json', manifest === 'invalid' ? { ...record, domain_content_sha256: 'invalid' } :
        manifest === 'other' ? { ...record, out_dir: 'elsewhere' } : { ...record, files: [] });
      const opts = { outDir, allowDraft: true };
      const result = runDomainCodegen(root, harness, opts);
      assert.deepEqual([result.diagnostic.exit_code, codes(result.diagnostic.findings)], [2, ['DOMAIN_CODEGEN_UNMANAGED_FILE']]);
      assert.equal(readFileSync(file, 'utf8'), 'hand-written');
      rmSync(file);
      assert.equal(runDomainCodegen(root, harness, opts).diagnostic.exit_code, 0);
      rmSync(join(root, 'domain/domain.yaml'));
      assert.deepEqual(codes(runDomainCodegen(root, harness, { check: true }).diagnostic.findings), ['DOMAIN_FILE_MISSING']);
    }, { runs: 30 });
});

const INJECTIONS = ['import', 'call', 'assignment', 'sql', 'undocumented'] as const;
const EXPECTED: Record<typeof INJECTIONS[number], string> = {
  import: 'IMPURE_DOMAIN_IMPORT', call: 'IMPURE_DOMAIN_CALL', assignment: 'SCATTERED_STATE_TRANSITION',
  sql: 'SCATTERED_STATE_TRANSITION', undocumented: 'UNDOCUMENTED_CODE_TRANSITION',
};
const IMPURE_IMPORTS = ["import fs from 'node:fs';", "export * from 'pg';", "const net = await import('node:net');", "import { S3Client } from '@aws-sdk/client-s3';"];
const IMPURE_CALLS = ['Date.now()', 'Math.random()', 'new Date()', 'process.env.TZ', "fetch('/x')"];

test('P2: audit-boundary is silent on generated modules and names each injected boundary leak', t => {
  property(t, tuple(machinesArb, elements(...INJECTIONS), elements(...STATE_POOL), elements(...IMPURE_IMPORTS), elements(...IMPURE_CALLS)),
    ([machines, injection, state, impureImport, impureCall]) => {
      const root = tempRepo(t);
      put(root, 'domain/domain.yaml', graphOf(machines));
      runDomainCodegen(root, harness, { allowDraft: true });
      const clean = auditDomainBoundary(root, harness);
      assert.deepEqual(codes(clean.diagnostic.findings), []);
      assert.deepEqual(clean.alignment.undocumented_in_code, []);
      assert.deepEqual(clean.alignment.missing_in_code, []);
      assert.equal(clean.alignment.matched.length, machines.reduce((n, m) => n + m.transitions.length, 0));

      const m = machines[0];
      const declared = m.states.includes(state) ? state : m.initial;
      const file = join(root, `domain/generated/${m.id}.machine.ts`);
      const source = readFileSync(file, 'utf8');
      if (injection === 'import') writeFileSync(file, impureImport + '\n' + source);
      if (injection === 'call') writeFileSync(file, source + `export const sample = () => ${impureCall};\n`);
      if (injection === 'undocumented')
        writeFileSync(file, source + `export const leak = (s: { status: string }, e: { type: string }) =>\n  s.status === ${JSON.stringify(m.initial)} && e.type === 'never-declared' ? { ok: true, state: { status: ${JSON.stringify(declared)} } } : null;\n`);
      if (injection === 'assignment')
        put(root, 'src/repository.ts', `export function save(row: { status: string }) {\n  row.status = ${JSON.stringify(declared)};\n}\n`);
      if (injection === 'sql')
        put(root, 'src/repository.ts', `export const q = ${JSON.stringify(`UPDATE rx SET status = '${declared}' WHERE id = $1`)};\n`);
      const found = codes(auditDomainBoundary(root, harness).diagnostic.findings);
      assert.ok(found.includes(EXPECTED[injection]), `${injection}: ${found.join(', ')}`);
      assert.ok(found.every(c => c === EXPECTED[injection]), found.join(', '));
    }, { runs: 40 });
});

test('P2: a table implements only reducers matching both input fields and returning the selected target', t => {
  property(t, tuple(machineArb('invoice'), elements('find', 'filter', 'for'), bool(), bool(), bool(), elements('status', '[field]')),
    ([machine, method, from, onEvent, useTarget, field]) => {
      const root = tempRepo(t);
      put(root, 'domain/domain.yaml', graphOf([machine]));
      runDomainCodegen(root, harness, { allowDraft: true });
      const file = join(root, 'domain/generated/invoice.machine.ts');
      const table = readFileSync(file, 'utf8').split('export function transitionInvoice(')[0];
      const predicate = [from && 'r.from === s.status', onEvent && 'r.event === e.type'].filter(Boolean).join(' && ') || 'true';
      const target = useTarget ? 'return { ' + field + ': r.to };' : 'return r.from;';
      const select = method === 'for' ? 'for (const r of INVOICE__TRANSITIONS) { if (' + predicate + ') ' + target + ' }'
        : 'const r = INVOICE__TRANSITIONS.' + method + '(r => ' + predicate + ')' + (method === 'filter' ? '[0]' : '') + '; if (r) ' + target;
      writeFileSync(file, table + "const field = 'status'; export function step(s, e) { " + select + ' }');
      const { alignment } = auditDomainBoundary(root, harness);
      assert.equal(alignment.matched.length, from && onEvent && useTarget ? machine.transitions.length : 0);
    }, { runs: 60 });
});

const graphArb = int(1, 8).chain(n => record({
  n: constant(n),
  edges: array(tuple(int(0, n - 1), int(0, n - 1)).map(([from, to]) => ({ from, to })), { maxLength: 3 * n }),
  initial: subarray(Array.from({ length: n }, (_, i) => i), { minLength: 1 }),
  terminal: subarray(Array.from({ length: n }, (_, i) => i)),
}));

test('P3: AG EF Terminal traps match an independent closure oracle and carry shortest witness paths', t => {
  property(t, graphArb, ({ n, edges, initial, terminal }) => {
    const reach = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => i === j));
    for (const { from, to } of edges) reach[from][to] = true;
    for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (reach[i][k] && reach[k][j]) reach[i][j] = true;
    const reachable = (v: number) => initial.some(s => reach[s][v]);
    const expected = Array.from({ length: n }, (_, v) => v).filter(v => reachable(v) && !terminal.some(x => reach[v][x]));
    const dist = Array.from({ length: n }, (_, v) => (initial.includes(v) ? 0 : Infinity));
    for (let round = 0; round < n; round++) for (const { from, to } of edges) dist[to] = Math.min(dist[to], dist[from] + 1);

    const traps = terminalTraps(initial, edges, v => terminal.includes(v));
    assert.deepEqual(traps.map(x => x.state).sort((a, b) => a - b), expected);
    for (const { state, witness } of traps) {
      assert.ok(initial.includes(witness[0]));
      assert.equal(witness.at(-1), state);
      assert.equal(witness.length - 1, dist[state]);
      for (let i = 1; i < witness.length; i++) assert.ok(edges.some(e => e.from === witness[i - 1] && e.to === witness[i]));
    }
  }, { runs: 300 });
});

const waitingStates = subarray(['Queued', 'Held', 'Paused']).map(extra => ['Waiting', ...extra]);

function cycleSpec(root: string, waiting: string[], stateVar: string, lanes?: { sharedExit: boolean; laneFirst: boolean }) {
  const cycle = ['Open', ...waiting];
  const laneStep = lanes ? " /\\ retries' = retries" : '';
  const moves = cycle.map((from, i) =>
    `Move${i} == ${stateVar} = "${from}" /\\ ${stateVar}' = "${cycle[(i + 1) % cycle.length]}"${laneStep}`);
  const order = lanes ? (lanes.laneFirst ? `retries, ${stateVar}` : `${stateVar}, retries`) : stateVar;
  const vars = lanes ? '\n  ' + order.replace(', ', ',\n  ') : order;
  const spec = put(root, 'Cycle.tla', [
    '---- MODULE Cycle ----', `VARIABLES ${vars}`,
    `Init == ${stateVar} = "Open"${lanes ? ' /\\ retries \\in 0..1' : ''}`,
    ...moves,
    `Close == ${stateVar} = "Open"${lanes && !lanes.sharedExit ? ' /\\ retries = 0' : ''} /\\ ${stateVar}' = "Done"${laneStep}`,
    'Next == ' + [...cycle.map((_, i) => `Move${i}`), 'Close'].join(' \\/ '),
    `TypeOK == ${stateVar} \\in {${[...cycle, 'Done'].map(s => JSON.stringify(s)).join(', ')}}`, '====', '',
  ].join('\n'));
  put(root, 'Cycle.cfg', 'INIT Init\nNEXT Next\nINVARIANT TypeOK\nCHECK_DEADLOCK FALSE\n');
  return spec;
}

test('P3: cyclic TLA models keep their exit through a back-edge', async t => {
  await propertyAsync(t, waitingStates, async waiting => {
    const spec = cycleSpec(tempRepo(t), waiting, 'state');
    const pass = await renderStatechart(spec, { terminalStates: ['Done'] });
    assert.deepEqual([pass.verdict, pass.exitCode, pass.violations], ['PASS', 0, []]);
    const trap = await renderStatechart(spec, { terminalStates: [waiting[0]] });
    assert.deepEqual([trap.verdict, trap.exitCode, trap.violations], ['BROKEN_UNSOUND', 1, ['TerminalReachability']]);
    assert.match(trap.markdown, /TerminalReachability\): Done — 経路 Open → Done/);
  }, { runs: 20 });
});

test('P3: multi-variable TLA models check the selected stateVar from every reachable valuation', async t => {
  await propertyAsync(t, tuple(waitingStates, elements('phase', 'stage'), bool(), bool()), async ([waiting, stateVar, sharedExit, laneFirst]) => {
    const spec = cycleSpec(tempRepo(t), waiting, stateVar, { sharedExit, laneFirst });
    const terminalStates = ['Done'];
    const selected = await renderStatechart(spec, { terminalStates, stateVar });
    assert.equal(selected.state_var, stateVar);
    assert.deepEqual([selected.verdict, selected.violations], sharedExit ? ['PASS', []] : ['BROKEN_UNSOUND', ['TerminalReachability']]);
    const other = await renderStatechart(spec, { terminalStates, stateVar: 'retries' });
    assert.deepEqual([other.verdict, other.violations], ['BROKEN_UNSOUND', ['TerminalReachability']]);
    const ambiguous = await renderStatechart(spec, { terminalStates });
    assert.deepEqual([ambiguous.verdict, ambiguous.exitCode], ['INVALID_INPUT', 2]);
  }, { runs: 30 });
});

test('P3: terminal evidence for an inferred variable requires a state graph and a non-empty variable', async t => {
  const root = tempRepo(t);
  const base = graphOf([{ id: 'cycle', states: ['Open', 'Waiting', 'Done'], initial: 'Open', transitions: [
    { from: 'Open', event: 'wait', to: 'Waiting' }, { from: 'Waiting', event: 'return', to: 'Open' }, { from: 'Open', event: 'close', to: 'Done' },
  ] }]);
  put(root, 'domain/domain.yaml', { ...base, meta: { ...base.meta, tier: 'full' }, contexts: [{ ...base.contexts[0], events: ['Closed'] }],
    state_machines: [{ ...base.state_machines[0], terminal_states: ['Done'], formal_verification: 'required' }] });
  const spec = cycleSpec(root, ['Waiting'], 'state');
  const mutants = [
    { id: 'init', find: 'Init == state = "Open"', replace: 'Init == state = "Lost"', expected_violated_invariant: 'TypeOK' },
    { id: 'target', find: "state' = \"Done\"", replace: "state' = \"Lost\"", expected_violated_invariant: 'TypeOK' },
    { id: 'exit', find: 'Next == Move0 \\/ Move1 \\/ Close', replace: 'Next == Move0 \\/ Move1', expected_violated_invariant: 'TerminalReachability' },
  ];
  const mutationsPath = put(root, 'Cycle.mutations', mutants.map(m => JSON.stringify(m)).join('\n'));
  const checked = await renderStatechart(spec, { mutationsPath, terminalStates: ['Done'] });
  assert.equal(checked.gateCalibrationVerified, true);
  const { evidencePath } = writeStatechartEvidence(root, 'cycle', checked);
  const receipt = JSON.parse(readFileSync(evidencePath, 'utf8'));
  const blockers = () => codes(lockDomain(root, harness, { overdrive: true }).diagnostic.findings).filter(c => c !== 'DOMAIN_REVIEW_MISSING');
  assert.deepEqual(blockers(), []);
  property(t, tuple(bool(), elements<string | null | undefined>(null, undefined, '', ' ', '\t', 'state')), ([lean, variable]) => {
    writeFileSync(evidencePath, JSON.stringify({ ...receipt, checker: lean ? 'lean' : receipt.checker, state_var: variable }));
    assert.deepEqual(blockers(), lean || !variable?.trim() ? ['DOMAIN_STATECHART_UNVERIFIED'] : []);
  }, { runs: 40 });
});

test('P3: state-space overflow is RESOURCE_EXHAUSTED with exit 2 and never PASS', async t => {
  const jar = process.env.FORGE_TLA2TOOLS_JAR;
  delete process.env.FORGE_TLA2TOOLS_JAR;
  t.after(() => { if (jar !== undefined) process.env.FORGE_TLA2TOOLS_JAR = jar; });
  const root = tempRepo(t);
  let i = 0;
  const spec = oneOf(
    tuple(int(224, 400), int(224, 400)).map(([a, b]) => `Init == x \\in 0..${a} /\\ y \\in 0..${b}\nNext == x' = x /\\ y' = y`),
    int(1, 7).map(k => `Init == x = 0 /\\ y = 0\nNext == x' = x + ${k} /\\ y' = y`),
  );
  await propertyAsync(t, tuple(spec, bool()), async ([body, withTerminal]) => {
    const file = put(root, `specs/wide${i}.tla`, `---- MODULE Wide${i++} ----\nVARIABLES x, y\n${body}\nTypeOK == x >= 0\n====\n`);
    const r = await renderStatechart(file, withTerminal ? { terminalStates: ['0'] } : {});
    assert.equal(r.verdict, 'RESOURCE_EXHAUSTED');
    assert.equal(r.exitCode, 2);
    assert.deepEqual(codes(r.findings), ['VERIFICATION_RESOURCE_EXHAUSTED']);
    assert.equal(r.gateCalibrationVerified, false);
  }, { runs: 6 });
});

test('P4: review WIP backpressure blocks new non-hotfix intake exactly when the queue reaches the cap', t => {
  property(t, record({
    newChange: bool(), merging: bool(), kind: elements('feature', 'hotfix', 'refactor', 'docs'),
    waiting: array(int(1, 999).map(n => 'CHG-' + String(n).padStart(3, '0')), { maxLength: 8 }),
    maxReviewWip: oneOf(constant<number | undefined>(undefined), int(1, 6)),
  }), input => {
    const r = reviewIntake(input);
    const blocks = input.newChange && !input.merging && input.kind !== 'hotfix' && input.maxReviewWip !== undefined && input.waiting.length >= input.maxReviewWip;
    assert.equal(r !== null, blocks);
    if (!input.newChange || input.kind === 'hotfix') assert.equal(r, null);
    if (r) assert.deepEqual(r, {
      status: 'BACKPRESSURE', code: 'REVIEW_WIP_CAP_REACHED', exitCode: 2, active_review_wip: input.waiting.length,
      max_review_wip: input.maxReviewWip, waiting_changes: input.waiting, redirected_lane: 'wfi-and-hardening',
      recommended_commands: ['forge wfi show', 'forge domain audit-boundary', 'npm test'],
    });
  }, { runs: 500 });
});

test('P5: unblocking resumes the correct phase after any number of pre-implementation pauses', t => {
  property(t, tuple(array(int(1, 3), { maxLength: 8 }), int(1, 5), bool()), ([retries, stop, hotfix]) => {
    const phases: WorkflowState[] = ['SCOPING', 'SPEC_EVALUATING', 'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING'];
    const path: WorkflowState[] = hotfix ? ['HOTFIX_EXPEDITED', 'BLOCKED'] : [
      ...retries.flatMap(length => [...phases.slice(0, length), 'BLOCKED' as const]), ...phases.slice(0, stop), 'BLOCKED',
    ];
    const history = path.map((to, index) => ({ from: path[index - 1] ?? null, to, actor: 'kernel', git_sha: 'a'.repeat(40), timestamp: '2026-01-01T00:00:00Z' }));
    assert.equal(unblockTarget({ change_kind: hotfix ? 'hotfix' : 'feature', history }), hotfix ? 'RECONCILING' : stop <= 3 ? 'SCOPING' : 'SELF_CHECKING');
  }, { runs: 100 });
});

type AdrOp =
  | { op: 'record'; irreversible: boolean; provisional: string | undefined }
  | { op: 'resolve'; target: number; choice: string }
  | { op: 'reconcile'; target: number };
const CHOICES = ['keep', 'drop', 'nope'];
const adrOp = oneOf<AdrOp>(
  record({ op: constant('record' as const), irreversible: bool(), provisional: oneOf(constant<string | undefined>(undefined), elements<string | undefined>(...CHOICES)) }),
  record({ op: constant('resolve' as const), target: int(0, 4), choice: elements(...CHOICES) }),
  record({ op: constant('reconcile' as const), target: int(0, 4) }),
);

const thrown = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const adrId = (i: number) => 'ADR-' + String(i + 1).padStart(3, '0');

test('P5: the Mini-ADR ledger follows its model, projects to a valid dashboard, and blocks verify until reconciled', t => {
  property(t, array(adrOp, { minLength: 1, maxLength: 7 }), ops => {
    const root = tempRepo(t);
    ledgerThrough(root, 'CHG-001', ['SCOPING']);
    put(root, 'changes/CHG-001/change.yaml', 'title: Void prescriptions safely\n');
    const model: Array<{ status: AdrStatus; provisional: string | null; human?: string }> = [];
    const options = [{ id: 'keep', label: 'Keep', summary: 'Keep rows' }, { id: 'drop', label: 'Drop', summary: 'Drop rows' }];
    const known = (c: string) => options.some(o => o.id === c);
    for (const step of ops.flatMap(op => [op, op])) {
      if (step.op === 'record') {
        const { irreversible, provisional } = step;
        const expect = irreversible && provisional !== undefined ? 'IRREVERSIBLE_DECISION_REQUIRES_HUMAN'
          : !irreversible && (provisional === undefined || !known(provisional)) ? 'INVALID_ADR_CHOICE' : null;
        assert.equal(thrown(() => recordAdr(root, harness, 'CHG-001', { question: 'Drop history?', options, irreversible,
          ...(provisional !== undefined && { provisional }) })), expect);
        const status = irreversible ? 'blocked' : 'provisional';
        const choice = provisional ?? null;
        if (!expect && !model.some(item => item.status === status && item.provisional === choice)) model.push({ status, provisional: choice });
      } else if (step.op === 'resolve') {
        const item = model[step.target];
        const expect = !item ? 'ADR_NOT_FOUND' : item.status === 'accepted' && item.human !== step.choice ? 'ADR_ALREADY_ACCEPTED' : !known(step.choice) ? 'INVALID_ADR_CHOICE' : null;
        assert.equal(thrown(() => resolveAdr(root, harness, 'CHG-001', adrId(step.target), step.choice, 'alice')), expect);
        if (!expect) Object.assign(item, { status: item.provisional === step.choice ? 'accepted' : 'overridden', human: step.choice });
      } else {
        const item = model[step.target];
        const expect = !item ? 'ADR_NOT_FOUND' : item.status !== 'overridden' && item.status !== 'accepted' ? 'ADR_NOT_OVERRIDDEN' : null;
        assert.equal(thrown(() => reconcileAdr(root, harness, 'CHG-001', adrId(step.target))), expect);
        if (!expect) Object.assign(item, { status: 'accepted', provisional: item.human });
      }
      const ledger = readAdrLedger(root, harness, 'CHG-001');
      assert.deepEqual(ledger.items.map(x => [x.status, x.provisional_choice, x.human_choice]), model.map(x => [x.status, x.provisional, x.human]));
      assert.equal(readState(root, 'CHG-001').open_questions_count, model.filter(x => x.status === 'blocked').length);
      assert.deepEqual(adrBlockers(root, harness, 'CHG-001').map(b => b.split(' ').slice(0, 2).join(' ')), model.flatMap((x, i) =>
        x.status === 'overridden' ? [`ADR_OVERRIDE_UNRECONCILED: ${adrId(i)}`] : x.status === 'blocked' ? [`ADR_BLOCKED_ON_HUMAN: ${adrId(i)}`] : []));
    }
    const snapshot = buildDashboardSnapshot(root, harness);
    assert.equal(snapshot.error, null);
    const data = snapshot.data!;
    if (model.length) assert.equal(data.quality_summary.evidence_digests['assumptions/CHG-001'], jcsSha256(readAdrLedger(root, harness, 'CHG-001')));
    assert.deepEqual(data.spec_decisions.map(d => [d.decision_id, d.status]), model.flatMap((x, i) =>
      x.status === 'accepted' ? [] : [[`CHG-001:${adrId(i)}`, x.status === 'provisional' ? 'local-draft-selected' : 'open']]));
  }, { runs: 40 });
});

test('P5: option and choice identifiers reject secrets and malformed input before persistence', t => {
  property(t, tuple(elements('sk-live-', 'sk-test-', 'ghp_', 'invalid/'), int(20, 64)), ([prefix, length]) => {
    const root = tempRepo(t);
    const id = 'CHG-001';
    ledgerThrough(root, id, ['SCOPING']);
    const bad = prefix + 'a'.repeat(length);
    const options = ['first', 'second'].map(name => ({ id: name, label: name, summary: name }));
    assert.equal(thrown(() => parseAdrOption(bad + ':One')), 'INVALID_ADR_OPTION');
    for (const input of [{ options: [{ ...options[0], id: bad }, options[1]], provisional: bad }, { options, provisional: bad }])
      assert.equal(thrown(() => recordAdr(root, harness, id, { question: 'Keep?', ...input })), 'INVALID_ADR_OPTION');
    recordAdr(root, harness, id, { question: 'Keep?', options, provisional: 'first' });
    const ledger = join(root, 'changes', id, 'assumptions.yaml');
    const before = readFileSync(ledger);
    assert.equal(thrown(() => resolveAdr(root, harness, id, 'ADR-001', bad, 'alice')), 'INVALID_ADR_OPTION');
    assert.deepEqual(readFileSync(ledger), before);
    assert.deepEqual(readAdrLedger(root, harness, id).items.map(item => item.adr_id), ['ADR-001']);
  }, { runs: 24 });
});

test('P5: the brief binds each audited receipt to the current decision trail bytes', t => {
  property(t, tuple(bool(), bool(), bool(), int(1, 100)), ([audited, hasDigest, changed, n]) => {
    const root = tempRepo(t);
    const id = 'CHG-001';
    ledgerThrough(root, id, ['SCOPING']);
    const trail = 'review ' + n + '\n';
    put(root, 'changes/CHG-001/decisions.tsv', changed ? trail + 'updated\n' : trail);
    put(root, 'changes/CHG-001/trail-audit.json', { audit_status: audited ? 'AUDITED' : 'UNAUDITED',
      ...(hasDigest && { decisions_tsv_sha256: sha256Hex(trail) }) });
    assert.equal(writeBrief(root, harness, id).markdown.includes('要再検証（decisions.tsv 更新済み）'), audited && (!hasDigest || changed));
  }, { runs: 24 });
});
