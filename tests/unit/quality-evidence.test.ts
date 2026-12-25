import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { chmodSync, realpathSync, symlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { gateEvidence, requireIndependentEvaluations, validPerspectiveReview, inCheckCheckout } from '../../src/ledger/quality-evidence.ts';
import { initChangeLedger, readState } from '../../src/ledger/epoch-store.ts';
import { computeWorktreeStateDigest } from '../../src/ledger/worktree-digest.ts';
import { verifyDeliveryTree } from '../../src/overdrive/engine.ts';
import { requiredGateReceipts } from '../../src/pure/transitions.ts';
import { sha256Hex } from '../../src/pure/jcs.ts';
import { date, put, reviewSigner, reviewTrust, runFixture, sha, tempRepo } from './fixtures.ts';

test('Tier 2 shipping requires verification, gate review and interrogation', () => {
  assert.deepEqual(requiredGateReceipts('EVALUATING','READY_TO_SHIP','tier-2'),['verify','eval-gate','interrogate']);
  assert.deepEqual(requiredGateReceipts('SELF_CHECKING','READY_TO_SHIP','tier-0'),['verify']);
});

test('each evaluator must pass every required perspective against current inputs', () => {
  for (const [phase, prefix, count] of [['spec','P',6],['gate','G',5]] as const) {
    const perspectives = Object.fromEntries(Array.from({length:count},(_,i) => [prefix+(i+1),'PASS']));
    const row = {role:'reviewer-b',review_inputs_sha256:'current',verdict:'PASS',digest_before:'a'.repeat(64),digest_after:'a'.repeat(64),perspectives};
    assert.ok(validPerspectiveReview(row,row.role,phase,'current'));
    assert.equal(validPerspectiveReview(row,row.role,phase,'stale'),false);
    perspectives[prefix+1] = 'FAIL';
    assert.equal(validPerspectiveReview(row,row.role,phase,'current'),false);
    delete perspectives[prefix+1];
    assert.equal(validPerspectiveReview(row,row.role,phase,'current'),false);
  }
});

test('reading a committed epoch detects deleted or changed evidence', t => {
  const root = tempRepo(t);
  const run = runFixture({state:'SCOPING'});
  const proof = JSON.stringify({run_id:run.run_id,change_id:run.change_id,head_sha:sha,from:'INIT',phase:'SCOPING'});
  const digest = sha256Hex(proof);
  const file = put(root,'changes/CHG-001/evidence/'+digest+'.json',proof);
  run.history = [{from:'INIT',to:'SCOPING',timestamp:date,actor:'kernel',git_sha:sha,evidence_sha256:digest}];
  initChangeLedger(root,run);
  assert.equal(readState(root,run.change_id).state,'SCOPING');
  writeFileSync(file,proof+' ');
  assert.throws(()=>readState(root,run.change_id),{code:'EPOCH_CHAIN_BROKEN'});
  rmSync(file);
  assert.throws(()=>readState(root,run.change_id),{code:'EPOCH_CHAIN_BROKEN'});
});

test('each failed verify counts once and retry requires an executed premise probe', t => {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C',root,...args]);
  const forge = (args: string[], expected = 0) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname,'../../bin/forge.mjs'),...args,'--json'], {
      cwd:root, encoding:'utf8', timeout:30000,
    });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  git('init','-qb','main');
  git('config','user.name','Fixture');
  git('config','user.email','test@localhost');
  put(root,'application.test.js', "require('node:test')('application', () => {});\n");
  forge(['init',root]);
  git('add','-A');
  git('commit','-qm','Fixture');
  forge(['plan','Execute the project tests','--check','node application.test.js']);
  git('add','-A');
  git('commit','-qm','Track the change declaration');
  const verify = ['verify','--change','CHG-001'];
  for (const count of [1,2]) {
    const receipt = forge(verify,2);
    assert.equal(receipt.failed_gate_id,'gate-calibration');
    assert.equal(readState(root,'CHG-001').consecutive_same_gate_failures,count);
  }
  assert.equal(forge(verify,2).code,'PREMISE_ATTACK_REQUIRED');
  assert.equal(readState(root,'CHG-001').consecutive_same_gate_failures,2);
  forge(['diagnose','Recheck gate availability','--attack-premise','--change','CHG-001',
    '--gate','gate-calibration','--premise','Node can run locally','--probe','node --version']);
  assert.equal(readState(root,'CHG-001').consecutive_same_gate_failures,0);
  assert.equal(forge(verify,2).failed_gate_id,'gate-calibration');
  assert.equal(readState(root,'CHG-001').consecutive_same_gate_failures,1);
});

test('delivery requires target ancestry, verified tree and clean checkout', async t => {
  const root = realpathSync(tempRepo(t));
  const git = (...args: string[]) => execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  git('init','-qb','main'); git('config','user.name','Test'); git('config','user.email','test@localhost');
  put(root,'readme','base');
  put(root,'package.json',JSON.stringify({scripts:{typecheck:'node --check units.test.cjs',test:'node --test units.test.cjs'}}));
  put(root,'units.test.cjs', "require('node:test')('both branches present', () => { const read = require('node:fs').readFileSync; require('node:assert/strict').equal(read('unrelated','utf8') + read('orders','utf8'), 'other workaccepted'); });");

  git('add','.'); git('commit','-qm','base');
  const forge = (...args: string[]) => spawnSync(process.execPath,[join(import.meta.dirname,'../../bin/forge.mjs'),...args,'--json'],{cwd:root,encoding:'utf8'});
  const plan = forge('plan','Deliver order pricing','--check','npm test');
  assert.equal(plan.status,0,plan.stderr + plan.stdout);
  git('add','.'); git('commit','-qm','Declare change');
  const run = readState(root,'CHG-001');
  git('switch','-qc','feature');
  const file = put(root,'orders','accepted');
  git('add','.'); git('commit','-qm','verified');
  const verified = git('rev-parse','HEAD');
  git('switch','-q','main');
  // A fast-forward places the verified commit on the target without any merge commit.
  git('branch','-q','fast-forward','feature');
  assert.throws(()=>verifyDeliveryTree(root,verified,'refs/heads/fast-forward',verified),{code:'UNVERIFIED_MERGE'});
  put(root,'unrelated','other work');
  git('add','.'); git('commit','-qm','main moves on');
  git('switch','-qc','side');
  put(root,'side','side');
  git('add','.'); git('commit','-qm','side');
  git('switch','-q','main');
  git('merge','--no-ff','-qm','merge without the verified revision','side');
  assert.throws(()=>verifyDeliveryTree(root,git('rev-parse','HEAD'),'refs/heads/main',verified),{code:'UNVERIFIED_MERGE'});
  git('reset','-q','--hard','HEAD^');
  git('merge','--no-ff','-qm','deliver','feature');
  const merged = git('rev-parse','HEAD');
  const delivery = () => verifyDeliveryTree(root,merged,'refs/heads/main',verified,run);
  assert.throws(delivery,{code:'GATE_EVIDENCE_REQUIRED'});
  const smoke = forge('verify','--merged-sha',merged,'--change',run.change_id);
  assert.equal(smoke.status,0,smoke.stderr + smoke.stdout);
  const receipt = JSON.parse(smoke.stdout);
  assert.equal(receipt.merged_sha,merged);
  assert.equal(receipt.merged_tree_sha,git('rev-parse','HEAD^{tree}'));
  assert.deepEqual(receipt.checks.map((c:{name:string}) => c.name),['typecheck','unit-smoke']);
  assert.match(delivery()!,/^[0-9a-f]{64}$/);
  const receiptFile = join(root,'changes',run.change_id,'evidence/merge-reverify.json');
  writeFileSync(receiptFile,smoke.stdout.replace(merged,verified));
  assert.throws(delivery,{code:'GATE_EVIDENCE_INVALID'});
  writeFileSync(receiptFile,smoke.stdout);
  assert.throws(()=>verifyDeliveryTree(root,merged,'refs/heads/feature',verified),{code:'UNVERIFIED_MERGE'});
  assert.throws(()=>verifyDeliveryTree(root,merged,'refs/heads/missing',verified),{code:'UNVERIFIED_MERGE'});
  await inCheckCheckout(root,verified,new Set(), async cwd => {
    const before = computeWorktreeStateDigest(cwd);
    writeFileSync(join(cwd,'orders'),'changed in evaluation');
    assert.notEqual(computeWorktreeStateDigest(cwd),before);
    assert.equal(readFileSync(file,'utf8'),'accepted');
  });
  writeFileSync(file,'different');
  assert.throws(()=>verifyDeliveryTree(root,merged,'refs/heads/main',verified),{code:'VERIFY_INCOMPLETE'});
  git('commit','-qam','different tree');
  assert.throws(()=>verifyDeliveryTree(root,git('rev-parse','HEAD'),'refs/heads/main',verified),{code:'UNVERIFIED_MERGE'});
});


test('CLI evaluation is write-denied, current, complete and independent of the author model family', t => {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-qb', 'main');
  put(root, 'review.mjs', `
    import { writeFileSync } from 'node:fs';
    const mode = process.argv[2];
    const role = process.env.FORGE_EVALUATOR_ROLE;
    const keys = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'];
    if (mode === 'mutate') writeFileSync('review.mjs', 'altered');
    if (mode === 'project-write') writeFileSync(${JSON.stringify(join(root,'review.mjs'))}, 'altered');
    const assessed = mode === 'half' ? keys.slice(role.endsWith('-a') ? 0 : 3, role.endsWith('-a') ? 3 : 6) : keys;
    const model = mode === 'same' ? 'gemini-4-neon-low' : role.endsWith('-a') ? 'gpt-6.2-sol' : 'claude-opus-5-5';
    const identity = mode === 'anonymous' ? {} : {evaluator_id: 'fixture-' + role, model_id: model,
      model_family: model.startsWith('gpt') ? 'openai' : model.startsWith('claude') ? 'anthropic' : 'google',
      author_model_family: process.env.FORGE_AUTHOR_MODEL_FAMILY};
    console.log(JSON.stringify({
      role, verdict: 'PASS', ...identity,
      ...(mode === 'quoted' && {findings: [{perspective: 'P5', severity: 'BLOCKER', message: 'The example holds password="hunter2-value" in the design.',
        password: 'hunter2-field', nested: {api_key: ['hunter2-list']}}]}),
      review_inputs_sha256: mode === 'stale' ? 'stale' : process.env.FORGE_REVIEW_INPUTS_SHA256,
      perspectives: Object.fromEntries(assessed.map(key => [key, 'PASS'])),
    }));
  `);
  git('add', 'review.mjs');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'review fixture');
  const accountArgs = reviewTrust(t);
  const forge = (...args: string[]) => spawnSync(process.execPath, [...accountArgs, join(import.meta.dirname, '../../bin/forge.mjs'), ...args, '--json'],
    { cwd: root, encoding: 'utf8' });
  const plan = forge('plan', 'Review the order specification', '--change', 'CHG-001', '--risk-tier', 'tier-2', '--check', 'node --test');
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  const original = readFileSync(join(root, 'review.mjs'));
  const evaluate = (mode: string, ...extra: string[]) => forge('eval', '--phase', 'spec', '--change', 'CHG-001', ...extra,
    '--evaluator-command', 'node review.mjs ' + mode + ' a', '--evaluator-command', 'node review.mjs ' + mode + ' b');
  const author = ['--author-model', 'gemini-4-neon-low'];
  const missing = evaluate('pass');
  assert.equal(missing.status, 2);
  assert.match(missing.stdout + missing.stderr, /--author-model/);
  for (const [mode, expected] of [['mutate', 'EVALUATOR_MUTATED_WORKTREE'], ['project-write','EVALUATOR_MUTATED_WORKTREE'], ['stale', 'PERSPECTIVE_INCOMPLETE'], ['half', 'PERSPECTIVE_INCOMPLETE'], ['quoted', 'PERSPECTIVE_INCOMPLETE'],
    ['anonymous', 'EVALUATOR_IDENTITY_REQUIRED'], ['same', 'EVALUATOR_NOT_INDEPENDENT']]) {
    const result = evaluate(mode, ...author);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).code, expected, mode);
    assert.deepEqual(readFileSync(join(root, 'review.mjs')), original);
    const receipt = JSON.parse(readFileSync(join(root, 'changes/CHG-001/evidence/eval-spec.json'), 'utf8'));
    assert.equal(receipt.status, 'BLOCKED');
    if (mode === 'quoted') {
      assert.match(receipt.rejected.findings[0].message, /^The example holds /);
      assert.equal(receipt.rejected.findings[0].severity, 'BLOCKER');
      assert.doesNotMatch(result.stdout + result.stderr + JSON.stringify(receipt), /hunter2/);
    }
  }
  const signReview = reviewSigner(t,root);
  const issue = (mode: string) => {
    const inputs = forge('eval','--phase','spec','--change','CHG-001','--print-inputs');
    for (const suffix of ['a','b']) {
      const row = execFileSync(process.execPath,['review.mjs',mode,suffix],{cwd:root,encoding:'utf8',env:{
        FORGE_EVALUATOR_ROLE:'spec-reviewer-'+suffix,FORGE_AUTHOR_MODEL_FAMILY:'google',
        FORGE_REVIEW_INPUTS_SHA256:JSON.parse(inputs.stdout).inputs_sha256,
      }});
      signReview(JSON.parse(row));
    }
  };
  assert.equal(JSON.parse(evaluate('pass',...author).stdout).code,'EVALUATOR_IDENTITY_UNVERIFIED');
  issue('pass');
  const passed = evaluate('pass', ...author);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  const receipt = JSON.parse(passed.stdout);
  assert.equal(receipt.independence, 'INDEPENDENT');
  assert.equal(receipt.author_model_family, 'google');
  assert.deepEqual(receipt.sandbox, {read_only_worktree: true, model_cli_access: false});
  assert.deepEqual(receipt.evaluators.map((row: {model_family: string}) => row.model_family), ['openai', 'anthropic']);
  // A declared single-vendor fallback records the degradation instead of passing as independent.
  writeFileSync(join(root, 'forge-manifest.json'), JSON.stringify({runtime: {allowSingleVendorFallback: true}}));
  issue('same');
  const degraded = evaluate('same', ...author);
  assert.equal(degraded.status, 0, degraded.stdout + degraded.stderr);
  assert.equal(JSON.parse(degraded.stdout).independence, 'DEGRADED_SINGLE_VENDOR');
  const run = readState(realpathSync(root), 'CHG-001');
  assert.throws(() => requireIndependentEvaluations(realpathSync(root), run), {code: 'EVALUATOR_NOT_INDEPENDENT'});
  issue('pass');
  assert.equal(evaluate('pass', ...author).status, 0);
  requireIndependentEvaluations(realpathSync(root), run);
});

test('worktree fingerprint uses file content, executable mode, canonical symlinks and Git metadata without Git on PATH', t => {
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', ['-C',root,...args]);
  git('init','-qb','main');
  const file = put(root,'src/order','1');
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','order');
  git('pack-refs','--all');
  const before = computeWorktreeStateDigest(root);
  const script = "import {computeWorktreeStateDigest as digest} from " +
    JSON.stringify(new URL('../../src/ledger/worktree-digest.ts',import.meta.url).href) + ";console.log(digest(process.cwd()))";
  let setup = '';
  if (process.platform === 'win32') {
    // Exercise the Program Files fallback even on a runner with portable Git.
    const gitExe = execFileSync('where.exe', ['git.exe'], {encoding:'utf8'}).split(/\r?\n/)[0];
    const programFiles = tempRepo(t);
    symlinkSync(dirname(dirname(gitExe)), join(programFiles,'Git'), 'junction');
    setup = 'process.env.ProgramFiles=' + JSON.stringify(programFiles) + ';';
  }
  for (const searchPath of ['', tempRepo(t)]) {
    const child = spawnSync(process.execPath,['--input-type=module','-e',setup + script],{cwd:root,env:{...process.env,PATH:searchPath},encoding:'utf8'});
    assert.equal(child.stdout.trim(),before,child.stderr);
  }
  assert.equal(computeWorktreeStateDigest(join(root,'src')),before);
  writeFileSync(file,'2');
  assert.notEqual(computeWorktreeStateDigest(root),before);
  writeFileSync(file,'1');
  const added = put(root,'new','1');
  assert.notEqual(computeWorktreeStateDigest(root),before);
  rmSync(added);
  assert.equal(computeWorktreeStateDigest(root),before);
  if (process.platform !== 'win32') {
    chmodSync(file,0o755);
    assert.notEqual(computeWorktreeStateDigest(root),before);
    chmodSync(file,0o644);
    symlinkSync('src/order',added);
    const linked = computeWorktreeStateDigest(root);
    rmSync(added);
    symlinkSync('missing',added);
    assert.notEqual(before,linked);
    assert.throws(() => computeWorktreeStateDigest(root), {code:'EXTERNAL_WORKTREE_SYMLINK'});
    rmSync(added);
  }
  rmSync(file);
  assert.notEqual(computeWorktreeStateDigest(root),before);
});

test('every path to READY_TO_SHIP needs a reconcile-prepare receipt bound to the change, revision and spec baseline', t => {
  const root = realpathSync(tempRepo(t));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', ...args]);
  const forge = (...args: string[]) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../../bin/forge.mjs'), ...args, '--json'], {cwd: root, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  git('init', '-qb', 'main');
  put(root, 'app.js', 'export const total = 1;\n');
  git('add', '-A'); git('commit', '-qm', 'Baseline');
  forge('plan', 'Ship a tier 0 fix', '--risk-tier', 'tier-0', '--check', 'node --test');
  git('add', '-A'); git('commit', '-qm', 'Track the change');
  const run = readState(root, 'CHG-001');
  assert.equal(run.risk_tier, 'tier-0');
  // No other gate applies to this edge, so the reconciliation receipt alone decides it.
  assert.throws(() => gateEvidence(root, run, 'READY_TO_SHIP'), {code: 'GATE_EVIDENCE_REQUIRED'});
  const prepared = forge('reconcile', 'CHG-001', '--prepare');
  assert.equal(prepared.status, 'PREPARED');
  assert.equal(prepared.path, join(root, 'changes/CHG-001/evidence/reconcile-prepare.json'));
  assert.equal(prepared.receipt.change_id, 'CHG-001');
  assert.equal(prepared.receipt.spec_baseline_sha256, run.spec_baseline_sha256);
  assert.equal(prepared.receipt.head_sha, git('rev-parse', 'HEAD').toString().trim());
  assert.ok(gateEvidence(root, run, 'READY_TO_SHIP')['reconcile-prepare']);
  const indexFile = join(root, '.git/index');
  const indexBefore = readFileSync(indexFile);
  git('update-index', '--index-version', indexBefore.readUInt32BE(4) === 4 ? '2' : '4');
  assert.notDeepEqual(readFileSync(indexFile), indexBefore);
  assert.ok(gateEvidence(root, run, 'READY_TO_SHIP')['reconcile-prepare']);
  git('update-index', '--chmod=+x', 'app.js');
  assert.throws(() => gateEvidence(root, run, 'READY_TO_SHIP'), {code: 'STALE_GATE_EVIDENCE'});
  git('reset', '-q', 'HEAD', '--', 'app.js');
  assert.ok(gateEvidence(root, run, 'READY_TO_SHIP')['reconcile-prepare']);
  const original = readFileSync(prepared.path, 'utf8');
  writeFileSync(prepared.path, original.replace(prepared.receipt.spec_baseline_sha256, 'f'.repeat(64)));
  assert.throws(() => gateEvidence(root, run, 'READY_TO_SHIP'), {code: 'GATE_EVIDENCE_INVALID'});
  writeFileSync(prepared.path, original);
  assert.throws(() => gateEvidence(root, {...run, run_id: 'another-run'}, 'READY_TO_SHIP'), {code: 'GATE_EVIDENCE_INVALID'});
  put(root, 'app.js', 'export const total = 2;\n');
  git('commit', '-qam', 'Later revision');
  assert.throws(() => gateEvidence(root, run, 'READY_TO_SHIP'), {code: 'STALE_GATE_EVIDENCE'});
  forge('reconcile', 'CHG-001', '--prepare');
  assert.ok(gateEvidence(root, run, 'READY_TO_SHIP')['reconcile-prepare']);
});
