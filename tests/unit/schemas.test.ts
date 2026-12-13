import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { validateAgainstSchemaFile } from '../../src/pure/schema-validator.ts';
import { harness, schema } from './fixtures.ts';

const names = ['change-request', 'cloud-intent', 'cloud-receipt', 'diagnostic-result', 'domain-graph',
  'forge-config', 'forge-manifest', 'improvement-proposal', 'mini-adr', 'sql-contract', 'status-dashboard', 'workflow-ledger'];
const validate = (name: string, sample: unknown) => validateAgainstSchemaFile(name + '.schema.json', sample, harness);
test('all shipped schemas have behavioral coverage', () => {
  assert.deepEqual(readdirSync(join(harness, 'schemas')).sort(), names.map(n => n + '.schema.json'));
});
for (const name of names) {
  test(name + ' accepts every documented example and rejects missing required fields', () => {
    const { examples, required } = schema(name);
    assert.ok(examples.length > 0);
    for (const example of examples) {
      const result = validate(name, example);
      assert.equal(result.valid, true, result.errors.join('\n'));
      for (const key of required) {
        const copy = structuredClone(example);
        delete copy[key];
        assert.equal(validate(name, copy).valid, false, 'missing ' + key);
      }
    }
  });
}

test('runtime floor and reviewer access constraints', () => {
  const manifest = schema('forge-manifest').examples[0];
  for (const key of ['minVersion', 'recommendedVersion']) {
    const old = structuredClone(manifest);
    old.runtime[key] = '26.0.0';
    assert.equal(validate('forge-manifest', old).valid, false);
  }
  manifest.agents.find((a: {role: string}) => a.role === 'spec-reviewer-a').access = 'read-and-verify';
  assert.equal(validate('forge-manifest', manifest).valid, false);
});
test('SQL server contract rejects a PostgreSQL image', () => {
  const sample = schema('sql-contract').examples[0];
  const postgresImage = sample.sandbox.container_image;
  sample.engine.family = 'mssql';
  sample.engine.compatibility_level = '160';
  sample.target_product = 'azure-sql-db';
  sample.sandbox.container_image = 'mcr.microsoft.com/mssql/server:2022@sha256:' + 'a'.repeat(64);
  assert.equal(validate('sql-contract', sample).valid, true);
  sample.sandbox.container_image = postgresImage;
  assert.equal(validate('sql-contract', sample).valid, false);
});
test('interrogation evidence, hotfix status, and execution mode constraints', () => {
  const diagnostic = schema('diagnostic-result').examples.find((d: {source_command: string}) => d.source_command === 'interrogate');
  delete diagnostic.findings[0].run_proof;
  assert.equal(validate('diagnostic-result', diagnostic).valid, false);
  const change = schema('change-request').examples[0];
  assert.equal(change.change_kind, 'feature');
  change.status = 'Hotfix-Deployed';
  assert.equal(validate('change-request', change).valid, false);
  for (const ledger of schema('workflow-ledger').examples) {
    delete ledger.approval;
    assert.equal(validate('workflow-ledger', ledger).valid, ledger.execution_mode === 'overdrive');
  }
});
