export const EXIT_CODES = {
  PASS: 0,
  FAIL: 1,
  BLOCKED: 2,
  UNKNOWN: 3,
  CONFIG_AUTH_ERROR: 78,
} as const;
export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export type HostId = 'claude-code' | 'codex' | 'copilot' | 'antigravity';
export const HOST_IDS: readonly HostId[] = ['claude-code', 'codex', 'copilot', 'antigravity'];

export type ExecutionMode = 'overdrive' | 'governed';
export const DEFAULT_EXECUTION_MODE: ExecutionMode = 'overdrive';

export type RiskTier = 'tier-0' | 'tier-1' | 'tier-2';

export type WorkflowState =
  | 'INIT'
  | 'SCOPING'
  | 'SPEC_EVALUATING'
  | 'SPEC_APPROVED'
  | 'IMPLEMENTING'
  | 'SELF_CHECKING'
  | 'EVALUATING'
  | 'READY_TO_SHIP'
  | 'DELIVERED'
  | 'HOTFIX_EXPEDITED'
  | 'RECONCILING'
  | 'RECONCILED'
  | 'BLOCKED'
  | 'FAILED'
  | 'UNKNOWN';

export const WORKFLOW_STATES: readonly WorkflowState[] = [
  'INIT',
  'SCOPING',
  'SPEC_EVALUATING',
  'SPEC_APPROVED',
  'IMPLEMENTING',
  'SELF_CHECKING',
  'EVALUATING',
  'READY_TO_SHIP',
  'DELIVERED',
  'HOTFIX_EXPEDITED',
  'RECONCILING',
  'RECONCILED',
  'BLOCKED',
  'FAILED',
  'UNKNOWN',
];

export interface AutonomyGrant {
  mode: 'overdrive';
  granted_by_invocation: true;
  irreversible_boundary: 'pause-at-apply';
  head_sha?: string;
  granted_at: string;
}

export interface ExitPredicate {
  summary: string;
  check_commands: string[];
  metric_target?: string;
}

export interface PremiseCheck {
  gate_id: string;
  shared_premise: string;
  probe_command: string;
  probe_result: string;
  falsified: boolean;
  timestamp: string;
}

export interface PatchIdentity {
  head_sha: string;
  base_sha: string;
  merge_tree_sha?: string;
  patch_id: string;
}

export interface WorkflowHistoryEntry {
  from: WorkflowState | null;
  to: WorkflowState;
  timestamp: string;
  actor: string;
  git_sha: string;
  evidence_sha256?: string;
  note?: string;
}

export interface WorkflowRun {
  schema: 'forge-workflow-ledger/v1';
  feature?: string;
  git_base_sha?: string;
  eval_retries?: number;
  max_eval_retries?: number;
  events?: Array<WorkflowHistoryEntry & { seq: number }>;
  last_gate_failure?: { gate_id: string; actor: string; git_sha: string; timestamp: string; note?: string };
  run_id: string;
  change_id: string;
  fencing_token: number;
  change_kind: 'feature' | 'spec-amendment' | 'bugfix' | 'hotfix' | 'refactor' | 'deprecation';
  execution_mode: ExecutionMode;
  risk_tier: RiskTier;
  state: WorkflowState;
  plan_revision_sha256?: string;
  spec_baseline_sha256?: string;
  coverage_complete: boolean;
  open_questions_count: number;
  exit_predicate?: ExitPredicate;
  autonomy_grant?: AutonomyGrant;
  approval?: {
    mechanism: 'github-pr-review' | 'signed-tag' | 'github-environment';
    approver: string;
    approved_at: string;
    target_sha: string;
    verified: boolean;
  };
  consecutive_same_gate_failures?: number;
  last_failed_gate_id?: string;
  premise_checks?: PremiseCheck[];
  patch_identity?: PatchIdentity;
  hotfix_justification?: string;
  history: WorkflowHistoryEntry[];
}

export interface HookEvalResult {
  allowed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  reason?: string;
  code?: string;
  detectedHost: HostId;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** Error carrying a fixed diagnostic code and the unified exit code (design/01 §5). */
export class ForgeError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, exitCode: ExitCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ForgeError';
    this.code = code;
    this.exitCode = exitCode;
  }
}
