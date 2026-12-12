import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { jcsSha256 } from '../../src/pure/jcs.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { runCloudStage } from '../../src/packs/cloud.ts';
import { put, schema, tempRepo } from './fixtures.ts';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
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
  contract.database_id = 'billing-production';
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
  const telemetry = mode === 'history-only' ? {applied} : {active_queries: [], open_transactions: [], blocking_locks: [],
    invalid_indexes: [], partial_ddl_detected: false, applied_migrations: applied, schema_objects: [{name: 'invoices', type: 'table'}]};
  console.log(JSON.stringify({input_sha256: request.input_sha256, database_id: request.database_id, migrations_sha256: request.migrations_sha256,
    engine: request.engine, execution_limits: request.execution_limits,
    observed_at: new Date(Date.now() + (mode === 'replay' ? -30_000 : mode === 'future' ? 500 : 0)).toISOString(), ...telemetry}));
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
  assert.equal(observe('history-only', 3).observation.db_state, 'UNKNOWN');
  assert.equal(observe('future', 3).observation.db_state, 'UNKNOWN');
  assert.ok(observe('replay', 3).diagnostic.findings.some((f: {code: string}) => f.code === 'SQL_STATE_UNKNOWN'));
  assert.equal(forge(['sql', 'observe', '--observer-cmd', 'node observer.mjs synced'], 0).observation.db_state, 'IN_SYNC');

  const migrations = ['db/migrations/001.sql', 'db/migrations/002.sql'].map(path =>
    ({path, sha256:createHash('sha256').update(readFileSync(join(root,path))).digest('hex')}));
  const execution_limits = contract.execution_limits;
  const input_sha256 = jcsSha256({schema:'forge-sql-observe/v1', execution_limits, engine:contract.engine, database_id:contract.database_id,
    migrations, migrations_sha256:jcsSha256(migrations)});
  const snapshot = {input_sha256, execution_limits, engine:contract.engine, database_id: contract.database_id, migrations_sha256:jcsSha256(migrations),
    observed_at:new Date().toISOString(), active_queries: [], open_transactions: [], blocking_locks: [], invalid_indexes: [],
    schema_objects: [{name: 'invoices', type: 'table'}], applied_migrations: ['db/migrations/001.sql'], partial_ddl_detected: false};
  for (const hazard of [...Object.keys(snapshot).map(key => ({[key]:undefined})), {database_id:'another-db'},
    {engine:'postgresql'}, {engine:{...contract.engine, family:'mysql'}}, {engine:{family:'postgresql'}},
    {engine:{...contract.engine, version:'0.1'}}, {engine:{...contract.engine, collation:'other'}},
    ...Object.keys(execution_limits).flatMap(key => [
      {execution_limits:{...execution_limits,[key]:undefined}}, {execution_limits:{...execution_limits,[key]:'wrong'}}]),
    {observed_at:new Date(Date.now()-310_000).toISOString()}, {observed_at:new Date(Date.now()+60_000).toISOString()},
    {input_sha256:'0'.repeat(64)}, {migrations_sha256:'0'.repeat(64)}, {observed_at:'2025-02-30T00:00:00Z'}, {partial_ddl_detected: true}, {blocking_locks: ['waiting']}, {invalid_indexes: ['invalid']}]) {
    put(root, 'telemetry.json', {...snapshot, ...hazard});
    const report = forge(['sql', 'observe', '--observation-file', 'telemetry.json'], 3);
    assert.equal(report.observation.db_state, 'UNKNOWN');
    assert.ok(report.diagnostic.findings.some((f: {code: string}) => f.code === 'SQL_STATE_UNKNOWN'));
  }
  put(root, 'telemetry.json', snapshot);
  assert.equal(forge(['sql', 'observe', '--observation-file', 'telemetry.json'], 0).observation.db_state, 'PENDING');

  const sqlite = (code: number) => forge(['sql', 'observe', '--db', 'target.sqlite'], code).observation;
  assert.equal(sqlite(3).db_state, 'UNKNOWN');
  assert.equal(existsSync(join(root, 'target.sqlite')), false);
  const db = new DatabaseSync(join(root, 'target.sqlite'));
  try {
    db.exec("CREATE TABLE _forge_migrations (path TEXT); CREATE TABLE invoices (id INTEGER, memo TEXT);");
    for (const {path} of migrations) db.prepare('INSERT INTO _forge_migrations VALUES (?)').run(path);
  } finally { db.close(); }
  assert.equal(sqlite(3).db_state, 'UNKNOWN', 'SQLite history cannot satisfy a PostgreSQL contract');
  assert.equal(readFileSync(join(root, 'db/migrations/001.sql'), 'utf8'), 'CREATE TABLE public.invoices (id integer, memo text);');
});

test('cloud stages bind CI signatures, artifacts, human approval, and live provider observations', async t => {
  const { root, git, forge } = project(t);
  const intent = schema('cloud-intent').examples[1];
  const intentPath = intent.stack_path + '/cloud-intent.yaml';
  const lock = 'locked dependencies';
  put(root, intentPath, intent);
  put(root, 'package-lock.json', lock);
  put(root, 'observe.mjs', `let body = ''; for await (const chunk of process.stdin) body += chunk;
const mode = process.argv[2], request = JSON.parse(body);
console.log(JSON.stringify({...request, environment: mode === 'wrong' ? 'prod' : request.environment,
  observed_at: mode === 'during-deploy' ? request.applied_at : mode === 'stale' ? '2000-01-01T00:00:00Z' : new Date(Date.now() + (mode === 'future' ? 60_000 : 0)).toISOString(),
  ...(mode === 'no-preview' && {preview_sha256:undefined}),
  ...(mode === 'wrong-source' && {source_revision:'0'.repeat(40)}),
  ...(mode === 'wrong-resource' && {provider_resource_id:'other'}),
  ...(mode === 'extra-resource' && {provider_resource_ids:[...request.provider_resource_ids,'extra']}),
  ...(mode === 'duplicate-resource' && {provider_resource_ids:[...request.provider_resource_ids, request.provider_resource_ids[0]]}),
  ...(mode === 'partial-resource-set' && {provider_resource_ids:request.provider_resource_ids.slice(1)}),
  ...(mode === 'no-resource-set' && {provider_resource_ids:undefined}),
  stack_status: 'UPDATE_COMPLETE', in_progress_operations: mode === 'busy' ? ['updating'] : [],
  drift_status: 'IN_SYNC', resource_health: 'HEALTHY', contract_outputs_verified: mode !== 'bad-outputs'}));`);
  git('add', '-A'); git('commit', '-qm', 'Billing stack');
  const head = git('rev-parse', 'HEAD');
  const sha = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');
  const directory = '.forge/evidence/cloud/' + intent.unit_id + '/';
  const record = (receipt: { receipt_kind: string; [field:string]: unknown }) => {
    const body = JSON.stringify(receipt) + '\n';
    put(root, directory + receipt.receipt_kind + '-' + sha(body) + '.json', body);
    put(root, directory + 'latest.json', body);
    return sha(body);
  };
  const previewHash = 'e'.repeat(64);
  const pin = 'forge/trusted/.github/workflows/delivery.yml@' + 'a'.repeat(40);
  const ci = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '123', GITHUB_SHA: head, FORGE_CLOUD_ENVIRONMENT: intent.environment + '-apply',
    GITHUB_REPOSITORY: 'forge/example', FORGE_CLOUD_ATTEST_WORKFLOW: pin };
  // Only the independent verifier's allowlisted receipt bytes and signing policy pass this fixture.
  const signatures = join(root, '.forge/signatures.json');
  const tools = tempRepo(t);
  const verifier = `const fs = require('node:fs'), crypto = require('node:crypto');
const args = process.argv.slice(process.platform === 'win32' ? 1 : 2);
if (process.platform === 'win32') args[0] = require('node:path').basename(args[0]);
const [command, verify, file, ...options] = args;
if (command !== 'attestation' || verify !== 'verify' || JSON.stringify(options) !== JSON.stringify(${JSON.stringify([
    '--repo', 'forge/example', '--signer-workflow', pin.split('@')[0], '--signer-digest', pin.split('@')[1], '--source-digest', head, '--deny-self-hosted-runners'
  ])})) process.exit(1);
const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
process.exit(JSON.parse(fs.readFileSync(${JSON.stringify(signatures)})).includes(digest) ? 0 : 1);`;
  const env: Record<string,string> = {PATH: tools + delimiter + process.env.PATH, ...ci};
  if (process.platform === 'win32') {
    // CreateProcess ignores shebangs. Run the same verifier for the fixture executable only.
    const exe = join(tools,'gh.exe');
    copyFileSync(process.execPath, exe);
    const preload = put(tools, 'attestation.cjs', `if (process.execPath === ${JSON.stringify(exe)}) {\n${verifier}\n}`);
    env.NODE_OPTIONS = '--require "' + preload.replaceAll('\\','/') + '"';
  } else {
    put(tools,'gh', '#!' + process.execPath + '\n' + verifier);
    chmodSync(join(tools,'gh'), 0o755);
  }
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    process.env[name] = value;
  }
  const common = {schema: 'forge-cloud-receipt/v1', provider: intent.provider, unit_id: intent.unit_id, environment: intent.environment,
    source_revision: head, intent_sha256: sha(readFileSync(join(root,intentPath))), ci_run_id: '123',
    input_artifacts: [{path:'template.json',sha256:sha('{}')},{path:'source-manifest',sha256:sha('inventory')}],
    dependency_lock_sha256: sha(sha(lock) + ' package-lock.json\0'), issued_at: new Date(Date.now() - 60_000).toISOString(), secrets_scrubbed: true};
  const synth = { ...common, receipt_kind: 'plan', cloud_state: 'SYNTHESIZED', predecessor_receipt_sha256s: [] };
  const codes = (result: {diagnostic: {findings: Array<{code: string}>}}) => result.diagnostic.findings.map(f => f.code);
  const observe = (mode: string, expected: number, stage = 'observe') => forge(['cloud', stage, '--observer-cmd', 'node observe.mjs ' + mode], expected);
  assert.deepEqual(codes(forge(['cloud', 'preview'], 2)), ['CLOUD_PREVIEW_REQUIRES_CI']);
  assert.ok(codes(forge(['cloud', 'observe'], 3)).includes('CLOUD_STATE_UNKNOWN'));
  assert.equal(observe('busy', 3).observations[0].state, 'UNKNOWN');
  assert.equal(observe('wrong', 3).observations[0].state, 'UNKNOWN');
  assert.equal(observe('steady', 3).observations[0].state, 'UNKNOWN');
  assert.ok(codes(forge(['cloud', 'verify'], 1)).includes('CLOUD_NOT_APPLIED'));
  const synthHash = record(synth);
  const attestedHash = record({...synth, predecessor_receipt_sha256s:[synthHash]});
  const inputDir = directory + 'inputs/' + synthHash + '/';
  put(root, inputDir + 'template.json', '{}');
  put(root, inputDir + 'source-manifest', 'inventory');
  const preview = {...common, receipt_kind:'preview', cloud_state:'PREVIEW_READY', attestation_sha256:attestedHash,
    predecessor_receipt_sha256s:[attestedHash], preview_sha256:previewHash, has_destructive_replace:false,
    preview_expires_at:new Date(Date.now()+30*60_000).toISOString(), provider_change_ref:'arn:aws:cloudformation:ap-northeast-1:123456789012:changeSet/billing/abc'};
  const previewDigest = record(preview);
  const allow = (...hashes:string[]) => writeFileSync(signatures,JSON.stringify(hashes));
  allow(attestedHash,previewDigest);
  assert.ok(codes(observe('steady', 1, 'verify')).includes('CLOUD_NOT_APPLIED'));
  const approval = {state:'approved',user:{login:'dana',type:'User'},environments:[{name:intent.environment+'-apply'}],
    comment:JSON.stringify({target_sha:head,preview_sha256:previewHash})};
  const apply = (overrides: Record<string,unknown> = {}) => runCloudStage(root,harness,'apply',{unit:intent.unit_id, env:ci, approvedBy:'dana',
    approvalRef:'github-environment:'+intent.environment+'-apply:run/123',fetchApprovals:async()=>[approval], ...overrides});
  const authorized = await apply();
  assert.equal(authorized.diagnostic.exit_code,0,JSON.stringify(authorized.diagnostic.findings));
  assert.equal(authorized.apply_authorization?.preview_sha256,previewHash);
  const reject = async (reason: RegExp, opts: Record<string,unknown> = {}) => {
    const r = await apply(opts);
    assert.equal(r.diagnostic.exit_code,2);
    assert.match(r.diagnostic.findings[0].message,reason);
    assert.equal(r.apply_authorization,undefined);
  };
  rmSync(join(root,inputDir,'template.json'));
  await reject(/Missing|ENOENT/);
  put(root,inputDir+'template.json','modified');
  await reject(/modified CI artifact/);
  put(root,inputDir+'template.json','{}');
  put(root,'package-lock.json','modified');
  await reject(/Changed dependency locks/);
  put(root,'package-lock.json',lock);
  record({...preview, predecessor_receipt_sha256s:['0'.repeat(64)]});
  await reject(/predecessor|ENOENT/);
  record({...preview,ci_run_id:'124'});
  await reject(/identity/);
  record(preview);
  allow(previewDigest);
  await reject(/Invalid attested signature/);
  allow(attestedHash,previewDigest);
  for (const comment of ['', JSON.stringify({target_sha:head,preview_sha256:'f'.repeat(64)}),JSON.stringify({target_sha:'different',preview_sha256:previewHash})])
    await reject(/No human approval/, {fetchApprovals:async()=>[{...approval,comment}]});
  await reject(/human approval/, {approvedBy:'release-bot'});
  await reject(/CI environment/, {env:{...ci,GITHUB_ACTIONS:'false'}});
  record({...preview,preview_expires_at:new Date(Date.now()-1000).toISOString()});
  await reject(/unexpired/);
  const applied = {...preview, receipt_kind:'apply', cloud_state:'APPLIED', approval_ref:'github-environment:'+intent.environment+'-apply:run/123',
    provider_resource_id:'arn:aws:cloudformation:ap-northeast-1:123456789012:stack/billing/abc',
    provider_resource_ids:['physical-db-a','physical-bucket-b'], completed_at:new Date(Date.now()-15_000).toISOString(),
    predecessor_receipt_sha256s:[previewDigest], applied_at:new Date(Date.now()-30_000).toISOString(), issued_at:new Date(Date.now()-10_000).toISOString()};
  for (const invalid of [{provider_resource_id:preview.provider_change_ref}, {provider_resource_ids:[]}, {provider_resource_ids:[' ']},
    {provider_resource_ids:[...applied.provider_resource_ids,preview.provider_change_ref]},
    {provider_resource_ids:[...applied.provider_resource_ids,applied.provider_resource_ids[0]]},
    {completed_at:new Date(Date.parse(applied.applied_at)-1).toISOString()}, {completed_at:undefined}]) {
    allow(attestedHash,previewDigest,record({...applied,...invalid}));
    assert.equal(observe('steady',3).diagnostic.status,'UNKNOWN');
    assert.equal(observe('steady',1,'verify').diagnostic.status,'FAIL');
  }
  const appliedHash = record(applied);
  allow(attestedHash,previewDigest);
  assert.equal(observe('steady',3).diagnostic.status,'UNKNOWN');
  allow(attestedHash,previewDigest,appliedHash);
  assert.equal(observe('steady',0).observations[0].state,'IN_SYNC');
  for (const mode of ['no-preview','stale','future','during-deploy','wrong-source','wrong-resource','partial-resource-set','extra-resource','duplicate-resource','no-resource-set','busy','wrong']) {
    assert.equal(observe(mode,3).diagnostic.status,'UNKNOWN');
    assert.equal(observe(mode,1,'verify').diagnostic.status,'FAIL');
  }
  assert.equal(forge(['cloud','verify'],1).diagnostic.status,'FAIL');
  assert.ok(codes(observe('bad-outputs',1,'verify')).includes('CLOUD_CONTRACT_FAILED'));
  assert.equal(observe('steady',0,'verify').diagnostic.status,'PASS');
});
