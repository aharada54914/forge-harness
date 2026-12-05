import {
  EXIT_CODES,
  WORKFLOW_STATES,
  type AutonomyGrant,
  type ExitCode,
  type ExitPredicate,
  type PremiseCheck,
  type ValidationResult,
  type WorkflowRun,
  type WorkflowState,
} from '../contracts.ts';

/** 01-core-kernel §3.1 — the only legal edges, identical for overdrive and governed. */
export const ALLOWED_WORKFLOW_TRANSITIONS: Readonly<Record<WorkflowState, readonly WorkflowState[]>> = {
  INIT: ['SCOPING', 'HOTFIX_EXPEDITED'],
  SCOPING: ['SPEC_EVALUATING', 'SPEC_APPROVED', 'BLOCKED', 'FAILED'],
  SPEC_EVALUATING: ['SPEC_APPROVED', 'SCOPING', 'BLOCKED', 'FAILED'],
  SPEC_APPROVED: ['IMPLEMENTING', 'BLOCKED'],
  IMPLEMENTING: ['SELF_CHECKING', 'BLOCKED', 'FAILED'],
  SELF_CHECKING: ['EVALUATING', 'READY_TO_SHIP', 'IMPLEMENTING', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  EVALUATING: ['READY_TO_SHIP', 'IMPLEMENTING', 'BLOCKED', 'FAILED'],
  READY_TO_SHIP: ['DELIVERED', 'IMPLEMENTING', 'BLOCKED'],
  HOTFIX_EXPEDITED: ['RECONCILING', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  RECONCILING: ['RECONCILED', 'BLOCKED', 'FAILED'],
  UNKNOWN: ['SELF_CHECKING', 'RECONCILING', 'BLOCKED', 'FAILED'],
  BLOCKED: ['SCOPING', 'SELF_CHECKING', 'RECONCILING', 'FAILED'],
  FAILED: ['SCOPING'],
  DELIVERED: [],
  RECONCILED: [],
};

const OVERDRIVE_GRANT_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
  'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING',
  'READY_TO_SHIP', 'DELIVERED', 'RECONCILING', 'RECONCILED',
]);
// workflow-ledger.schema.json allOf: governed tier-1/2 needs approval from SPEC_APPROVED onward
// (RECONCILING included); every governed tier needs it at DELIVERED / RECONCILING / RECONCILED.
const GOVERNED_T12_APPROVAL_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
  'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING',
  'READY_TO_SHIP', 'DELIVERED', 'RECONCILING', 'RECONCILED',
]);
const GOVERNED_T0_APPROVAL_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
  'DELIVERED', 'RECONCILING', 'RECONCILED',
]);
/** Targets whose history entry must carry evidence_sha256 (workflow-ledger events[].allOf). */
const EVIDENCE_REQUIRED_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
  'SPEC_APPROVED', 'SELF_CHECKING', 'EVALUATING', 'READY_TO_SHIP', 'DELIVERED', 'RECONCILED',
]);
const COVERAGE_REQUIRED_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
  'READY_TO_SHIP', 'DELIVERED', 'RECONCILED',
]);

/** Named command receipts required by each quality gate. */
export function requiredGateReceipts(from: WorkflowState, to: WorkflowState, tier: WorkflowRun['risk_tier']): string[] {
  if (from === 'SPEC_EVALUATING' && to === 'SPEC_APPROVED' && tier !== 'tier-0') return ['eval-spec'];
  if ((from === 'SELF_CHECKING' && ['EVALUATING', 'READY_TO_SHIP'].includes(to)) ||
      (from === 'RECONCILING' && to === 'RECONCILED')) return ['verify'];
  if (from === 'EVALUATING' && to === 'READY_TO_SHIP') return ['verify', 'eval-gate', 'interrogate'];
  return [];
}

const SHA1_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

/** The 4 canonical autonomy_grant issuance edges (01-core-kernel §3.1). */
function isGrantIssuancePoint(from: WorkflowState, to: WorkflowState): boolean {
  return (
    (from === 'SPEC_EVALUATING' && to === 'SPEC_APPROVED') ||
    (from === 'SCOPING' && to === 'SPEC_APPROVED') ||
    (from === 'HOTFIX_EXPEDITED' && to === 'RECONCILING') ||
    (from === 'BLOCKED' && (to === 'SELF_CHECKING' || to === 'RECONCILING'))
  );
}

const UNIT = String.raw`(?:h|hrs?|hours?|mins?|minutes?|days?|weeks?|secs?|seconds?)`;
const DURATION_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`\b\d+(?:\.\d+)?\s*${UNIT}\b`, 'i'),
  /\b(?:an?|one|two|three|several|few)\s+(?:hours?|minutes?|days?|weeks?)\b/i,
  /\b(?:overnight|all[- ]night|all[- ]day)\b/i,
  /\d+(?:\.\d+)?\s*(?:時間|分間|分|秒間|秒|日間|日|週間)/,
  /(?:一晩|半日|丸一日|終日|数時間)/,
];
const COMPARISON = /(?:<=|>=|==|!=|<|>|≤|≥|=)/;

function hasDuration(text: string): boolean {
  return DURATION_PATTERNS.some((re) => re.test(text));
}

/**
 * Format check for the falsifiable completion predicate. Wall-clock phrases ("for 4 hours",
 * "run 30 minutes", "2時間") are not falsifiable and fail with INVALID_DURATION_PREDICATE.
 */
export function validateExitPredicate(pred: ExitPredicate): ValidationResult {
  const errors: string[] = [];
  if (pred === null || typeof pred !== 'object') {
    return { valid: false, errors: ['INVALID_EXIT_PREDICATE: exit_predicate must be an object'] };
  }
  if (typeof pred.summary !== 'string' || pred.summary.trim().length === 0 || [...pred.summary].length > 512) {
    errors.push('INVALID_EXIT_PREDICATE: summary must be a non-empty string of at most 512 characters');
  } else if (hasDuration(pred.summary)) {
    errors.push('INVALID_DURATION_PREDICATE: summary is a wall-clock duration, not a falsifiable outcome');
  }
  if (!Array.isArray(pred.check_commands) || pred.check_commands.length === 0) {
    errors.push('INVALID_EXIT_PREDICATE: check_commands must contain at least one command');
  } else {
    pred.check_commands.forEach((cmd, i) => {
      if (typeof cmd !== 'string' || cmd.trim().length === 0) {
        errors.push(`INVALID_EXIT_PREDICATE: check_commands[${i}] must be a non-empty string`);
      } else if (/^\s*(?:sleep|timeout|Start-Sleep)\b/i.test(cmd)) {
        errors.push(`INVALID_DURATION_PREDICATE: check_commands[${i}] only waits for wall-clock time`);
      }
    });
  }
  if (pred.metric_target !== undefined) {
    if (typeof pred.metric_target !== 'string' || pred.metric_target.trim().length === 0) {
      errors.push('INVALID_EXIT_PREDICATE: metric_target must be a non-empty string');
    } else if (hasDuration(pred.metric_target) && !COMPARISON.test(pred.metric_target)) {
      errors.push('INVALID_DURATION_PREDICATE: metric_target is a wall-clock duration without a comparison');
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Guard evaluated together with ALLOWED_WORKFLOW_TRANSITIONS. One-way doors are never crossed by the
 * kernel in either mode (IRREVERSIBLE_BOUNDARY_PAUSE); overdrive needs a valid autonomy_grant +
 * exit_predicate, governed needs a verified human approval bound to HEAD where its tier requires one.
 */
export function isAuthorizedToProceed(
  run: WorkflowRun,
  targetState: WorkflowState,
  crossesIrreversibleDoor?: boolean,
  headSha?: string,
): { ok: boolean; code?: string; reason?: string } {
  if (crossesIrreversibleDoor) {
    return {
      ok: false,
      code: 'IRREVERSIBLE_BOUNDARY_PAUSE',
      reason: 'one-way door reached; hand off to the CI Plane 3 apply path',
    };
  }
  if (run.execution_mode === 'governed') {
    const required = run.risk_tier === 'tier-0' ? GOVERNED_T0_APPROVAL_STATES : GOVERNED_T12_APPROVAL_STATES;
    if (!required.has(targetState)) return { ok: true };
    const a = run.approval;
    if (!a || a.verified !== true) {
      return { ok: false, code: 'APPROVAL_REQUIRED', reason: `verified human approval required to enter ${targetState}` };
    }
    if (headSha !== undefined && a.target_sha !== headSha) {
      return { ok: false, code: 'APPROVAL_STALE', reason: 'approval.target_sha does not match HEAD' };
    }
    return { ok: true };
  }
  if (!OVERDRIVE_GRANT_STATES.has(targetState)) return { ok: true };
  if (!run.exit_predicate) {
    return { ok: false, code: 'EXIT_PREDICATE_REQUIRED', reason: `exit_predicate required to enter ${targetState}` };
  }
  const predicate = validateExitPredicate(run.exit_predicate);
  if (!predicate.valid) {
    return { ok: false, code: predicate.errors[0].split(':')[0], reason: predicate.errors.join('; ') };
  }
  const g = run.autonomy_grant;
  if (!g || g.mode !== 'overdrive' || g.granted_by_invocation !== true || g.irreversible_boundary !== 'pause-at-apply') {
    return { ok: false, code: 'AUTONOMY_GRANT_REQUIRED', reason: `valid autonomy_grant required to enter ${targetState}` };
  }
  if (headSha !== undefined && g.head_sha !== undefined && g.head_sha !== headSha) {
    return { ok: false, code: 'AUTONOMY_GRANT_STALE', reason: 'autonomy_grant.head_sha does not match HEAD' };
  }
  return { ok: true };
}

export interface TransitionOptions {
  actor: string;
  gitSha: string;
  evidenceSha256?: string;
  note?: string;
  gateId?: string;
  gatePassed?: boolean;
  crossesIrreversibleDoor?: boolean;
  issueFreshGrant?: boolean;
  /** Clock injection for deterministic tests; defaults to now. */
  now?: string;
}

export type TransitionResult =
  | { ok: true; next: WorkflowRun }
  | { ok: false; exitCode: ExitCode; code: string; reason: string };

const deny = (exitCode: ExitCode, code: string, reason: string): TransitionResult => ({ ok: false, exitCode, code, reason });

/** Pure transition kernel: returns the next run or a fixed diagnostic. Never mutates `run`. */
export function evaluateTransition(run: WorkflowRun, targetState: WorkflowState, opts: TransitionOptions): TransitionResult {
  const from = run.state;
  if (!WORKFLOW_STATES.includes(targetState) || targetState === 'INIT') {
    return deny(EXIT_CODES.FAIL, 'UNKNOWN_STATE', `unknown target state ${String(targetState)}`);
  }
  if (!ALLOWED_WORKFLOW_TRANSITIONS[from]?.includes(targetState)) {
    return deny(EXIT_CODES.BLOCKED, 'ILLEGAL_TRANSITION', `${from} -> ${targetState} is not an allowed transition`);
  }
  if (!SHA1_RE.test(opts.gitSha)) {
    return deny(EXIT_CODES.FAIL, 'INVALID_GIT_SHA', 'gitSha must be a 40-hex commit SHA');
  }
  if (opts.evidenceSha256 !== undefined && !SHA256_RE.test(opts.evidenceSha256)) {
    return deny(EXIT_CODES.FAIL, 'INVALID_EVIDENCE_SHA256', 'evidenceSha256 must be 64 lowercase hex characters');
  }
  if (EVIDENCE_REQUIRED_STATES.has(targetState) && opts.evidenceSha256 === undefined) {
    return deny(EXIT_CODES.FAIL, 'EVIDENCE_REQUIRED', `evidence_sha256 is required to enter ${targetState}`);
  }
  if (from === 'SCOPING' && targetState === 'SPEC_APPROVED' && run.risk_tier !== 'tier-0') {
    return deny(EXIT_CODES.BLOCKED, 'TIER_SKIP_FORBIDDEN', 'only tier-0 may skip SPEC_EVALUATING');
  }
  if (from === 'SELF_CHECKING' && targetState === 'READY_TO_SHIP' && run.risk_tier !== 'tier-0') {
    return deny(EXIT_CODES.BLOCKED, 'TIER_SKIP_FORBIDDEN', 'only tier-0 may skip EVALUATING');
  }
  if (COVERAGE_REQUIRED_STATES.has(targetState) && run.coverage_complete !== true) {
    return deny(EXIT_CODES.FAIL, 'COVERAGE_INCOMPLETE', `coverage_complete must be true to enter ${targetState}`);
  }
  const hotfixState = targetState === 'HOTFIX_EXPEDITED' || targetState === 'RECONCILING' || targetState === 'RECONCILED';
  if (hotfixState && (run.change_kind !== 'hotfix' || run.risk_tier !== 'tier-2')) {
    return deny(EXIT_CODES.BLOCKED, 'HOTFIX_LANE_REQUIRED', 'the expedited lane requires a tier-2 hotfix');
  }
  if (from === 'INIT' && run.change_kind === 'hotfix' && targetState !== 'HOTFIX_EXPEDITED') {
    return deny(EXIT_CODES.BLOCKED, 'HOTFIX_LANE_REQUIRED', 'a hotfix begins in HOTFIX_EXPEDITED');
  }
  if (targetState === 'HOTFIX_EXPEDITED' && !run.hotfix_justification?.trim()) {
    return deny(EXIT_CODES.BLOCKED, 'HOTFIX_JUSTIFICATION_REQUIRED', 'hotfix_justification is required');
  }

  const next: WorkflowRun = opts.gatePassed === false && opts.gateId !== undefined
    ? recordGateFailure(run, opts.gateId, opts.actor, opts.gitSha, opts.note)
    : structuredClone(run);

  // Attack-the-Premise accounting (INV-28): only the kernel moves the counter.
  if (opts.gateId !== undefined && opts.gatePassed === true) {
    next.consecutive_same_gate_failures = 0;
    delete next.last_failed_gate_id;
    delete next.last_gate_failure;
  }
  const retryingImplementation = targetState === 'IMPLEMENTING' && (from === 'SELF_CHECKING' || from === 'EVALUATING');
  if (retryingImplementation && (next.consecutive_same_gate_failures ?? 0) >= 2) {
    return deny(
      EXIT_CODES.BLOCKED,
      'PREMISE_ATTACK_REQUIRED',
      `gate ${next.last_failed_gate_id ?? '?'} failed twice in a row; run forge diagnose --attack-premise first`,
    );
  }

  const issuancePoint = isGrantIssuancePoint(from, targetState);
  if (opts.issueFreshGrant) {
    if (!issuancePoint) {
      return deny(EXIT_CODES.BLOCKED, 'GRANT_ISSUANCE_FORBIDDEN', `${from} -> ${targetState} is not an autonomy_grant issuance point`);
    }
    if (run.execution_mode !== 'overdrive') {
      return deny(EXIT_CODES.BLOCKED, 'GRANT_ISSUANCE_FORBIDDEN', 'autonomy_grant is only issued in overdrive mode');
    }
    const grant: AutonomyGrant = {
      mode: 'overdrive',
      granted_by_invocation: true,
      irreversible_boundary: 'pause-at-apply',
      head_sha: opts.gitSha,
      granted_at: opts.now ?? new Date().toISOString(),
    };
    next.autonomy_grant = grant;
  } else if (run.execution_mode === 'overdrive' && issuancePoint) {
    // Grants are never reused across an issuance point; the isolation preflight must re-run.
    return deny(EXIT_CODES.BLOCKED, 'FRESH_GRANT_REQUIRED', `${from} -> ${targetState} requires a freshly issued autonomy_grant`);
  }

  const auth = isAuthorizedToProceed(next, targetState, opts.crossesIrreversibleDoor, opts.gitSha);
  if (!auth.ok) return deny(EXIT_CODES.BLOCKED, auth.code ?? 'NOT_AUTHORIZED', auth.reason ?? 'not authorized');

  // Entering BLOCKED invalidates any grant so it can never be reused on recovery.
  if (targetState === 'BLOCKED') delete next.autonomy_grant;

  next.state = targetState;
  next.history = [
    ...run.history,
    {
      from,
      to: targetState,
      timestamp: opts.now ?? new Date().toISOString(),
      actor: opts.actor,
      git_sha: opts.gitSha,
      ...(opts.evidenceSha256 !== undefined ? { evidence_sha256: opts.evidenceSha256 } : {}),
      ...(opts.note !== undefined ? { note: opts.note } : {}),
    },
  ];
  return { ok: true, next };
}

/** A failed attempt is a committed observation, even when the requested state transition is denied. */
export function recordGateFailure(run: WorkflowRun, gateId: string, actor: string, gitSha: string, note?: string): WorkflowRun {
  if (!gateId.trim() || !actor.trim() || !SHA1_RE.test(gitSha)) throw new TypeError('invalid gate failure identity');
  const next = structuredClone(run);
  next.consecutive_same_gate_failures = run.last_failed_gate_id === gateId ? (run.consecutive_same_gate_failures ?? 0) + 1 : 1;
  next.last_failed_gate_id = gateId;
  next.last_gate_failure = { gate_id: gateId, actor, git_sha: gitSha, timestamp: new Date().toISOString(), ...(note !== undefined ? { note } : {}) };
  return next;
}

/**
 * Records an executed premise probe (forge diagnose --attack-premise) and releases the
 * PREMISE_ATTACK_REQUIRED guard for that gate.
 */
export function recordPremiseCheck(run: WorkflowRun, check: PremiseCheck): WorkflowRun {
  if (!check.probe_command?.trim() || !check.probe_result?.trim()) {
    throw new TypeError('premise check requires an executed probe_command and its probe_result');
  }
  const next = structuredClone(run);
  next.premise_checks = [...(run.premise_checks ?? []), check];
  if (run.last_failed_gate_id === check.gate_id) next.consecutive_same_gate_failures = 0;
  return next;
}

export type RestackCase = 'case-1-disjoint' | 'case-2-patch-id-identical' | 'case-3-full-reverify';

/** Unified 3-case Patch-ID / merge-tree restack table (design/01 §6.1). */
export function classifyRestack(params: {
  touchedPaths: string[];
  upstreamDeltaPaths: string[];
  mergeTreeClean: boolean;
  oldPatchId: string;
  newPatchId: string;
  contractOverlap: boolean;
}): RestackCase {
  if (params.contractOverlap || !params.mergeTreeClean) return 'case-3-full-reverify';
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
  const upstream = new Set(params.upstreamDeltaPaths.map(norm));
  if (!params.touchedPaths.some((p) => upstream.has(norm(p)))) return 'case-1-disjoint';
  if (params.oldPatchId !== '' && params.oldPatchId === params.newPatchId) return 'case-2-patch-id-identical';
  return 'case-3-full-reverify';
}

/** Structural invariants every persisted WorkflowRun must satisfy (ledger chain verification). */
export function validateWorkflowRunShape(run: unknown): ValidationResult {
  const errors: string[] = [];
  if (run === null || typeof run !== 'object' || Array.isArray(run)) return { valid: false, errors: ['run must be an object'] };
  const r = run as Record<string, unknown>;
  if (r.schema !== 'forge-workflow-ledger/v1') errors.push('schema must be forge-workflow-ledger/v1');
  if (typeof r.run_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/.test(r.run_id)) errors.push('run_id is invalid');
  if (typeof r.change_id !== 'string' || !/^CHG-[0-9]{3,}$/.test(r.change_id)) errors.push('change_id must match CHG-NNN');
  if (!Number.isInteger(r.fencing_token) || (r.fencing_token as number) < 1) errors.push('fencing_token must be an integer >= 1');
  if (!WORKFLOW_STATES.includes(r.state as WorkflowState)) errors.push('state is not a WorkflowState');
  if (r.execution_mode !== 'overdrive' && r.execution_mode !== 'governed') errors.push('execution_mode is invalid');
  if (!['tier-0', 'tier-1', 'tier-2'].includes(r.risk_tier as string)) errors.push('risk_tier is invalid');
  if (typeof r.coverage_complete !== 'boolean') errors.push('coverage_complete must be boolean');
  if (!Number.isInteger(r.open_questions_count) || (r.open_questions_count as number) < 0) {
    errors.push('open_questions_count must be a non-negative integer');
  }
  if (!Array.isArray(r.history)) errors.push('history must be an array');
  return { valid: errors.length === 0, errors };
}
