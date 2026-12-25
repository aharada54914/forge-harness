import { activePlan } from './adaptive-plan.ts';
import { launchDirectory } from '../hostgen/windows-path.ts';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT_CODES, ForgeError, type WorkflowRun } from '../contracts.ts';
import { canonicalizeJcs, jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { proveDelivery } from '../overdrive/engine.ts';
import { gateEvidence } from './quality-evidence.ts';
import { authenticatedReceipt } from '../packs/support.ts';
import { runIsolationPreflight } from '../security/hook-guard.ts';
import { validateAgainstSchemaFile, validateSchemaObject } from '../pure/schema-validator.ts';
import { ALLOWED_WORKFLOW_TRANSITIONS, evaluateTransition, isAuthorizedToProceed, validateWorkflowRunShape } from '../pure/transitions.ts';

/**
 * Linearizable per-change ledger (design/01 §4.1–§4.4).
 *  - Lease lock: mkdir `changes/CHG-NNN/state.lock/` + owner.json, 5 s heartbeat, ttl 30 s.
 *  - Fencing: every commit claims slot `.epochs/epoch-<20 digits>.json` with a single fs.linkSync of a
 *    fully written + fdatasync'ed staging file. No O_EXCL+write fallback exists.
 *  - Lease tokens: `.epochs/token.seq` is a high-water mark, so every acquisition gets a fencing token above
 *    every earlier lease and every slot, even when an earlier lease released without committing. Committed
 *    slots stay contiguous; `next_epoch` names the only slot the lease may claim.
 *  - state.json is a projection of the hash-chained commit slots, repaired only under a fenced lock.
 */

const CHANGE_ID_RE = /^CHG-[0-9]{3,}$/;
const SLOT_RE = /^epoch-(\d{20})\.json$/;
const DEFAULT_TTL_MS = 30_000;
const HEARTBEAT_MS = 5_000;
const RETRY_BUDGET_MS = 2_000;
const NON_ATOMIC_LINK_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS']);
const GENESIS_SHA256 = jcsSha256(null);
const PROCESS_START_MS = Date.now() - Math.round(process.uptime() * 1000);

interface OwnerRecord {
  pid: number;
  start_time: string;
  host_id: string;
  nonce: string;
  fencing_token: number;
  next_epoch: number;
  lease_expires_at: string;
}

interface CommitSlot {
  kind: 'commit';
  fencing_token: number;
  owner_nonce: string;
  base_fencing_token: number;
  prev_state_sha256: string;
  prev_epoch_sha256?: string | null;
  state: Record<string, unknown>;
  runtime?: RuntimeFields;
  prev_runtime_sha256?: string;
}

interface EvictedSlot {
  kind: 'evicted';
  fencing_token: number;
  evicted_nonce: string;
  evicted_by_nonce: string;
  prev_epoch_sha256?: string | null;
  timestamp: string;
}

type SlotRecord = CommitSlot | EvictedSlot;

interface LedgerPaths {
  changeDir: string;
  statePath: string;
  epochsDir: string;
  stagingDir: string;
  lockDir: string;
  ownerPath: string;
}

export interface LockHandle {
  release: () => void;
  renew: () => void;
  nonce: string;
}

const heldLocks = new Map<string, LockHandle>();
const linkProbed = new Set<string>();

function ledgerPaths(repoRoot: string, changeId: string): LedgerPaths {
  if (!CHANGE_ID_RE.test(changeId)) {
    throw new ForgeError('INVALID_CHANGE_ID', EXIT_CODES.FAIL, `change id must match CHG-NNN: ${changeId}`);
  }
  const changeDir = path.join(path.resolve(repoRoot), 'changes', changeId);
  const epochsDir = path.join(changeDir, '.epochs');
  const lockDir = path.join(changeDir, 'state.lock');
  return {
    changeDir,
    statePath: path.join(changeDir, 'state.json'),
    epochsDir,
    stagingDir: path.join(epochsDir, '.staging'),
    lockDir,
    ownerPath: path.join(lockDir, 'owner.json'),
  };
}

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Win32 DELETE_PENDING / AV scans surface as transient EPERM/EBUSY for up to ~1.5 s. */
function isTransient(e: unknown): boolean {
  const code = errCode(e);
  return code === 'EBUSY' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
}

function withRetry<T>(fn: () => T): T {
  const deadline = Date.now() + RETRY_BUDGET_MS;
  let delay = 10;
  for (;;) {
    try {
      return fn();
    } catch (e) {
      if (!isTransient(e) || Date.now() >= deadline) throw e;
      sleepSync(delay + Math.random() * delay);
      delay = Math.min(delay * 2, 400);
    }
  }
}

function fsyncDir(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    // Some filesystems reject fsync on directory descriptors; the data itself was already fsync'ed.
    if (errCode(e) !== 'EINVAL' && errCode(e) !== 'ENOTSUP') throw e;
  } finally {
    fs.closeSync(fd);
  }
}

function writeAndSync(file: string, text: string, sync: (fd: number) => void): void {
  const fd = fs.openSync(file, 'wx', 0o644);
  try {
    fs.writeFileSync(fd, text);
    sync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** temp file -> fsync -> rename (design/01 §4.3). */
function atomicReplace(file: string, text: string): void {
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    writeAndSync(tmp, text, fs.fsyncSync);
    withRetry(() => fs.renameSync(tmp, file));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fsyncDir(path.dirname(file));
}

function nonAtomicFs(dir: string, e: unknown): ForgeError {
  return new ForgeError(
    'UNSUPPORTED_NON_ATOMIC_FS',
    EXIT_CODES.BLOCKED,
    `hard links are unavailable in ${dir} (${errCode(e)}); move the repository to APFS/ext4/NTFS-class storage`,
  );
}

/** Refuses filesystems without atomic hard links before any epoch is claimed. */
export function assertAtomicHardlinkSupport(dir: string): void {
  if (linkProbed.has(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, `tmp-${randomUUID()}.json`);
  const dst = path.join(dir, `probe-${randomUUID()}.json`);
  writeAndSync(src, '{}', fs.fdatasyncSync);
  try {
    fs.linkSync(src, dst);
  } catch (e) {
    if (NON_ATOMIC_LINK_CODES.has(errCode(e) ?? '')) throw nonAtomicFs(dir, e);
    throw e;
  } finally {
    fs.rmSync(src, { force: true });
    fs.rmSync(dst, { force: true });
  }
  linkProbed.add(dir);
}

/** Publishes a complete, immutable slot with one link(2). Returns false when the slot already exists. */
function publishSlot(p: LedgerPaths, token: number, record: SlotRecord): boolean {
  assertAtomicHardlinkSupport(p.stagingDir);
  // Record the upgrade boundary before publishing the first hash-linked slot.
  if (!fs.existsSync(path.join(p.epochsDir, 'linked-from'))) {
    atomicReplace(path.join(p.epochsDir, 'linked-from'), String(token));
  }
  const tmp = path.join(p.stagingDir, `tmp-${randomUUID()}.json`);
  writeAndSync(tmp, canonicalizeJcs(record), fs.fdatasyncSync);
  try {
    fs.linkSync(tmp, slotPath(p, token));
  } catch (e) {
    if (errCode(e) === 'EEXIST') return false;
    if (NON_ATOMIC_LINK_CODES.has(errCode(e) ?? '')) throw nonAtomicFs(p.epochsDir, e);
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fsyncDir(p.epochsDir);
  return true;
}

function slotPath(p: LedgerPaths, token: number): string {
  return path.join(p.epochsDir, `epoch-${String(token).padStart(20, '0')}.json`);
}

function listSlots(p: LedgerPaths): number[] {
  let names: string[];
  try {
    names = fs.readdirSync(p.epochsDir);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return [];
    throw e;
  }
  return names
    .map((n) => SLOT_RE.exec(n))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

type RuntimeFields = Partial<Pick<WorkflowRun, 'plan_revision_sha256' | 'open_questions_count' | 'last_failed_gate_id' | 'spec_baseline_sha256' | 'hotfix_justification' | 'last_gate_failure'>>;
const runtimeKeys = ['plan_revision_sha256', 'open_questions_count', 'last_failed_gate_id', 'spec_baseline_sha256', 'hotfix_justification', 'last_gate_failure'] as const;

function invalid(message: string): never {
  throw new ForgeError('EPOCH_CHAIN_BROKEN', EXIT_CODES.FAIL, message);
}

function validateWire(state: Record<string, unknown>, changeId: string): void {
  const result = validateAgainstSchemaFile('workflow-ledger.schema.json', state);
  if (!result.valid || state.change_id !== changeId) {
    throw new ForgeError('STATE_INVALID', EXIT_CODES.FAIL, result.errors.join('; ') || 'change_id mismatch');
  }
  const events = state.events as NonNullable<WorkflowRun['events']>;
  let from: WorkflowRun['state'] = 'INIT';
  for (const [i, event] of events.entries()) {
    if (event.seq !== i + 1 || event.from !== from || !ALLOWED_WORKFLOW_TRANSITIONS[from].includes(event.to)) {
      invalid('invalid event sequence or workflow transition');
    }
    from = event.to;
  }
  if (from !== state.state) invalid('last event does not match current state');
}

// Keep the existing programmatic history and transition bookkeeping at the API boundary.
// Only schema-defined fields enter the materialized state.json.
function encode(run: WorkflowRun): { state: Record<string, unknown>; runtime: RuntimeFields } {
  const state = { ...run } as Record<string, unknown>;
  const runtime = Object.fromEntries(runtimeKeys.filter(k => run[k] !== undefined).map(k => [k, run[k]])) as RuntimeFields;
  for (const key of runtimeKeys) delete state[key];
  if (run.change_kind === 'hotfix' && run.hotfix_justification !== undefined) {
    state.hotfix_justification = run.hotfix_justification;
    delete runtime.hotfix_justification;
  }
  delete state.history;
  if (Array.isArray(run.history)) {
    const first = run.history[0];
    // INIT is the origin of the first edge, never a persisted schema state.
    if (run.state === 'INIT' && run.history.length === 1 && first?.from === null && first.to === 'INIT') {
      const firstState = run.change_kind === 'hotfix' ? 'HOTFIX_EXPEDITED' : 'SCOPING';
      state.state = firstState;
      state.events = [{ ...first, seq: 1, from: 'INIT', to: firstState }];
    } else {
      state.events = run.history.map((event, i) => ({ ...event, seq: i + 1 }));
    }
    // Older callers supplied only history. Its genesis SHA is the original baseline.
    state.git_base_sha ??= run.history[0]?.git_sha;
    state.feature ??= run.change_id.toLowerCase();
    state.eval_retries ??= 0;
    state.max_eval_retries ??= 3;
  }
  if (run.approval && 'target_sha' in run.approval) {
    const { target_sha, ...approval } = run.approval;
    state.approval = { ...approval, approved_sha: target_sha };
  }
  validateWire(state, run.change_id);
  return { state, runtime };
}

const RUNTIME_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    open_questions_count: { type: 'integer', minimum: 0 },
    last_failed_gate_id: { type: 'string', minLength: 1 },
    plan_revision_sha256: {type:'string',pattern:'^[0-9a-f]{64}$'},
    spec_baseline_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    hotfix_justification: { type: 'string', minLength: 1 },
    last_gate_failure: {
      type: 'object', additionalProperties: false, required: ['gate_id', 'actor', 'git_sha', 'timestamp'],
      properties: {
        gate_id: { type: 'string', minLength: 1 }, actor: { type: 'string', minLength: 1 },
        git_sha: { type: 'string', pattern: '^[0-9a-f]{40}$' },
        timestamp: { type: 'string', format: 'date-time' }, note: { type: 'string' },
      },
    },
  },
};

function decode(slot: CommitSlot): WorkflowRun {
  const state = structuredClone(slot.state);
  const runtime: RuntimeFields = slot.runtime === undefined ? {} : structuredClone(slot.runtime);
  if (!validateSchemaObject(RUNTIME_SCHEMA, runtime).valid ||
      (runtime.last_gate_failure && runtime.last_gate_failure.gate_id !== runtime.last_failed_gate_id)) invalid('invalid runtime bookkeeping');
  const run = {
    ...state, open_questions_count: 0, coverage_complete: false, ...runtime,
    history: (state.events as NonNullable<WorkflowRun['events']>).map(({ seq, ...event }) => event),
    ...(state.coverage_complete !== undefined ? { coverage_complete: state.coverage_complete } : {}),
  } as WorkflowRun;
  if (run.approval) run.approval = { ...run.approval, target_sha: (state.approval as { approved_sha: string }).approved_sha };
  const shape = validateWorkflowRunShape(run);
  if (!shape.valid) invalid(shape.errors.join('; '));
  return run;
}

const TOMBSTONE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['kind', 'fencing_token', 'evicted_nonce', 'evicted_by_nonce', 'timestamp'],
  properties: {
    kind: { const: 'evicted' },
    prev_epoch_sha256: { anyOf: [{type:'null'}, {type:'string',pattern:'^[a-f0-9]{64}$'}] },
    fencing_token: { type: 'integer', minimum: 1 },
    evicted_nonce: { type: 'string', pattern: '^[A-Za-z0-9_-]+$' },
    evicted_by_nonce: { type: 'string', pattern: '^[A-Za-z0-9_-]+$' },
    timestamp: { type: 'string', format: 'date-time' },
  },
};

function validateTombstone(slot: EvictedSlot, token: number): void {
  if (!validateSchemaObject(TOMBSTONE_SCHEMA, slot).valid || slot.fencing_token !== token ||
      slot.evicted_nonce === slot.evicted_by_nonce) invalid('invalid eviction tombstone');
}

function loadLedger(p: LedgerPaths) {
  const slots = listSlots(p);
  const evicted = new Set<string>();
  let latest: CommitSlot | undefined;
  let previous: SlotRecord | undefined;
  // Slots written before prev_epoch_sha256 existed form a legacy prefix; once linked, every later commit links.
  const boundary = path.join(p.epochsDir, 'linked-from');
  const firstLinked = fs.existsSync(boundary) ? Number(fs.readFileSync(boundary, 'utf8')) : undefined;
  if (firstLinked !== undefined && (!Number.isSafeInteger(firstLinked) || firstLinked < 1)) invalid('invalid epoch link boundary');
  let linked = false;
  for (const [index, token] of slots.entries()) {
    if (token !== index + 1) invalid(`missing epoch before slot ${token}`);
    const rec = readJson(slotPath(p, token)) as SlotRecord;
    const prior = previous;
    previous = rec;
    if (linked || (firstLinked !== undefined && token >= firstLinked) || (rec && 'prev_epoch_sha256' in rec)) {
      if (rec?.prev_epoch_sha256 !== (prior ? jcsSha256(prior) : null)) invalid(`invalid predecessor at epoch ${token}`);
      linked = true;
    }
    if (rec?.kind === 'evicted') {
      validateTombstone(rec, token);
      if (evicted.has(rec.evicted_nonce)) invalid('duplicate eviction');
      evicted.add(rec.evicted_nonce);
      continue;
    }
    if (rec?.kind !== 'commit' || rec.fencing_token !== token || rec.state?.fencing_token !== token ||
        typeof rec.owner_nonce !== 'string' || !rec.owner_nonce || evicted.has(rec.owner_nonce) ||
        rec.base_fencing_token !== (latest?.fencing_token ?? 0) ||
        rec.prev_state_sha256 !== (latest ? jcsSha256(latest.state) : GENESIS_SHA256) ||
        (latest?.runtime !== undefined && rec.prev_runtime_sha256 !== jcsSha256(latest.runtime))) invalid(`invalid epoch ${token}`);
    validateWire(rec.state, path.basename(p.changeDir));
    if (latest) assertAppendOnly(latest.state, rec.state);
    decode(rec);
    latest = rec;
  }
  return { latest, previous, maxSlot: slots.length };
}

function assertAppendOnly(prev: Record<string, unknown>, next: Record<string, unknown>): void {
  const history = prev.events as unknown[];
  if (prev.run_id !== next.run_id && !(prev.state === 'READY_TO_SHIP' && next.state === 'IMPLEMENTING' &&
      (next.events as unknown[]).length === history.length + 1)) invalid('run identity changed outside re-verification');
  if (['change_id', 'feature', 'change_kind', 'git_base_sha', 'execution_mode'].some(key => prev[key] !== next[key]) ||
      jcsSha256(history) !== jcsSha256((next.events as unknown[]).slice(0, history.length))) invalid('committed history or identity changed');
}

function requireCommit(p: LedgerPaths, latest?: CommitSlot): CommitSlot {
  if (!latest) throw new ForgeError('LEDGER_NOT_FOUND', EXIT_CODES.FAIL, `no committed epoch at ${p.changeDir}`);
  return latest;
}

function verifyHistoryEvidence(p: LedgerPaths, run: WorkflowRun): WorkflowRun {
  const directory = path.join(p.changeDir, 'evidence');
  const global = path.resolve(p.changeDir, '../..', '.forge/evidence');
  function readReceipt(digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) invalid('invalid evidence reference');
    for (const dir of [directory, global]) {
      const file = path.join(dir, digest + '.json');
      if (!fs.lstatSync(file, {throwIfNoEntry:false})?.isFile()) continue;
      const bytes = fs.readFileSync(file);
      if (sha256Hex(bytes) !== digest) invalid('committed evidence digest mismatch: ' + digest);
      return JSON.parse(bytes.toString('utf8'));
    }
    invalid('committed evidence missing: ' + digest);
  }
  for (const event of run.history) {
    if (!event.evidence_sha256) continue;
    const receipt = readReceipt(event.evidence_sha256);
    for (const digest of Object.values(receipt.gate_receipts ?? {})) {
      if (typeof digest !== 'string') invalid('invalid gate receipt reference');
      readReceipt(digest);
    }
  }
  return run;
}

export function readState(repoRoot: string, changeId: string): WorkflowRun {
  const p = ledgerPaths(repoRoot, changeId);
  return verifyHistoryEvidence(p, decode(requireCommit(p, loadLedger(p).latest)));
}

/** Read-only verification also checks that consumers see the committed projection. */
/** Git carries the declaration of a change, never its ledger. In another clone the ledger is absent as a whole. */
export function ledgerKeptElsewhere(repoRoot: string, changeId: string): boolean {
  const dir = path.join(repoRoot, 'changes', changeId);
  return fs.existsSync(path.join(dir, 'change.yaml')) &&
    ['.epochs', 'state.json', 'decisions.tsv', 'evidence'].every(name => !fs.existsSync(path.join(dir, name)));
}

export function verifyCommittedProjection(repoRoot: string, changeId: string): WorkflowRun {
  const paths = ledgerPaths(repoRoot, changeId);
  const commit = requireCommit(paths, loadLedger(paths).latest);
  if (jcsSha256(commit.state) !== jcsSha256(readJson(paths.statePath))) invalid('state.json differs from committed epoch');
  return verifyHistoryEvidence(paths, decode(commit));
}

// The OS releases SQLite's exclusive file lock even when its process dies. The database
// stores no ledger data. It serializes short owner/rename/link operations across processes.
function serialized<T>(p: LedgerPaths, fn: () => T): T {
  fs.mkdirSync(p.epochsDir, { recursive: true });
  const db = new DatabaseSync(path.join(launchDirectory(p.epochsDir), '.lease-mutex.sqlite'), { timeout: RETRY_BUDGET_MS });
  try {
    db.exec('BEGIN EXCLUSIVE');
    return fn();
  } finally { db.close(); }
}

function assertLease(p: LedgerPaths, lock: LockHandle, slot?: number): void {
  const owner = readOwner(p);
  if (!owner || owner.nonce !== lock.nonce || !(Date.parse(owner.lease_expires_at) > Date.now()) ||
      (slot !== undefined && owner.next_epoch !== slot)) {
    throw new ForgeError('FENCED_LOCK_LOST', EXIT_CODES.BLOCKED, 'lease expired or owner/generation changed');
  }
}

export function repairProjectionUnderLock(repoRoot: string, changeId: string): WorkflowRun {
  const p = ledgerPaths(repoRoot, changeId);
  return withChangeLock(repoRoot, changeId, lock => serialized(p, () => {
    const { latest, maxSlot } = loadLedger(p);
    const slot = requireCommit(p, latest);
    assertLease(p, lock, maxSlot + 1);
    atomicReplace(p.statePath, canonicalizeJcs(slot.state));
    return decode(slot);
  }));
}

function verifyNewTransition(p: LedgerPaths, next: WorkflowRun, previous?: CommitSlot): void {
  const prior = previous && decode(previous);
  const newEvents = next.history.slice(prior?.history.length ?? 0);
  const root = path.dirname(path.dirname(p.changeDir));
  const changedGrant = jcsSha256(prior?.autonomy_grant ?? null) !== jcsSha256(next.autonomy_grant ?? null);
  if (prior?.autonomy_grant && next.autonomy_grant && !changedGrant &&
      jcsSha256(prior.exit_predicate ?? null) !== jcsSha256(next.exit_predicate ?? null)) invalid('predicate changed under existing grant');
  if (prior?.plan_revision_sha256 !== next.plan_revision_sha256) {
    if (!prior || newEvents.length || !next.plan_revision_sha256 || prior.state !== next.state ||
        !['SCOPING','SPEC_EVALUATING','SPEC_APPROVED','IMPLEMENTING','SELF_CHECKING'].includes(prior.state))
      invalid('unexpected plan revision');
    const active = activePlan(root,next);
    if (!active || active.selection.parent !== (prior?.plan_revision_sha256 ?? null)) invalid('invalid plan parent');
  }
  if (!newEvents.length) {
    if (changedGrant || jcsSha256(prior?.approval ?? null) !== jcsSha256(next.approval ?? null)) {
      invalid('authority changed without a transition');
    }
    return;
  }
  if (newEvents.length !== 1) invalid('each commit must record a single transition');
  const [event] = newEvents;
  if (event.from === null) invalid('missing transition origin');
  if (event.evidence_sha256) {
    const file = path.join(p.changeDir, 'evidence', event.evidence_sha256 + '.json');
    const bytes = fs.readFileSync(file);
    if (sha256Hex(bytes) !== event.evidence_sha256) invalid('transition evidence digest mismatch');
    const proof = JSON.parse(bytes.toString('utf8'));
    if (prior && prior.execution_mode === 'overdrive') {
      const expected = gateEvidence(root, prior, event.to);
      if (jcsSha256(expected) !== jcsSha256(proof.gate_receipts ?? {})) invalid('transition gate evidence mismatch');
      if (event.to === 'DELIVERED') {
        if (!proof.delivery || typeof proof.delivery.merged !== 'string' || typeof proof.delivery.target !== 'string') {
          invalid('delivery proof is missing');
        }
        const observed = proveDelivery(root, prior, proof.delivery.merged, proof.delivery.target);
        if (jcsSha256(observed) !== jcsSha256(proof.delivery)) invalid('delivery proof changed before commit');
      }
    }
    const epochMatches = prior ? proof.previous_epoch === prior.fencing_token : [undefined, 0].includes(proof.previous_epoch);
    if (proof.run_id !== next.run_id || proof.change_id !== next.change_id || !epochMatches ||
        proof.head_sha !== event.git_sha || proof.from !== event.from || proof.phase !== event.to) invalid('transition evidence binding mismatch');
  }
  const fresh = changedGrant && next.autonomy_grant !== undefined;
  if (fresh) {
    const preflight = runIsolationPreflight(root);
    if (!preflight.ok) throw new ForgeError('ISOLATION_REQUIRED', EXIT_CODES.BLOCKED, preflight.issues.join('; '));
  }
  const gated = evaluateTransition({ ...next, state: event.from }, event.to, {
    actor: event.actor, gitSha: event.git_sha, evidenceSha256: event.evidence_sha256, issueFreshGrant: fresh,
    now: next.autonomy_grant?.granted_at ?? event.timestamp,
  });
  if (!gated.ok) throw new ForgeError(gated.code, gated.exitCode, gated.reason);
  if (jcsSha256(gated.next.autonomy_grant ?? null) !== jcsSha256(next.autonomy_grant ?? null)) invalid('grant mismatch');
  if (next.execution_mode === 'governed' && next.approval &&
      !isAuthorizedToProceed({ ...next, approval: undefined }, event.to).ok) {
    const attested = authenticatedReceipt(root, 'human-approval', path.join(p.changeDir, 'evidence', 'human-approval.json'))?.payload;
    if (!attested || attested.verified !== true || attested.change_id !== next.change_id || attested.run_id !== next.run_id ||
        attested.approved_sha !== event.git_sha || attested.approved_by !== next.approval.approver ||
        attested.mechanism !== next.approval.mechanism) invalid('missing authenticated approval for this revision');
  }
}

function commit(p: LedgerPaths, lock: LockHandle, proposed: WorkflowRun, token: number,
  predecessor: SlotRecord | undefined, prev?: CommitSlot): WorkflowRun {
  const { state, runtime } = encode({ ...proposed, fencing_token: token });
  if (prev) assertAppendOnly(prev.state, state);
  const slot: CommitSlot = {
    kind: 'commit', fencing_token: token, base_fencing_token: prev?.fencing_token ?? 0,
    prev_state_sha256: prev ? jcsSha256(prev.state) : GENESIS_SHA256,
    prev_epoch_sha256: predecessor ? jcsSha256(predecessor) : null,
    ...(prev?.runtime ? { prev_runtime_sha256: jcsSha256(prev.runtime) } : {}),
    owner_nonce: lock.nonce, state, runtime,
  };
  const result = decode(slot);
  verifyNewTransition(p, result, prev);
  assertLease(p, lock, token);
  if (!publishSlot(p, token, slot)) invalid(`slot ${token} already occupied`);
  atomicReplace(p.statePath, canonicalizeJcs(state));
  const owner = readOwner(p)!;
  atomicReplace(p.ownerPath, JSON.stringify({ ...owner, next_epoch: token + 1 }));
  return result;
}

export function initChangeLedger(repoRoot: string, initial: WorkflowRun): WorkflowRun {
  const p = ledgerPaths(repoRoot, initial.change_id);
  return withChangeLock(repoRoot, initial.change_id, lock => serialized(p, () => {
    const { maxSlot, latest, previous } = loadLedger(p);
    if (latest && !fs.existsSync(p.statePath) && latest.base_fencing_token === 0 &&
        jcsSha256(encode({ ...initial, fencing_token: latest.fencing_token }).state) === jcsSha256(latest.state)) {
      assertLease(p, lock, maxSlot + 1);
      atomicReplace(p.statePath, canonicalizeJcs(latest.state));
      return decode(latest);
    }
    if (latest || fs.existsSync(p.statePath)) throw new ForgeError('LEDGER_EXISTS', EXIT_CODES.FAIL, 'ledger already exists');
    return commit(p, lock, initial, maxSlot + 1, previous);
  }));
}

export function writeStateAtomic(repoRoot: string, changeId: string, mutator: (current: WorkflowRun) => WorkflowRun): WorkflowRun {
  const p = ledgerPaths(repoRoot, changeId);
  return withChangeLock(repoRoot, changeId, lock => {
    const { maxSlot, latest, previous } = loadLedger(p);
    const base = requireCommit(p, latest);
    const next = mutator(decode(base));
    if (next.change_id !== changeId) invalid('change_id changed');
    return serialized(p, () => commit(p, lock, next, maxSlot + 1, previous, base));
  });
}

const lockContext = new AsyncLocalStorage<LockHandle>();
const scoped = new WeakSet<LockHandle>();
export function withChangeLock<T>(repoRoot: string, changeId: string, fn: (lock: LockHandle) => T): T {
  const held = heldLocks.get(ledgerPaths(repoRoot, changeId).lockDir);
  if (held && (!scoped.has(held) || lockContext.getStore() === held)) return fn(held);
  const lock = acquireLock(repoRoot, changeId);
  scoped.add(lock);
  try {
    const result = lockContext.run(lock, fn, lock);
    if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result && typeof result.then === 'function') {
      return Promise.resolve(result).finally(lock.release) as T;
    }
    lock.release();
    return result;
  } catch (e) {
    lock.release();
    throw e;
  }
}

// Publish a synchronous receipt without changing ledger state. The SQLite mutex also
// serializes lease acquisitions and epoch commits, so the epoch cannot advance during publication.
export function publishAtCurrentEpoch<T>(root: string, id: string, epoch: number, publish: () => T): T {
  const paths = ledgerPaths(root, id);
  const checked = () => {
    if (readState(root, id).fencing_token !== epoch) {
      throw new ForgeError('WORKFLOW_CHANGED', 2, 'Verification was superseded by another workflow update.');
    }
    return publish();
  };
  const idle = serialized(paths, () => fs.existsSync(paths.lockDir) ? undefined : {value: checked()});
  if (idle) return idle.value;
  return withChangeLock(root, id, lock => serialized(paths, () => {
    assertLease(paths, lock);
    return checked();
  }));
}

function readOwner(p: LedgerPaths): OwnerRecord | undefined {
  try {
    return readJson(p.ownerPath) as OwnerRecord;
  } catch (e) {
    if (errCode(e) === 'ENOENT' || e instanceof SyntaxError) return undefined;
    throw e;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) === 'EPERM';
  }
}

/** OS start time of `pid` (POSIX `ps -o lstart=`), used to detect PID recycling. */
function processStartMs(pid: number): number | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
    });
    const ms = Date.parse(out.trim().replace(/\s+/g, ' '));
    return Number.isNaN(ms) ? undefined : ms;
  } catch {
    return undefined;
  }
}

function leaseIsStale(owner: OwnerRecord): boolean {
  if (Date.now() > Date.parse(owner.lease_expires_at)) return true;
  if (owner.host_id !== os.hostname()) return false;
  if (!pidAlive(owner.pid)) return true;
  const started = processStartMs(owner.pid);
  // ps reports whole seconds in local time; allow 2 s of skew before calling it a recycled PID.
  return started !== undefined && Math.abs(started - Date.parse(owner.start_time)) > 2_000;
}

function observedToken(p: LedgerPaths): number {
  const slots = listSlots(p);
  return slots.at(-1) ?? 0;
}

function tokenSeqPath(p: LedgerPaths): string {
  return path.join(p.epochsDir, 'token.seq');
}

function readTokenSeq(p: LedgerPaths): number {
  let text: string;
  try {
    text = fs.readFileSync(tokenSeqPath(p), 'utf8');
  } catch (e) {
    if (errCode(e) === 'ENOENT') return 0;
    throw e;
  }
  const value = Number(text);
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value)) invalid('malformed lease token sequence');
  return value;
}

/** Durably reserves the next lease token before the lease exists. Call only under `serialized`. */
function reserveLeaseToken(p: LedgerPaths): number {
  const token = Math.max(readTokenSeq(p), observedToken(p)) + 1;
  if (!Number.isSafeInteger(token)) invalid('lease token sequence exhausted');
  atomicReplace(tokenSeqPath(p), String(token));
  return token;
}

/** Recovery holder claims the next slot as a tombstone so the evicted owner can never commit again. */
function writeEvictionTombstone(p: LedgerPaths, evictedNonce: string, byNonce: string): void {
  for (let m = observedToken(p); ; m++) {
    const tombstone: EvictedSlot = {
      kind: 'evicted',
      fencing_token: m + 1,
      prev_epoch_sha256: m ? jcsSha256(readJson(slotPath(p, m))) : null,
      timestamp: new Date().toISOString(),
      evicted_nonce: evictedNonce,
      evicted_by_nonce: byNonce,
    };
    if (publishSlot(p, m + 1, tombstone)) return;
  }
}

/** Evicts only expired leases or dead/recycled same-host owners, after re-verifying the observed nonce. */
function tryEvictStale(p: LedgerPaths, myNonce: string, ttlMs: number): boolean {
  const owner = readOwner(p);
  let observed: string;
  if (owner) {
    if (typeof owner.nonce !== 'string' || !/^[A-Za-z0-9_-]+$/.test(owner.nonce) ||
        !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !Number.isFinite(Date.parse(owner.lease_expires_at))) invalid('malformed lease owner');
    if (!leaseIsStale(owner)) return false;
    observed = owner.nonce;
  } else {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(p.lockDir);
    } catch (e) {
      if (errCode(e) === 'ENOENT') return true;
      throw e;
    }
    if (Date.now() - stat.mtimeMs < ttlMs) return false;
    observed = `ownerless-${stat.ino}`;
  }
  if ((readOwner(p)?.nonce ?? observed) !== observed) return false;
  // Publish the fence first. Recovery after a crash recognizes it before retiring the directory.
  const last = observedToken(p);
  const fence = last ? readJson(slotPath(p, last)) as SlotRecord : undefined;
  if (!(fence?.kind === 'evicted' && fence.evicted_nonce === observed)) writeEvictionTombstone(p, observed, myNonce);
  try {
    // The evicted directory keeps owner.json, so a racing evictor's rename onto it fails (ENOTEMPTY).
    fs.renameSync(p.lockDir, `${p.lockDir}.evicted.${observed}`);
  } catch (e) {
    if (['ENOENT', 'EEXIST', 'ENOTEMPTY', 'EPERM'].includes(errCode(e) ?? '')) return false;
    throw e;
  }
  return true;
}

function sweepEvictedDirs(p: LedgerPaths, ttlMs: number): void {
  const prefix = `${path.basename(p.lockDir)}.evicted.`;
  for (const name of fs.readdirSync(p.changeDir)) {
    if (!name.startsWith(prefix)) continue;
    const dir = path.join(p.changeDir, name);
    if (Date.now() - fs.statSync(dir).mtimeMs > 2 * ttlMs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function acquireLock(repoRoot: string, changeId: string, ttlMs: number = DEFAULT_TTL_MS): LockHandle {
  const p = ledgerPaths(repoRoot, changeId);
  if (heldLocks.has(p.lockDir)) {
    throw new ForgeError('LOCK_ALREADY_HELD', EXIT_CODES.BLOCKED, `this process already holds ${changeId}`);
  }
  fs.mkdirSync(p.changeDir, { recursive: true });
  const nonce = randomUUID();
  const deadline = Date.now() + RETRY_BUDGET_MS;
  const lease = (): OwnerRecord => ({
    pid: process.pid,
    start_time: new Date(PROCESS_START_MS).toISOString(),
    host_id: os.hostname(), nonce, fencing_token: reserveLeaseToken(p), next_epoch: observedToken(p) + 1,
    lease_expires_at: new Date(Date.now() + ttlMs).toISOString(),
  });
  let delay = 10;
  for (;;) {
    const acquired = serialized(p, () => {
      if (fs.existsSync(p.lockDir) && !tryEvictStale(p, nonce, ttlMs)) return false;
      fs.mkdirSync(p.lockDir);
      try {
        writeAndSync(p.ownerPath, JSON.stringify(lease()), fs.fsyncSync);
      } catch (e) {
        fs.rmSync(p.lockDir, { recursive: true, force: true });
        throw e;
      }
      sweepEvictedDirs(p, ttlMs);
      return true;
    });
    if (acquired) break;
    if (Date.now() >= deadline) throw new ForgeError('LOCK_BUSY', EXIT_CODES.BLOCKED, `${changeId} is held by a live lease`);
    sleepSync(delay);
    delay = Math.min(delay * 2, 200);
  }

  let timer: NodeJS.Timeout | undefined;
  const renew = (): void => serialized(p, () => {
    const owner = readOwner(p);
    if (owner?.nonce !== nonce || !(Date.parse(owner.lease_expires_at) > Date.now())) {
      clearInterval(timer);
      throw new ForgeError('FENCED_LOCK_LOST', EXIT_CODES.BLOCKED, `lease on ${changeId} was evicted`);
    }
    atomicReplace(p.ownerPath, JSON.stringify({ ...owner, lease_expires_at: new Date(Date.now() + ttlMs).toISOString() }));
  });
  const release = (): void => {
    clearInterval(timer);
    if (heldLocks.get(p.lockDir)?.nonce !== nonce) return;
    heldLocks.delete(p.lockDir);
    serialized(p, () => {
      if (readOwner(p)?.nonce === nonce) fs.rmSync(p.lockDir, { recursive: true, force: true });
    });
  };
  timer = setInterval(() => {
    try {
      renew();
    } catch {
      // Lease lost: heartbeat stops; the next writeStateAtomic fails with FENCED_LOCK_LOST.
    }
  }, Math.max(1, Math.min(HEARTBEAT_MS, Math.floor(ttlMs / 3))));
  timer.unref();

  const handle: LockHandle = { release, renew, nonce };
  heldLocks.set(p.lockDir, handle);
  return handle;
}
