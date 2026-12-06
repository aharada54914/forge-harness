import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runCloudStage } from '../../src/packs/cloud.ts';
import { put, schema, tempRepo } from './fixtures.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const harness = join(import.meta.dirname,'../..');
const entry = join(harness,'bin/forge.mjs');

test('every canonical CLI command is reachable and offers a JSON response', () => {
  const spec = readFileSync(join(harness,'docs/spec/specs/01-core-kernel.md'),'utf8').split('## 2. ')[1].split('### 2.1')[0];
  const names = new Set(spec.split('\n').filter(line => line.startsWith('| `forge '))
    .flatMap(line => [...line.split(' | ')[0].matchAll(/`forge ([a-z-]+)/g)].map(match => match[1])));
  assert.ok(names.size >= 28);
  const root = mkdtempSync(join(tmpdir(),'forge-cli-surface-'));
  try {
    for (const name of names) {
      const run = spawnSync(process.execPath,[entry,name,'--invalid-surface-probe','--json'],{cwd:root,encoding:'utf8',timeout:10000});
      assert.equal(run.error,undefined,name);
      const output = JSON.parse(run.stdout);
      assert.doesNotMatch(JSON.stringify(output), /unknown command[: ]/i,name);
      assert.ok([0,1,2].includes(run.status ?? -1),name);
    }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('canonical change lifecycle commands operate on a real disposable Git project', () => {
  const root = mkdtempSync(join(tmpdir(),'forge-cli-project-'));
  const run = (exe:string,args:string[],expected:number) => {
    const child = spawnSync(exe,args,{cwd:root,encoding:'utf8',input:'',timeout:20000});
    assert.equal(child.status,expected,args.join(' ')+'\n'+child.stdout+'\n'+child.stderr);
    return child.stdout;
  };
  const git = (...args:string[]) => run('git',args,0);
  const forge = (args:string[],expected=0) => JSON.parse(run(process.execPath,[entry,...args,'--json'],expected));
  try {
    git('init','-qb','main');
    git('config','user.name','Trial');
    git('config','user.email','trial@localhost');
    writeFileSync(join(root,'.gitignore'),'/changes/\n/.forge/\n');
    git('add','-A');
    git('commit','-qm','Baseline');
    const plan = forge(['plan','Design the trial']);
    assert.equal(plan.state,'SCOPING');
    assert.equal(plan.changeId,'CHG-001');
    assert.equal(forge(['change','--kind','bugfix','Repair the trial']).changeId,'CHG-002');
    const hotfix = forge(['hotfix','start','INC-123']);
    assert.equal(hotfix.state,'HOTFIX_EXPEDITED');
    assert.equal(hotfix.run.risk_tier,'tier-2');
    writeFileSync(join(root,'app.ts'),'export const total = 0;\n');
    assert.deepEqual(forge(['impact','--change','CHG-002']).touched_paths,['app.ts']);
    const proposal = forge(['reconcile','CHG-002','--prepare']);
    assert.equal(proposal.status,'PREPARED');
    assert.ok(existsSync(proposal.path));
    const tree = forge(['worktree','create','CHG-002']);
    assert.ok(existsSync(join(tree.path,'.git')));
    assert.equal(forge(['worktree','clean','CHG-002']).operation,'clean');
    assert.equal(forge(['retro','--change','CHG-002']).status,'PASS');
    assert.equal(forge(['drift','--layer','spec','--change','CHG-002']).status,'CLEAN');
    assert.equal(forge(['ship','--change','CHG-002'],2).code,'SHIP_NOT_READY');
  } finally { rmSync(root,{recursive:true,force:true}); }
});

function project(t: import('node:test').TestContext) {
  const root = tempRepo(t);
  const run = (exe: string, args: string[], expected?: number) => {
    const child = spawnSync(exe, args, {cwd: root, encoding: 'utf8', input: '', timeout: 60000});
    if (expected !== undefined) assert.equal(child.status, expected, args.join(' ') + '\n' + child.stdout + '\n' + child.stderr);
    return child;
  };
  const git = (...args: string[]) => run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', ...args], 0).stdout.trim();
  const forge = (args: string[], expected: number) => JSON.parse(run(process.execPath, [entry, ...args, '--json'], expected).stdout);
  git('init', '-qb', 'main');
  return {root, git, forge};
}

test('sql observe reports the database state read-only and never guesses it', t => {
  const {root, git, forge} = project(t);
  const contract = schema('sql-contract').examples[0];
  put(root, 'db/sql-contract.yaml', contract);
  put(root, 'db/migrations/001.sql', 'CREATE TABLE public.invoices (id integer, memo text);');
  put(root, 'db/migrations/002.sql', 'CREATE TABLE public.invoice_lines (id integer, invoice_id integer);');
  put(root, contract.mutation_check_ref, ['role', 'execution-limits'].map(category =>
    JSON.stringify({id: category, category, target: 'public.invoices', expected_failing_test: category})).join('\n'));
  put(root, 'observer.mjs', `let input = '';
process.stdin.on('data', chunk => input += chunk).on('end', () => {
  const request = JSON.parse(input);
  const mode = process.argv[2];
  if (mode === 'garbled') return console.log('connection reset');
  const applied = mode === 'synced' ? request.migrations.map(m => m.path) : mode === 'pending' ? [request.migrations[0].path] : ['db/migrations/002.sql'];
  console.log(JSON.stringify({input_sha256: request.input_sha256, engine: request.engine, applied}));
});
`);
  git('add', '-A'); git('commit', '-qm', 'Invoices');
  const blind = forge(['sql', 'observe'], 3);
  assert.equal(blind.diagnostic.status, 'UNKNOWN');
  assert.ok(blind.diagnostic.findings.some((f: {code: string}) => f.code === 'SQL_OBSERVER_REQUIRED'));
  assert.equal(blind.observation.db_state, 'UNKNOWN');
  assert.ok(existsSync(join(root, blind.diagnostic.evidence_path)));
  const observe = (mode: string, status: number) => forge(['sql', 'observe', '--observer', 'node observer.mjs ' + mode], status);
  assert.equal(observe('synced', 0).observation.db_state, 'IN_SYNC');
  const pending = observe('pending', 0).observation;
  assert.equal(pending.db_state, 'PENDING');
  assert.deepEqual(pending.pending, ['db/migrations/002.sql']);
  const drift = observe('drift', 1);
  assert.equal(drift.observation.db_state, 'DRIFTED');
  assert.ok(drift.diagnostic.findings.some((f: {code: string}) => f.code === 'SQL_STATE_DRIFT'));
  assert.equal(observe('garbled', 3).observation.db_state, 'UNKNOWN');
  assert.equal(readFileSync(join(root, 'db/migrations/001.sql'), 'utf8'), 'CREATE TABLE public.invoices (id integer, memo text);');
});

test('cloud preview, verify and observe read signed receipts and apply stays a CI-only one-way door', async t => {
  const {root, git, forge} = project(t);
  const intent = schema('cloud-intent').examples[1];
  const intentPath = intent.stack_path + '/cloud-intent.yaml';
  put(root, intentPath, intent);
  git('add', '-A'); git('commit', '-qm', 'Billing stack');
  const head = git('rev-parse', 'HEAD');
  const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
  const dir = join(root, '.forge/evidence/cloud', intent.unit_id);
  const record = (fields: Record<string, unknown>) => {
    const receipt = {schema: 'forge-cloud-receipt/v1', receipt_kind: 'preview', provider: intent.provider, unit_id: intent.unit_id,
      environment: intent.environment, source_revision: head, input_artifacts: [{path: intentPath, sha256: sha(readFileSync(join(root, intentPath)))}],
      dependency_lock_sha256: 'c'.repeat(64), predecessor_receipt_sha256s: ['d'.repeat(64)], cloud_state: 'PREVIEW_READY',
      preview_sha256: 'e'.repeat(64), preview_expires_at: new Date(Date.now() + 1800000).toISOString(),
      provider_change_ref: 'arn:aws:cloudformation:ap-northeast-1:123456789012:changeSet/billing/abc', has_destructive_replace: false,
      ci_run_id: '123', issued_at: new Date(Date.now() - 60000).toISOString(), secrets_scrubbed: true, ...fields};
    const body = JSON.stringify(receipt, null, 2) + '\n';
    put(root, '.forge/evidence/cloud/' + intent.unit_id + '/' + receipt.receipt_kind + '-' + sha(body) + '.json', body);
    put(root, '.forge/evidence/cloud/' + intent.unit_id + '/latest.json', body);
  };
  const codes = (result: {diagnostic: {findings: Array<{code: string}>}}) => result.diagnostic.findings.map(f => f.code);
  assert.deepEqual(codes(forge(['cloud', 'preview'], 2)), ['CLOUD_PREVIEW_REQUIRES_CI']);
  assert.ok(codes(forge(['cloud', 'observe'], 2)).includes('CLOUD_RECEIPT_MISSING'));
  assert.ok(codes(forge(['cloud', 'verify'], 2)).includes('CLOUD_RECEIPT_MISSING'));
  record({});
  assert.equal(forge(['cloud', 'verify'], 0).receipts[0].receipt.cloud_state, 'PREVIEW_READY');
  assert.equal(forge(['cloud', 'observe'], 0).diagnostic.status, 'PASS');
  // Local apply never crosses the door, even with a current preview and a named human.
  const local = forge(['cloud', 'apply', '--unit', intent.unit_id, '--approval-ref', 'github-environment:staging-apply:run/123', '--approved-by', 'dana'], 2);
  assert.deepEqual(codes(local), ['IRREVERSIBLE_BOUNDARY_PAUSE']);
  assert.equal(local.apply_authorization, undefined);
  const ci = {GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '123', FORGE_CLOUD_ENVIRONMENT: intent.environment + '-apply', GITHUB_REPOSITORY: 'forge/example'};
  const approvals = async () => [{state: 'approved', user: {login: 'dana', type: 'User'}, environments: [{name: intent.environment + '-apply'}]}];
  const apply = (opts: Record<string, unknown>) => runCloudStage(root, harness, 'apply', {unit: intent.unit_id,
    approvalRef: 'github-environment:' + intent.environment + '-apply:run/123', approvedBy: 'dana', env: ci, fetchApprovals: approvals, ...opts});
  const authorized = await apply({});
  assert.equal(authorized.diagnostic.exit_code, 0);
  assert.equal(authorized.apply_authorization?.provider_change_ref, 'arn:aws:cloudformation:ap-northeast-1:123456789012:changeSet/billing/abc');
  for (const opts of [{approvedBy: 'release-bot'}, {fetchApprovals: async () => []}, {approvalRef: 'github-environment:prod-apply:run/123'},
    {env: {...ci, FORGE_CLOUD_ENVIRONMENT: intent.environment + '-preview'}}, {env: {...ci, GITHUB_ACTIONS: undefined}}]) {
    const paused = await apply(opts);
    assert.equal(paused.diagnostic.exit_code, 2, JSON.stringify(opts));
    assert.deepEqual(codes(paused), ['IRREVERSIBLE_BOUNDARY_PAUSE']);
  }
  record({preview_expires_at: new Date(Date.now() - 1000).toISOString(), issued_at: new Date(Date.now() - 600000).toISOString()});
  assert.equal((await apply({})).diagnostic.exit_code, 2);
  assert.ok(codes(forge(['cloud', 'observe'], 1)).includes('CLOUD_PREVIEW_EXPIRED'));
  record({receipt_kind: 'apply', cloud_state: 'EXECUTING', approval_ref: 'github-environment:staging-apply:run/123',
    applied_at: new Date(Date.now() - 30000).toISOString(), issued_at: new Date(Date.now() - 20000).toISOString()});
  assert.ok(codes(forge(['cloud', 'observe'], 3)).includes('CLOUD_STATE_UNKNOWN'));
  record({});
  writeFileSync(join(root, '.forge/evidence/cloud', intent.unit_id, 'latest.json'), readFileSync(join(dir, 'latest.json'), 'utf8').replace('"123"', '"124"'));
  assert.ok(codes(forge(['cloud', 'verify'], 1)).includes('CLOUD_RECEIPT_UNANCHORED'));
  record({});
  put(root, intentPath, {...intent, monthly_budget_usd: 700});
  assert.ok(codes(forge(['cloud', 'verify'], 1)).includes('CLOUD_RECEIPT_STALE'));
});
