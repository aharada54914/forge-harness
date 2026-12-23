import { windowsIndex } from '../hostgen/windows-path.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { ForgeError, type WorkflowRun, type WorkflowState, type RiskTier, type ExitPredicate } from '../contracts.ts';
import { syncHostAdapters } from '../hostgen/sync.ts';
import { initChangeLedger, readState, repairProjectionUnderLock, withChangeLock, writeStateAtomic } from '../ledger/epoch-store.ts';
import { appendDecisionRow, DECISION_COLUMNS, readDecisionRows } from '../ledger/worktree-digest.ts';
import {
  clip, finding as makeFinding, git, gitHead, makeDiagnostic, randomId, readYamlFile, rel, runSandboxedCommand,
  runShellFree, safeEnv, schemaErrors, scrubSecrets, sha256, sha256File, tokenize, toPosix, walk,
  type CmdResult, type Diagnostic, type Finding,
} from '../packs/support.ts';
import { parseYaml, toYaml } from '../packs/yaml.ts';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { validateAgainstSchemaFile } from '../pure/schema-validator.ts';
import { gateEvidence, cleanHead, inCheckCheckout, saveQualityReceipt, readQualityReceipt, requireIndependentEvaluations, saveReconcilePrepare } from '../ledger/quality-evidence.ts';
import { modelFamily } from '../pure/model-family.ts';
import { principlesFor, principlesForRun } from '../pure/principles.ts';
import { effectiveChecks } from '../ledger/adaptive-plan.ts';
import { classifyRestack, evaluateTransition, recordPremiseCheck, validateExitPredicate, validateWorkflowRunShape, type TransitionOptions } from '../pure/transitions.ts';
import { runIsolationPreflight } from '../security/hook-guard.ts';
import { adrBlockers } from './adr-brief.ts';
import { advancing } from './stopped-step.ts';

export interface OverdriveOptions {
  goal: string;
  startOnly?: boolean;
  changeId?: string;
  changeKind?: WorkflowRun['change_kind'];
  riskTier?: RiskTier;
  playbook?: string;
  checkCommands?: string[];
  metricTarget?: string;
  crossesIrreversibleDoor?: boolean;
  mergedSha?: string;
  targetBranch?: string;
  changeRequest?: Record<string, unknown>;
  maxReviewWip?: number;
}

export interface ReviewBackpressure {
  status: 'BACKPRESSURE';
  code: 'REVIEW_WIP_CAP_REACHED';
  exitCode: 2;
  active_review_wip: number;
  max_review_wip: number;
  waiting_changes: string[];
  redirected_lane: 'wfi-and-hardening';
  recommended_commands: string[];
}

/** Intake decision: a new non-hotfix change waits while the human review queue is at its cap. */
export function reviewIntake(input: { newChange: boolean; kind: string; merging: boolean; waiting: readonly string[]; maxReviewWip: number | undefined }): ReviewBackpressure | null {
  if (!input.newChange || input.merging || input.kind === 'hotfix' || input.maxReviewWip === undefined || input.waiting.length < input.maxReviewWip) return null;
  return {
    status: 'BACKPRESSURE', code: 'REVIEW_WIP_CAP_REACHED', exitCode: 2, active_review_wip: input.waiting.length, max_review_wip: input.maxReviewWip,
    waiting_changes: [...input.waiting], redirected_lane: 'wfi-and-hardening', recommended_commands: ['forge wfi show', 'forge domain audit-boundary', 'npm test'],
  };
}

function reviewWipCap(root: string, harness: string, explicit: number | undefined): number | undefined {
  const parse = (value: unknown, source: string) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
      throw new ForgeError('INVALID_REVIEW_WIP', 2, source + ': maxReviewWip must be an integer from 1 to 100');
    }
    return value;
  };
  if (explicit !== undefined) return parse(explicit, '--max-review-wip');
  const config = auditLocal(root, '.forge/config.json');
  const project = fs.existsSync(config) ? parse((JSON.parse(fs.readFileSync(config, 'utf8')) as {maxReviewWip?: unknown}).maxReviewWip, '.forge/config.json') : undefined;
  if (project !== undefined) return project;
  const manifest = JSON.parse(fs.readFileSync(nodePath.join(harness, 'forge-manifest.json'), 'utf8')) as {execution?: {maxReviewWip?: unknown}};
  return parse(manifest.execution?.maxReviewWip, 'forge-manifest.json');
}

function reviewQueue(root: string) {
  const parent = auditLocal(root, 'changes');
  if (!fs.existsSync(parent)) return [];
  return fs.readdirSync(parent).filter(id => /^CHG-\d{3,}$/.test(id) && fs.existsSync(nodePath.join(parent, id, 'state.json')))
    .sort().filter(id => readState(root, id).state === 'READY_TO_SHIP');
}

// Mutable ledger projections and evidence are bound by the ledger itself. Declarations,
// exit predicates, application sources and installed host registrations remain trackable.
const LOCAL_WORKFLOW_OUTPUTS = [
  '/.forge/run/', '/.forge/cache/', '/.forge/bin/', '/.forge/evidence/',
  ...['.epochs/', 'state.lock/', 'state.json', 'decisions.tsv', 'evidence/', 'reviews/',
      'trail-audit.json', 'trail-audit-input.json', 'transcript.jsonl'].map(name => '/changes/CHG-[0-9][0-9][0-9]*/' + name),
];

function installLocalWorkflowExcludes(root: string) {
  if (!windowsIndex(root)) {
    const top = git(root, ['rev-parse', '--show-toplevel']);
    if (!top.ok || fs.realpathSync.native(top.out) !== fs.realpathSync.native(root)) return;
  }
  const result = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']);
  if (!result.ok) throw new ForgeError('GIT_EXCLUDE_UNAVAILABLE', 2, 'Cannot locate the local Git exclude file.');
  const dir = nodePath.dirname(result.out);
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(result.out, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
  try {
    const original = fs.readFileSync(fd, 'utf8');
    const entries = new Set(original.split(/\r?\n/));
    const missing = LOCAL_WORKFLOW_OUTPUTS.filter(entry => !entries.has(entry));
    if (missing.length) fs.appendFileSync(fd, (original && !original.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n');
  } finally {
    fs.closeSync(fd);
  }
}

export function initForgeRepo(repoRoot: string, harnessRoot: string) {
  for (const dir of ['.forge', 'domain', 'changes', 'docs/workflow-improvements']) {
    fs.mkdirSync(auditLocal(repoRoot, dir), { recursive: true });
  }
  installLocalWorkflowExcludes(repoRoot);
  const sync = syncHostAdapters(repoRoot, harnessRoot);
  return { exitCode: sync.ok ? 0 : 2, status: sync.ok ? 'PASS' : 'BLOCKED', sync };
}

function checkedId(id: string) {
  if (!/^CHG-\d{3,}$/.test(id)) throw new ForgeError('INVALID_CHANGE_ID', 2, 'expected CHG-NNN');
  return id;
}

function requireHead(root: string) {
  const head = gitHead(root);
  if (!head) throw new ForgeError('HEAD_REQUIRED', 2, 'commit the project baseline before granting autonomy');
  return head;
}

function requireIsolation(root: string) {
  const result = runIsolationPreflight(root,process.env,true);
  if (!result.ok) throw new ForgeError(result.code ?? 'ISOLATION_FAILED', 2, result.issues.join('\n'));
}

function checkPredicate(pred: ExitPredicate | undefined): asserts pred is ExitPredicate {
  if (!pred) throw new ForgeError('INVALID_EXIT_PREDICATE', 2, 'missing exit predicate');
  const {valid, errors} = validateExitPredicate(pred);
  if (!valid) throw new ForgeError(errors[0].split(':')[0], 2, errors.join('\n'));
  for (const cmd of pred.check_commands) {
    if (!tokenize(cmd).length) throw new ForgeError('EMPTY_CHECK_COMMAND', 2, 'check command is empty');
  }
  if (pred.metric_target && !metricPattern.test(pred.metric_target)) {
    throw new ForgeError('INVALID_METRIC_TARGET', 2, 'use a numeric comparison such as latency <= 10');
  }
}

const metricPattern = /^(?:[\w.-]+\s*)?(<=|>=|==|!=|<|>|=|≤|≥)\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i;

export function meetsMetric(output: string, target: string) {
  const [, operator, value] = metricPattern.exec(target)!;
  const metric = Number(output.trim());
  if (!output.trim() || !Number.isFinite(metric)) return false;
  const threshold = Number(value);
  switch (operator) {
    case '<': return metric < threshold;
    case '>': return metric > threshold;
    case '<=': case '≤': return metric <= threshold;
    case '>=': case '≥': return metric >= threshold;
    case '!=': return metric !== threshold;
    default: return metric === threshold;
  }
}

function writeReplacement(file: string, content: string) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
}

function reserveChangeId(repoRoot: string) {
  const parent = auditLocal(repoRoot, 'changes');
  fs.mkdirSync(parent, {recursive: true});
  const ids = fs.readdirSync(parent).filter(id => /^CHG-\d{3,}$/.test(id)).map(id => Number(id.slice(4)));
  let n = ids.reduce((max, id) => Math.max(max, id), 0);
  for (;;) {
    if (!Number.isSafeInteger(++n)) throw new ForgeError('CHANGE_ID_OVERFLOW', 2, 'provide a change ID');
    const id = 'CHG-' + String(n).padStart(3, '0');
    try {
      fs.mkdirSync(nodePath.join(parent, id));
      return id;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

function requestSchema(request: unknown, harness: string) {
  const checked = validateAgainstSchemaFile('change-request.schema.json', request, harness);
  if (!checked.valid) throw new ForgeError('INVALID_CHANGE_REQUEST', 2, checked.errors.join('\n'));
}

function assertSupportedRun(value: unknown): asserts value is WorkflowRun {
  const shape = validateWorkflowRunShape(value);
  if (!shape.valid) throw new ForgeError('UNSUPPORTED_LEDGER_INPUT', 2, shape.errors.join(' | '));
}

function openWorkflow(root: string, harness: string, id: string, opts: OverdriveOptions, head: string, predicate: ExitPredicate) {
  installLocalWorkflowExcludes(root);
  const dir = auditLocal(root, nodePath.join('changes', id));
  for (const file of ['.epochs', 'evidence', 'state.json', 'exit-predicate.json', 'decisions.tsv']) auditLocal(root, nodePath.join(dir, file));
  const file = auditLocal(root, nodePath.join(dir, 'change.yaml'));
  return withChangeLock(root, id, () => {
    const stateFile = nodePath.join(dir, 'state.json');
    const epochs = nodePath.join(dir, '.epochs');
    if (!fs.existsSync(stateFile) && fs.existsSync(epochs) && fs.readdirSync(epochs).some(name => /^epoch-\d+\.json$/.test(name))) {
      repairProjectionUnderLock(root, id);
    }
    if (fs.existsSync(stateFile)) {
      const previous = readState(root, id);
      const request = readYamlFile(file) as Record<string, unknown>;
      requestSchema(request, harness);
      if (previous.execution_mode !== 'overdrive' || request.change_id !== id || request.execution_mode !== 'overdrive' ||
          request.change_kind !== previous.change_kind || request.risk_tier !== previous.risk_tier || (opts.changeKind && opts.changeKind !== previous.change_kind) ||
          (opts.riskTier && opts.riskTier !== previous.risk_tier) || opts.changeRequest ||
          previous.spec_baseline_sha256 !== sha256Hex(fs.readFileSync(nodePath.join(dir, 'exit-predicate.json'))) ||
          (opts.playbook && JSON.parse(fs.readFileSync(nodePath.join(dir, 'exit-predicate.json'), 'utf8')).playbook !== opts.playbook) ||
          previous.exit_predicate?.summary !== opts.goal ||
          (opts.checkCommands && jcsSha256(opts.checkCommands) !== jcsSha256(previous.exit_predicate.check_commands)) ||
          (opts.metricTarget !== undefined && opts.metricTarget !== previous.exit_predicate.metric_target)) {
        throw new ForgeError('CHANGE_INPUT_MISMATCH', 2, 'resume the recorded predicate or open a new change');
      }
      return previous;
    }
    const kind = opts.changeKind ?? opts.changeRequest?.change_kind ?? 'feature';
    const hotfix = kind === 'hotfix';
    if (hotfix && opts.riskTier && opts.riskTier !== 'tier-2') throw new ForgeError('INVALID_HOTFIX_TIER', 2, 'hotfix requires tier-2');
    const firstPhase = hotfix ? 'HOTFIX_EXPEDITED' : 'SCOPING';
    const tier = hotfix ? 'tier-2' : opts.riskTier ?? (kind === 'deprecation' ? 'tier-2' : 'tier-1');
    const baseline = JSON.stringify({exit_predicate: predicate, playbook: opts.playbook ?? 'auto'}, null, 2) + '\n';
    const digest = sha256Hex(baseline);
    const supplied = {...opts.changeRequest};
    if (hotfix && supplied.hotfix_reconciliation && !supplied.hotfix_reconciliation_debt) {
      supplied.hotfix_reconciliation_debt = supplied.hotfix_reconciliation;
      delete supplied.hotfix_reconciliation;
    }
    const justification = supplied.hotfix_justification ?? opts.goal;
    delete supplied.hotfix_justification;
    const request = {
      title: opts.goal.slice(0, 200),
      living_spec_refs: [{layer: 'system-spec', path: 'changes/' + id + '/exit-predicate.json', baseline_sha256: digest}],
      blast_radius: {affected_contexts: [], affected_layers: ['app', 'tests'], breaking_change: kind === 'deprecation', stale_artifacts: []},
      compatibility: {strategy: 'backward-compatible', characterization_tests_required: kind === 'refactor'},
      rollback_plan: 'Revert the implementation commit and rerun the recorded exit predicate.',
      ...supplied,
      schema: 'forge-change-request/v1', change_id: id, execution_mode: 'overdrive', change_kind: kind,
      risk_tier: tier, status: hotfix ? 'Hotfix-In-Progress' : 'Open',
      ...(hotfix && {workflow_lane: 'hotfix-expedited'}),
      decision_trail_path: 'changes/' + id + '/decisions.tsv',
    };
    requestSchema(request, harness);
    const runId = 'run-' + randomUUID();
    const genesis = JSON.stringify({run_id: runId, head_sha: head, change_id: id, from: 'INIT', phase: firstPhase, spec_baseline_sha256: digest}) + '\n';
    const genesisSha = sha256Hex(genesis);
    const initial = {
      schema: 'forge-workflow-ledger/v1', run_id: runId, change_id: id,
      change_kind: kind, execution_mode: 'overdrive', risk_tier: tier, state: firstPhase, ...(hotfix && {hotfix_justification: justification}), fencing_token: 1,
      coverage_complete: false, open_questions_count: 0, exit_predicate: predicate, spec_baseline_sha256: digest,
      history: [{from: 'INIT', to: firstPhase, timestamp: new Date().toISOString(), actor: 'kernel', git_sha: head, evidence_sha256: genesisSha, note: 'Recorded change and exit predicate'}],
    };
    assertSupportedRun(initial);
    const specPath = nodePath.join(dir, 'exit-predicate.json');
    const requestText = toYaml(request);
    for (const [destination, content] of [[specPath, baseline], [file, requestText]]) {
      if (fs.existsSync(destination) && fs.readFileSync(destination, 'utf8') !== content) {
        throw new ForgeError('CHANGE_EXISTS', 2, 'existing change declaration differs: ' + destination);
      }
      writeReplacement(destination, content);
    }
    fs.mkdirSync(nodePath.join(dir, 'evidence'), {recursive: true});
    writeReplacement(nodePath.join(dir, 'evidence', genesisSha + '.json'), genesis);
    return initChangeLedger(root, initial);
  });
}

function projectLastDecision(root: string, run: WorkflowRun) {
  const event = run.history.at(-1);
  if (!event?.evidence_sha256) return;
  const evidence = 'changes/' + run.change_id + '/evidence/' + event.evidence_sha256 + '.json';
  if (readDecisionRows(root, run.change_id).some(row => row.run_id === run.run_id && row.evidence === evidence)) return;
  appendDecisionRow(root, run.change_id, {
    run_id: run.run_id, phase: event.from ?? 'INIT', decision: event.to, why: event.note ?? event.to,
    evidence, result: event.to,
  });
}

function move(root: string, prior: WorkflowRun, target: WorkflowState, head: string, note: string,
              opts: Partial<TransitionOptions> = {}, patch: Partial<WorkflowRun> = {}, delivery?: { merged: string; target: string }) {
  return withChangeLock(root, prior.change_id, () => {
    const current = readState(root, prior.change_id);
    if (current.fencing_token !== prior.fencing_token) throw new ForgeError('WORKFLOW_CHANGED', 2, 'another invocation advanced the ledger');
    projectLastDecision(root, current);
    const receipt = {
      run_id: patch.run_id ?? current.run_id, change_id: current.change_id, previous_epoch: current.fencing_token,
      head_sha: head, from: current.state, phase: target, note, checks: [],
      ...(delivery && {delivery: proveDelivery(root, current, delivery.merged, delivery.target)}),
      gate_receipts: gateEvidence(root,current,target),
    };
    const content = JSON.stringify(receipt, null, 2) + '\n';
    const digest = sha256Hex(content);
    const transition = evaluateTransition({...current, ...patch}, target, {
      actor: 'kernel', gitSha: head, evidenceSha256: digest, note, ...opts,
    });
    if (!transition.ok) throw new ForgeError(transition.code, transition.exitCode, transition.reason);
    const dir = auditLocal(root, nodePath.join('changes', prior.change_id, 'evidence'));
    fs.mkdirSync(dir, {recursive: true});
    writeReplacement(nodePath.join(dir, digest + '.json'), content);
    const next = writeStateAtomic(root, current.change_id, () => transition.next);
    projectLastDecision(root, next);
    return next;
  });
}

// The committed epoch is authoritative. Resume also repairs a declaration left behind by a crash.
function projectHotfixDebt(root: string, harness: string, changeId: string) {
  withChangeLock(root, changeId, () => {
    const run = readState(root, changeId);
    if (run.state !== 'RECONCILING' && run.state !== 'RECONCILED') return;
    const path = auditLocal(root, nodePath.join('changes', changeId, 'change.yaml'));
    const request = readYamlFile(path) as Record<string, unknown>;
    const debt = request.hotfix_reconciliation_debt as Record<string, unknown>;
    const started = run.history.find(event => event.to === 'RECONCILING')!.timestamp;
    const closed = run.state === 'RECONCILED';
    const projection = { ...request, status: closed ? 'Reconciled' : 'Reconciling',
      hotfix_reconciliation_debt: { ...debt,
        due_at: debt.due_at ?? new Date(Date.parse(started) + 72 * 3600000).toISOString(),
        deferred_gates: debt.deferred_gates ?? [], reconciled: closed,
        ...(closed && {reconciled_at: run.history.at(-1)!.timestamp}) } };
    requestSchema(projection, harness);
    if (jcsSha256(request) !== jcsSha256(projection)) writeReplacement(path, toYaml(projection));
  });
}

const ADR_GATED_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>(['SCOPING', 'SPEC_EVALUATING', 'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING', 'READY_TO_SHIP']);
const PAST_IMPLEMENTATION_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>(['IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING', 'READY_TO_SHIP']);

/** Mini-ADR gate: a one-way door awaiting a human stops the run; a human override blocks every step past implementation until reconciled. */
function adrGate(root: string, harness: string, run: WorkflowRun): 'IRREVERSIBLE_DECISION_REQUIRES_HUMAN' | 'ADR_OVERRIDE_UNRECONCILED' | null {
  if (!ADR_GATED_STATES.has(run.state)) return null;
  const blockers = adrBlockers(root, harness, run.change_id);
  if (blockers.some(b => b.startsWith('ADR_BLOCKED_ON_HUMAN:'))) return 'IRREVERSIBLE_DECISION_REQUIRES_HUMAN';
  if (PAST_IMPLEMENTATION_STATES.has(run.state) && blockers.some(b => b.startsWith('ADR_OVERRIDE_UNRECONCILED:'))) return 'ADR_OVERRIDE_UNRECONCILED';
  return null;
}

function workflowResult(run: WorkflowRun, exitCode = 0, code?: string) {
  return {exitCode, code, status: exitCode === 0 ? 'PASS' : exitCode === 2 ? 'BLOCKED' : 'FAIL', state: run.state, changeId: run.change_id,
    principles: principlesForRun(run), run};
}

// The target ref is read locally. Automatic observation requires a first-parent merge whose
// secondary parent is the exact checked commit. Squash/rebase delivery needs an explicit attestation.
function targetRef(root: string, branch?: string) {
  const name = branch ?? (git(root,['config','--get','forge.targetBranch']).out || 'main');
  const short = name.replace(/^refs\/heads\//,'');
  if (!git(root,['check-ref-format','--branch',short]).ok) throw new ForgeError('INVALID_TARGET_BRANCH',2,name);
  return 'refs/heads/' + short;
}

function observedMerge(root: string, checkedSha: string, target: string) {
  const history = git(root,['log','--first-parent','--merges','--format=%H %P',target,'--']);
  return history.out.split('\n').map(line => line.split(' ')).find(([, , second]) => second === checkedSha)?.[0];
}

// Portable smoke tests are closed argv templates. Never evaluate a project-provided command line.
function portableSmoke(command: string) {
  if (command.length > 256 || command.includes('..') || /[\r\n]/.test(command)) return;
  if (/^node --test(?: (?:[\w][\w.-]*\/)*[\w][\w.-]*\.(?:mjs|cjs|js|ts))?$/.test(command)) return 'node';
  if (/^python3? -m unittest(?: discover -s tests| [\w]+(?:\.[\w]+)*)?$/.test(command)) return 'unittest';
  if (/^python3? -m pytest(?: -q)?$/.test(command)) return 'pytest';
}

function mergeChecks(root: string, merged: string, verified: string, run: WorkflowRun) {
  const invalid = (message: string): never => { throw new ForgeError('MERGE_CHECKS_UNAVAILABLE',2,message); };
  const file = (sha: string, path: string) => {
    const entry = git(root,['ls-tree',sha,'--',path]);
    if (!entry.ok || (entry.out && !/^100(?:644|755) blob [a-f0-9]{40}\t/.test(entry.out))) {
      return invalid('Invalid merged check input: ' + path);
    }
    return entry.out;
  };
  const npm = file(merged,'package.json');
  if (!!npm !== !!file(verified,'package.json')) return invalid('Project type changed since verification.');
  const checks: {name:string; command:string}[] = [];
  let scripts: Record<string,unknown> = {};
  if (npm) {
    const manifest = git(root,['show',merged+':package.json']);
    if (!manifest.ok) return invalid('Cannot read merged package.json');
    scripts = JSON.parse(manifest.out).scripts ?? {};
    checks.push(
      {name:'typecheck', command:'npm run typecheck'},
      {name:'unit-smoke', command:scripts['test:unit'] ? 'npm run test:unit' : scripts.test ? 'npm test' : 'node --test'},
    );
    if (!run.plan_revision_sha256) return checks;
    const original = git(root,['show',verified+':package.json']);
    if (!original.ok || jcsSha256(JSON.parse(original.out).scripts ?? {}) !== jcsSha256(scripts))
      return invalid('Validation scripts changed since verification.');
  }
  const pred = run.exit_predicate;
  if (!pred || !validateExitPredicate(pred).valid || pred.metric_target !== undefined ||
      pred.check_commands.length > 8 || new Set(pred.check_commands).size !== pred.check_commands.length) {
    return invalid('Expected one to eight distinct pinned validation commands.');
  }
  const path = 'changes/' + checkedId(run.change_id) + '/exit-predicate.json';
  const source = file(verified,path);
  if (!source || source !== file(merged,path)) return invalid('Missing or changed exit predicate.');
  const declaration = execFileSync('git',['-C',root,'cat-file','blob',verified+':'+path],{timeout:10000,stdio:'pipe'});
  if (sha256Hex(declaration) !== run.spec_baseline_sha256 ||
      jcsSha256(JSON.parse(declaration.toString('utf8')).exit_predicate ?? null) !== jcsSha256(pred)) {
    return invalid('Exit predicate differs from the verified baseline.');
  }
  const commands = effectiveChecks(root,run);
  if (commands.length > 8) return invalid('Too many merge checks.');
  for (const command of commands) {
    if (checks.some(c => c.command === command)) continue;
    const script = command === 'npm test' ? 'test' : /^npm run ([a-zA-Z0-9_][a-zA-Z0-9:_-]{0,79})$/.exec(command)?.[1];
    if (npm && script && Object.hasOwn(scripts,script) && typeof scripts[script] === 'string' && scripts[script].trim()) {
      checks.push({name:'project-smoke',command});
    } else if (portableSmoke(command)) {
      checks.push({name:'portable-smoke',command});
    } else return invalid('Unsupported merge validation command.');
  }
  return checks;
}

export function portablePassCount(command: string, result: Pick<CmdResult,'stdout'|'stderr'|'truncated'>) {
  if (result.truncated) return 0;
  switch (portableSmoke(command)) {
    case 'node': return Number(/^(?:#|ℹ) pass (\d+)\s*$/m.exec(result.stdout)?.[1]);
    case 'pytest': return Number(/\b(\d+) passed\b/.exec(result.stdout.trim().split('\n').at(-1)!)?.[1]);
    case 'unittest': {
      const summary = /Ran (\d+) tests? in [^\n]+\s+OK(?: \(([^\n]*)\))?\s*$/.exec(result.stderr);
      return Number(summary?.[1]) - Number(/skipped=(\d+)/.exec(summary?.[2] ?? '')?.[1] ?? 0);
    }
    default: return 0;
  }
}

export async function reverifyMergedTree(root: string, run: WorkflowRun, merged: string) {
  if (!/^[a-f0-9]{40}$/.test(merged)) throw new ForgeError('INVALID_MERGED_SHA',2,'Expected a full merge commit SHA.');
  const tree = git(root,['rev-parse','--verify',merged+'^{tree}']);
  const parents = git(root,['rev-list','--parents','-n','1',merged]);
  if (!tree.ok || !parents.ok || parents.out.split(' ').length !== 3) {
    throw new ForgeError('UNVERIFIED_MERGE',2,'Expected a two-parent merge commit.');
  }
  saveQualityReceipt(root,run,'merge-reverify',{status:'BLOCKED',exitCode:2,merged_sha:merged,merged_tree_sha:tree.out});
  const expected = mergeChecks(root,merged,parents.out.split(' ')[2],run);
  const checks = await inCheckCheckout(root,merged,new Set(),async cwd => {
    const results = [];
    for (const {name,command} of expected) {
      const portable = name === 'portable-smoke';
      const result = await runSandboxedCommand(command.split(' '),{cwd,readOnlyWorktree:true,requireOsSandbox:true,isolatedInputs:true,
        ...((portable || name === 'project-smoke') && {timeoutMs:120000,denyLoopback:true})});
      const passed = portable ? portablePassCount(command,result) : 0;
      if (result.exitCode !== 0 || result.timedOut || /^(?:#|ℹ) tests 0\s*$/m.test(result.stdout) ||
          (portable && (!Number.isSafeInteger(passed) || passed <= 0))) {
        throw new ForgeError('MERGE_REVERIFY_FAILED',1,name + ' failed on ' + merged + ': ' + scrubSecrets(result.stderr || result.stdout).slice(-1024));
      }
      results.push({name,command,exit_code:0,output_sha256:jcsSha256([result.stdout,result.stderr]),...(portable && {passed})});
    }
    return results;
  });
  return saveQualityReceipt(root,run,'merge-reverify',{status:'PASS',exitCode:0,merged_sha:merged,merged_tree_sha:tree.out,checks});
}

export function verifyDeliveryTree(root: string, merged: string, target: string, verified: string, run?: WorkflowRun) {
  const reject = () => { throw new ForgeError('UNVERIFIED_MERGE',2,'Target ancestry or verified tree does not match the observed delivery.'); };
  if (!/^[a-f0-9]{40}$/.test(merged) || !/^[a-f0-9]{40}$/.test(verified) || merged === verified ||
      !git(root,['show-ref','--verify','--quiet',target]).ok ||
      !git(root,['merge-base','--is-ancestor',merged,target]).ok) reject();
  // Delivery is a real merge of the verified revision, whatever the resulting tree looks like.
  const listed = git(root,['rev-list','--parents','-n','1',merged]);
  const parents = listed.out.split(' ').slice(1);
  if (!listed.ok || parents.length < 2 || !git(root,['merge-base','--is-ancestor',verified,merged]).ok) reject();
  const checkedTree = git(root,['rev-parse',verified+'^{tree}']);
  const mergedTree = git(root,['rev-parse',merged+'^{tree}']);
  if (!checkedTree.ok || !mergedTree.ok) reject();
  cleanHead(root);
  if (checkedTree.out !== mergedTree.out) {
    if (parents.length !== 2 || parents[1] !== verified) reject();
    const upstream = parents[0];
    const base = git(root,['merge-base',verified,upstream]);
    const expected = git(root,['merge-tree','--write-tree',upstream,verified]);
    if (!base.ok || !expected.ok || expected.out !== mergedTree.out) reject();
    const paths = (tip: string) => {
      const result = git(root,['diff','--no-renames','--name-only','-z',base.out,tip,'--']);
      if (!result.ok) reject();
      return result.out.split('\0').filter(Boolean);
    };
    if (classifyRestack({touchedPaths:paths(verified),upstreamDeltaPaths:paths(upstream),mergeTreeClean:true,
        oldPatchId:'',newPatchId:'',contractOverlap:false}) !== 'case-1-disjoint') reject();
    if (!run) throw new ForgeError('GATE_EVIDENCE_REQUIRED',2,'merge-reverify');
    const receipt = readQualityReceipt(root,run,'merge-reverify');
    const checks = receipt.checks;
    const expectedChecks = mergeChecks(root,merged,verified,run);
    if (receipt.merged_sha !== merged || receipt.merged_tree_sha !== mergedTree.out || receipt.exitCode !== 0 ||
        !Array.isArray(checks) || checks.length !== expectedChecks.length || expectedChecks.some(({name,command},i) => {
          const row = checks[i];
          return row?.name !== name || row.command !== command || row.exit_code !== 0 ||
            typeof row.output_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.output_sha256) ||
            (name === 'portable-smoke' && (!Number.isSafeInteger(row.passed) || row.passed <= 0));
        })) {
      throw new ForgeError('GATE_EVIDENCE_INVALID',2,'Merge smoke evidence does not match the delivered commit and tree.');
    }
    return sha256Hex(JSON.stringify(receipt)+'\n');
  }
}

export function proveDelivery(root: string, run: WorkflowRun, merged: string, target: string) {
  if (run.state !== 'READY_TO_SHIP' || typeof target !== 'string' || !target.startsWith('refs/heads/') ||
      targetRef(root, target) !== target) throw new ForgeError('UNVERIFIED_MERGE', 2, 'Invalid delivery target');
  const verified = readQualityReceipt(root, run, 'verify');
  const readyEvent = run.history.at(-1);
  if (typeof verified.head_sha !== 'string' || verified.head_sha !== run.autonomy_grant?.head_sha ||
      readyEvent?.to !== 'READY_TO_SHIP' || !readyEvent.evidence_sha256) {
    throw new ForgeError('STALE_GATE_EVIDENCE', 2, 'Delivered tree has no verified source revision');
  }
  const directory = nodePath.join(root, 'changes', run.change_id, 'evidence');
  const readyProof = JSON.parse(fs.readFileSync(nodePath.join(directory, readyEvent.evidence_sha256 + '.json'), 'utf8'));
  if (readyProof.gate_receipts?.verify !== sha256Hex(JSON.stringify(verified) + '\n')) {
    throw new ForgeError('STALE_GATE_EVIDENCE', 2, 'Verification differs from the shipping decision');
  }
  const mergeSmoke = verifyDeliveryTree(root, merged, target, verified.head_sha, run);
  requireIndependentEvaluations(root, run);
  const audit = validateDeliveryAudit(root, run);
  return {
    target, merged, verified_head: verified.head_sha, merge_tree_sha: git(root, ['rev-parse', merged + '^{tree}']).out,
    verify_sha256: readyProof.gate_receipts.verify, ...(mergeSmoke && {merge_reverify_sha256:mergeSmoke}), trail_audit: audit,
  };
}

export function runOverdrive(root: string, harness: string, opts: OverdriveOptions) {
  const kind = opts.changeKind ?? opts.changeRequest?.change_kind as OverdriveOptions['changeKind'] ?? 'feature';
  return advancing(root, {id: opts.changeId, kind}, () => advanceWorkflow(root, harness, opts));
}

async function advanceWorkflow(root: string, harness: string, opts: OverdriveOptions) {
  const newChange = opts.changeId === undefined || !fs.existsSync(auditLocal(root, nodePath.join('changes', checkedId(opts.changeId), 'state.json')));
  const cap = newChange ? reviewWipCap(root, harness, opts.maxReviewWip) : undefined;
  const backpressure = reviewIntake({ newChange, kind: String(opts.changeKind ?? opts.changeRequest?.change_kind ?? 'feature'),
    merging: opts.mergedSha !== undefined, waiting: cap === undefined ? [] : reviewQueue(root), maxReviewWip: cap });
  if (backpressure) return backpressure;
  if (!opts.startOnly) requireIsolation(root);
  const predicate = {
    summary: opts.goal, check_commands: opts.checkCommands ?? ['node --test'],
    ...(opts.metricTarget !== undefined && {metric_target: opts.metricTarget}),
  };
  checkPredicate(predicate);
  if (opts.mergedSha !== undefined && !/^[a-fA-F0-9]{40}$/.test(opts.mergedSha)) {
    throw new ForgeError('INVALID_MERGED_SHA', 2, '--merged-sha requires a 40-hex commit');
  }
  const head = requireHead(root);
  const id = opts.changeId === undefined ? reserveChangeId(root) : checkedId(opts.changeId);
  let run = openWorkflow(root, harness, id, opts, head, predicate);
  const pred = run.exit_predicate;
  checkPredicate(pred);
  withChangeLock(root, id, () => projectLastDecision(root, readState(root, id)));
  if (opts.startOnly) return workflowResult(run);
  if (run.change_kind === 'hotfix') projectHotfixDebt(root, harness, id);
  if (run.state === 'DELIVERED' || run.state === 'RECONCILED') return workflowResult(run);
  if (run.state === 'BLOCKED') return workflowResult(run, 2, run.history.at(-1)?.note ?? 'BLOCKED');
  const target = targetRef(root,opts.targetBranch);
  for (;;) {
    const merged = run.state === 'READY_TO_SHIP' ? opts.mergedSha?.toLowerCase() ?? observedMerge(root, run.autonomy_grant?.head_sha ?? head,target) : undefined;
    const live = requireHead(root);
    if (run.autonomy_grant?.head_sha && run.autonomy_grant.head_sha !== live && !(merged && live === merged)) {
      return workflowResult(move(root, run, 'BLOCKED', live, 'AUTONOMY_GRANT_STALE'), 2, 'AUTONOMY_GRANT_STALE');
    }
    if (opts.crossesIrreversibleDoor && run.state === 'READY_TO_SHIP') return workflowResult(run,2,'IRREVERSIBLE_BOUNDARY_PAUSE');
    if (opts.crossesIrreversibleDoor && run.state !== 'INIT') {
      return workflowResult(move(root, run, 'BLOCKED', live, 'IRREVERSIBLE_BOUNDARY_PAUSE'), 2, 'IRREVERSIBLE_BOUNDARY_PAUSE');
    }
    const adr = adrGate(root, harness, run);
    if (adr === 'IRREVERSIBLE_DECISION_REQUIRES_HUMAN') return workflowResult(move(root, run, 'BLOCKED', live, adr), 2, adr);
    if (adr) return workflowResult(run, 2, adr);
    switch (run.state) {
      case 'INIT':
        run = move(root, run, 'SCOPING', live, 'Recorded change and exit predicate');
        break;
      case 'HOTFIX_EXPEDITED':
        requireIsolation(root);
        run = move(root, run, 'RECONCILING', live, 'Reconcile expedited hotfix', {issueFreshGrant: true});
        projectHotfixDebt(root, harness, id);
        break;
      case 'SCOPING':
        if (run.risk_tier === 'tier-0') {
          requireIsolation(root);
          run = move(root, run, 'SPEC_APPROVED', live, 'Tier 0 declaration validated', {issueFreshGrant: true});
          break;
        }
        run = move(root, run, 'SPEC_EVALUATING', live, 'Evaluate the recorded declaration');
        break;
      case 'SPEC_EVALUATING':
        requireIsolation(root);
        run = move(root, run, 'SPEC_APPROVED', live, 'Schema and exit predicate validated', {issueFreshGrant: true});
        break;
      case 'SPEC_APPROVED':
        return workflowResult(move(root, run, 'IMPLEMENTING', live, 'Autonomy granted for this revision'));
      case 'IMPLEMENTING':
        run = move(root, run, 'SELF_CHECKING', live, 'Run the declared acceptance checks');
        break;
      case 'RECONCILING':
      case 'SELF_CHECKING': {
        if ((run.consecutive_same_gate_failures ?? 0) >= 2) {
          return workflowResult(move(root, run, 'BLOCKED', live, 'PREMISE_ATTACK_REQUIRED'), 2, 'PREMISE_ATTACK_REQUIRED');
        }
        if (run.state === 'RECONCILING') {
          run = move(root, run, 'RECONCILED', live, 'Hotfix reconciliation checks passed',
            {gateId: 'acceptance', gatePassed: true}, {coverage_complete: true});
          projectHotfixDebt(root, harness, id);
          return workflowResult(run);
        }
        if (run.risk_tier === 'tier-0') saveReconcilePrepare(root, run);
        run = move(root, run, run.risk_tier === 'tier-0' ? 'READY_TO_SHIP' : 'EVALUATING', live, 'All declared checks passed', {gateId: 'acceptance', gatePassed: true},
          {coverage_complete: true});
        break;
      }
      case 'EVALUATING':
        saveReconcilePrepare(root, run);
        run = move(root, run, 'READY_TO_SHIP', live, 'Exit predicate satisfied');
        break;
      case 'READY_TO_SHIP':
        if (!merged) return workflowResult(run);
        return workflowResult(move(root, run, 'DELIVERED', run.autonomy_grant?.head_sha ?? live,
          (opts.mergedSha ? 'Operator supplied merged SHA ' : 'Observed merge on target ') + merged,
          {}, {}, { merged, target }));
      default:
        return workflowResult(run, 2, 'WORKFLOW_STATE_REQUIRES_REVIEW');
    }
  }
}

export function unblockTarget(run: Pick<WorkflowRun, 'change_kind' | 'history'>) {
  if (run.change_kind === 'hotfix') return 'RECONCILING';
  return run.history.some(event => event.to === 'IMPLEMENTING') ? 'SELF_CHECKING' : 'SCOPING';
}

export function unblockWorkflow(root: string, changeId: string, opts: {reverify: boolean}) {
  return advancing(root, {id: changeId}, () => unblock(root, changeId, opts));
}

function unblock(root: string, changeId: string, opts: {reverify: boolean}) {
  if (!opts.reverify) throw new ForgeError('REVERIFY_REQUIRED', 2, 'use unblock --reverify');
  requireIsolation(root);
  const run = readState(root, checkedId(changeId));
  checkPredicate(run.exit_predicate);
  if (run.state !== 'BLOCKED') throw new ForgeError('NOT_BLOCKED', 2, 'only a blocked workflow can be unblocked');
  if ((run.consecutive_same_gate_failures ?? 0) >= 2) return workflowResult(run, 2, 'PREMISE_ATTACK_REQUIRED');
  const target = unblockTarget(run);
  if (target === 'SCOPING') {
    return workflowResult(move(root,run,'SCOPING',requireHead(root),'Resume specification review'));
  }
  return workflowResult(move(root, run, target, requireHead(root), 'Isolation and predicate reverified',
    {issueFreshGrant: run.execution_mode === 'overdrive'}, {coverage_complete: false}));
}

function experimentGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Buffer {
  return execFileSync('git', args, {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024 * 1024, timeout: 60_000,
  });
}

interface Trial {
  cwd: string;
  env: NodeJS.ProcessEnv;
  baseline: string;
}

// Freeze the current working files once, including unstaged changes. The scratch repository
// owns its own refs and object store, so a candidate cannot accidentally commit to the project.
async function withExperiments<T>(repo: string, body: (trial: <R>(fn: (t: Trial) => Promise<R>) => Promise<R>, baseline: string) => Promise<T>): Promise<T> {
  const root = fs.realpathSync.native(repo);
  const temp = fs.realpathSync.native(fs.mkdtempSync(nodePath.join(tmpdir(), 'forge-trials-')));
  const seed = nodePath.join(temp, 'snapshot');
  const home = nodePath.join(temp, 'home');
  const env = safeEnv(home, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nodePath.join(home, 'gitconfig'),
    GIT_AUTHOR_NAME: 'Forge', GIT_COMMITTER_NAME: 'Forge', GIT_AUTHOR_EMAIL: 'forge@localhost',
    GIT_COMMITTER_EMAIL: 'forge@localhost', GIT_TERMINAL_PROMPT: '0',
  });
  const skipped = new Set(['.git', '.forge', 'node_modules', '.venv']);
  try {
    fs.mkdirSync(home);
    fs.mkdirSync(seed);
    const copyFile = (file: string) => {
      const relative = nodePath.relative(root, file);
      if (relative.split(nodePath.sep).some(s => skipped.has(s) || s.startsWith('.env'))) return;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) return;
      const dest = nodePath.join(seed, relative);
      fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        const resolved = fs.realpathSync.native(file);
        if (nodePath.isAbsolute(target) || !resolved.startsWith(root + nodePath.sep)) {
          throw new ForgeError('EXTERNAL_TRIAL_SYMLINK', 2, relative);
        }
        fs.symlinkSync(target, dest);
      } else {
        fs.copyFileSync(file, dest);
        fs.chmodSync(dest, stat.mode & 0o777);
      }
    };
    const isGit = git(root, ['rev-parse', '--is-inside-work-tree']).out === 'true';
    if (isGit) {
      const files = experimentGit(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], env);
      for (const name of new Set(files.toString('utf8').split('\0').filter(Boolean))) copyFile(nodePath.join(root, name));
    } else {
      for (const file of walk(root, () => true, skipped)) copyFile(file);
    }
    experimentGit(seed, ['init', '--quiet'], env);
    experimentGit(seed, ['add', '-f', '--all'], env);
    experimentGit(seed, ['commit', '--quiet', '--allow-empty', '-m', 'Trial inputs'], env);
    const baseline = experimentGit(seed, ['rev-parse', 'HEAD'], env).toString().trim();
    const tree = experimentGit(seed, ['rev-parse', 'HEAD^{tree}'], env).toString().trim();
    const trial = async <R>(fn: (context: Trial) => Promise<R>): Promise<R> => {
      const dir = fs.mkdtempSync(nodePath.join(temp, 'trial-'));
      const cwd = nodePath.join(dir, 'work');
      const trialHome = nodePath.join(dir, 'home');
      fs.mkdirSync(trialHome);
      experimentGit(seed, ['worktree', 'add', '--detach', '--quiet', cwd, baseline], env);
      try {
        return await fn({ cwd, env: { ...env, ...safeEnv(trialHome) }, baseline });
      } finally {
        experimentGit(seed, ['worktree', 'remove', '--force', cwd], env);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    return await body(trial, tree);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function metricValue(result: CmdResult): number | null {
  const value = result.stdout.trim();
  if (result.exitCode !== 0 || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export interface ArenaCandidate {
  id: string;
  setupCmd?: string;
  checkCmd: string;
  metricCmd?: string;
}

export async function runArena(repoRoot: string, question: string, candidates: ArenaCandidate[], changeId?: string) {
  if (!question.trim() || !Array.isArray(candidates) || candidates.length < 2 ||
      candidates.some(c => !c?.id?.trim() || !c.checkCmd?.trim()) ||
      new Set(candidates.map(c => c.id)).size !== candidates.length) {
    throw new ForgeError('INVALID_ARENA_INPUT', 2, 'Supply a question and at least two distinct candidates with check commands');
  }
  const changes = nodePath.join(repoRoot, 'changes');
  const active = !changeId && fs.existsSync(changes) ? fs.readdirSync(changes).filter(id => {
    if (!/^CHG-\d{3,}$/.test(id) || !fs.existsSync(nodePath.join(changes, id, 'state.json'))) return false;
    return !['RECONCILED', 'DELIVERED'].includes(readState(repoRoot, id).state);
  }) : [];
  if (active.length > 1) throw new ForgeError('AMBIGUOUS_CHANGE', 2, 'Supply --change for this comparison');
  const id = changeId ?? active[0];
  const owner = id ? readState(repoRoot, id) : null;
  const results = await withExperiments(repoRoot, async trial => {
    const rows = [];
    for (const candidate of candidates) {
      rows.push(await trial(async t => {
        const setup = candidate.setupCmd ? await runShellFree(candidate.setupCmd, t) : null;
        const check = !setup || setup.exitCode === 0 ? await runShellFree(candidate.checkCmd, t) : null;
        const measurement = check?.exitCode === 0 && candidate.metricCmd ? await runShellFree(candidate.metricCmd, t) : null;
        const metric = measurement ? metricValue(measurement) : null;
        experimentGit(t.cwd, ['add', '-A'], t.env);
        const diff = experimentGit(t.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary', t.baseline], t.env);
        return { id: candidate.id, setup_exit_code: setup?.exitCode ?? null, check_exit_code: check?.exitCode ?? null,
          passed: check?.exitCode === 0 && (!candidate.metricCmd || metric !== null), metric, diff_bytes: diff.length };
      }));
    }
    return rows;
  });
  const ranked = results.filter(row => row.passed).sort((a, b) =>
    (a.metric ?? Infinity) - (b.metric ?? Infinity) || a.diff_bytes - b.diff_bytes || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const winner = ranked[0]?.id ?? null;
  const trailRoot = owner ? repoRoot : nodePath.join(repoRoot, '.forge', 'arena');
  const trailId = id ?? 'CHG-000';
  appendDecisionRow(trailRoot, trailId, { run_id: owner?.run_id ?? 'arena-' + randomId(),
    phase: 'arena', decision: winner ? scrubSecrets(winner) : 'NO_WINNER',
    why: scrubSecrets(question), evidence: scrubSecrets(JSON.stringify(results)), result: winner ? 'PASS' : 'FAIL' });
  return { exitCode: winner ? 0 : 1, winner, candidates: results,
    decision_trail_path: rel(repoRoot, nodePath.join(trailRoot, 'changes', trailId, 'decisions.tsv')) };
}

export interface CandidateFinding {
  repro_command?: string;
  expect_pattern?: string;
  breaks_intent?: string;
  code?: string;
  message?: string;
  remediation?: string;
  file?: string;
  line?: number;
}

function checkedDiagnostic(receipt: Diagnostic, harnessRoot: string): Diagnostic {
  const errors = schemaErrors('diagnostic-result.schema.json', receipt, harnessRoot);
  if (errors.length) throw new ForgeError('INVALID_DIAGNOSTIC', 1, errors.join('; '));
  return receipt;
}

async function matchEvidence(pattern: string, text: string, trial: Trial): Promise<number | null> {
  // Time-bound candidate-supplied regexes independently of the parent event loop.
  const script = 'const [p,s]=JSON.parse(require("node:fs").readFileSync(0,"utf8"));const m=new RegExp(p,"m").exec(s);console.log(m?.[0]?.length ? m.index : -1)';
  const r = await runSandboxedCommand([process.execPath, '-e', script], { ...trial,
    timeoutMs: 1500, input: JSON.stringify([pattern, text]) });
  const i = Number(r.stdout.trim());
  return r.exitCode === 0 && Number.isInteger(i) && i >= 0 ? i : null;
}

export async function runInterrogate(repoRoot: string, harnessRoot: string, candidates: CandidateFinding[]) {
  const startedAt = performance.now();
  if (!Array.isArray(candidates)) throw new ForgeError('INVALID_FINDINGS', 2, 'Expected an array of candidate findings');
  const findings = await withExperiments(repoRoot, async trial => {
    const kept: Finding[] = [];
    for (const c of candidates) {
      if (!c || typeof c.repro_command !== 'string' || !c.repro_command.trim()) continue;
      let args: string[];
      try { args = tokenize(c.repro_command); } catch { continue; }
      const [node, flag, test] = args;
      if (args.length !== 3 || node !== 'node' || flag !== '--test' || test.startsWith('-') ||
          nodePath.isAbsolute(test) || test.split(/[\\/]/).includes('..') ||
          !/\.(?:[cm]?[jt]s)$/.test(test) || !/(?:^|[\\/])(?:tests?|__tests__)[\\/]|(?:^|[.\\/])(?:test|spec)\./i.test(test)) continue;
      const proof = await trial(async t => {
        const path = nodePath.join(t.cwd, test);
        const exists = fs.statSync(path, { throwIfNoEntry: false })?.isFile();
        if (!exists || !fs.realpathSync.native(path).startsWith(fs.realpathSync.native(t.cwd) + nodePath.sep)) return null;
        const result = await runSandboxedCommand([process.execPath, '--permission', '--allow-fs-read=' + t.cwd,
          '--allow-fs-write=' + t.cwd, '--test-isolation=none', '--test', '--', test], { ...t, timeoutMs: 60_000 });
        const out = scrubSecrets((result.stdout + '\n' + result.stderr).trim())
          .replace(/(["']?(?:password|passwd|secret|token|api[_-]?key)["']?\s*[=:]\s*)(["'])([^"'\r\n]*)\2/gi, '$1$2[REDACTED]$2');
        if (result.timedOut || /ERR_ACCESS_DENIED|ERR_PERMISSION_DENIED/.test(out)) return null;
        const match = typeof c.expect_pattern === 'string' && c.expect_pattern.length
          ? await matchEvidence(c.expect_pattern, out, t) : null;
        if (result.exitCode === 0 && match === null) return null;
        const at = match ?? Math.max(0, out.search(/(?:AssertionError|not ok |error:|✖ )/i));
        const clean = out.slice(Math.max(0, at - 120), at + 1800);
        return { command: scrubSecrets(c.repro_command!), exit_code: result.exitCode,
          observed_excerpt: clip(clean || 'Process exited with code ' + result.exitCode, 1024),
          breaks_intent: clip(scrubSecrets(c.breaks_intent?.trim() || c.message?.trim() || (match === null ? 'The selected regression test failed.' : 'The regression test emitted the unexpected output pattern.')), 512) };
      });
      if (proof) kept.push(makeFinding(c.code && /^[A-Z][A-Z0-9_]{2,63}$/.test(c.code) ? c.code : 'REGRESSION_REPRODUCED',
        c.message?.trim() || proof.breaks_intent, c.remediation?.trim() || 'Inspect the recorded test and repair the regression.',
        { engine: 'interrogate', file: c.file ? scrubSecrets(c.file) : undefined,
          line: Number.isInteger(c.line) ? c.line : undefined, blocking: true, run_proof: proof }));
    }
    return kept;
  });
  return checkedDiagnostic(makeDiagnostic('forge prove-findings', 'interrogate', findings, repoRoot,
    { startedAt, extra: { dropped_unproven_count: candidates.length - findings.length } }), harnessRoot);
}

export interface AttackPremise {
  changeId: string;
  gateId: string;
  sharedPremise: string;
  probeCommand: string;
}

export async function runDiagnose(repoRoot: string, harnessRoot: string, symptom: string, opts: { attackPremise?: AttackPremise } = {}) {
  const startedAt = performance.now();
  if (!symptom.trim()) throw new ForgeError('SYMPTOM_REQUIRED', 2, 'Supply a symptom to investigate');
  const premise = opts.attackPremise;
  if (!premise) {
    const result = makeFinding('SYMPTOM_RECORDED', symptom, 'Supply a premise and executable probe to test the symptom.', { engine: 'diagnose', blocking: false });
    return checkedDiagnostic(makeDiagnostic('forge diagnose', 'diagnose', [result], repoRoot, { status: 'UNKNOWN', startedAt }), harnessRoot);
  }
  if (![premise.gateId, premise.sharedPremise, premise.probeCommand].every(v => typeof v === 'string' && v.trim())) {
    throw new ForgeError('INVALID_PREMISE', 2, 'A gate, shared premise and executable probe are required');
  }
  const before = readState(repoRoot, premise.changeId);
  const extra = { principles: principlesFor('recover') };
  const result = await withExperiments(repoRoot, trial => trial(t => runShellFree(premise.probeCommand, t)));
  const observed = clip(scrubSecrets((result.stdout + '\n' + result.stderr).trim()), 1024);
  if (result.timedOut || result.exitCode === 127) {
    const why = makeFinding('PROBE_UNAVAILABLE', observed || 'The probe could not complete.', 'Provide a runnable probe.', { engine: 'diagnose' });
    return checkedDiagnostic(makeDiagnostic('forge diagnose --attack-premise', 'diagnose', [why], repoRoot, { status: 'BLOCKED', startedAt, extra }), harnessRoot);
  }
  const summary = 'exit ' + result.exitCode + (observed ? '\n' + observed : '');
  writeStateAtomic(repoRoot, premise.changeId, current => {
    if (current.fencing_token !== before.fencing_token) throw new ForgeError('STALE_PROBE', 2, 'Ledger changed while the probe ran');
    return recordPremiseCheck(current, { gate_id: premise.gateId, shared_premise: scrubSecrets(premise.sharedPremise),
      probe_command: scrubSecrets(premise.probeCommand), probe_result: summary, falsified: result.exitCode !== 0, timestamp: new Date().toISOString() });
  });
  const finding = makeFinding(result.exitCode === 0 ? 'PREMISE_HELD' : 'PREMISE_FALSIFIED', symptom + '\n' + summary,
    result.exitCode === 0 ? 'Use the probe result to revisit the failing gate.' : 'Revise the shared premise before retrying the gate.',
    { engine: 'diagnose', blocking: false, severity: 'info' });
  return checkedDiagnostic(makeDiagnostic('forge diagnose --attack-premise', 'diagnose', [finding], repoRoot, { startedAt, extra }), harnessRoot);
}

export async function runHillclimb(repoRoot: string, opts: { metricCmd: string; minRuns?: number }) {
  const n = opts.minRuns ?? 5;
  if (!Number.isSafeInteger(n) || n < 1 || !opts.metricCmd?.trim()) throw new ForgeError('INVALID_BENCHMARK', 2, 'Supply metricCmd and a positive integer minRuns');
  const samples: number[] = [];
  const errors: { repetition: number; exit_code: number; detail: string }[] = [];
  const home = fs.mkdtempSync(nodePath.join(tmpdir(), 'forge-metric-'));
  try {
    for (let i = 1; i <= n; i++) {
      const run = await runShellFree(opts.metricCmd, { cwd: repoRoot, env: safeEnv(home) });
      const value = metricValue(run);
      if (value !== null) samples.push(value);
      else errors.push({ repetition: i, exit_code: run.exitCode, detail: clip(scrubSecrets(run.stderr || 'Expected one finite number on stdout'), 512) });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const sorted = samples.toSorted((a, b) => a - b);
  const midpoint = Math.floor(n / 2);
  const median = errors.length ? null : n % 2 ? sorted[midpoint] : sorted[midpoint - 1] / 2 + sorted[midpoint] / 2;
  return { exitCode: errors.length ? 1 : 0, runs: n, samples, errors, median,
    min: sorted[0] ?? null, max: sorted.at(-1) ?? null, range: errors.length ? null : sorted[n - 1] - sorted[0] };
}

export async function runAblate(repoRoot: string, opts: { target: string; checkCmd?: string }) {
  const root = fs.realpathSync.native(repoRoot);
  const target = nodePath.relative(root, fs.realpathSync.native(nodePath.resolve(root, opts.target)));
  if (!target || target.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(target) ||
      nodePath.extname(target).toLowerCase() !== '.md' || !fs.statSync(nodePath.join(root, target)).isFile()) {
    throw new ForgeError('INVALID_ABLATION_TARGET', 2, 'Target must be a Markdown file in the repository');
  }
  const check = opts.checkCmd ?? 'node --test';
  if (!tokenize(check).length) throw new ForgeError('INVALID_ABLATION_CHECK', 2, 'Provide a scoring command');
  const directory = nodePath.join(root, '.forge', 'evidence', 'ablation', randomId(12));
  const arms = ['full', 'domain-only', 'minimal'] as const;
  return withExperiments(root, async (trial, baseline) => {
    const registration = { baseline_tree: baseline, target: toPosix(target), target_sha256: sha256File(nodePath.join(root, target)),
      check_command: scrubSecrets(check), check_sha256: sha256(check), repetitions: 3, arms,
      metric: 'successful checks / repetitions', retain_if: 'full pass rate exceeds both comparison arms', registered_at: new Date().toISOString() };
    const registrationBytes = JSON.stringify(registration, null, 2) + '\n';
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(nodePath.join(directory, 'registration.json'), registrationBytes, { flag: 'wx' });
    const rows: Array<{arm: typeof arms[number]; repetition: number; exit_code: number;
      duration_ms: number; timed_out: boolean; output_sha256: string}> = [];
    for (let i = 0; i < registration.repetitions; i++) {
      for (let j = 0; j < arms.length; j++) {
        const arm = arms[(i + j) % arms.length];
        rows.push(await trial(async t => {
          const selected = nodePath.join(t.cwd, target);
          if (!fs.existsSync(selected) || sha256File(selected) !== registration.target_sha256) {
            throw new ForgeError('ABLATION_INPUT_CHANGED', 2, 'The registered target differs from the frozen inputs');
          }
          if (arm !== 'full') {
            for (const path of walk(t.cwd, p => /\.md$/i.test(p))) {
              const name = rel(t.cwd, path);
              const skill = /(?:^|\/)skills\//.test(name);
              const domain = name.startsWith('domain/') || /(?:^|\/)skills\/[^/]*(?:ddd|domain)[^/]*\//i.test(name);
              const agents = nodePath.basename(path) === 'AGENTS.md';
              if (path === selected || (arm === 'domain-only' ? agents || (skill && !domain) : skill || domain || (agents && name !== 'AGENTS.md'))) {
                fs.unlinkSync(path);
              }
            }
          }
          const r = await runShellFree(check, t);
          return { arm, repetition: i + 1, exit_code: r.exitCode, duration_ms: r.durationMs,
            timed_out: r.timedOut, output_sha256: sha256(scrubSecrets(r.stdout + '\n' + r.stderr)) };
        }));
      }
    }
    const passRates = Object.fromEntries(arms.map(arm => [arm, rows.filter(r => r.arm === arm && r.exit_code === 0).length / registration.repetitions]));
    const usable = rows.every(row => !row.timed_out && row.exit_code !== 127);
    const scorecard = { registration_sha256: sha256(registrationBytes), registration, trials: rows, pass_rates: passRates,
      verdict: !usable ? 'INCONCLUSIVE' : passRates.full > Math.max(passRates['domain-only'], passRates.minimal) ? 'RETAIN' : 'NO_MEASURED_ADVANTAGE' };
    const file = nodePath.join(directory, 'scorecard.json');
    fs.writeFileSync(file, JSON.stringify(scorecard, null, 2) + '\n', { flag: 'wx' });
    return { exitCode: usable ? 0 : 2, ablation_scorecard_ref: rel(root, file), ...scorecard };
  });
}

type AuditFields = Record<string, unknown>;
function auditObject(value: unknown): value is AuditFields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function auditRequire(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ForgeError('INVALID_AUDIT_INPUT', 2, message);
}

// Refuse evidence or storage paths outside the repository, including symlink parents.
function auditLocal(root: string, ref: string): string {
  const base = fs.realpathSync.native(root);
  const path = nodePath.resolve(base, ref);
  const inside = (p: string) => p === base || p.startsWith(base + nodePath.sep);
  auditRequire(inside(path), 'artifact path escapes repository');
  let parent = path;
  while (!fs.existsSync(parent) && parent !== base) {
    auditRequire(!fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink(), 'broken artifact symlink');
    parent = nodePath.dirname(parent);
  }
  auditRequire(inside(fs.realpathSync.native(parent)), 'artifact symlink escapes repository');
  return path;
}

type TrailStatus = 'VERIFIED' | 'DEGRADED_SINGLE_VENDOR' | 'UNAUDITED' | 'GAP_DETECTED';
export interface TrailAuditReceipt {
  audit_status: TrailStatus;
  reviewed_by_model: string;
  verified_rows: number;
  audited_run_ids: string[];
  decisions_tsv_sha256: string;
  transcript_sha256?: string;
  audited_at: string;
  attention_flags: string[];
}


function corroboratesReview(root: string, review: AuditFields | undefined, expected: string[]) {
  if (!review || !auditObject(review.response) || review.response.verdict !== 'PASS' ||
      review.response.decisions_tsv_sha256 !== review.decisions_tsv_sha256 ||
      !Array.isArray(review.response.findings) || review.response.findings.length !== 0 ||
      !Array.isArray(review.response.checked_evidence) || jcsSha256(review.response.checked_evidence) !== jcsSha256(expected) ||
      typeof review.implementation_session !== 'string' || !review.implementation_session.trim() ||
      typeof review.reviewer_session !== 'string' || !review.reviewer_session.trim() ||
      review.reviewer_session === review.implementation_session || typeof review.reviewer_session_path !== 'string' ||
      !review.reviewer_session_path.endsWith('.jsonl')) return false;
  const log = auditLocal(root,review.reviewer_session_path);
  if (!fs.statSync(log,{throwIfNoEntry:false})?.isFile() || nodePath.basename(fs.realpathSync.native(log)).startsWith('.env')) return false;
  const bytes = fs.readFileSync(log);
  if (sha256Hex(bytes) !== review.reviewer_session_sha256) return false;
  const digest = jcsSha256(review.response);
  let sawSession = false;
  let sawVerdict = false;
  const inspect = (v: unknown): void => {
    if (typeof v === 'string') {
      if (v === review.reviewer_session) sawSession = true;
      if (v.trimStart().startsWith('{')) {
        try { if (jcsSha256(JSON.parse(v)) === digest) sawVerdict = true; } catch { /* Free-form model event. */ }
      }
    } else if (v && typeof v === 'object') {
      if (auditObject(v) && v.verdict === 'PASS' && jcsSha256(v) === digest) sawVerdict = true;
      for (const child of Object.values(v)) inspect(child);
    }
  };
  try {
    for (const line of bytes.toString('utf8').trim().split('\n')) inspect(JSON.parse(line));
  } catch { return false; }
  return sawSession && sawVerdict;
}

export function runKetchup(repoRoot: string, changeId: string, opts: { reviewerModel?: string; transcriptPath?: string } = {}): TrailAuditReceipt {
  return auditTrail(repoRoot, changeId, opts, true);
}

function auditTrail(repoRoot: string, changeId: string, opts: { reviewerModel?: string; transcriptPath?: string }, persist: boolean): TrailAuditReceipt {
  auditRequire(/^CHG-[0-9]{3,}$/.test(changeId), 'expected CHG-NNN');
  const dir = auditLocal(repoRoot, 'changes/' + changeId);
  const ledger = auditLocal(repoRoot, nodePath.join(dir, 'decisions.tsv'));
  auditRequire(fs.existsSync(ledger), 'decisions.tsv is missing');
  const transcriptPath = auditLocal(repoRoot, opts.transcriptPath ?? nodePath.join(dir, 'transcript.jsonl'));
  auditRequire(!opts.transcriptPath || (fs.statSync(transcriptPath,{throwIfNoEntry:false})?.isFile() && !nodePath.basename(fs.realpathSync.native(transcriptPath)).startsWith('.env')), 'transcript does not exist or is not a permitted file');
  return withChangeLock(repoRoot, changeId, () => {
    const bytes = fs.readFileSync(ledger);
    const lines = bytes.toString('utf8').split('\n');
    auditRequire(lines.pop() === '' && lines.shift() === DECISION_COLUMNS.join('\t') && lines.every(l => l.split('\t').length === DECISION_COLUMNS.length), 'invalid decisions.tsv framing');
    const rows = readDecisionRows(repoRoot, changeId);
    const ids = [...new Set(rows.map(r => r.run_id))];
    auditRequire(ids.every(id => /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/.test(id)), 'invalid run_id in decisions.tsv');
    const receipt: TrailAuditReceipt = { audit_status: 'UNAUDITED', reviewed_by_model: 'unassigned', verified_rows: 0, audited_run_ids: [],
      decisions_tsv_sha256: sha256Hex(bytes), audited_at: new Date().toISOString(), attention_flags: [] };
    const transcript = fs.existsSync(transcriptPath) ? scrubSecrets(fs.readFileSync(transcriptPath, 'utf8')) : undefined;
    const records: AuditFields[] = [];
    if (transcript !== undefined) {
      receipt.transcript_sha256 = sha256Hex(transcript);
      for (const line of transcript.split(/\r?\n/).filter(l => l.trim())) {
        try {
          const record: unknown = JSON.parse(line);
          if (auditObject(record)) records.push(record);
        } catch { /* Unstructured transcript lines cannot prove decisions. */ }
      }
    }
    const decisions = records.filter(r => typeof r.run_id === 'string' && typeof r.decision === 'string');
    const review = records.find(r => typeof r.reviewer_model === 'string' && r.decisions_tsv_sha256 === receipt.decisions_tsv_sha256 && (!opts.reviewerModel || r.reviewer_model === opts.reviewerModel));
    if (review) receipt.reviewed_by_model = scrubSecrets(String(review.reviewer_model)).trim() || 'unassigned';
    const commits = new Set(git(repoRoot, ['log', '--all', '--format=%H']).out.split('\n'));
    const decisionKey = (row: AuditFields): string => JSON.stringify(['run_id', 'phase', 'decision', 'evidence', 'result'].map(k => row[k]));
    const pending = new Map<string, AuditFields[]>();
    for (const decision of decisions) {
      const key = decisionKey(decision);
      const same = pending.get(key);
      if (same) same.push(decision);
      else pending.set(key, [decision]);
    }
    let unmatched = decisions.length;
    const flag = (detail: string) => receipt.attention_flags.push(changeId + ': ' + detail);
    rows.forEach((row, i) => {
      const before = receipt.attention_flags.length;
      const refs = row.evidence.match(/\b[a-f0-9]{40}\b/gi) ?? [];
      for (const ref of refs) if (!commits.has(ref.toLowerCase())) flag('row ' + (i + 2) + ' references an absent commit');
      const evidenceFile = /^(?:file:)?([\w.][\w./-]*\/[\w./-]+)(?:#[^\s]+)?$/.exec(row.evidence);
      if (evidenceFile) {
        const path = auditLocal(repoRoot, evidenceFile[1]);
        const digest = /\/evidence\/([0-9a-f]{64})\.json$/.exec(path)?.[1];
        if (!fs.statSync(path, { throwIfNoEntry: false })?.isFile()) flag('row ' + (i + 2) + ' references an absent file');
        else if (digest) {
          const evidence = fs.readFileSync(path);
          try {
            const object = JSON.parse(evidence.toString('utf8'));
            if (sha256Hex(evidence) !== digest && jcsSha256(object) !== digest) flag('row ' + (i + 2) + ' references changed evidence');
            if (typeof object.head_sha === 'string' && !commits.has(object.head_sha)) flag('row ' + (i + 2) + ' references evidence from an absent commit');
          } catch {
            flag('row ' + (i + 2) + ' has unreadable JSON evidence');
          }
        }
      }
      if (transcript === undefined) return;
      const record = pending.get(decisionKey(row))?.pop();
      if (!record) {
        flag('row ' + (i + 2) + ' has no matching transcript decision');
        return;
      }
      unmatched--;
      if (typeof record.exit_code === 'number') {
        const result = row.result.toUpperCase();
        if ((result === 'PASS' && record.exit_code !== 0) || (['FAIL','FAILED','BLOCKED','UNKNOWN'].includes(result) && record.exit_code === 0) ||
          (/^-?\d+$/.test(result) && Number(result) !== record.exit_code)) flag('row ' + (i + 2) + ' disagrees with command exit code');
      }
      if (receipt.attention_flags.length === before) receipt.verified_rows++;
    });
    if (unmatched) flag(unmatched + ' transcript decisions missing from trail');
    if (!ids.length) flag('empty decision trail');
    else if (receipt.attention_flags.length) {
      receipt.audit_status = 'GAP_DETECTED';
      receipt.audited_run_ids = ids;
    } else if (transcript === undefined) {
      flag('transcript unavailable');
    } else {
      const reviewer = modelFamily(review?.reviewer_model);
      const author = modelFamily(review?.implementation_model);
      if (!reviewer || !author) flag('missing model attribution bound to the audited decision digest');
      else if (!corroboratesReview(repoRoot,review,rows.map(row => row.phase === 'arena' ? 'arena:'+sha256Hex(row.evidence) : row.evidence))) {
        flag('reviewer session does not corroborate a passing review of all decision evidence');
      } else if (author === reviewer) {
        let allowSingle = false;
        const manifest = auditLocal(repoRoot, 'forge-manifest.json');
        if (fs.existsSync(manifest)) allowSingle = JSON.parse(fs.readFileSync(manifest, 'utf8')).runtime?.allowSingleVendorFallback === true;
        receipt.attention_flags.push('SAME_FAMILY_AUDIT: ' + receipt.reviewed_by_model);
        if (allowSingle) receipt.audit_status = 'DEGRADED_SINGLE_VENDOR';
      } else receipt.audit_status = 'VERIFIED';
      if (receipt.audit_status !== 'UNAUDITED') receipt.audited_run_ids = ids;
    }
    if (persist) {
      const location = auditLocal(repoRoot, nodePath.join(dir,'trail-audit-input.json'));
      const binding = {transcript:rel(fs.realpathSync.native(repoRoot),transcriptPath),decisions_tsv_sha256:receipt.decisions_tsv_sha256};
      writeReplacement(location,JSON.stringify(binding)+'\n');
      writeReplacement(auditLocal(repoRoot, nodePath.join(dir, 'trail-audit.json')), JSON.stringify(receipt, null, 2) + '\n');
    }
    return receipt;
  });
}

export function validateDeliveryAudit(root: string, run: WorkflowRun) {
  const file = auditLocal(root, nodePath.join('changes', checkedId(run.change_id), 'trail-audit.json'));
  const reject = (): never => { throw new ForgeError('TRAIL_AUDIT_REQUIRED', 2, 'Run forge trail-audit for this decision trail before delivery'); };
  if (!fs.existsSync(file)) return reject();
  const recorded: TrailAuditReceipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pointer = auditLocal(root,nodePath.join('changes',run.change_id,'trail-audit-input.json'));
  const binding = fs.existsSync(pointer) ? JSON.parse(fs.readFileSync(pointer,'utf8')) : undefined;
  if (binding && (typeof binding.transcript !== 'string' || binding.decisions_tsv_sha256 !== recorded.decisions_tsv_sha256)) return reject();
  const fresh = auditTrail(root, run.change_id, {reviewerModel: recorded.reviewed_by_model,transcriptPath:binding?.transcript}, false);
  // A single-vendor audit stays recordable as degraded, but only a cross-family audit can deliver.
  if (fresh.audit_status !== 'VERIFIED' || recorded.audit_status !== 'VERIFIED' || !fresh.audited_run_ids.includes(run.run_id) ||
      !fresh.verified_rows || !fresh.transcript_sha256 ||
      jcsSha256({...fresh, audited_at: recorded.audited_at}) !== jcsSha256(recorded)) return reject();
  return recorded;
}

const wfiBodyKeys = ['category', 'promotion_tier', 'recurrence_evidence', 'proposal', 'rollback_plan'];
const wfiHash = (doc: AuditFields): string => jcsSha256(Object.fromEntries(wfiBodyKeys.map(k => [k, doc[k]])));
const wfiField = (doc: AuditFields, key: string): AuditFields => {
  const v = doc[key];
  auditRequire(auditObject(v), key + ' must be an object');
  return v;
};
function verifyWfi(doc: AuditFields, harnessRoot: string): void {
  const schema = validateAgainstSchemaFile('improvement-proposal.schema.json', doc, harnessRoot);
  auditRequire(schema.valid, schema.errors.join('\n'));
  if (Number(doc.audit_attempt) && doc.audit_status !== 'Not-Started') auditRequire(doc.audit_content_sha256 === wfiHash(doc), 'audit content digest no longer matches proposal');
  if (doc.cycle2_audit) auditRequire(wfiField(doc, 'cycle2_audit').content_sha256 === doc.audit_content_sha256, 'cycle 2 receipt has a different content digest');
}

function advanceWfiAudit(doc: AuditFields, input: AuditFields): void {
  auditRequire(doc.status === 'Draft', 'audit requires a Draft proposal');
  if (doc.audit_status === 'Not-Started') {
    const digest = wfiHash(doc);
    auditRequire(digest !== doc.audit_content_sha256, 'revise proposal before repeating an unsuccessful audit');
    doc.audit_content_sha256 = digest;
    doc.audit_attempt = Number(doc.audit_attempt) + 1;
    doc.audit_status = 'Cycle-1-In-Progress';
    delete doc.cycle1_integrated_summary;
    delete doc.cycle2_audit;
    if (!input.cycle1_integrated_summary) return;
  }
  let verdict: unknown;
  if (doc.audit_status === 'Cycle-1-In-Progress') {
    const summary = wfiField(input, 'cycle1_integrated_summary');
    doc.cycle1_integrated_summary = summary;
    verdict = summary.auditor_a_verdict;
    if (verdict === 'PASS') {
      auditRequire(summary.auditor_a_fail_count === 0 && Array.isArray(summary.failed_check_ids) && !summary.failed_check_ids.length, 'cycle 1 PASS contradicts failures');
      doc.audit_status = 'Cycle-2-In-Progress';
      return;
    }
  } else {
    auditRequire(doc.audit_status === 'Cycle-2-In-Progress', 'no open audit cycle');
    const cycle = wfiField(input, 'cycle2_audit');
    auditRequire(cycle.content_sha256 === doc.audit_content_sha256 && cycle.auditor_role === 'wfi-auditor-b', 'cycle 2 needs an independent audit of this content');
    doc.cycle2_audit = cycle;
    verdict = cycle.verdict;
    if (verdict === 'PASS') {
      doc.audit_status = 'Human-Pending';
      return;
    }
  }
  auditRequire(verdict === 'NEEDS_REVISION' || verdict === 'BLOCKED', 'invalid audit verdict');
  doc.audit_status = verdict === 'BLOCKED' || doc.audit_attempt === 3 ? 'Human-Blocked' : 'Not-Started';
}

export function manageWfi(repoRoot: string, harnessRoot: string, action: string, payload: unknown): AuditFields {
  auditRequire(auditObject(payload), 'expected a WFI payload object');
  const dir = auditLocal(repoRoot, 'docs/workflow-improvements');
  // The ledger lease also serializes WFI numbering, outside the project's changes collection.
  return withChangeLock(auditLocal(repoRoot, '.forge/wfi'), 'CHG-000', () => {
    fs.mkdirSync(dir, { recursive: true });
    const id = action === 'create' && !payload.wfi_id
      ? 'WFI-' + String(1 + fs.readdirSync(dir).reduce((max, f) => Math.max(max, Number(/^WFI-([0-9]{3,})\.yaml$/.exec(f)?.[1] ?? 0)), 0)).padStart(3, '0')
      : payload.wfi_id;
    auditRequire(typeof id === 'string' && /^WFI-[0-9]{3,}$/.test(id), 'expected WFI-NNN');
    const path = auditLocal(repoRoot, nodePath.join(dir, id + '.yaml'));
    let doc: AuditFields;
    if (action === 'create') {
      auditRequire(!fs.existsSync(path), 'proposal already exists');
      doc = { schema: 'forge-wfi/v1', status: 'Draft', audit_status: 'Not-Started', audit_attempt: 0, ...payload, wfi_id: id };
      auditRequire(doc.status === 'Draft' && doc.audit_status === 'Not-Started' && doc.audit_attempt === 0 && !doc.approval && !doc.cycle1_integrated_summary && !doc.cycle2_audit, 'new proposals start as unaudited drafts');
    } else {
      const existing = parseYaml(fs.readFileSync(path, 'utf8'));
      auditRequire(auditObject(existing) && existing.wfi_id === id, 'proposal ID does not match filename');
      doc = existing;
      verifyWfi(doc, harnessRoot);
      switch (action) {
        case 'show': return doc;
        case 'audit': advanceWfiAudit(doc, payload); break;
        case 'revise':
          auditRequire(doc.status === 'Draft' && doc.audit_status === 'Not-Started', 'revision requires an inactive draft');
          for (const key of wfiBodyKeys) if (Object.hasOwn(payload, key)) doc[key] = payload[key];
          delete doc.cycle1_integrated_summary;
          delete doc.cycle2_audit;
          delete doc.mutation_proof_sha256;
          delete doc.ablation_scorecard_ref;
          break;
        case 'approve':
          auditRequire(doc.status === 'Draft' && doc.audit_status === 'Human-Pending' && wfiField(doc, 'cycle2_audit').verdict === 'PASS', 'both audit cycles must pass');
          doc.status = 'Approved';
          doc.approval = wfiField(payload, 'approval');
          for (const key of ['mutation_proof_sha256', 'ablation_scorecard_ref']) if (Object.hasOwn(payload, key)) doc[key] = payload[key];
          if (typeof doc.ablation_scorecard_ref === 'string') auditRequire(fs.statSync(auditLocal(repoRoot, doc.ablation_scorecard_ref)).isFile(), 'missing ablation scorecard');
          break;
        case 'apply':
          auditRequire(doc.status === 'Approved', 'apply requires approval');
          doc.status = 'Applied';
          if (payload.followup !== undefined) doc.followup = payload.followup;
          break;
        case 'verify':
          auditRequire(doc.status === 'Applied', 'verify requires an applied proposal');
          doc.status = 'Verified';
          doc.followup = wfiField(payload, 'followup');
          break;
        case 'reject':
          auditRequire(doc.status === 'Draft', 'only a draft can be rejected');
          doc.status = 'Rejected';
          doc.rejection_reason = payload.rejection_reason;
          break;
        default: throw new ForgeError('UNKNOWN_WFI_ACTION', 2, action);
      }
    }
    verifyWfi(doc, harnessRoot);
    writeReplacement(path, toYaml(doc));
    return doc;
  });
}
