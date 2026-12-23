// pack-ddd: canonical domain graph validation, autonomous / governed locking, and the
// `forge domain model-check` TLA+ / Lean 4 visualizer with planted-mutation sensitivity proofs.
import { copyFileSync, existsSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { authenticatedReceipt, finding, makeDiagnostic, nowIso, readText, runSandboxedCommand, schemaErrors, which, writeAtomic, type Diagnostic, type Finding } from './support.ts';
import { parseYaml, toYaml } from './yaml.ts';

// ============================================================ domain graph model
interface Term {
  canonical: string;
  definition: string;
  ja?: string;
  forbidden_synonyms?: string[];
}
interface Aggregate {
  id: string;
  root: string;
  invariants: string[];
  data_classifications: string[];
  retention_policy?: string;
}
interface Context {
  id: string;
  name: string;
  responsibility: string;
  terms: Term[];
  aggregates?: Aggregate[];
  events?: string[];
}
export interface StateMachine {
  id: string;
  aggregate_id: string;
  initial: string;
  states: string[];
  transitions: Array<{ from: string; to: string; event: string; guard?: string }>;
  formal_verification: 'required' | 'optional';
  terminal_states?: string[];
  /** TLA+ variable that carries the machine state when the model has several variables. */
  state_var?: string;
}
interface LockProof {
  mode: 'overdrive';
  validator_sha256: string;
  reviewer_verdicts_sha256: string;
  content_sha256: string;
  locked_at: string;
}
interface Approval {
  approved_by: string;
  approved_at: string;
  approval_ref: string;
  content_sha256: string;
}
export interface DomainGraph {
  schema: 'domain-graph/v1';
  meta: { version: string; tier: 'lite' | 'standard' | 'full'; status: string; lock_proof?: LockProof; approval?: Approval; updated_at?: string };
  contexts: Context[];
  concepts?: Array<{ id: string; context_id: string; definition: string; distinguished_from?: string[] }>;
  state_machines?: StateMachine[];
  relations?: Array<{ upstream: string; downstream: string; pattern: string; integration?: string }>;
}

export interface DomainValidation {
  diagnostic: Diagnostic;
  graph?: DomainGraph;
  contentSha256?: string;
  validatorSha256?: string;
  effectiveStatus?: string;
}

const DOMAIN_REL = 'domain/domain.yaml';
const ENGINE = 'pack-ddd';
const DOC = 'docs/spec/specs/02-pack-ddd.md';
const VALIDATOR_ID = 'forge-domain-validate/v1';
const STALE_CODES: ReadonlySet<string> = new Set(['DOMAIN_LOCK_STALE', 'DOMAIN_VALIDATOR_STALE', 'DOMAIN_APPROVAL_STALE']);

const f = (code: string, message: string, remediation: string): Finding => finding(code, message, remediation, { engine: ENGINE, doc_ref: DOC, file: DOMAIN_REL });

/** RFC 8785 JCS SHA-256 of the graph excluding the self-referential lock metadata. */
export const computeDomainContentSha256 = (graph: DomainGraph): string => {
  const clone = JSON.parse(JSON.stringify(graph)) as DomainGraph;
  const meta = clone.meta as Record<string, unknown>;
  for (const k of ['status', 'approval', 'lock_proof', 'updated_at']) delete meta[k];
  return jcsSha256(clone);
};

const validatorSha256 = (contentSha256: string, harnessRoot: string): string => jcsSha256({
  validator: VALIDATOR_ID,
  implementation: ['./ddd.ts', './yaml.ts', '../pure/jcs.ts', '../pure/schema-validator.ts'].map((file) => sha256Hex(readFileSync(new URL(file, import.meta.url)))),
  schema: sha256Hex(readFileSync(join(harnessRoot, 'schemas/domain-graph.schema.json'))),
  content_sha256: contentSha256,
});

const reachableStates = (sm: StateMachine): Set<string> => {
  const reached = new Set([sm.initial]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of sm.transitions)
      if (reached.has(t.from) && !reached.has(t.to)) {
        reached.add(t.to);
        grew = true;
      }
  }
  return reached;
};

export interface TerminalTrap<N> {
  state: N;
  witness: N[];
}

/** CTL `AG EF Terminal`: every forward-reachable node must reach a terminal node; each trap carries a shortest path from an initial node. */
export const terminalTraps = <N>(initial: readonly N[], edges: ReadonlyArray<{ from: N; to: N }>, terminal: (node: N) => boolean): TerminalTrap<N>[] => {
  const successors = new Map<N, N[]>();
  const predecessors = new Map<N, N[]>();
  for (const { from, to } of edges) {
    successors.set(from, [...(successors.get(from) ?? []), to]);
    predecessors.set(to, [...(predecessors.get(to) ?? []), from]);
  }
  const parent = new Map<N, N | null>();
  const order: N[] = [];
  for (const node of initial)
    if (!parent.has(node)) {
      parent.set(node, null);
      order.push(node);
    }
  for (let i = 0; i < order.length; i++)
    for (const next of successors.get(order[i]) ?? [])
      if (!parent.has(next)) {
        parent.set(next, order[i]);
        order.push(next);
      }
  const finishing = new Set(order.filter(terminal));
  const stack = [...finishing];
  for (let node = stack.pop(); node !== undefined; node = stack.pop())
    for (const prev of predecessors.get(node) ?? [])
      if (!finishing.has(prev)) {
        finishing.add(prev);
        stack.push(prev);
      }
  return order.filter((node) => !finishing.has(node)).map((state) => {
    const witness: N[] = [];
    for (let at: N | null | undefined = state; at !== null && at !== undefined; at = parent.get(at)) witness.unshift(at);
    return { state, witness };
  });
};

/** Semantic / referential findings of a schema-valid graph, independent of lock evidence. */
export const referentialFindings = (g: DomainGraph): Finding[] => {
  const out: Finding[] = [];
  const contextIds = new Set<string>();
  for (const c of g.contexts) {
    if (contextIds.has(c.id)) out.push(f('DOMAIN_DUPLICATE_ID', `Duplicate context id "${c.id}".`, 'Give every bounded context a unique id.'));
    contextIds.add(c.id);
  }
  const uniqueIds = (kind: string, items: { id: string }[]): Set<string> => {
    const seen = new Set<string>();
    for (const { id } of items) {
      if (seen.has(id)) out.push(f('DOMAIN_DUPLICATE_ID', `Duplicate ${kind} id "${id}".`, `Give each ${kind} a unique id.`));
      seen.add(id);
    }
    return seen;
  };
  const conceptIds = uniqueIds('concept', g.concepts ?? []);
  const aggregateIds = uniqueIds('aggregate', g.contexts.flatMap(c => c.aggregates ?? []));
  uniqueIds('state machine', g.state_machines ?? []);
  for (const c of g.concepts ?? []) {
    if (!contextIds.has(c.context_id))
      out.push(f('DOMAIN_UNKNOWN_CONTEXT_REF', `Concept "${c.id}" references unknown context "${c.context_id}".`, 'Point context_id at an existing contexts[].id.'));
    for (const d of c.distinguished_from ?? []) {
      if (d === c.id) out.push(f('DOMAIN_CONCEPT_SELF_REF', `Concept "${c.id}" is distinguished from itself.`, 'Remove the self reference.'));
      else if (!conceptIds.has(d)) out.push(f('DOMAIN_UNKNOWN_CONCEPT_REF', `Concept "${c.id}" is distinguished from unknown concept "${d}".`, 'Define the concept or remove the reference.'));
    }
  }
  for (const r of g.relations ?? []) {
    for (const end of [r.upstream, r.downstream])
      if (!contextIds.has(end)) out.push(f('DOMAIN_UNKNOWN_CONTEXT_REF', `Relation references unknown context "${end}".`, 'Fix relations[].upstream/downstream to existing context ids.'));
    if (r.upstream === r.downstream) out.push(f('DOMAIN_RELATION_SELF_LOOP', `Relation ${r.upstream} -> ${r.downstream} is a self loop.`, 'Remove the relation or split the context.'));
  }
  for (const c of g.contexts) {
    const canonical = new Map(c.terms.map((t) => [t.canonical.toLowerCase(), t.canonical]));
    for (const t of c.terms)
      for (const syn of t.forbidden_synonyms ?? []) {
        const clash = canonical.get(syn.toLowerCase());
        if (clash !== undefined)
          out.push(f('DOMAIN_TERM_SYNONYM_COLLISION', `Context "${c.id}": forbidden synonym "${syn}" of "${t.canonical}" is itself the canonical term "${clash}".`, 'Rename one term or drop the forbidden synonym.'));
      }
    for (const a of c.aggregates ?? [])
      if (a.data_classifications.some((d) => d === 'PII' || d === 'Secret' || d === 'Financial') && !a.retention_policy)
        out.push(f('DOMAIN_RETENTION_MISSING', `Aggregate "${a.id}" holds PII/Secret/Financial data without retention_policy.`, 'Declare retention_policy on the aggregate.'));
  }
  for (const sm of g.state_machines ?? []) {
    if (!aggregateIds.has(sm.aggregate_id))
      out.push(f('DOMAIN_UNKNOWN_AGGREGATE_REF', `State machine "${sm.id}" references unknown aggregate "${sm.aggregate_id}".`, 'Point aggregate_id at an existing aggregate.'));
    const states = new Set(sm.states);
    if (!states.has(sm.initial)) out.push(f('DOMAIN_UNKNOWN_STATE', `State machine "${sm.id}": initial "${sm.initial}" is not in states[].`, 'Add the initial state to states[].'));
    for (const t of sm.transitions)
      for (const s of [t.from, t.to])
        if (!states.has(s)) out.push(f('DOMAIN_UNKNOWN_STATE', `State machine "${sm.id}": transition ${t.from} -> ${t.to} uses undeclared state "${s}".`, 'Declare the state in states[].'));
    const reached = reachableStates(sm);
    for (const s of sm.states)
      if (!reached.has(s)) out.push(f('DOMAIN_UNREACHABLE_STATE', `State machine "${sm.id}": state "${s}" is unreachable from "${sm.initial}".`, 'Add a transition into the state or remove it.'));
    for (const s of sm.terminal_states ?? [])
      if (!states.has(s)) out.push(f('DOMAIN_UNKNOWN_STATE', `State machine "${sm.id}": terminal state "${s}" is not in states[].`, 'Declare the terminal state in states[].'));
    if (sm.terminal_states?.length) {
      const terminal = new Set(sm.terminal_states);
      for (const trap of terminalTraps([sm.initial], sm.transitions, (s) => terminal.has(s)))
        out.push(f('DOMAIN_TERMINAL_UNREACHABLE', `State machine "${sm.id}": state "${trap.state}" cannot reach any terminal state (AG EF Terminal); witness ${trap.witness.join(' -> ')}.`,
          'Add an exit transition (cancel, expire, settle) from the trap state toward a terminal state, or declare it terminal.'));
    }
  }
  return out;
};

export const validateDomain = (repoRoot: string, harnessRoot: string): DomainValidation => {
  const started = performance.now();
  const cmd = 'forge domain validate';
  const src = readText(join(repoRoot, DOMAIN_REL));
  if (src === null)
    return {
      diagnostic: makeDiagnostic(cmd, 'diagnose', [f('DOMAIN_FILE_MISSING', `${DOMAIN_REL} not found.`, 'Create the graph with `forge domain new` or add domain/domain.yaml.')], repoRoot, { status: 'BLOCKED', startedAt: started }),
    };
  let raw: unknown;
  try {
    raw = parseYaml(src);
  } catch (e) {
    return { diagnostic: makeDiagnostic(cmd, 'diagnose', [f('DOMAIN_YAML_INVALID', e instanceof Error ? e.message : String(e), 'Fix the YAML syntax.')], repoRoot, { startedAt: started }) };
  }
  const errs = schemaErrors('domain-graph.schema.json', raw, harnessRoot);
  if (errs.length)
    return {
      diagnostic: makeDiagnostic(cmd, 'diagnose', errs.slice(0, 25).map((e) => f('DOMAIN_SCHEMA_VIOLATION', e, 'Make domain/domain.yaml conform to domain-graph.schema.json.')), repoRoot, { startedAt: started }),
    };
  const graph = raw as DomainGraph;
  const findings = referentialFindings(graph);
  const content = computeDomainContentSha256(graph);
  const validator = validatorSha256(content, harnessRoot);
  let effective = graph.meta.status;
  const proof = graph.meta.lock_proof;
  if (graph.meta.status === 'Verified-Locked' && proof) {
    if (proof.content_sha256 !== content) {
      effective = 'Draft';
      findings.push(f('DOMAIN_LOCK_STALE', `lock_proof.content_sha256 ${proof.content_sha256.slice(0, 12)} != recomputed ${content.slice(0, 12)}; the graph is treated as Draft.`, 'Re-run validate, review and `forge domain lock --overdrive`.'));
    } else if (proof.validator_sha256 !== validator) {
      effective = 'Draft';
      findings.push(f('DOMAIN_VALIDATOR_STALE', 'lock_proof.validator_sha256 does not match the recomputed validator hash.', 'Re-lock with `forge domain lock --overdrive`.'));
    }
  }
  const approval = graph.meta.approval;
  if (graph.meta.status === 'Locked' && approval && approval.content_sha256 !== content) {
    effective = 'Draft';
    findings.push(f('DOMAIN_APPROVAL_STALE', 'approval.content_sha256 does not match the current content.', 'Obtain a fresh governed approval and re-lock.'));
  }
  if (effective === 'Locked' || effective === 'Verified-Locked') {
    const reviews = checkDomainReviews(repoRoot, content);
    const issues = [...reviews.diagnostic.findings, ...conceptTestFindings(repoRoot, graph), ...statechartFindings(repoRoot, graph)];
    if ((effective === 'Locked' && (!approval || !humanApproval(repoRoot, content, approval.approved_by, approval.approval_ref))) ||
        (effective === 'Verified-Locked' && (!proof || proof.reviewer_verdicts_sha256 !== reviews.reviewerVerdictsSha256)) || issues.length) {
      effective = 'Draft';
      findings.push(f('DOMAIN_LOCK_STALE', 'Lock evidence is absent, stale, or unauthenticated.', 'Refresh the signed receipts and re-lock.'), ...issues);
    }
  }
  return { diagnostic: makeDiagnostic(cmd, 'diagnose', findings, repoRoot, { startedAt: started }), graph, contentSha256: content, validatorSha256: validator, effectiveStatus: effective };
};

// ============================================================ review + lock
interface ReviewVerdict {
  role: string;
  verdict: string;
  content_sha256: string;
  actor: string;
  run_id: string;
  signer: string;
  receipt_sha256: string;
}

const readVerdict = (repoRoot: string, role: string): ReviewVerdict | null => {
  const receipt = authenticatedReceipt(repoRoot, role, join(repoRoot, 'domain', 'reviews', role + '.json'));
  if (!receipt) return null;
  const p = receipt.payload;
  if (![p.verdict, p.content_sha256, p.actor, p.run_id].every(v => typeof v === 'string' && v.trim()) || p.read_only !== true) return null;
  return { role, verdict: p.verdict, content_sha256: p.content_sha256, actor: p.actor, run_id: p.run_id, signer: receipt.signer, receipt_sha256: receipt.digest };
};

const humanApproval = (repoRoot: string, content: string, actor: string, ref: string): boolean => {
  const receipt = authenticatedReceipt(repoRoot, 'human-approval', join(repoRoot, 'domain', 'reviews', 'human-approval.json'));
  const p = receipt?.payload;
  return p?.verified === true && p.approved_by === actor && p.approval_ref === ref && p.content_sha256 === content;
};

export interface ReviewStatus {
  diagnostic: Diagnostic;
  reviewerVerdictsSha256?: string;
}

/** Both isolated reviewers must PASS against the exact current content hash (structured verdicts only). */
export const checkDomainReviews = (repoRoot: string, contentSha256: string): ReviewStatus => {
  const findings: Finding[] = [];
  const verdicts: ReviewVerdict[] = [];
  for (const role of ['domain-reviewer-a', 'domain-reviewer-b']) {
    const v = readVerdict(repoRoot, role);
    if (!v) findings.push(f('DOMAIN_REVIEW_MISSING', `No structured verdict from ${role} (domain/reviews/${role}.json).`, `Launch the ${role} subagent and persist its JSON verdict.`));
    else if (v.content_sha256 !== contentSha256) findings.push(f('DOMAIN_REVIEW_STALE', `${role} reviewed content ${v.content_sha256.slice(0, 12)}, current is ${contentSha256.slice(0, 12)}.`, `Re-run ${role} on the current graph.`));
    else if (v.verdict !== 'PASS') findings.push(f('DOMAIN_REVIEW_FAILED', `${role} verdict is ${v.verdict}.`, 'Resolve the findings (UPSTREAM_CONCEPT_ISSUE goes through `forge domain update`).'));
    else verdicts.push(v);
  }
  if (verdicts.length === 2 && (verdicts[0].actor === verdicts[1].actor || verdicts[0].signer === verdicts[1].signer || verdicts[0].run_id === verdicts[1].run_id))
    findings.push(f('DOMAIN_REVIEW_NOT_INDEPENDENT', 'Reviews share an actor, signing key, or run.', 'Obtain independently signed reviews from two isolated contexts.'));
  const diagnostic = makeDiagnostic('forge domain review', 'eval', findings, repoRoot);
  return findings.length ? { diagnostic } : { diagnostic, reviewerVerdictsSha256: jcsSha256(verdicts) };
};

const conceptTestFindings = (repoRoot: string, graph: DomainGraph): Finding[] => {
  const pairKey = (a: string, b: string) => JSON.stringify([a, b].sort());
  const required = new Set((graph.concepts ?? []).flatMap(c => (c.distinguished_from ?? []).map(d => pairKey(c.id, d))));
  const findings: Finding[] = [];
  try {
    const text = readText(join(repoRoot, 'domain/concept-tests.yaml'));
    const raw = text === null ? [] : parseYaml(text);
    const tests = Array.isArray(raw) ? raw : (raw as { tests?: unknown })?.tests;
    if (!Array.isArray(tests)) throw new Error('concept tests must be an array');
    for (const t of tests) {
      const pair = t?.concepts ?? [t?.concept_id, t?.distinguished_from];
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(x => typeof x === 'string') || !required.delete(pairKey(pair[0], pair[1])))
        throw new Error('unknown, duplicate or malformed concept pair');
      if (!['distinguish', 'merge'].includes(t.decision))
        findings.push(f('DOMAIN_CONCEPT_TEST_UNRESOLVED', `Concepts ${pair.join(', ')} have unresolved decision "${t.decision}".`, 'Resolve the counterexample and record the decision.'));
    }
    if (required.size) throw new Error('missing concept tests for ' + [...required].join(', '));
  } catch (e) {
    findings.push(f('DOMAIN_CONCEPT_TEST_COVERAGE', message(e), 'Provide exactly one test with concepts: [left, right] per distinguished pair.'));
  }
  return findings;
};

const statechartFindings = (repoRoot: string, g: DomainGraph): Finding[] => {
  if (g.meta.tier !== 'full') return [];
  return (g.state_machines ?? [])
    .filter((sm) => sm.formal_verification === 'required')
    .filter((sm) => {
      const ev = readText(join(repoRoot, '.forge', 'evidence', 'statechart', `${sm.id}.json`));
      if (ev === null) return true;
      try {
        const receipt = JSON.parse(ev);
        if (receipt.name !== sm.id || receipt.exit_code !== 0 || receipt.verdict !== 'PASS' || !['tlc', 'lean', 'builtin'].includes(receipt.checker) ||
            receipt.content_sha256 !== computeDomainContentSha256(g) || receipt.gate_calibration_verified !== true ||
            !Array.isArray(receipt.violations) || receipt.violations.length || !Array.isArray(receipt.mutants) ||
            !receipt.inputs?.model || !receipt.inputs?.mutations || receipt.model_sha256 !== receipt.inputs.model.sha256 ||
            !Array.isArray(receipt.terminal_states) || JSON.stringify(receipt.terminal_states) !== JSON.stringify([...(sm.terminal_states ?? [])].sort()) ||
            ((sm.terminal_states?.length ?? 0) > 0 && (receipt.checker === 'lean' || typeof receipt.state_var !== 'string' || !receipt.state_var.trim())) ||
            (sm.state_var !== undefined && receipt.state_var !== sm.state_var)) return true;
        const root = realpathSync.native(repoRoot);
        for (const input of Object.values(receipt.inputs) as (ModelInput | null)[]) {
          if (input === null) continue;
          if (typeof input.path !== 'string' || isAbsolute(input.path)) return true;
          const file = realpathSync.native(resolve(root, input.path));
          if (!file.startsWith(root + sep) || sha256Hex(readFileSync(file)) !== input.sha256) return true;
        }
        const model = resolve(root, receipt.inputs.model.path);
        if (extname(model).toLowerCase() === '.tla' && existsSync(model.replace(/\.tla$/i, '.cfg')) !== Boolean(receipt.inputs.config)) return true;
        const definitions = loadMutants(resolve(root, receipt.inputs.mutations.path), readFileSync(model, 'utf8'));
        if (definitions.length !== receipt.mutants.length) return true;
        const results = receipt.mutants as MutantResult[];
        if (!results.every((r, i) => r.id === definitions[i].id && r.expected_violated_invariant === definitions[i].expected_violated_invariant &&
            (r.status === 'INVALID_MUTANT' || (r.status === 'KILLED' && r.exit_code !== 0 && r.violated.includes(r.expected_violated_invariant))))) return true;
        return mutationVerdict(results).exit !== 0;
      } catch {
        return true;
      }
    })
    .map((sm) =>
      f('DOMAIN_STATECHART_UNVERIFIED', `State machine "${sm.id}" lacks passing statechart + mutation evidence (.forge/evidence/statechart/${sm.id}.json).`, `Run \`forge domain model-check <spec> --mutations <file> --name ${sm.id}\`.`),
    );
};

const GOVERNED_REF = /^(https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+#pullrequestreview-\d+|signed-tag:[\w./-]+|github-environment:[\w./:-]+)$/;

export interface LockResult {
  diagnostic: Diagnostic;
  status?: 'Verified-Locked' | 'Locked';
  contentSha256?: string;
}

export const lockDomain = (repoRoot: string, harnessRoot: string, opts: { overdrive: boolean; approver?: string; approvalRef?: string }): LockResult => {
  const cmd = opts.overdrive ? 'forge domain lock --overdrive' : 'forge domain lock';
  const v = validateDomain(repoRoot, harnessRoot);
  const blocking = v.diagnostic.findings.filter((x) => x.blocking && !STALE_CODES.has(x.code));
  if (v.diagnostic.status === 'BLOCKED') return { diagnostic: { ...v.diagnostic, command: cmd } };
  if (!v.graph || !v.contentSha256 || !v.validatorSha256 || blocking.length)
    return { diagnostic: makeDiagnostic(cmd, 'diagnose', blocking.length ? blocking : v.diagnostic.findings, repoRoot) };
  const graph = v.graph;
  const content = v.contentSha256;
  const reviews = checkDomainReviews(repoRoot, content);
  const pre = [...conceptTestFindings(repoRoot, graph), ...statechartFindings(repoRoot, graph), ...reviews.diagnostic.findings];
  if (pre.length || !reviews.reviewerVerdictsSha256) return { diagnostic: makeDiagnostic(cmd, 'diagnose', pre, repoRoot) };

  const meta = graph.meta as Record<string, unknown>;
  if (opts.overdrive) {
    delete meta.approval;
    graph.meta.status = 'Verified-Locked';
    graph.meta.lock_proof = { mode: 'overdrive', validator_sha256: v.validatorSha256, reviewer_verdicts_sha256: reviews.reviewerVerdictsSha256, content_sha256: content, locked_at: nowIso() };
  } else {
    if (!opts.approver || !opts.approvalRef || !GOVERNED_REF.test(opts.approvalRef) || !humanApproval(repoRoot, content, opts.approver, opts.approvalRef))
      return {
        diagnostic: makeDiagnostic(cmd, 'diagnose', [f('GOVERNED_APPROVAL_REQUIRED', 'A governed lock needs --approver and a PR review / signed-tag / GitHub environment approval reference.', 'Obtain human approval, then pass --approver <login> --approval-ref <ref>. Agents cannot self-approve.')], repoRoot, { status: 'BLOCKED' }),
      };
    delete meta.lock_proof;
    graph.meta.status = 'Locked';
    graph.meta.approval = { approved_by: opts.approver, approved_at: nowIso(), approval_ref: opts.approvalRef, content_sha256: content };
  }
  const serialized = toYaml(graph);
  const roundTrip = parseYaml(serialized) as DomainGraph;
  const errors = schemaErrors('domain-graph.schema.json', roundTrip, harnessRoot);
  if (errors.length || jcsSha256(roundTrip) !== jcsSha256(graph) || computeDomainContentSha256(roundTrip) !== content)
    return {
      diagnostic: makeDiagnostic(cmd, 'diagnose', [f('DOMAIN_LOCK_INTEGRITY', 'Post-lock re-validation did not reproduce the locked content hash.', 'Inspect domain/domain.yaml; the lock is not trusted.'), ...errors.map(e => f('DOMAIN_SCHEMA_VIOLATION', e, 'Correct lock metadata.'))], repoRoot),
    };
  writeAtomic(join(repoRoot, DOMAIN_REL), serialized);
  return { diagnostic: makeDiagnostic(cmd, 'diagnose', [], repoRoot), status: graph.meta.status === 'Locked' ? 'Locked' : 'Verified-Locked', contentSha256: content };
};

// ============================================================ statechart: shared types
export type StatechartVerdict = 'PASS' | 'UNPROVEN' | 'BROKEN_UNSOUND' | 'GATE_INSENSITIVE' | 'INVALID_INPUT' | 'TOOL_ABSENT' | 'RESOURCE_EXHAUSTED';
export type MutantStatus = 'KILLED' | 'INVALID_MUTANT' | 'SURVIVED';

export interface MutantResult {
  id: string;
  kind: string;
  status: MutantStatus;
  expected_violated_invariant: string;
  violated: string[];
  command: string;
  exit_code: number;
  detail: string;
}

export interface StatechartResult {
  exitCode: 0 | 1 | 2;
  verdict: StatechartVerdict;
  kind: 'tla' | 'lean';
  checker: 'builtin' | 'tlc' | 'lean' | 'static';
  mermaid: string;
  markdown: string;
  violations: string[];
  findings: Finding[];
  mutants: MutantResult[];
  gateCalibrationVerified: boolean;
  /** Terminal states the AG EF Terminal check used (sorted); bound into the evidence receipt. */
  terminal_states: string[];
  /** Variable whose value names the state (explicit, the only variable, or `state`), or null when none resolves. */
  state_var: string | null;
}

interface ViewMap {
  states: Record<string, string>;
  actions: Record<string, string>;
}

const scf = (code: string, message: string, remediation: string): Finding => finding(code, message, remediation, { engine: 'forge-statechart', doc_ref: DOC });

class SpecError extends Error {}
export class ResourceExhaustedError extends SpecError {}

// ============================================================ TLA+ subset: lexer + layout-aware parser
interface Tok {
  t: string;
  line: number;
  col: number;
}

const stripTlaComments = (src: string): string =>
  src.replace(/\(\*[\s\S]*?\*\)/g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\\\*.*$/gm, '');

const TOKEN_RE = /\s+|"(?:[^"\\]|\\.)*"|<<|>>|\\\/|\/\\|\\in\b|\\notin\b|\\lnot\b|\\land\b|\\lor\b|<=>|=>|\/=|<=|>=|\.\.|==|[A-Za-z_][A-Za-z0-9_]*'?|\d+|[=#<>+\-*(){},~:[\]]/y;

const lex = (src: string, lineOffset: number): Tok[] => {
  const toks: Tok[] = [];
  src.split('\n').forEach((line, li) => {
    TOKEN_RE.lastIndex = 0;
    while (TOKEN_RE.lastIndex < line.length) {
      const start = TOKEN_RE.lastIndex;
      const m = TOKEN_RE.exec(line);
      if (!m) throw new SpecError(`unsupported TLA+ syntax at line ${li + lineOffset + 1}: ${line.slice(start, start + 24)}`);
      if (/^\s+$/.test(m[0])) continue;
      const t = m[0] === '\\land' ? '/\\' : m[0] === '\\lor' ? '\\/' : m[0] === '\\lnot' ? '~' : m[0];
      toks.push({ t, line: li + lineOffset, col: start });
    }
  });
  return toks;
};

type Expr =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'var'; name: string; primed: boolean }
  | { k: 'set'; items: Expr[] }
  | { k: 'tuple'; items: Expr[] }
  | { k: 'range'; lo: Expr; hi: Expr }
  | { k: 'not'; e: Expr }
  | { k: 'unchanged'; e: Expr }
  | { k: 'bin'; op: string; l: Expr; r: Expr }
  | { k: 'junction'; op: '/\\' | '\\/'; items: Expr[] };

const PREC: Readonly<Record<string, number>> = {
  '=>': 1, '<=>': 1, '\\/': 2, '/\\': 3, '=': 5, '#': 5, '/=': 5, '<': 5, '<=': 5, '>': 5, '>=': 5, '\\in': 5, '\\notin': 5, '..': 6, '+': 7, '-': 7, '*': 8,
};

/** Pratt parser with TLA+ bulleted junction lists: a token belongs to a bullet item only if its column is right of the bullet. */
class TlaParser {
  private i = 0;
  private fence = -1;
  private readonly toks: Tok[];
  constructor(toks: Tok[]) {
    this.toks = toks;
  }
  private peek(): Tok | undefined {
    const tok = this.toks[this.i];
    return tok && tok.col > this.fence ? tok : undefined;
  }
  private next(): Tok {
    const tok = this.peek();
    if (!tok) throw new SpecError('unexpected end of expression');
    this.i++;
    return tok;
  }
  private expect(t: string): void {
    const tok = this.next();
    if (tok.t !== t) throw new SpecError(`expected "${t}" but found "${tok.t}" at line ${tok.line + 1}`);
  }
  parseAll(): Expr {
    const e = this.expr(0);
    const rest = this.toks[this.i];
    if (rest) throw new SpecError(`unexpected token "${rest.t}" at line ${rest.line + 1}`);
    return e;
  }
  private expr(minPrec: number): Expr {
    let left = this.unary();
    for (;;) {
      const tok = this.peek();
      const prec = tok ? PREC[tok.t] : undefined;
      if (!tok || prec === undefined || prec < minPrec) return left;
      this.i++;
      const right = this.expr(tok.t === '=>' ? prec : prec + 1);
      if (tok.t === '..') left = { k: 'range', lo: left, hi: right };
      else if (tok.t === '/\\' || tok.t === '\\/') left = { k: 'junction', op: tok.t, items: [left, right] };
      else left = { k: 'bin', op: tok.t, l: left, r: right };
    }
  }
  private junctionList(op: '/\\' | '\\/', col: number): Expr {
    const items: Expr[] = [];
    const saved = this.fence;
    for (let tok = this.toks[this.i]; tok && tok.t === op && tok.col === col && tok.col > saved; tok = this.toks[this.i]) {
      this.i++;
      this.fence = col;
      items.push(this.expr(0));
      this.fence = saved;
    }
    return items.length === 1 ? (items[0] as Expr) : { k: 'junction', op, items };
  }
  private grouped<T>(fn: () => T): T {
    const saved = this.fence;
    this.fence = -1;
    try {
      return fn();
    } finally {
      this.fence = saved;
    }
  }
  private unary(): Expr {
    const tok = this.next();
    switch (tok.t) {
      case '/\\':
      case '\\/':
        this.i--;
        return this.junctionList(tok.t, tok.col);
      case '~':
        return { k: 'not', e: this.expr(4) };
      case '-':
        return { k: 'bin', op: '-', l: { k: 'num', v: 0 }, r: this.expr(9) };
      case '(':
        return this.grouped(() => {
          const e = this.expr(0);
          this.expect(')');
          return e;
        });
      case '{':
      case '<<': {
        const close = tok.t === '{' ? '}' : '>>';
        const items = this.grouped(() => {
          const acc: Expr[] = [];
          if (this.peek()?.t !== close)
            for (;;) {
              acc.push(this.expr(0));
              if (this.peek()?.t !== ',') break;
              this.i++;
            }
          this.expect(close);
          return acc;
        });
        return tok.t === '{' ? { k: 'set', items } : { k: 'tuple', items };
      }
      case 'TRUE':
        return { k: 'bool', v: true };
      case 'FALSE':
        return { k: 'bool', v: false };
      case 'BOOLEAN':
        return { k: 'set', items: [{ k: 'bool', v: false }, { k: 'bool', v: true }] };
      case 'UNCHANGED':
        return { k: 'unchanged', e: this.unary() };
      default:
        if (/^\d+$/.test(tok.t)) return { k: 'num', v: exactInteger(Number(tok.t)) };
        if (tok.t.startsWith('"')) return { k: 'str', v: JSON.parse(tok.t) as string };
        if (/^[A-Za-z_]/.test(tok.t)) return { k: 'var', name: tok.t.replace(/'$/, ''), primed: tok.t.endsWith("'") };
        throw new SpecError(`unsupported token "${tok.t}" at line ${tok.line + 1}`);
    }
  }
}

// ============================================================ TLA+ module + explicit-state checker
const MAX_STATES = 50_000;
type Val = number | string | boolean | Val[] | { set: Val[] };
const isSet = (v: Val): v is { set: Val[] } => typeof v === 'object' && !Array.isArray(v);
const finiteSet = (values: Val[]): { set: Val[] } => {
  const unique = new Map(values.map(v => [JSON.stringify(v), v]));
  return { set: [...unique.keys()].sort().map(k => unique.get(k)!) };
};
const exactInteger = (n: number): number => {
  if (!Number.isSafeInteger(n)) throw new SpecError('integer exceeds exact builtin precision; use TLC');
  return n;
};
const checkProduct = (left: number, right: number) => {
  if (left * right > MAX_STATES) throw new ResourceExhaustedError(`state expansion exceeds ${MAX_STATES}; use TLC`);
};
type State = ReadonlyMap<string, Val>;

interface TlaModule {
  name: string;
  vars: string[];
  /** Definitions outside the supported subset (temporal formulas, quantifiers) keep their parse error and fail only when used. */
  defs: Map<string, Expr | SpecError>;
  invariants: string[];
  checkDeadlock: boolean;
}

const tlaVariables = (src: string): string[] => {
  const vars: string[] = [];
  let declaring = false;
  for (const line of stripTlaComments(src).split('\n')) {
    const start = /^\s*VARIABLES?\b(.*)$/.exec(line);
    if (start) declaring = true;
    else if (/^\s*(?:(?:CONSTANTS?|ASSUME|THEOREM|INSTANCE|EXTENDS|LOCAL)\b|----|====|[A-Za-z_]\w*\s*(?:\([^)]*\)\s*)?==)/.test(line)) declaring = false;
    if (declaring) vars.push(...(start?.[1] ?? line).split(/[,\s]+/).filter(name => /^[A-Za-z_]\w*$/.test(name)));
  }
  return vars;
};

/**
 * The variable whose value names the machine state: explicit `--state-var` / `state_var`, else the only
 * variable, else one named `state`. A multi-variable model with terminal states and none of those fails closed.
 */
const resolveStateVar = (vars: readonly string[], explicit: string | undefined, terminalNeeded: boolean): string | undefined => {
  if (explicit !== undefined) {
    if (!vars.includes(explicit)) throw new SpecError(`state variable "${explicit}" is not declared in VARIABLES`);
    return explicit;
  }
  if (vars.length === 1) return vars[0];
  if (vars.includes('state')) return 'state';
  if (terminalNeeded) throw new SpecError('Multi-variable model with terminal_states requires --state-var or state_var in domain.yaml');
  return undefined;
};

const parseTla = (src: string, cfg: string | null): TlaModule => {
  const lines = stripTlaComments(src).split('\n');
  const name = /-{4,}\s*MODULE\s+(\w+)/.exec(lines.join('\n'))?.[1] ?? 'Spec';
  const vars = tlaVariables(src);
  const headers: Array<{ name: string; line: number; col: number }> = [];
  lines.forEach((line, i) => {
    const dm = /^([A-Za-z_]\w*)\s*==/.exec(line);
    if (dm) headers.push({ name: dm[1] ?? '', line: i, col: line.indexOf('==') + 2 });
  });
  const isBoundary = (l: string): boolean => /^\s*(={4,}|-{4,}|EXTENDS|CONSTANTS?|VARIABLES?|ASSUME|THEOREM|INSTANCE)\b/.test(l);
  const defs = new Map<string, Expr | SpecError>();
  headers.forEach((h, idx) => {
    const end = headers[idx + 1]?.line ?? lines.length;
    const body: string[] = [];
    for (let i = h.line; i < end; i++) {
      const l = lines[i] ?? '';
      if (i > h.line && (isBoundary(l) || /^\s*={4,}\s*$/.test(l))) break;
      body.push(i === h.line ? ' '.repeat(h.col) + l.slice(h.col) : l);
    }
    try {
      const toks = lex(body.join('\n'), h.line);
      if (toks.length === 0) throw new SpecError(`definition ${h.name} has an empty body`);
      defs.set(h.name, new TlaParser(toks).parseAll());
    } catch (e) {
      defs.set(h.name, e instanceof SpecError ? new SpecError(`${h.name}: ${e.message}`) : new SpecError(`${h.name}: ${String(e)}`));
    }
  });
  if (vars.length === 0) throw new SpecError('no VARIABLES declared');
  if (!defs.has('Init') || !defs.has('Next')) throw new SpecError('Init and Next definitions are required');
  const cfgInv = cfg ? [...cfg.matchAll(/^\s*INVARIANTS?\s+([\w ]+)$/gm)].flatMap((m) => (m[1] ?? '').trim().split(/\s+/)) : [];
  const invariants = cfgInv.length ? cfgInv : [...defs.keys()].filter((k) => /(Inv|Invariant|Safety|Safe|TypeOK)$/.test(k));
  if (!invariants.length) throw new SpecError('at least one invariant is required');
  for (const inv of invariants) if (!defs.has(inv)) throw new SpecError(`invariant ${inv} is not defined`);
  return { name, vars, defs, invariants, checkDeadlock: !(cfg && /CHECK_DEADLOCK\s+FALSE/.test(cfg)) };
};

const defOf = (m: TlaModule, n: string): Expr => {
  const d = m.defs.get(n);
  if (!d) throw new SpecError(`unknown definition ${n}`);
  if (d instanceof SpecError) throw d;
  return d;
};

const sameVal = (a: Val, b: Val): boolean => JSON.stringify(a) === JSON.stringify(b);

const truthy = (v: Val): boolean => {
  if (typeof v !== 'boolean') throw new SpecError(`expected a boolean, got ${JSON.stringify(v)}`);
  return v;
};

const evalExpr = (m: TlaModule, e: Expr, cur: State, nxt: State | null, depth = 0): Val => {
  if (depth > 64) throw new SpecError('expression nesting too deep (recursive definition?)');
  const ev = (x: Expr): Val => evalExpr(m, x, cur, nxt, depth + 1);
  switch (e.k) {
    case 'num':
    case 'str':
    case 'bool':
      return e.v;
    case 'var': {
      if (m.vars.includes(e.name)) {
        const src = e.primed ? nxt : cur;
        const v = src?.get(e.name);
        if (v === undefined) throw new SpecError(`variable ${e.name}${e.primed ? "'" : ''} is unassigned here`);
        return v;
      }
      return evalExpr(m, defOf(m, e.name), cur, nxt, depth + 1);
    }
    case 'set':
      return finiteSet(e.items.map(ev));
    case 'tuple':
      return e.items.map(ev);
    case 'range': {
      const lo = ev(e.lo);
      const hi = ev(e.hi);
      if (typeof lo !== 'number' || typeof hi !== 'number') throw new SpecError('range bounds must be numbers');
      checkProduct(1, hi - lo + 1);
      return finiteSet(Array.from({ length: Math.max(0, hi - lo + 1) }, (_, i) => lo + i));
    }
    case 'not':
      return !truthy(ev(e.e));
    case 'unchanged':
      throw new SpecError('UNCHANGED is only allowed as an action conjunct');
    case 'junction':
      return e.op === '/\\' ? e.items.every((x) => truthy(ev(x))) : e.items.some((x) => truthy(ev(x)));
    case 'bin': {
      const l = ev(e.l);
      if (e.op === '=>') return !truthy(l) || truthy(ev(e.r));
      const r = ev(e.r);
      if (e.op === '<=>') return truthy(l) === truthy(r);
      if (e.op === '=') return sameVal(l, r);
      if (e.op === '#' || e.op === '/=') return !sameVal(l, r);
      if (e.op === '\\in' || e.op === '\\notin') {
        if (!isSet(r)) throw new SpecError('right side of \\in must be a set');
        const has = r.set.some((x) => sameVal(x, l));
        return e.op === '\\in' ? has : !has;
      }
      if (typeof l !== 'number' || typeof r !== 'number') throw new SpecError(`operator ${e.op} needs numbers`);
      switch (e.op) {
        case '+':
          return exactInteger(l + r);
        case '-':
          return exactInteger(l - r);
        case '*':
          return exactInteger(l * r);
        case '<':
          return l < r;
        case '<=':
          return l <= r;
        case '>':
          return l > r;
        case '>=':
          return l >= r;
        default:
          throw new SpecError(`unsupported operator ${e.op}`);
      }
    }
  }
};

const inlineDefs = (m: TlaModule, e: Expr, seen: ReadonlySet<string> = new Set()): Expr => {
  if (e.k === 'var' && !e.primed && !m.vars.includes(e.name) && m.defs.has(e.name) && !seen.has(e.name))
    return inlineDefs(m, defOf(m, e.name), new Set([...seen, e.name]));
  return e.k === 'junction' ? { ...e, items: e.items.map((x) => inlineDefs(m, x, seen)) } : e;
};

/** Disjunctive normal form at action level: a list of conjunct lists. */
const dnf = (m: TlaModule, x: Expr, seen = new Set<string>()): Expr[][] => {
  if (x.k === 'var' && !x.primed && !m.vars.includes(x.name) && m.defs.has(x.name)) {
    if (seen.has(x.name)) throw new SpecError('recursive action definition');
    return dnf(m, defOf(m, x.name), new Set([...seen, x.name]));
  }
  if (x.k !== 'junction') return [[x]];
  const or = x.op === '\\/';
  let result: Expr[][] = or ? [] : [[]];
  for (const item of x.items) {
    const other = dnf(m, item, seen);
    if (or) {
      checkProduct(1, result.length + other.length);
      result = result.concat(other);
    } else {
      checkProduct(result.length, other.length);
      result = result.flatMap(prefix => other.map(alt => [...prefix, ...alt]));
    }
  }
  return result;
};

const unchangedVars = (m: TlaModule, e: Expr): string[] => {
  const x = inlineDefs(m, e);
  if (x.k === 'var' && m.vars.includes(x.name)) return [x.name];
  if (x.k === 'var' && m.defs.has(x.name)) return unchangedVars(m, defOf(m, x.name));
  if (x.k === 'tuple') return x.items.flatMap((i) => unchangedVars(m, i));
  throw new SpecError('UNCHANGED expects a variable or a tuple of variables');
};

const hasPrime = (e: Expr): boolean => {
  switch (e.k) {
    case 'var':
      return e.primed;
    case 'bin':
      return hasPrime(e.l) || hasPrime(e.r);
    case 'not':
    case 'unchanged':
      return hasPrime(e.e);
    case 'range':
      return hasPrime(e.lo) || hasPrime(e.hi);
    case 'junction':
    case 'set':
    case 'tuple':
      return e.items.some(hasPrime);
    default:
      return false;
  }
};

const enumerateConjunction = (m: TlaModule, predicates: Expr[], current: State | null): State[] => {
  const domains = new Map<string, Val[]>();
  const filters: Expr[] = [];
  const intersect = (name: string, values: Val[]) => {
    const previous = domains.get(name);
    if (previous === undefined) domains.set(name, values);
    else {
      const keys = new Set(values.map(v => JSON.stringify(v)));
      domains.set(name, previous.filter(v => keys.has(JSON.stringify(v))));
    }
  };
  for (const c of predicates) {
    if (current && c.k === 'unchanged') {
      for (const name of unchangedVars(m, c.e)) intersect(name, [current.get(name)!]);
    } else if (c.k === 'bin' && (c.op === '=' || c.op === '\\in') && c.l.k === 'var' &&
               c.l.primed === Boolean(current) && m.vars.includes(c.l.name) && !hasPrime(c.r)) {
      try {
        const rhs = evalExpr(m, c.r, current ?? new Map(), null);
        if (c.op === '=') intersect(c.l.name, [rhs]);
        else if (isSet(rhs)) intersect(c.l.name, rhs.set);
        else throw new SpecError('membership requires a set');
      } catch (e) {
        if (!current && e instanceof SpecError && e.message.includes('is unassigned here')) filters.push(c);
        else throw e;
      }
    } else filters.push(c);
  }
  if (current && filters.some(c => !hasPrime(c) && !truthy(evalExpr(m, c, current, null)))) return [];
  let states = [new Map<string, Val>()];
  for (const name of m.vars) {
    const values = domains.get(name);
    if (!values) throw new SpecError(`no finite domain for ${name}; use TLC`);
    checkProduct(states.length, values.length);
    states = states.flatMap(s => values.map(v => new Map(s).set(name, v)));
  }
  return states.filter(s => filters.every(c => truthy(evalExpr(m, c, current ?? s, current ? s : null))));
};

const initialStates = (m: TlaModule): State[] => {
  const states: State[] = [];
  for (const conjuncts of dnf(m, defOf(m, 'Init'))) {
    const branch = enumerateConjunction(m, conjuncts, null);
    checkProduct(1, branch.length + states.length);
    states.push(...branch);
  }
  if (!states.length) throw new SpecError('Init has no satisfying states');
  return states;
};

const nextActions = (m: TlaModule): Array<{ name: string; conjuncts: Expr[] }> => {
  const names: string[] = [];
  let opaque = false;
  const collect = (e: Expr): void => {
    if (e.k === 'junction' && e.op === '\\/') e.items.forEach(collect);
    else if (e.k === 'var' && !e.primed && m.defs.has(e.name)) names.push(e.name);
    else opaque = true;
  };
  collect(defOf(m, 'Next'));
  if (opaque) return dnf(m, defOf(m, 'Next')).map((c, i) => ({ name: `Next#${i + 1}`, conjuncts: c }));
  return names.flatMap((n) => dnf(m, defOf(m, n)).map((c) => ({ name: n, conjuncts: c })));
};

interface CheckOutcome {
  initial: State[];
  violated: string[];
  deadlocks: State[];
  reachable: State[];
  edges: Array<{ from: State; to: State; action: string }>;
  badStates: Map<string, string[]>;
}

const stateKey = (s: State): string => JSON.stringify([...s.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));

const modelCheck = (m: TlaModule, limit = MAX_STATES): CheckOutcome => {
  const actions = nextActions(m);
  const seen = new Map<string, State>();
  const queue: State[] = [];
  const edges: CheckOutcome['edges'] = [];
  const violated = new Set<string>();
  const badStates = new Map<string, string[]>();
  const deadlocks: State[] = [];
  const visit = (s: State): void => {
    const k = stateKey(s);
    if (seen.has(k)) return;
    if (seen.size >= limit) throw new ResourceExhaustedError(`state space exceeds ${limit} states; set FORGE_TLA2TOOLS_JAR to use TLC`);
    seen.set(k, s);
    queue.push(s);
    const broken = m.invariants.filter((inv) => !truthy(evalExpr(m, defOf(m, inv), s, null)));
    if (broken.length) {
      broken.forEach((b) => violated.add(b));
      badStates.set(k, broken);
    }
  };
  const initial = initialStates(m);
  initial.forEach(visit);
  for (let s = queue.shift(); s; s = queue.shift()) {
    let enabled = 0;
    for (const a of actions)
      for (const n of enumerateConjunction(m, a.conjuncts, s)) {
        enabled++;
        if (edges.length >= MAX_STATES * 10) throw new ResourceExhaustedError('edge limit exceeded; use TLC');
        visit(n);
        edges.push({ from: s, to: seen.get(stateKey(n))!, action: a.name });
      }
    if (enabled === 0 && m.checkDeadlock) {
      deadlocks.push(s);
      violated.add('Deadlock');
    }
  }
  return { initial, violated: [...violated].sort(), deadlocks, reachable: [...seen.values()], edges, badStates };
};

/** Operator-vocabulary projection: the variable whose reachable values are mostly state names. */
const projectionVar = (m: TlaModule, reachable: State[]): string => {
  const scored = m.vars.map((v) => ({ v, n: new Set(reachable.map((s) => s.get(v)).filter((x) => typeof x === 'string')).size }));
  scored.sort((a, b) => b.n - a.n);
  const best = scored[0];
  return best && best.n > 0 ? best.v : (m.vars[0] ?? '');
};

const declaredStates = (m: TlaModule, v: string): string[] => {
  const out: string[] = [];
  const scan = (e: Expr): void => {
    if (e.k === 'bin') {
      if (e.op === '\\in' && e.l.k === 'var' && e.l.name === v && e.r.k === 'set') for (const it of e.r.items) if (it.k === 'str') out.push(it.v);
      scan(e.l);
      scan(e.r);
    } else if (e.k === 'junction') e.items.forEach(scan);
    else if (e.k === 'not') scan(e.e);
  };
  for (const d of m.defs.values()) if (!(d instanceof SpecError)) scan(d);
  return [...new Set(out)];
};

interface TlcGraph {
  states: Map<string, string>;
  initial: string[];
  edges: { from: string; to: string; action: string }[];
}

const dotGraph = (dot: string): TlcGraph => {
  const graph: TlcGraph = { states: new Map(), initial: [], edges: [] };
  const unescape = (s: string) => s.replace(/\\(["\\n])/g, (_, c: string) => c === 'n' ? ' ' : c).trim();
  for (const line of dot.split('\n')) {
    const node = /^\s*(-?\d+)\s+\[label="((?:\\.|[^"\\])*)"(.*)\]/.exec(line);
    if (node) {
      graph.states.set(node[1], unescape(node[2]));
      if (/style\s*=\s*filled/.test(node[3])) graph.initial.push(node[1]);
    } else {
      const edge = /^\s*(-?\d+)\s*->\s*(-?\d+)(.*);/.exec(line);
      if (edge) graph.edges.push({ from: edge[1], to: edge[2], action: unescape(/label\s*=\s*"((?:\\.|[^"\\])*)"/.exec(edge[3])?.[1] ?? 'Next') });
    }
  }
  if (graph.edges.some(e => !graph.states.has(e.from) || !graph.states.has(e.to))) throw new SpecError('TLC graph refers to an unknown state');
  return graph;
};

const runTlc = async (specPath: string, cfgPath: string | null, source: string): Promise<{ violated: string[]; graph: TlcGraph; exitCode: number } | null> => {
  const jar = process.env.FORGE_TLA2TOOLS_JAR;
  const cmd = jar ? ['java', '-cp', resolve(jar), 'tlc2.TLC'] : which('tlc') ? ['tlc'] : null;
  if (!cmd) return null;
  const tmp = mkdtempSync(join(tmpdir(), 'forge-tlc-'));
  try {
    let config = cfgPath && readFileSync(cfgPath, 'utf8');
    if (!config) {
      const inferred = [...stripTlaComments(source).matchAll(/^(\w+)\s*==/gm)].map(m => m[1]).filter(k => /(Inv|Invariant|Safety|Safe|TypeOK)$/.test(k));
      if (!inferred.length) throw new SpecError('TLC requires at least one configured invariant');
      config = 'INIT Init\nNEXT Next\nINVARIANT ' + inferred.join(' ') + '\n';
    }
    if (!/^\s*INVARIANTS?\s+\w+/m.test(config)) throw new SpecError('TLC requires at least one configured invariant');
    const cfg = join(tmp, 'model.cfg');
    writeFileSync(cfg, config);
    const dot = join(tmp, 'states.dot');
    const r = await runSandboxedCommand([...cmd, '-workers', '1', '-noGenerateSpecTE', '-metadir', join(tmp, 'meta'), '-dump', 'dot,actionlabels', dot, '-config', cfg, resolve(specPath)], {
      cwd: dirname(resolve(specPath)), allowedWriteDir: tmp, allowedReadFiles: jar ? [resolve(jar)] : [], timeoutMs: 600_000,
    });
    const output = r.stdout + r.stderr;
    const violated = [...output.matchAll(/^Error: Invariant (\w+) is violated\b/gm)].map(m => m[1]);
    if (/^Error: Deadlock reached\b/m.test(output)) violated.push('Deadlock');
    const passed = r.exitCode === 0 && /Model checking completed\. No error has been found\./.test(output);
    if (r.truncated || r.timedOut || /OutOfMemoryError|Java heap space|GC overhead limit exceeded/.test(output) ||
        (!passed && !violated.length && /exceeded|OutOfMemory|memory/i.test(output)))
      throw new ResourceExhaustedError(`TLC exhausted its resources before completing exploration (exit ${r.exitCode}): ${output.slice(-300)}`);
    if (!/^Finished in /m.test(output) || (violated.length ? r.exitCode === 0 : !passed))
      throw new SpecError(`TLC did not complete with a verified result (exit ${r.exitCode}): ${output.slice(-300)}`);
    const graph = dotGraph(readFileSync(dot, 'utf8'));
    if (passed && !graph.initial.length) throw new SpecError('TLC reached no initial states');
    return { violated: [...new Set(violated)], graph, exitCode: r.exitCode };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

const tlcLabel = (full: string): string => /^(?:\/\\\s*)?\w+\s*=\s*"([^"]+)"$/.exec(full)?.[1] ?? full;

const TERMINAL_REACHABILITY = 'TerminalReachability';

const moduleTerminalStates = (m: TlaModule): string[] | undefined => {
  if (!m.defs.has('TERMINAL_STATES')) return undefined;
  const d = defOf(m, 'TERMINAL_STATES');
  const names = d.k === 'set' ? d.items.flatMap((i) => (i.k === 'str' ? [i.v] : [])) : [];
  if (d.k !== 'set' || !names.length || names.length !== d.items.length) throw new SpecError('TERMINAL_STATES must be a non-empty set of strings');
  return names;
};

const terminalWitnesses = <N>(traps: TerminalTrap<N>[], label: (node: N) => string): string[] => {
  const shown = new Set<string>();
  return traps.flatMap((trap) => {
    const name = label(trap.state);
    if (shown.has(name)) return [];
    shown.add(name);
    return [`終端に到達不能 (${TERMINAL_REACHABILITY}): ${name} — 経路 ${trap.witness.map(label).join(' → ')}`];
  });
};

/** Value of `stateVar` in a TLC DOT node label (`/\ x = 1 /\ state = "A"`), rendered like the builtin `valText`. */
const tlcStateValue = (label: string, stateVar: string): string => {
  const m = new RegExp(`(?:^|[^A-Za-z0-9_])${stateVar}\\s*=\\s*(?:"((?:\\\\.|[^"\\\\])*)"|(-?\\d+|TRUE|FALSE))`).exec(label);
  if (!m) return tlcLabel(label);
  if (m[1] !== undefined) return m[1];
  return m[2] === 'TRUE' ? 'true' : m[2] === 'FALSE' ? 'false' : m[2];
};

/** State-variable value of every node in a TLC `-dump dot` graph, keyed by TLC node id. */
export const tlcDotStateValues = (dot: string, stateVar: string): Map<string, string> =>
  new Map([...dotGraph(dot).states].map(([id, label]) => [id, tlcStateValue(label, stateVar)]));

const tlcTerminalCheck = (graph: TlcGraph, terminal: readonly string[] | undefined, stateVar: string | undefined) =>
  terminal?.length && stateVar !== undefined ? terminalTraps(graph.initial, graph.edges, (id) => terminal.includes(tlcStateValue(graph.states.get(id) ?? '', stateVar))) : [];

/** AG EF Terminal over the explicit state graph, keyed by canonical `stateKey` strings (never by Map identity). */
const builtinTerminalCheck = (m: TlaModule, out: CheckOutcome, terminal: readonly string[] | undefined, stateVar: string | undefined): { out: CheckOutcome; traps: TerminalTrap<State>[] } => {
  if (!terminal?.length) return { out, traps: [] };
  const v = resolveStateVar(m.vars, stateVar, true)!;
  const byKey = new Map(out.reachable.map((s) => [stateKey(s), s]));
  const at = (k: string): State => byKey.get(k)!;
  const traps = terminalTraps(out.initial.map(stateKey), out.edges.map((e) => ({ from: stateKey(e.from), to: stateKey(e.to) })), (k) => terminal.includes(valText(at(k).get(v))))
    .map(({ state, witness }) => ({ state: at(state), witness: witness.map(at) }));
  if (!traps.length) return { out, traps };
  const badStates = new Map(out.badStates);
  for (const { state } of traps) badStates.set(stateKey(state), [...(badStates.get(stateKey(state)) ?? []), TERMINAL_REACHABILITY]);
  return { out: { ...out, violated: [...new Set([...out.violated, TERMINAL_REACHABILITY])].sort(), badStates }, traps };
};

const tlcMermaid = (graph: TlcGraph, view: ViewMap, violations: string[]) => {
  const labels = new Map([...graph.states].map(([id, full]) => [id, tlcLabel(full)]));
  const err = checkView(view, [...labels.values()], [...new Set(graph.edges.map(e => e.action))]);
  if (err) throw new SpecError(err);
  const ids = new Map([...labels.keys()].map((id, i) => [id, 's' + i]));
  const plain = [...labels.values()].map(s => view.states[s] ?? s);
  const lines = ['stateDiagram-v2', ...[...labels].map(([id, label]) => `  state "${mlabel(view.states[label] ?? label)}" as ${ids.get(id)}`)];
  for (const id of graph.initial) lines.push(`  [*] --> ${ids.get(id)}`);
  for (const e of graph.edges) lines.push(`  ${ids.get(e.from)} --> ${ids.get(e.to)}: ${mlabel(view.actions[e.action] ?? e.action)}`);
  if (violations.length) {
    const broken = 'BROKEN_UNSOUND: ' + violations.join(', ');
    plain.push(broken);
    lines.push(`  state "${mlabel(broken)}" as violation`, '  classDef broken fill:#fdeeee,stroke:#ec0000', '  class violation broken');
  }
  return { mermaid: lines.join('\n') + '\n', plain };
};

// ============================================================ view mapping + mermaid
const loadView = (viewPath: string | undefined): ViewMap => {
  if (!viewPath) return { states: {}, actions: {} };
  const raw = JSON.parse(readFileSync(viewPath, 'utf8')) as Partial<ViewMap>;
  return { states: raw.states ?? {}, actions: raw.actions ?? {} };
};

/** 1:1 renames only: hiding (empty label) or merging two names into one label is rejected. */
const checkView = (view: ViewMap, states: readonly string[], actions: readonly string[]): string | null => {
  const groups = [['state', view.states, states], ['action', view.actions, actions]] as const;
  for (const [kind, map, known] of groups) {
    const labels = new Map<string, string>();
    for (const [k, label] of Object.entries(map)) {
      if (!known.includes(k)) return `--view maps unknown ${kind} "${k}"`;
      if (typeof label !== 'string' || label.trim() === '') return `--view hides ${kind} "${k}" (empty label)`;
      const prior = labels.get(label);
      if (prior !== undefined) return `--view merges ${kind}s "${prior}" and "${k}" into one label "${label}"`;
      labels.set(label, k);
    }
    for (const k of known) if (!(k in map) && labels.has(k)) return `--view label collides with unmapped ${kind} "${k}"`;
  }
  return null;
};

const mlabel = (s: string): string => s.replace(/["\n\r]/g, "'").replace(/[<>]/g, ' ');
const valText = (v: Val | undefined): string => (typeof v === 'string' ? v : JSON.stringify(v));

const tlaMermaid = (m: TlaModule, out: CheckOutcome, view: ViewMap): { mermaid: string; plain: string[] } => {
  const v = projectionVar(m, out.reachable);
  const reached = new Set(out.reachable.map((s) => valText(s.get(v))));
  const all = [...new Set([...declaredStates(m, v), ...reached])];
  const ids = new Map(all.map((val, i) => [val, `s${i}`]));
  const label = (val: string): string => view.states[val] ?? val;
  const lines = [
    'stateDiagram-v2',
    '  classDef broken fill:#fdeeee,stroke:#ec0000,stroke-width:3px,color:#333333',
    '  classDef unreachable fill:#fbf5e0,stroke:#927200,color:#333333',
    ...all.map((val) => `  state "${mlabel(label(val))}" as ${ids.get(val)}`),
    ...[...new Set(out.initial.map((s) => valText(s.get(v))))].map((val) => `  [*] --> ${ids.get(val)}`),
  ];
  const plain: string[] = [];
  const seenEdge = new Set<string>();
  for (const e of out.edges) {
    const a = valText(e.from.get(v));
    const b = valText(e.to.get(v));
    const act = view.actions[e.action] ?? e.action;
    if (seenEdge.has(`${a}>${b}>${act}`)) continue;
    seenEdge.add(`${a}>${b}>${act}`);
    lines.push(`  ${ids.get(a)} --> ${ids.get(b)}: ${mlabel(act)}`);
    plain.push(`${label(a)} → ${label(b)} (${act})`);
  }
  const broken = new Map<string, Set<string>>();
  const mark = (val: string, inv: string): void => {
    broken.set(val, (broken.get(val) ?? new Set()).add(inv));
  };
  for (const s of out.reachable) for (const inv of out.badStates.get(stateKey(s)) ?? []) mark(valText(s.get(v)), inv);
  for (const d of out.deadlocks) mark(valText(d.get(v)), 'Deadlock');
  for (const [val, invs] of broken) {
    const id = ids.get(val);
    const list = [...invs].join(', ');
    lines.push(`  class ${id} broken`, `  note right of ${id}: BROKEN_UNSOUND 検査失敗 ${mlabel(list)}`);
    plain.push(`検査失敗 (BROKEN_UNSOUND): ${label(val)} violates ${list}`);
  }
  for (const val of all)
    if (!reached.has(val)) {
      lines.push(`  class ${ids.get(val)} unreachable`, `  note left of ${ids.get(val)}: 到達不能 UNREACHABLE`);
      plain.push(`到達不能: ${label(val)}`);
    }
  return { mermaid: `${lines.join('\n')}\n`, plain };
};

// ============================================================ mutations
interface MutantSpec {
  id: string;
  kind: string;
  find: string;
  replace: string;
  expected_violated_invariant: string;
}

const loadMutants = (path: string, source: string): MutantSpec[] => {
  const ids = new Set<string>();
  const patches = new Set<string>();
  const model = sha256Hex(source);
  const mutants = readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#') && !l.startsWith('//'))
    .map((l, i) => {
      const o = JSON.parse(l) as Partial<MutantSpec> & { model_sha256?: string };
      if (typeof o.id !== 'string' || !o.id.trim() || typeof o.find !== 'string' || !o.find.length || typeof o.replace !== 'string' || o.find === o.replace || typeof o.expected_violated_invariant !== 'string' || !o.expected_violated_invariant.trim())
        throw new SpecError(`.mutations entry ${i + 1}: needs id, find, replace, expected_violated_invariant`);
      if (o.model_sha256 !== undefined && o.model_sha256 !== model) throw new SpecError('mutation targets a different model');
      const patch = jcsSha256([o.find, o.replace]);
      if (ids.has(o.id) || patches.has(patch)) throw new SpecError('duplicate mutation id or patch');
      ids.add(o.id);
      patches.add(patch);
      return { id: o.id, kind: o.kind ?? 'source-patch', find: o.find, replace: o.replace, expected_violated_invariant: o.expected_violated_invariant };
    });
  if (!mutants.length) throw new SpecError('.mutations contains no mutations');
  return mutants;
};

const classify = (expected: string, violated: readonly string[]): MutantStatus =>
  violated.includes(expected) ? 'KILLED' : violated.length ? 'INVALID_MUTANT' : 'SURVIVED';

const mutationVerdict = (mutants: MutantResult[]): { exit: 0 | 1 | 2; finding?: Finding } => {
  const valid = mutants.filter((x) => x.status !== 'INVALID_MUTANT');
  if (valid.length < 3) return { exit: 2, finding: scf('STATECHART_TOO_FEW_MUTANTS', `Only ${valid.length} valid mutants (>= 3 required).`, 'Fix INVALID_MUTANT definitions or add mutants.') };
  const survived = valid.filter((x) => x.status === 'SURVIVED');
  if (survived.length) return { exit: 1, finding: scf('GATE_INSENSITIVE', `Mutants survived: ${survived.map((x) => x.id).join(', ')}.`, 'Strengthen the invariants so every planted defect is detected.') };
  return { exit: 0 };
};

// ============================================================ Lean 4 (static analysis + optional lake)
interface LeanDecl {
  kind: 'theorem' | 'lemma' | 'def' | 'axiom';
  name: string;
  hypotheses: string[];
  conclusion: string;
  body: string;
  line: number;
}

const STANDARD_AXIOMS: ReadonlySet<string> = new Set(['propext', 'Classical.choice', 'Quot.sound']);
const wordRe = (name: string): RegExp => new RegExp(`(^|[^\\w.'])${name.replace(/[.']/g, (c) => `\\${c}`)}($|[^\\w'])`);

const parseLean = (src: string): LeanDecl[] => {
  const clean = src.replace(/\/-[\s\S]*?-\//g, (x) => x.replace(/[^\n]/g, ' ')).replace(/--.*$/gm, '');
  const re = /^(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|noncomputable)\s+)*(theorem|lemma|def|axiom)\s+([\w.']+)/gm;
  const heads = [...clean.matchAll(re)].map((x) => ({ kind: x[1] as LeanDecl['kind'], name: x[2] ?? '', at: x.index ?? 0 }));
  return heads.map((h, i) => {
    const text = clean.slice(h.at, heads[i + 1]?.at ?? clean.length);
    const assign = text.indexOf(':=');
    const sig = assign >= 0 ? text.slice(0, assign) : text;
    const hypotheses = [...sig.matchAll(/[({]\s*([\w' ]+?)\s*:\s*([^(){}]+?)\s*[)}]/g)].map((x) => `${(x[1] ?? '').trim()} : ${(x[2] ?? '').trim()}`);
    let depth = 0;
    let colon = -1;
    for (let k = 0; k < sig.length; k++) {
      const c = sig[k];
      if (c === '(' || c === '{' || c === '[') depth++;
      else if (c === ')' || c === '}' || c === ']') depth--;
      else if (c === ':' && depth === 0) colon = k;
    }
    return {
      kind: h.kind,
      name: h.name,
      hypotheses,
      conclusion: colon >= 0 ? sig.slice(colon + 1).replace(/\s+/g, ' ').trim() : '',
      body: assign >= 0 ? text.slice(assign) : '',
      line: clean.slice(0, h.at).split('\n').length,
    };
  });
};

const leanCheck = async (file: string): Promise<{ output: string; exitCode: number } | null> => {
  const argv = which('lake') ? ['lake', 'env', 'lean', file] : which('lean') ? ['lean', file] : null;
  if (!argv) return null;
  const r = await runSandboxedCommand(argv, { cwd: dirname(file), timeoutMs: 600_000 });
  return { output: r.stdout + r.stderr, exitCode: r.truncated || r.timedOut ? 2 : r.exitCode };
};

const leanAxiomDependencies = async (file: string, src: string, names: string[]): Promise<string[]> => {
  const dir = mkdtempSync(join(dirname(resolve(file)), '.forge-axioms-'));
  try {
    const copy = join(dir, basename(file));
    writeFileSync(copy, src + '\n' + names.map(name => '#print axioms ' + name).join('\n') + '\n');
    const result = await leanCheck(copy);
    if (result?.exitCode !== 0) throw new SpecError('Lean could not report theorem axiom dependencies');
    const failed: string[] = [];
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matches = [...result.output.matchAll(new RegExp("^'" + escaped + "' (?:does not depend on any axioms|depends on axioms: \\[([^\\]]*)\\])\\s*$", 'gm'))];
      if (matches.length !== 1) throw new SpecError('missing or ambiguous Lean axiom report for ' + name);
      const axioms = (matches[0][1] ?? '').split(',').map(x => x.trim()).filter(Boolean);
      if (axioms.some(a => !STANDARD_AXIOMS.has(a))) failed.push(name);
    }
    return failed;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const leanErrorsByDecl = (output: string, decls: LeanDecl[]): string[] => {
  const lines = [...output.matchAll(/:(\d+):\d+: error/g)].map((x) => Number(x[1]));
  return [...new Set(lines.map((ln) => [...decls].reverse().find((d) => d.line <= ln)?.name).filter((x): x is string => x !== undefined))];
};

const leanMermaid = (decls: LeanDecl[], theorem: string | undefined): { mermaid: string; plain: string[]; unsound: string[] } => {
  const axioms = new Set(decls.filter((d) => d.kind === 'axiom' && !STANDARD_AXIOMS.has(d.name)).map((d) => d.name));
  const roots = theorem ? decls.filter((d) => d.name === theorem) : decls.filter((d) => d.kind === 'theorem' || d.kind === 'lemma');
  const lines = ['flowchart TD', '  classDef broken fill:#fdeeee,stroke:#ec0000,stroke-width:3px,color:#333333', '  classDef proved fill:#ffffff,stroke:#197a4b,color:#333333'];
  const plain: string[] = [];
  const unsound: string[] = [];
  const ids = new Map<string, string>();
  const id = (n: string): string => {
    const existing = ids.get(n);
    if (existing) return existing;
    const fresh = `n${ids.size}`;
    ids.set(n, fresh);
    return fresh;
  };
  const visited = new Set<string>();
  const draw = (d: LeanDecl): void => {
    if (visited.has(d.name)) return;
    visited.add(d.name);
    const usesSorry = /\b(sorry|admit)\b/.test(d.body);
    const usesAxioms = [...axioms].filter((a) => a !== d.name && wordRe(a).test(d.body));
    const isAxiom = axioms.has(d.name);
    const broken = usesSorry || usesAxioms.length > 0 || isAxiom;
    const tag = isAxiom ? '独自公理' : usesSorry ? '未証明 (sorry/admit)' : usesAxioms.length ? `独自公理依存 ${usesAxioms.join(', ')}` : '静的検査で欠落なし';
    lines.push(`  ${id(d.name)}["${mlabel(`${d.kind} ${d.name}: ${d.conclusion || '(no statement)'} — ${broken ? 'BROKEN_UNSOUND ' : ''}${tag}`)}"]`, `  class ${id(d.name)} ${broken ? 'broken' : 'proved'}`);
    plain.push(`${d.kind} ${d.name}: ${d.conclusion} [${broken ? 'BROKEN_UNSOUND ' : ''}${tag}]`);
    if (broken) unsound.push(d.name);
    d.hypotheses.forEach((h, i) => {
      lines.push(`  ${id(d.name)}h${i}(["前提 ${mlabel(h)}"]) --> ${id(d.name)}`);
      plain.push(`  前提: ${h}`);
    });
    for (const other of decls)
      if (other.name !== d.name && (other.kind !== 'def' || axioms.has(other.name)) && wordRe(other.name).test(d.body)) {
        draw(other);
        lines.push(`  ${id(other.name)} --> ${id(d.name)}`);
      }
  };
  roots.forEach(draw);
  for (const d of decls) if (axioms.has(d.name)) draw(d);
  return { mermaid: `${lines.join('\n')}\n`, plain, unsound };
};

// ============================================================ renderStatechart
type CheckedResult = Omit<StatechartResult, 'markdown' | 'terminal_states' | 'state_var'> & Partial<Pick<StatechartResult, 'terminal_states' | 'state_var'>>;
const finish = (r: CheckedResult, title: string, plain: string[]): StatechartResult => {
  const calibration = r.mutants.length ? (r.gateCalibrationVerified ? 'verified (all valid mutants KILLED)' : 'failed') : '未較正 (no .mutations supplied)';
  const md = [
    `# Statechart: ${title}`,
    '',
    `- verdict: \`${r.verdict}\` (exit ${r.exitCode}), checker: \`${r.checker}\``,
    `- violations: ${r.violations.length ? r.violations.join(', ') : 'none'}`,
    `- mutation calibration: ${calibration}`,
    '',
    '```mermaid',
    r.mermaid.trimEnd(),
    '```',
    '',
    '## Plain listing',
    ...plain.map((p) => `- ${p}`),
    ...(r.mutants.length
      ? ['', '## Mutants', '| id | kind | status | expected | violated |', '|---|---|---|---|---|', ...r.mutants.map((x) => `| ${x.id} | ${x.kind} | ${x.status} | ${x.expected_violated_invariant} | ${x.violated.join(', ') || '-'} |`)]
      : []),
  ];
  return { ...r, terminal_states: [...(r.terminal_states ?? [])].sort(), state_var: r.state_var ?? null, markdown: `${md.join('\n')}\n` };
};

const invalid = (kind: 'tla' | 'lean', message: string, verdict: StatechartVerdict = 'INVALID_INPUT', mermaid = ''): StatechartResult =>
  finish(
    { exitCode: 2, verdict, kind, checker: 'static', mermaid, violations: [], findings: [scf(verdict === 'TOOL_ABSENT' ? 'STATECHART_TOOL_ABSENT' : 'STATECHART_INVALID_INPUT', message, 'Fix the spec, view mapping or mutation file, or install the checker.')], mutants: [], gateCalibrationVerified: false },
    'invalid input',
    [message],
  );

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const exhausted = (kind: 'tla' | 'lean', e: ResourceExhaustedError): StatechartResult =>
  finish(
    { exitCode: 2, verdict: 'RESOURCE_EXHAUSTED', kind, checker: 'static', mermaid: '', violations: [],
      findings: [scf('VERIFICATION_RESOURCE_EXHAUSTED', message(e), 'Partition the state machine into pure functional domain transitions or reduce concurrent state breadth; partial statechart exploration is never accepted.')],
      mutants: [], gateCalibrationVerified: false },
    'resource exhausted',
    [message(e)],
  );

const failed = (kind: 'tla' | 'lean', e: unknown): StatechartResult => (e instanceof ResourceExhaustedError ? exhausted(kind, e) : invalid(kind, message(e)));

export interface StatechartOptions {
  mutationsPath?: string;
  viewPath?: string;
  theorem?: string;
  terminalStates?: string[];
  stateVar?: string;
}

interface ModelInput { path: string; sha256: string }
interface ModelBinding { model: ModelInput; config: ModelInput | null; mutations: ModelInput | null }
const rendered = new WeakMap<StatechartResult, { binding: ModelBinding; resultHash: string }>();
const modelInput = (file: string): ModelInput => ({ path: resolve(file), sha256: sha256Hex(readFileSync(file)) });

/**
 * Every outcome (PASS, BROKEN_UNSOUND, RESOURCE_EXHAUSTED, INVALID_INPUT, ...) is bound to the input snapshot so it can be
 * persisted as evidence; only a result whose inputs were unreadable or changed during the check stays unattested.
 */
export const renderStatechart = async (specPath: string, opts: StatechartOptions = {}): Promise<StatechartResult> => {
  const kind = extname(specPath).toLowerCase() === '.lean' ? 'lean' : 'tla';
  const snapshot = (): ModelBinding => {
    const cfg = specPath.replace(/\.tla$/i, '.cfg');
    return { model: modelInput(specPath), config: kind === 'tla' && existsSync(cfg) ? modelInput(cfg) : null, mutations: opts.mutationsPath ? modelInput(opts.mutationsPath) : null };
  };
  let binding: ModelBinding;
  try {
    binding = snapshot();
  } catch (e) {
    return failed(kind, e);
  }
  let result: StatechartResult;
  try {
    result = await checkStatechart(specPath, opts);
  } catch (e) {
    result = failed(kind, e);
  }
  let after: ModelBinding | null;
  try {
    after = snapshot();
  } catch {
    after = null;
  }
  if (after === null || jcsSha256(binding) !== jcsSha256(after)) return invalid(kind, 'statechart inputs changed while checking');
  rendered.set(result, { binding, resultHash: jcsSha256(result) });
  return result;
};

/** True when `r` came from `renderStatechart` with a stable input snapshot and may be written as evidence. */
export const attestedStatechart = (r: StatechartResult): boolean => rendered.has(r);

const checkStatechart = async (specPath: string, opts: StatechartOptions): Promise<StatechartResult> => {
  const ext = extname(specPath).toLowerCase();
  if (ext === '.lean') return renderLean(specPath, opts);
  if (ext !== '.tla') return invalid('tla', `unsupported spec type "${ext}" (expected .tla or .lean)`);
  const src = readText(specPath);
  if (src === null) return invalid('tla', `${specPath} not found`);
  const cfgPath = specPath.replace(/\.tla$/i, '.cfg');
  const cfg = readText(cfgPath);
  let checker: StatechartResult['checker'] = 'builtin';
  let violations: string[];
  let mermaid: string;
  let plain: string[];
  let title = basename(specPath);
  let terminal: string[] | undefined;
  let stateVar: string | undefined;
  try {
    terminal = opts.terminalStates ?? (/^TERMINAL_STATES\s*==/m.test(stripTlaComments(src)) ? moduleTerminalStates(parseTla(src, cfg)) : undefined);
    const view = loadView(opts.viewPath);
    const tlc = await runTlc(specPath, cfg === null ? null : cfgPath, src);
    if (tlc) {
      checker = 'tlc';
      const sv = resolveStateVar(tlaVariables(src), opts.stateVar, Boolean(terminal?.length));
      stateVar = sv;
      const traps = tlcTerminalCheck(tlc.graph, terminal, sv);
      violations = traps.length ? [...tlc.violated, TERMINAL_REACHABILITY] : tlc.violated;
      ({ mermaid, plain } = tlcMermaid(tlc.graph, view, violations));
      plain.push(...terminalWitnesses(traps, (id) => {
        const label = tlc.graph.states.get(id) ?? id;
        const name = sv === undefined ? tlcLabel(label) : tlcStateValue(label, sv);
        return view.states[name] ?? name;
      }));
    } else {
      const m = parseTla(src, cfg);
      const explored = modelCheck(m);
      const sv = resolveStateVar(m.vars, opts.stateVar, Boolean(terminal?.length));
      stateVar = sv;
      const checked = builtinTerminalCheck(m, explored, terminal, sv);
      title = m.name;
      const v = projectionVar(m, checked.out.reachable);
      const names = [...new Set([...declaredStates(m, v), ...checked.out.reachable.map(s => valText(s.get(v)))])];
      const err = checkView(view, names, [...new Set(nextActions(m).map(a => a.name))]);
      if (err) throw new SpecError(err);
      violations = checked.out.violated;
      ({ mermaid, plain } = tlaMermaid(m, checked.out, view));
      plain.push(...terminalWitnesses(checked.traps, (s) => {
        const name = valText(s.get(sv ?? v));
        return view.states[name] ?? name;
      }));
    }
  } catch (e) {
    return failed('tla', e);
  }
  const findings = violations.map(inv => scf('STATECHART_INVARIANT_VIOLATED', `${title}: ${inv} violated.`, 'Correct the invariant violation.'));
  const mutants: MutantResult[] = [];
  if (opts.mutationsPath) {
    let specs: MutantSpec[];
    try {
      specs = loadMutants(opts.mutationsPath, src);
    } catch (e) {
      return invalid('tla', message(e));
    }
    const dir = mkdtempSync(join(tmpdir(), 'forge-statechart-'));
    try {
      for (const mu of specs) {
        const base = { id: mu.id, kind: mu.kind, expected_violated_invariant: mu.expected_violated_invariant };
        if (src.indexOf(mu.find) === -1 || src.indexOf(mu.find) !== src.lastIndexOf(mu.find)) {
          mutants.push({ ...base, status: 'INVALID_MUTANT', violated: [], command: 'apply', exit_code: 2, detail: '`find` must match exactly once' });
          continue;
        }
        const mutated = src.replace(mu.find, () => mu.replace);
        const file = join(dir, basename(specPath));
        writeFileSync(file, mutated);
        const mutCfg = cfg !== null ? file.replace(/\.tla$/i, '.cfg') : null;
        if (mutCfg) copyFileSync(cfgPath, mutCfg);
        try {
          const tlc = await runTlc(file, mutCfg, mutated);
          let violated: string[];
          if (tlc) {
            const sv = resolveStateVar(tlaVariables(mutated), stateVar, Boolean(terminal?.length));
            violated = tlcTerminalCheck(tlc.graph, terminal, sv).length ? [...tlc.violated, TERMINAL_REACHABILITY] : tlc.violated;
          } else {
            const mm = parseTla(mutated, cfg);
            violated = builtinTerminalCheck(mm, modelCheck(mm), terminal, stateVar).out.violated;
          }
          mutants.push({ ...base, status: classify(mu.expected_violated_invariant, violated), violated, command: tlc ? 'java tlc2.TLC' : 'forge builtin model check',
            exit_code: violated.length ? (tlc?.exitCode || 1) : (tlc?.exitCode ?? 0), detail: '' });
        } catch (e) {
          if (e instanceof ResourceExhaustedError) throw e;
          mutants.push({ ...base, status: 'INVALID_MUTANT', violated: [], command: 'parse', exit_code: 2, detail: message(e) });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const mv = mutants.length ? mutationVerdict(mutants) : { exit: 0 as const };
  if (mv.finding) findings.push(mv.finding);
  const exitCode: 0 | 1 | 2 = mv.exit === 2 ? 2 : violations.length || mv.exit === 1 ? 1 : 0;
  const verdict: StatechartVerdict = mv.exit === 2 ? 'INVALID_INPUT' : violations.length ? 'BROKEN_UNSOUND' : mv.exit === 1 ? 'GATE_INSENSITIVE' : 'PASS';
  return finish({ exitCode, verdict, kind: 'tla', checker, mermaid, violations, findings, mutants, gateCalibrationVerified: mutants.length > 0 && mv.exit === 0,
    terminal_states: terminal ?? [], state_var: stateVar ?? null }, title, plain);
};

const renderLean = async (specPath: string, opts: { mutationsPath?: string; theorem?: string }): Promise<StatechartResult> => {
  const src = readText(specPath);
  if (src === null) return invalid('lean', `${specPath} not found`);
  const decls = parseLean(src);
  if (!decls.length) return invalid('lean', 'no theorem / lemma / def / axiom declarations found');
  if (opts.theorem && !decls.some((d) => d.name === opts.theorem)) return invalid('lean', `theorem ${opts.theorem} not found`);
  const { mermaid, plain, unsound } = leanMermaid(decls, opts.theorem);
  const findings: Finding[] = unsound.map((n) => scf('STATECHART_UNPROVEN', `${n} relies on sorry/admit or a non-standard axiom.`, 'Complete the proof; only propext, Classical.choice and Quot.sound are accepted.'));
  const theorems = decls.filter(d => (d.kind === 'theorem' || d.kind === 'lemma') && (!opts.theorem || opts.theorem === d.name)).map(d => d.name);
  if (!theorems.length) return invalid('lean', 'a theorem or lemma is required');
  const compiled = await leanCheck(specPath);
  if (compiled?.exitCode === 0) {
    for (const n of await leanAxiomDependencies(specPath, src, theorems)) {
      if (!unsound.includes(n)) unsound.push(n);
      findings.push(scf('STATECHART_UNPROVEN', n + ' depends on a forbidden axiom.', 'Remove the untrusted axiom dependency.'));
    }
  }
  const violations = [...unsound];
  if (compiled) {
    for (const n of leanErrorsByDecl(compiled.output, decls)) if (!violations.includes(n)) violations.push(n);
    if (compiled.exitCode !== 0) findings.push(scf('STATECHART_LEAN_BUILD_FAILED', `lean exited ${compiled.exitCode}: ${compiled.output.slice(-300)}`, 'Fix the Lean build.'));
  }
  const mutants: MutantResult[] = [];
  if (opts.mutationsPath) {
    if (!compiled) return invalid('lean', 'Lean toolchain (lake/lean) not found; mutation proofs need it', 'TOOL_ABSENT', mermaid);
    let specs: MutantSpec[];
    try {
      specs = loadMutants(opts.mutationsPath, src);
    } catch (e) {
      return invalid('lean', message(e));
    }
    const dir = mkdtempSync(join(dirname(specPath), '.forge-mutant-'));
    try {
      for (const mu of specs) {
        const base = { id: mu.id, kind: mu.kind, expected_violated_invariant: mu.expected_violated_invariant };
        if (src.indexOf(mu.find) === -1 || src.indexOf(mu.find) !== src.lastIndexOf(mu.find)) {
          mutants.push({ ...base, status: 'INVALID_MUTANT', violated: [], command: 'apply', exit_code: 2, detail: '`find` must match exactly once' });
          continue;
        }
        const mutated = src.replace(mu.find, () => mu.replace);
        const file = join(dir, basename(specPath));
        writeFileSync(file, mutated);
        const r = await leanCheck(file);
        const violated = r ? leanErrorsByDecl(r.output, parseLean(mutated)) : [];
        const errors = r?.output.split(/(?=^.*?:\d+:\d+: error:)/m).filter(s => /:\d+:\d+: error:/.test(s)) ?? [];
        const proofFailure = errors.length > 0 && errors.every(e => /:\d+:\d+: error:\s*(?:unsolved goals|tactic .* failed)/i.test(e));
        const invalidFailure = !r || (r.exitCode !== 0 && (!proofFailure || violated.some(v => v !== mu.expected_violated_invariant)));
        mutants.push({ ...base, status: invalidFailure ? 'INVALID_MUTANT' : classify(mu.expected_violated_invariant, violated), violated, command: 'lake env lean', exit_code: r?.exitCode ?? 2, detail: '' });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const mv = mutants.length ? mutationVerdict(mutants) : { exit: 0 as const };
  if (mv.finding) findings.push(mv.finding);
  const failed = violations.length > 0 || (compiled !== null && compiled.exitCode !== 0);
  if (!compiled && !failed) {
    findings.push(scf('STATECHART_TOOL_ABSENT', 'No lake/lean on PATH: the proof cannot be confirmed locally.', 'Install the Lean 4 toolchain or rely on the CI formal gate.'));
    return finish({ exitCode: 2, verdict: 'TOOL_ABSENT', kind: 'lean', checker: 'static', mermaid, violations, findings, mutants, gateCalibrationVerified: false }, basename(specPath), plain);
  }
  const exitCode: 0 | 1 | 2 = mv.exit === 2 ? 2 : failed || mv.exit === 1 ? 1 : 0;
  const verdict: StatechartVerdict = mv.exit === 2 ? 'INVALID_INPUT' : unsound.length ? 'UNPROVEN' : failed ? 'BROKEN_UNSOUND' : mv.exit === 1 ? 'GATE_INSENSITIVE' : 'PASS';
  return finish({ exitCode, verdict, kind: 'lean', checker: compiled ? 'lean' : 'static', mermaid, violations, findings, mutants, gateCalibrationVerified: mutants.length > 0 && mv.exit === 0 }, basename(specPath), plain);
};

const declaredMachine = (repoRoot: string, machineId: string): Partial<StateMachine> | undefined => {
  const src = readText(join(repoRoot, DOMAIN_REL));
  if (src === null) return undefined;
  const machines = (parseYaml(src) as Partial<DomainGraph> | null)?.state_machines;
  return Array.isArray(machines) ? machines.find((sm) => sm?.id === machineId) : undefined;
};

export const domainTerminalStates = (repoRoot: string, machineId: string): string[] | undefined => {
  const declared = declaredMachine(repoRoot, machineId)?.terminal_states;
  return Array.isArray(declared) && declared.length && declared.every((s) => typeof s === 'string') ? declared : undefined;
};

export const domainStateVar = (repoRoot: string, machineId: string): string | undefined => {
  const declared = declaredMachine(repoRoot, machineId)?.state_var;
  return typeof declared === 'string' ? declared : undefined;
};

/** Persist the plain view + evidence so dashboard View 6 and `forge domain lock` can bind to them. */
export const writeStatechartEvidence = (repoRoot: string, name: string, r: StatechartResult): { viewPath: string; evidencePath: string } => {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) throw new Error('invalid statechart name');
  const attestation = rendered.get(r);
  if (!attestation || jcsSha256(r) !== attestation.resultHash) throw new Error('statechart result must come from the checker');
  const portable = (input: ModelInput | null) => {
    if (!input) return null;
    if (modelInput(input.path).sha256 !== input.sha256) throw new Error('statechart input has changed');
    return { path: relative(realpathSync.native(repoRoot), realpathSync.native(input.path)), sha256: input.sha256 };
  };
  const inputs = { model: portable(attestation.binding.model), config: portable(attestation.binding.config), mutations: portable(attestation.binding.mutations) };
  const domain = readText(join(repoRoot, DOMAIN_REL));
  const content_sha256 = domain === null ? null : computeDomainContentSha256(parseYaml(domain) as DomainGraph);
  const viewPath = join(repoRoot, 'domain', 'views', 'statecharts', `${name}.md`);
  const evidencePath = join(repoRoot, '.forge', 'evidence', 'statechart', `${name}.json`);
  mkdirSync(dirname(viewPath), { recursive: true });
  mkdirSync(dirname(evidencePath), { recursive: true });
  writeAtomic(viewPath, r.markdown);
  const evidence = { name, inputs, content_sha256, model_sha256: inputs.model!.sha256, exit_code: r.exitCode, verdict: r.verdict, checker: r.checker, violations: r.violations, mutants: r.mutants, gate_calibration_verified: r.gateCalibrationVerified,
    terminal_states: [...r.terminal_states].sort(), state_var: r.state_var, recorded_at: nowIso() };
  writeAtomic(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  return { viewPath, evidencePath };
};
