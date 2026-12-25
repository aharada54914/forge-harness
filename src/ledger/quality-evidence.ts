import { windowsIndex } from '../hostgen/windows-path.ts';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, lstatSync, readdirSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { ForgeError, type WorkflowRun, type WorkflowState } from '../contracts.ts';
import { cmpCodeUnit, git, gitHead, readYamlFile, scrubSecrets, sha256File, writeAtomic } from '../packs/support.ts';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { requiredGateReceipts } from '../pure/transitions.ts';
import { withVerificationMetadata, computeDependencyDigest, excludedWorktreeInput, toPosix, inputSymlinkTarget, computeWorktreeStateDigest } from './worktree-digest.ts';
import { activePlan, effectiveChecks } from './adaptive-plan.ts';
import { verifiedCalibration } from './gate-calibration.ts';
import { modelFamily } from '../pure/model-family.ts';

type Fields = Record<string, unknown>;
function blocked(code: string, detail: string): never { throw new ForgeError(code, 2, detail); }

function local(root: string, name: string) {
  const path = resolve(root, name);
  if (!path.startsWith(realpathSync.native(root) + sep) || realpathSync.native(path) !== path ||
      toPosix(relative(root, path)).split('/').some(p => p.startsWith('.env'))) {
    blocked('INVALID_REVIEW_INPUT', name);
  }
  return path;
}

export function reviewInputs(root: string, run: WorkflowRun, phase: string) {
  const dir = 'changes/' + run.change_id;
  const request = local(root, dir + '/change.yaml');
  const data = readYamlFile(request) as {living_spec_refs: {path: string; baseline_sha256: string}[]};
  const files = new Set([request, local(root, dir + '/exit-predicate.json')]);
  if (run.plan_revision_sha256) {
    activePlan(root,run);
    files.add(local(root,dir+'/evidence/plans/'+run.plan_revision_sha256+'.json'));
  }
  for (const ref of data.living_spec_refs) {
    const file = local(root, ref.path);
    if (sha256File(file) !== ref.baseline_sha256) blocked('SPEC_DRIFT', ref.path);
    files.add(file);
  }
  if (existsSync(join(root, 'domain/domain.yaml'))) files.add(local(root, 'domain/domain.yaml'));
  const inputs = [...files]
    .map(file => [toPosix(relative(root, file)), sha256File(file)] as const)
    .sort((a, b) => cmpCodeUnit(a[0], b[0]));
  const digest = jcsSha256({run_id:run.run_id, phase, head:gitHead(root),
    tree: git(root, ['rev-parse', 'HEAD^{tree}']).out, files:inputs});
  return {digest, files:new Set(inputs.map(([path]) => resolve(root, path)))};
}

export function reviewerRoles(run: WorkflowRun, phase: string) {
  const stem = phase === 'spec' ? 'spec-reviewer' : phase === 'gate' ? 'gate-evaluator' : 'visual-reviewer';
  return phase === 'visual' ? [stem] : run.risk_tier === 'tier-2' ? [stem+'-a',stem+'-b'] : [stem+'-a'];
}

// A change without a domain model or a migration has nothing to judge there. Requirements, tests and every gate always apply.
export const OPTIONAL_PERSPECTIVES: ReadonlySet<string> = new Set(['P2', 'P4', 'P5', 'P6']);
const perspectiveKeys = (phase: string) => Array.from({length:phase === 'spec' ? 6 : phase === 'gate' ? 5 : 0},
  (_, i) => (phase === 'spec' ? 'P' : 'G') + (i + 1));
function assessed(row: Fields, key: string): Fields {
  const value = (row.perspectives as Fields | undefined)?.[key];
  return value && typeof value === 'object' ? value as Fields : {status:value};
}
// A finding outside a list is still a finding.
const findings = (row: Fields): Fields[] => [row.findings ?? []].flat() as Fields[];
/** Only a finding that names itself a NOTE is advice. Any other severity stops the change. */
const isNote = (f: Fields): boolean => f?.severity === 'NOTE' && nestedSeverities(f).every(severity => severity === 'NOTE');
const nestedSeverities = (value: unknown): unknown[] => !value || typeof value !== 'object' ? []
  : Object.entries(value).flatMap(([key, item]) => [...(key === 'severity' ? [item] : []), ...nestedSeverities(item)]);
const blockers = (row: Fields) => findings(row).filter(f => !isNote(f));

/** Name what failed and every blocking finding, not only the start of the reviewer's prose. */
export function rejectedReview(row: Fields, phase: string): string {
  const failed = perspectiveKeys(phase).filter(key => {
    const {status, reason} = assessed(row, key);
    return status !== 'PASS' && !(status === 'N/A' && OPTIONAL_PERSPECTIVES.has(key) && reason);
  });
  const stops = blockers(row).map(f => typeof f?.message === 'string' && f.severity !== 'NOTE' ? `[${String(f.perspective)}] ${f.message}` : JSON.stringify(f));
  return scrubSecrets([`verdict ${String(row.verdict)}`, ...(failed.length ? ['not passed: ' + failed.join(', ')] : []),
    ...(stops.length ? stops : [String(row.rationale ?? '')])].join('; ')).slice(0, 2000);
}

export function validPerspectiveReview(row: Fields, role: string, phase: string, digest: string) {
  if (row.role !== role || row.review_inputs_sha256 !== digest || row.verdict !== 'PASS' ||
      typeof row.digest_before !== 'string' || !/^[a-f0-9]{64}$/.test(row.digest_before) || row.digest_before !== row.digest_after) return false;
  if (blockers(row).length) return false;
  return perspectiveKeys(phase).every(key => {
    const {status, reason} = assessed(row, key);
    return status === 'PASS' || status === 'N/A' && OPTIONAL_PERSPECTIVES.has(key) && typeof reason === 'string' && reason.trim() !== '';
  });
}

export function allowSingleVendorFallback(root: string) {
  const manifest = join(root, 'forge-manifest.json');
  if (!existsSync(manifest)) return false;
  return (JSON.parse(readFileSync(local(root, 'forge-manifest.json'), 'utf8')) as {runtime?: {allowSingleVendorFallback?: unknown}})
    .runtime?.allowSingleVendorFallback === true;
}

/** Every evaluator names its model; a family shared with the author is only acceptable as declared degradation. */
export function evaluatorIndependence(rows: Fields[], authorFamily: unknown, allowSingle: boolean) {
  if (!modelFamily(authorFamily)) blocked('AUTHOR_MODEL_REQUIRED', 'Unknown author model family');
  const ids = new Set<string>();
  let degraded = false;
  for (const row of rows) {
    const {evaluator_id: id, model_id: model} = row;
    if (typeof id !== 'string' || !id.trim() || ids.has(id) || typeof model !== 'string' || !model.trim() ||
        !modelFamily(model) || row.model_family !== modelFamily(model) || row.author_model_family !== authorFamily) {
      blocked('EVALUATOR_IDENTITY_REQUIRED', String(row.role) + ' must report evaluator_id, model_id, model_family and author_model_family');
    }
    ids.add(id);
    if (row.model_family === authorFamily) {
      if (!allowSingle) blocked('EVALUATOR_NOT_INDEPENDENT', String(row.role) + ' shares the author model family ' + authorFamily);
      degraded = true;
    }
  }
  return degraded ? 'DEGRADED_SINGLE_VENDOR' : 'INDEPENDENT';
}

/** A single-vendor evaluation can reach READY_TO_SHIP as degraded evidence, never delivery. */
export function requireIndependentEvaluations(root: string, run: WorkflowRun) {
  const evidence = join(root,'changes',run.change_id,'evidence');
  const archive = (hash: string) => {
    if (!/^[a-f0-9]{64}$/.test(hash)) blocked('GATE_EVIDENCE_INVALID',hash);
    const bytes = readFileSync(local(root,join(evidence,hash+'.json')));
    if (sha256Hex(bytes) !== hash) blocked('GATE_EVIDENCE_INVALID',hash);
    return JSON.parse(bytes.toString('utf8'));
  };
  for (const event of run.history) {
    if (!event.from) continue;
    const required = requiredGateReceipts(event.from,event.to,run.risk_tier).filter(name => name.startsWith('eval-'));
    if (!required.length) continue;
    const decision = archive(event.evidence_sha256 ?? '');
    for (const name of required) {
      const review = archive(decision.gate_receipts?.[name] ?? '');
      if (review.independence !== 'INDEPENDENT') blocked('EVALUATOR_NOT_INDEPENDENT',name);
    }
  }
  for (const name of ['eval-spec', 'eval-gate', 'eval-visual']) {
    const file = join(root, 'changes', run.change_id, 'evidence', name + '.json');
    if (existsSync(file) && JSON.parse(readFileSync(local(root, file), 'utf8')).independence !== 'INDEPENDENT') {
      blocked('EVALUATOR_NOT_INDEPENDENT', name + ' was not reviewed by a model family independent of the author');
    }
  }
}

// Git for Windows resolves a worktree junction before loading core.longpaths.
// Limit the short copy to change discovery. Never use it to attest a clean checkout.
export function changedPaths(root: string, baseline: string) {
  const index = windowsIndex(root);
  const copy = index && realpathSync.native(mkdtempSync(join(tmpdir(),'forge-impact-')));
  try {
    if (copy && index) {
      if (!relative(root,copy).startsWith('..' + sep) && !isAbsolute(relative(root,copy)))
        blocked('INVALID_VERIFICATION_DIRECTORY', 'The temporary directory is inside the worktree.');
      copyWorkingInputs(root,copy);
    }
    const names = (args: string[]) => {
      const result = copy && index
        ? git(copy, ['--no-optional-locks','--git-dir',index.dir,'--work-tree',copy,'-c','core.longpaths=true','-c','core.fsmonitor=false',...args])
        : git(root,args);
      if (!result.ok) blocked('GIT_COMMAND_FAILED', args[0] + ' failed');
      return result.out.split('\0').filter(Boolean);
    };
    return [...new Set([...names(['diff','--name-only','-z',baseline,'--']),
      ...names(['ls-files','--others','--exclude-standard','-z'])])].sort();
  } finally { if (copy) rmSync(copy,{recursive:true,force:true,maxRetries:3}); }
}

/** Copy only inputs in the fingerprint, relocating every alias to its canonical target in this copy. */
export function copyWorkingInputs(root: string, copyRoot: string, installedOnly = false) {
  root = realpathSync.native(root);
  copyRoot = realpathSync.native(copyRoot);
  function copy(prefix: string, copying: boolean) {
    for (const entry of readdirSync(join(root, prefix), {withFileTypes:true})) {
      const rel = posix.join(prefix, entry.name);
      if (excludedWorktreeInput(rel)) continue;
      const input = join(root, rel), out = join(copyRoot, rel);
      const install = copying || entry.name === 'node_modules';
      if (!install) {
        if (entry.isDirectory() && existsSync(out)) {
          if (realpathSync.native(out) !== out) blocked('EXTERNAL_DEPENDENCY_DIRECTORY', rel);
          copy(rel, false);
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (!existsSync(out)) mkdirSync(out, {mode:0o700});
        else if (!lstatSync(out).isDirectory()) blocked('UNSUPPORTED_WORKTREE_ENTRY', rel);
        copy(rel, true);
        chmodSync(out, lstatSync(input).mode & 0o777);
      } else {
        const prior = lstatSync(out, {throwIfNoEntry:false});
        if (prior) {
          // A detached evaluation checkout can already own tracked package files.
          if (installedOnly && prior.isFile() && entry.isFile()) continue;
          if (installedOnly && prior.isSymbolicLink() && entry.isSymbolicLink()) rmSync(out);
          else blocked('VERIFICATION_COPY_COLLISION', rel);
        }
        if (entry.isFile()) copyFileSync(input, out);
        else if (entry.isSymbolicLink()) {
          const target = join(copyRoot, inputSymlinkTarget(root, rel));
          // Windows needs the target type even when the copy has not reached it yet.
          if (process.platform === 'win32' && statSync(input).isDirectory()) symlinkSync(target, out, 'junction');
          else symlinkSync(relative(dirname(out), target) || '.', out, 'file');
        } else blocked('UNSUPPORTED_WORKTREE_ENTRY', rel);
      }
    }
  }
  copy('', !installedOnly);
}

/** The checkout owns its index, refs and object database. Checks cannot write to the source repository. */
export async function inCheckCheckout<T>(root: string, head: string, files: Set<string>, fn: (cwd: string) => Promise<T>) {
  root = realpathSync.native(root);
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-evaluator-')));
  const cwd = join(temp, 'tree');
  const options = {stdio:'pipe' as const, timeout:60_000};
  try {
    const paths = execFileSync('git', ['-C',root,'ls-tree','-rz','--name-only',head], options).toString().split('\0');
    if (paths.some(name => name.split('/').some(part => part.startsWith('.env')))) {
      blocked('TRACKED_ENV_FILE', 'The check checkout contains a tracked environment file.');
    }
    execFileSync('git', ['clone','--quiet','--no-local','--no-checkout','--',root,cwd], options);
    execFileSync('git', ['-C',cwd,'checkout','--quiet','--detach',head], options);
    for (const file of files) {
      const dest = join(cwd, relative(root,file));
      if (!existsSync(dest)) { mkdirSync(dirname(dest), {recursive:true}); writeFileSync(dest,readFileSync(file)); }
      if (sha256File(dest) !== sha256File(file)) blocked('REVIEW_INPUTS_CHANGED', relative(root,file));
    }
    copyWorkingInputs(root,cwd,true);
    return await fn(cwd);
  } finally { rmSync(temp, {recursive:true,force:true}); }
}

/** Only the parent verifier reads this sibling Git directory to reproduce HEAD and index. */
function verificationGit(root: string, dest: string, head: string) {
  const source = join(root,'.git');
  const ordinary = lstatSync(source).isDirectory() &&
    !['reftable','commondir','shallow','objects/info/alternates'].some(name => existsSync(join(source,name))) &&
    !readdirSync(source).some(name => name.startsWith('sharedindex.')) &&
    head.length === 40;
  if (!ordinary) {
    execFileSync('git',['clone','--quiet','--no-local','--bare','--',root,dest],{stdio:'pipe',timeout:60000});
    // A linked worktree can be on a different branch than the clone's default HEAD.
    execFileSync('git',['--git-dir',dest,'update-ref','--no-deref','HEAD',head],{stdio:'pipe',timeout:60000});
    const index = execFileSync('git',['-C',root,'rev-parse','--path-format=absolute','--git-path','index'],{encoding:'utf8'}).trim();
    if (existsSync(index)) copyFileSync(index,join(dest,'index'));
    for (const name of readdirSync(dirname(index)).filter(n => /^sharedindex\.[a-f0-9]+$/.test(n))) {
      copyFileSync(join(dirname(index),name),join(dest,name));
    }
    return;
  }
  const objects = join(source,'objects');
  if (realpathSync.native(objects) !== objects) blocked('INVALID_OBJECT_DIRECTORY',objects);
  mkdirSync(join(dest,'objects/info'),{recursive:true});
  mkdirSync(join(dest,'refs'),{recursive:true});
  for (const name of ['HEAD','index','packed-refs','refs']) {
    const from = join(source,name);
    if (existsSync(from)) cpSync(from,join(dest,name),{recursive:true,verbatimSymlinks:true});
  }
  writeFileSync(join(dest,'objects/info/alternates'),toPosix(objects)+'\n');
}

/** Give tests a writable copy of the current inputs, including unstaged edits and deletions. */
export async function inVerificationCopy<T>(root: string, head: string, fn: (cwd: string) => Promise<T>) {
  root = realpathSync.native(root);
  const outer = realpathSync.native(mkdtempSync(join(tmpdir(), 'forge-verify-')));
  const cwd = join(outer,'work'), gitDir = join(outer,'git');
  try {
    mkdirSync(cwd);
    verificationGit(root,gitDir,head);
    copyWorkingInputs(root,cwd);
    return await withVerificationMetadata(cwd,gitDir,fn);
  } finally { rmSync(outer,{recursive:true,force:true}); }
}

export function cleanHead(root: string) {
  const status = git(root, ['--no-optional-locks','status','--porcelain','--untracked-files=all']);
  const head = gitHead(root);
  if (!status.ok || !head || status.out) blocked('VERIFY_INCOMPLETE','Verification requires a clean Git worktree with a committed HEAD.');
  return head;
}

export function saveQualityReceipt(root: string, run: WorkflowRun | undefined, name: string, fields: Fields) {
  const body = {...fields, source_command:name.startsWith('eval-') ? 'eval' : name,
    ...(run && {change_id:run.change_id,run_id:run.run_id}),
    ...(run?.plan_revision_sha256 && {plan_revision_sha256:run.plan_revision_sha256}),
    ...(run?.spec_baseline_sha256 && {spec_baseline_sha256:run.spec_baseline_sha256})};
  const receipt = {...body, evidence_sha256:jcsSha256(body)};
  const dir = run ? join(root,'changes',run.change_id,'evidence') : join(root,'.forge/evidence');
  mkdirSync(dir,{recursive:true});
  if (realpathSync.native(dir) !== join(realpathSync.native(root),relative(root,dir))) blocked('INVALID_EVIDENCE_PATH',dir);
  writeAtomic(join(dir,(!run && name === 'verify' ? 'last-verify' : name)+'.json'),JSON.stringify(receipt)+'\n');
  return receipt;
}

export function readQualityReceipt(root: string, run: WorkflowRun, name: string): Fields {
  const file = join(root,'changes',run.change_id,'evidence',name+'.json');
  if (!existsSync(file)) blocked('GATE_EVIDENCE_REQUIRED',name);
  const value = JSON.parse(readFileSync(local(root,file),'utf8')) as Fields;
  const {evidence_sha256,...body} = value;
  if (evidence_sha256 !== jcsSha256(body) || body.change_id !== run.change_id || body.run_id !== run.run_id ||
      body.plan_revision_sha256 !== run.plan_revision_sha256 || body.status !== 'PASS' || body.spec_baseline_sha256 !== run.spec_baseline_sha256 ||
      body.source_command !== (name.startsWith('eval-') ? 'eval' : name)) blocked('GATE_EVIDENCE_INVALID',name);
  return value;
}

const RECONCILE_PREPARE = 'reconcile-prepare';

/** The living-spec status and touched paths of the current revision, relative to the change's start. */
export function reconcileProposal(root: string, run: WorkflowRun) {
  const request = readYamlFile(local(root, 'changes/' + run.change_id + '/change.yaml')) as {living_spec_refs: {path: string; baseline_sha256: string}[]};
  const living_spec_refs = request.living_spec_refs.map(ref => {
    if (ref.path.split(/[\\/]/).some(part => /^\.env(?:$|\.)/.test(part))) blocked('INVALID_REVIEW_INPUT', ref.path);
    const current = existsSync(resolve(root, ref.path)) ? sha256File(local(root, ref.path)) : null;
    return {...ref, current_sha256: current, changed: current !== ref.baseline_sha256};
  });
  const touched_paths = changedPaths(root, run.history[0].git_sha);
  return {change_id: run.change_id, head_sha: gitHead(root), living_spec_refs, impact: {touched_paths}};
}

/** Records the reconciliation check that every path to READY_TO_SHIP must present. */
export function saveReconcilePrepare(root: string, run: WorkflowRun) {
  const proposal = reconcileProposal(root, run);
  if (!proposal.head_sha) blocked('HEAD_REQUIRED', 'Commit the project before preparing reconciliation');
  const receipt = saveQualityReceipt(root, run, RECONCILE_PREPARE, {...proposal, status: 'PASS', exitCode: 0,
    worktree_digest: computeWorktreeStateDigest(root)});
  return {receipt, path: join(root, 'changes', run.change_id, 'evidence', RECONCILE_PREPARE + '.json')};
}

export function gateEvidence(root: string, run: WorkflowRun, to: WorkflowState) {
  const names = [...requiredGateReceipts(run.state,to,run.risk_tier), ...(to === 'READY_TO_SHIP' ? [RECONCILE_PREPARE] : [])];
  if (!names.length) return {};
  const bindings: Record<string,string> = {};
  const head = gitHead(root);
  const digest = computeWorktreeStateDigest(root);
  for (const name of names) {
    const receipt = readQualityReceipt(root,run,name);
    if (receipt.head_sha !== head || receipt.worktree_digest !== digest) blocked('STALE_GATE_EVIDENCE',name);
    if (name === 'verify') {
      cleanHead(root);
      const commands = effectiveChecks(root,run);
      const calibration = verifiedCalibration(root,resolve(import.meta.dirname,'../..'),commands);
      const rows = receipt.checks;
      if (!calibration || receipt.gate_calibration_verified !== true || calibration.hash !== receipt.gate_calibration_sha256 ||
          receipt.exit_predicate_sha256 !== jcsSha256(run.exit_predicate ?? null) || !Array.isArray(rows) ||
          !commands.every(cmd => rows.some(row => row?.name === 'test' && row.exitCode === 0 && row.detail?.exit_code === 0 &&
            row.detail.command === scrubSecrets(cmd) && row.gate_id === calibration.commands.get(cmd)))) blocked('UNCALIBRATED_GATE',name);
      if (receipt.dependency_digest !== computeDependencyDigest(root)) blocked('STALE_GATE_EVIDENCE',name);
    }
    if (name.startsWith('eval-')) {
      const phase = name.slice(5);
      const inputs = reviewInputs(root,run,phase).digest;
      const rows = receipt.evaluators;
      const roles = reviewerRoles(run,phase);
      if (receipt.review_inputs_sha256 !== inputs || !Array.isArray(rows) || rows.length !== roles.length ||
          !roles.every(role => rows.some(row => validPerspectiveReview(row,role,phase,inputs)))) blocked('PERSPECTIVE_INCOMPLETE',name);
      if (receipt.independence !== evaluatorIndependence(rows,receipt.author_model_family,allowSingleVendorFallback(root))) {
        blocked('EVALUATOR_NOT_INDEPENDENT',name);
      }
    }
    if (name === RECONCILE_PREPARE && (!Array.isArray(receipt.living_spec_refs) || receipt.living_spec_refs.some(ref => ref?.changed !== false) ||
        jcsSha256(receipt.living_spec_refs) !== jcsSha256(reconcileProposal(root,run).living_spec_refs))) blocked('RECONCILIATION_REQUIRED',name);
    if (name === 'interrogate' && (!Array.isArray(receipt.findings) || receipt.findings.some(row => row.blocking !== false))) blocked('BLOCKING_FINDINGS',name);
    const content = JSON.stringify(receipt)+'\n';
    const hash = sha256Hex(content);
    const archive = join(root,'changes',run.change_id,'evidence',hash+'.json');
    if (!existsSync(archive)) writeAtomic(archive,content);
    bindings[name]=hash;
  }
  return bindings;
}
