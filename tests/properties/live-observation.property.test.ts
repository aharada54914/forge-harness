// P9 — live observation (aee5a0b..046c987 sql.ts / cloud.ts): SQL telemetry is accepted only inside the 300 s window,
// only for the exact database, engine, execution limits and request digest, and any activity or partial DDL makes the state
// UNKNOWN (never guessed); applied history is classified IN_SYNC / PENDING / DRIFTED by the declared-prefix rule. Cloud
// receipt chains bind exact predecessor bytes, the attestation, the preview window and the exact deployed resource set.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { validateCloudReceiptChain } from '../../src/packs/cloud.ts';
import { observeSqlState } from '../../src/packs/sql.ts';
import { jcsSha256 } from '../../src/pure/jcs.ts';
import { harness, put, schema, tempRepo } from '../unit/fixtures.ts';
import {
  array, bool, elements, frequency, int, permutation, propertyAsync, property, record, stringOf, ALNUM, LOWER,
} from './shrinking-pbt.ts';

const sha = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');

// ---------------------------------------------------------------------------------------------------
// SQL observation
// ---------------------------------------------------------------------------------------------------

const DECLARED = ['db/migrations/001.sql', 'db/migrations/002.sql', 'db/migrations/003.sql'];
const STRAY = 'db/migrations/999.sql';
type Tamper = 'none' | 'database_id' | 'migrations_sha256' | 'input_sha256' | 'engine' | 'limits' | 'limits-missing' | 'missing-array'
  | 'applied-type' | 'ddl-type' | 'garbled' | 'bad-instant';
type Hazard = 'none' | 'partial_ddl' | 'active_queries' | 'open_transactions' | 'blocking_locks' | 'invalid_indexes';

const telemetryCase = record({
  applied: frequency<string[]>([2, elements(...DECLARED.map((_, i) => DECLARED.slice(0, i + 1)), [] as string[], DECLARED)],
    [1, array(elements(...DECLARED, STRAY), { maxLength: 4 })]),
  offsetMs: frequency<number>([4, int(-299_000, 0)], [1, int(-400_000, 120_000)], [1, elements(-300_000, -300_001, 0, 1)]),
  tamper: frequency<Tamper>([8, elements<Tamper>('none')], [3, elements<Tamper>('database_id', 'migrations_sha256', 'input_sha256', 'engine',
    'limits', 'limits-missing', 'missing-array', 'applied-type', 'ddl-type', 'garbled', 'bad-instant')]),
  hazard: frequency<Hazard>([8, elements<Hazard>('none')], [2, elements<Hazard>('partial_ddl', 'active_queries', 'open_transactions',
    'blocking_locks', 'invalid_indexes')]),
  field: int(0, 9),
  secret: stringOf(ALNUM, { minLength: 16, maxLength: 24 }),
  keyOrder: permutation([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
});

test('P9: SQL observation never guesses — window, identity, activity and the declared-prefix rule decide the state exactly', async t => {
  const root = tempRepo(t);
  const contract = schema('sql-contract').examples[0];
  contract.database_id = 'billing-production';
  put(root, 'db/sql-contract.yaml', contract);
  DECLARED.forEach((path, i) => put(root, path, `CREATE TABLE public.t${i} (id integer);`));
  put(root, contract.mutation_check_ref, ['role', 'execution-limits'].map(category =>
    JSON.stringify({ id: category, category, target: 'public.invoices', expected_failing_test: category })).join('\n'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@localhost', ...args], { cwd: root });
  git('init', '-qb', 'main');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  const migrations = DECLARED.map(path => ({ path, sha256: sha(readFileSync(join(root, path))) }));
  const migrations_sha256 = jcsSha256(migrations);
  const input_sha256 = jcsSha256({ schema: 'forge-sql-observe/v1', engine: contract.engine, database_id: contract.database_id,
    migrations, migrations_sha256, execution_limits: contract.execution_limits });
  const NOW = Date.parse('2026-11-30T12:00:00Z');
  t.mock.method(Date, 'now', () => NOW);
  const states = new Set<string>();
  await propertyAsync(t, telemetryCase, async c => {
    const limits = Object.keys(contract.execution_limits);
    const telemetry: Record<string, unknown> = {
      input_sha256, database_id: contract.database_id, migrations_sha256, engine: { ...contract.engine },
      execution_limits: { ...contract.execution_limits }, observed_at: new Date(NOW + c.offsetMs).toISOString(),
      active_queries: [], open_transactions: [], blocking_locks: [], invalid_indexes: [], partial_ddl_detected: false,
      applied_migrations: c.applied, schema_objects: [{ name: 'invoices', type: 'table', dsn: `postgres://svc:${c.secret}@db.internal/billing` }],
    };
    const engineKey = Object.keys(contract.engine)[c.field % Object.keys(contract.engine).length];
    const limitKey = limits[c.field % limits.length];
    const arrays = ['applied_migrations', 'schema_objects', 'active_queries', 'open_transactions', 'blocking_locks', 'invalid_indexes'];
    switch (c.tamper) {
      case 'database_id': telemetry.database_id = 'billing-staging'; break;
      case 'migrations_sha256': telemetry.migrations_sha256 = '0'.repeat(64); break;
      case 'input_sha256': telemetry.input_sha256 = jcsSha256({ replay: c.secret }); break;
      case 'engine': (telemetry.engine as Record<string, unknown>)[engineKey] = 'other'; break;
      case 'limits': (telemetry.execution_limits as Record<string, unknown>)[limitKey] = 'wrong'; break;
      case 'limits-missing': delete (telemetry.execution_limits as Record<string, unknown>)[limitKey]; break;
      case 'missing-array': delete telemetry[arrays[c.field % arrays.length]]; break;
      case 'applied-type': telemetry.applied_migrations = [...c.applied, '']; break;
      case 'ddl-type': telemetry.partial_ddl_detected = 'false'; break;
      case 'bad-instant': telemetry.observed_at = '2026-02-30T00:00:00Z'; break;
      default: break;
    }
    if (c.hazard === 'partial_ddl') telemetry.partial_ddl_detected = true;
    else if (c.hazard !== 'none') telemetry[c.hazard] = [{ pid: 1 + c.field }];
    // Key order is not an input.
    const keys = Object.keys(telemetry);
    const ordered = Object.fromEntries(c.keyOrder.filter(i => i < keys.length).map(i => [keys[i], telemetry[keys[i]]]));
    put(root, 'telemetry.json', c.tamper === 'garbled' ? 'connection reset by peer' : JSON.stringify(ordered));
    const { diagnostic, observation } = await observeSqlState(join(root, 'db/sql-contract.yaml'), undefined, harness, { observationFile: 'telemetry.json' });
    const inWindow = c.offsetMs >= -300_000 && c.offsetMs <= 0;
    const prefix = c.applied.every((path, i) => DECLARED[i] === path);
    const expected = c.tamper !== 'none' || c.hazard !== 'none' || !inWindow ? 'UNKNOWN'
      : !prefix ? 'DRIFTED' : c.applied.length === DECLARED.length ? 'IN_SYNC' : 'PENDING';
    assert.equal(observation?.db_state, expected, JSON.stringify(c));
    assert.equal(diagnostic.status, expected === 'UNKNOWN' ? 'UNKNOWN' : expected === 'DRIFTED' ? 'FAIL' : 'PASS');
    if (expected === 'PENDING' || expected === 'IN_SYNC') assert.deepEqual(observation?.pending, DECLARED.slice(c.applied.length));
    if (expected === 'DRIFTED') assert.ok(diagnostic.findings.some(f => f.code === 'SQL_STATE_DRIFT'));
    assert.ok(!JSON.stringify({ diagnostic, observation }).includes(c.secret), 'telemetry secrets never reach the observation');
    states.add(expected);
  }, { runs: 36 });
  assert.equal(states.size, 4, 'IN_SYNC, PENDING, DRIFTED and UNKNOWN were all generated: ' + [...states].join(','));
});

// ---------------------------------------------------------------------------------------------------
// Cloud receipt chain
// ---------------------------------------------------------------------------------------------------

const intent = schema('cloud-intent').examples[1];
const REVISION = 'a'.repeat(40);
const RUN = '4242';
const NOW = Date.parse('2026-11-30T12:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const CHANGE_REF = 'arn:aws:cloudformation:ap-northeast-1:123456789012:changeSet/billing/abc';

const resourceId = stringOf(LOWER + '-/:', { minLength: 1, maxLength: 12 }).map(s => 'arn:aws:cloudformation:stack/' + s);
type ChainEdit =
  | 'none' | 'no-apply' | 'dup-resource' | 'blank-resource' | 'padded-resource' | 'resource-is-change-ref' | 'no-resources'
  | 'primary-is-change-ref' | 'no-primary' | 'completed-before-applied' | 'issued-before-completed' | 'applied-before-preview'
  | 'applied-after-expiry' | 'preview-window-too-long' | 'future-issued' | 'broken-predecessor' | 'changed-inputs' | 'bad-attestation'
  | 'wrong-approval-env' | 'wrong-approval-run' | 'destructive-flip' | 'preview-sha' | 'change-ref' | 'wrong-env' | 'wrong-revision'
  | 'wrong-run' | 'secret' | 'attested-drift' | 'expired-unapplied' | 'state' | 'aws-ref';
const EDITS: ChainEdit[] = ['dup-resource', 'blank-resource', 'padded-resource', 'resource-is-change-ref', 'no-resources',
  'primary-is-change-ref', 'no-primary', 'completed-before-applied', 'issued-before-completed', 'applied-before-preview',
  'applied-after-expiry', 'preview-window-too-long', 'future-issued', 'broken-predecessor', 'changed-inputs', 'bad-attestation',
  'wrong-approval-env', 'wrong-approval-run', 'destructive-flip', 'preview-sha', 'change-ref', 'wrong-env', 'wrong-revision', 'wrong-run',
  'secret', 'attested-drift', 'expired-unapplied', 'state', 'aws-ref'];

const chainCase = record({
  resources: array(resourceId, { minLength: 1, maxLength: 4 }).map(ids => [...new Set(ids)]),
  edit: frequency<ChainEdit>([3, elements<ChainEdit>('none', 'no-apply')], [6, elements(...EDITS)]),
  destructive: bool(),
  keySeed: int(0, 1_000_000),
  pick: int(0, 3),
});

function serialize(value: Record<string, unknown>, seed: number): string {
  const keys = Object.keys(value);
  for (let i = keys.length - 1; i > 0; i--) { seed = (seed * 1103515245 + 12345) >>> 0; const j = seed % (i + 1); [keys[i], keys[j]] = [keys[j], keys[i]]; }
  return JSON.stringify(Object.fromEntries(keys.map(k => [k, value[k]])));
}

function buildChain(c: { resources: string[]; edit: ChainEdit; destructive: boolean; keySeed: number; pick: number }) {
  const e = c.edit;
  const common = { schema: 'forge-cloud-receipt/v1', provider: intent.provider, unit_id: intent.unit_id,
    environment: e === 'wrong-env' ? 'prod' : intent.environment, source_revision: e === 'wrong-revision' ? 'b'.repeat(40) : REVISION,
    ci_run_id: e === 'wrong-run' ? '4243' : RUN, input_artifacts: [{ path: 'template.json', sha256: sha('{}') }],
    dependency_lock_sha256: sha('lock'), intent_sha256: sha('intent'), secrets_scrubbed: true };
  const synth: Record<string, unknown> = { ...common, receipt_kind: 'plan', cloud_state: 'SYNTHESIZED', issued_at: at(-50), predecessor_receipt_sha256s: [] };
  const synthBody = serialize(synth, c.keySeed);
  const attested: Record<string, unknown> = { ...synth, predecessor_receipt_sha256s: [sha(synthBody)], ...(e === 'attested-drift' && { issued_at: at(-49) }) };
  const attestedBody = serialize(attested, c.keySeed + 1);
  const previewIssued = e === 'expired-unapplied' ? -70 : -40;
  const preview: Record<string, unknown> = { ...common, receipt_kind: 'preview', cloud_state: 'PREVIEW_READY', issued_at: at(previewIssued),
    predecessor_receipt_sha256s: [e === 'broken-predecessor' && c.pick === 0 ? sha(synthBody) : sha(attestedBody)],
    attestation_sha256: e === 'bad-attestation' ? sha(synthBody) : sha(attestedBody), preview_sha256: 'e'.repeat(64),
    preview_expires_at: at(previewIssued + (e === 'preview-window-too-long' ? 61 : 60)), has_destructive_replace: c.destructive,
    provider_change_ref: e === 'aws-ref' ? 'sha256:' + sha('{}') : CHANGE_REF,
    ...(e === 'changed-inputs' && c.pick < 2 && { input_artifacts: [{ path: 'template.json', sha256: sha('{"x":1}') }] }),
    ...(e === 'state' && c.pick === 0 && { cloud_state: 'PREPARE_AUTHORIZED' }) };
  const previewBody = serialize(preview, c.keySeed + 2);
  if (e === 'no-apply' || e === 'expired-unapplied') return [synthBody, attestedBody, previewBody];
  const ids = e === 'dup-resource' ? [...c.resources, c.resources[0]] : e === 'blank-resource' ? [...c.resources, ' ']
    : e === 'padded-resource' ? [' ' + c.resources[0]] : e === 'resource-is-change-ref' ? [...c.resources, CHANGE_REF] : c.resources;
  const applied: Record<string, unknown> = { ...common, receipt_kind: 'apply', cloud_state: e === 'state' && c.pick > 0 ? 'EXECUTING' : 'APPLIED',
    predecessor_receipt_sha256s: [e === 'broken-predecessor' && c.pick > 0 ? sha(attestedBody) : sha(previewBody)],
    attestation_sha256: sha(attestedBody), preview_sha256: e === 'preview-sha' ? 'f'.repeat(64) : 'e'.repeat(64),
    preview_expires_at: preview.preview_expires_at, has_destructive_replace: e === 'destructive-flip' ? !c.destructive : c.destructive,
    provider_change_ref: e === 'change-ref' ? CHANGE_REF + 'x' : preview.provider_change_ref,
    approval_ref: `github-environment:${e === 'wrong-approval-env' ? 'prod' : intent.environment}-apply:run/${e === 'wrong-approval-run' ? '1' : RUN}`,
    applied_at: at(e === 'applied-before-preview' ? -41 : e === 'applied-after-expiry' ? 21 : -30),
    completed_at: at(e === 'completed-before-applied' ? -31 : -20),
    issued_at: at(e === 'issued-before-completed' ? -25 : e === 'future-issued' ? 1 : e === 'applied-after-expiry' ? 22 : -10),
    provider_resource_id: e === 'primary-is-change-ref' ? CHANGE_REF : c.resources[0],
    provider_resource_ids: e === 'no-resources' ? [] : ids,
    ...(e === 'secret' && { failure_reason: 'retry with password=' + 'hunter2hunter2' }),
    ...(e === 'changed-inputs' && c.pick >= 2 && { dependency_lock_sha256: sha('other-lock') }) };
  if (e === 'no-primary') delete applied.provider_resource_id;
  return [synthBody, attestedBody, previewBody, serialize(applied, c.keySeed + 3)];
}

test('P9: a cloud receipt chain verifies only with exact predecessor bytes, a live preview window and an exact deployed resource set', t => {
  const seen = new Map<string, number>();
  property(t, chainCase, c => {
    const bodies = buildChain(c);
    const valid = c.edit === 'none' || c.edit === 'no-apply';
    const run = () => validateCloudReceiptChain(bodies, intent, REVISION, RUN, harness, NOW);
    if (valid) {
      const receipt = run();
      assert.equal(receipt.receipt_kind, c.edit === 'none' ? 'apply' : 'preview');
      if (c.edit === 'none') assert.deepEqual([...receipt.provider_resource_ids!].sort(), [...c.resources].sort());
    } else {
      assert.throws(run, c.edit);
    }
    seen.set(c.edit, (seen.get(c.edit) ?? 0) + 1);
  }, { runs: 600 });
  assert.ok(seen.size >= 25, 'most edits were exercised: ' + seen.size);
});
