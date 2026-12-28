import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { reviewInputs } from '../../src/ledger/quality-evidence.ts';
import { planAndValidateCloud } from '../../src/packs/cloud.ts';
import { validateSqlContract } from '../../src/packs/sql.ts';
import { jcsSha256, sha256Hex } from '../../src/pure/jcs.ts';
import { date, harness, put, runFixture, schema, tempRepo } from './fixtures.ts';

function repoWithFixedHead(t: TestContext) {
  const root = realpathSync(tempRepo(t));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@localhost', GIT_COMMITTER_EMAIL: 'fixture@localhost',
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  }).trim();
  git('init', '-q', '--object-format=sha1');
  git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'Baseline');
  return { root, git };
}

test('review digest and returned files use POSIX path order', t => {
  const { root, git } = repoWithFixedHead(t);
  const run = runFixture();
  const refs = ['docs2.md', 'docs/a.md'].map(path => {
    put(root, path, path);
    return { path, baseline_sha256: sha256Hex(path) };
  });
  const change = JSON.stringify({ living_spec_refs: refs });
  const dir = 'changes/' + run.change_id;
  put(root, dir + '/change.yaml', change);
  put(root, dir + '/exit-predicate.json', '{}');
  const files = [
    [dir + '/change.yaml', sha256Hex(change)], [dir + '/exit-predicate.json', sha256Hex('{}')],
    ['docs/a.md', sha256Hex('docs/a.md')], ['docs2.md', sha256Hex('docs2.md')],
  ];
  const review = reviewInputs(root, run, 'spec');
  assert.equal(review.digest, jcsSha256({ run_id: run.run_id, phase: 'spec',
    head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), files }));
  assert.deepEqual([...review.files], files.map(([path]) => join(root, path)));
});

test('SQL migrations follow POSIX path order across directory boundaries', t => {
  const root = realpathSync(tempRepo(t));
  const contract = schema('sql-contract').examples[0];
  const file = put(root, 'db/sql-contract.yaml', contract);
  const dir = join(root, contract.migration_owner.source_dir);
  const sibling = put(dir, 'docs2.sql', 'SELECT 2;');
  const nested = put(dir, 'docs/a.sql', 'SELECT 1;');
  const first = put(dir, 'docs-1.sql', 'SELECT 0;');
  assert.deepEqual(validateSqlContract(file, undefined, harness).migrations, [first, nested, sibling]);
});

test('cloud plan records tracked artifacts in POSIX path order', async t => {
  const { root, git } = repoWithFixedHead(t);
  const intent = schema('cloud-intent').examples[1];
  const intentPath = intent.stack_path + '/cloud-intent.yaml';
  put(root, intentPath, intent);
  put(root, 'docs2.md', 'sibling');
  put(root, 'docs/a.md', 'nested');
  git('add', '--', intentPath, 'docs2.md', 'docs/a.md');
  const { receipts } = await planAndValidateCloud(root, harness, { mode: 'plan' });
  assert.deepEqual(receipts[0]?.receipt.input_artifacts, [
    { path: 'docs/a.md', sha256: sha256Hex('nested') },
    { path: 'docs2.md', sha256: sha256Hex('sibling') },
    { path: intentPath, sha256: sha256Hex(JSON.stringify(intent)) },
  ]);
});
