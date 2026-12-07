import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalizeJcs, sha256Hex } from '../../src/pure/jcs.ts';
import os, { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { copyWorkingInputs } from '../../src/ledger/quality-evidence.ts';
import { evaluateTransition } from '../../src/pure/transitions.ts';
import { initChangeLedger, writeStateAtomic } from '../../src/ledger/epoch-store.ts';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { WorkflowRun } from '../../src/contracts.ts';

export const harness = resolve(import.meta.dirname, '../..');
export const sha = '1'.repeat(40);
export const date = '2026-12-05T00:00:00Z';
export const evidence = 'a'.repeat(64);

export function tempRepo(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-unit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
// External-project calibration needs an installation with its own Git metadata, even
// when this test suite runs inside a verification sandbox that hides the source .git.
export function calibrationHarness(t: TestContext) {
  const copy = tempRepo(t);
  copyWorkingInputs(harness,copy);
  mkdirSync(join(copy,'.forge/bin'),{recursive:true});
  execFileSync('git',['-C',copy,'init','-qb','main']);
  execFileSync('git',['-C',copy,'-c','user.name=Fixture','-c','user.email=test@localhost','commit','--allow-empty','-qm','Harness installation']);
  return copy;
}

export function put(root: string, name: string, content: unknown) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}
export const schema = (name: string) => JSON.parse(readFileSync(join(harness, 'schemas', name + '.schema.json'), 'utf8'));
export function runFixture(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    schema: 'forge-workflow-ledger/v1', run_id: 'run-unit', change_id: 'CHG-001', change_kind: 'feature',
    state: 'INIT', risk_tier: 'tier-1', execution_mode: 'overdrive', git_base_sha: sha,
    fencing_token: 1, coverage_complete: false, open_questions_count: 0,
    exit_predicate: { summary: 'Orders pass the acceptance suite', check_commands: ['node --test'] },
    history: [], ...overrides,
  };
}

export const readyToShip = (root: string, changeId: string): WorkflowRun =>
  ledgerThrough(root, changeId, ['SCOPING', 'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'READY_TO_SHIP']);

export function ledgerThrough(root: string, changeId: string, path: readonly WorkflowRun['state'][],
  options: Partial<Pick<WorkflowRun, 'risk_tier' | 'change_kind' | 'hotfix_justification' | 'approval'>> = {}): WorkflowRun {
  const advance = (run: WorkflowRun, to: WorkflowRun['state']): WorkflowRun => {
    const receipt = JSON.stringify({ run_id: run.run_id, change_id: changeId, previous_epoch: run.history.length ? run.fencing_token : 0,
      head_sha: sha, from: run.state, phase: to });
    const digest = sha256Hex(receipt);
    put(root, `changes/${changeId}/evidence/${digest}.json`, receipt);
    return { ...run, state: to, coverage_complete: true,
      history: [...run.history, { from: run.state, to, timestamp: date, actor: 'kernel', git_sha: sha, evidence_sha256: digest }] };
  };
  const start = runFixture({ change_id: changeId, execution_mode: 'governed', risk_tier: 'tier-0', ...options });
  let run = initChangeLedger(root, advance(start, path[0]));
  for (const to of path.slice(1)) {
    run = writeStateAtomic(root, changeId, current => advance(current, to));
  }
  return run;
}

// Place a tier-0 CLI fixture at the approval boundary, before overdrive takes its next step.
export function approveTierZero(root: string, id: string) {
  writeStateAtomic(root, id, current => {
    const head = current.history[0].git_sha;
    const receipt = JSON.stringify({ run_id: current.run_id, change_id: id, previous_epoch: current.fencing_token,
      head_sha: head, from: current.state, phase: 'SPEC_APPROVED', gate_receipts: {} });
    const digest = sha256Hex(receipt);
    put(root, 'changes/' + id + '/evidence/' + digest + '.json', receipt);
    const result = evaluateTransition(current, 'SPEC_APPROVED', { actor: 'kernel', gitSha: head, evidenceSha256: digest, issueFreshGrant: true });
    if (!result.ok) throw new Error(result.reason);
    return result.next;
  });
}

// Receipt validation uses the account database. Give the verifier and its fixture
// CLI the same disposable account without changing production trust discovery.
export function reviewTrust(t: TestContext) {
  const home = tempRepo(t);
  const account = os.userInfo();
  const mock = t.mock.method(os, 'userInfo', () => ({...account, homedir:home}));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const preload = put(home, 'account.mjs', [
    "import os from 'node:os';",
    "import {syncBuiltinESMExports} from 'node:module';",
    "const account = os.userInfo();",
    "os.userInfo = () => ({...account, homedir:import.meta.dirname});",
    "syncBuiltinESMExports();",
  ].join('\n'));
  return ['--import', pathToFileURL(preload).href];
}

export function reviewSigner(t: TestContext, project: string) {
  const repository = realpathSync.native(project);
  const store = join(os.userInfo().homedir,'.config/forge/domain-trust/projects',sha256Hex(repository));
  mkdirSync(dirname(store),{recursive:true});
  mkdirSync(store,{mode:0o700,recursive:true});
  t.after(() => rmSync(store,{recursive:true,force:true}));
  return (review: {role:string}) => {
    const {publicKey,privateKey} = generateKeyPairSync('ed25519');
    writeFileSync(join(store,review.role+'.pem'),publicKey.export({type:'spki',format:'pem'}));
    const payload = {...review,repository};
    put(repository,'changes/CHG-001/reviews/'+review.role+'.json',{
      ...payload,signature:sign(null,Buffer.from(canonicalizeJcs(payload)),privateKey).toString('base64'),
    });
    return publicKey.export({type:'spki',format:'pem'});
  };
}
