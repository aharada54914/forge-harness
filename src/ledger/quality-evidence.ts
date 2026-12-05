import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, lstatSync, readdirSync, readlinkSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ForgeError, type WorkflowRun, type WorkflowState } from '../contracts.ts';
import { git, gitHead, readYamlFile, sha256File, writeAtomic } from '../packs/support.ts';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { requiredGateReceipts } from '../pure/transitions.ts';
import { excludedWorktreeInput, computeWorktreeStateDigest } from './worktree-digest.ts';
import { verifiedCalibrationHash } from './gate-calibration.ts';

type Fields = Record<string, unknown>;
function blocked(code: string, detail: string): never { throw new ForgeError(code, 2, detail); }

function local(root: string, name: string) {
  const path = resolve(root, name);
  if (!path.startsWith(realpathSync(root) + sep) || realpathSync(path) !== path ||
      relative(root, path).split(sep).some(p => p.startsWith('.env'))) {
    blocked('INVALID_REVIEW_INPUT', name);
  }
  return path;
}

export function reviewInputs(root: string, run: WorkflowRun, phase: string) {
  const dir = 'changes/' + run.change_id;
  const request = local(root, dir + '/change.yaml');
  const data = readYamlFile(request) as {living_spec_refs: {path: string; baseline_sha256: string}[]};
  const files = new Set([request, local(root, dir + '/exit-predicate.json')]);
  for (const ref of data.living_spec_refs) {
    const file = local(root, ref.path);
    if (sha256File(file) !== ref.baseline_sha256) blocked('SPEC_DRIFT', ref.path);
    files.add(file);
  }
  if (existsSync(join(root, 'domain/domain.yaml'))) files.add(local(root, 'domain/domain.yaml'));
  const digest = jcsSha256({run_id:run.run_id, phase, head:gitHead(root),
    tree: git(root, ['rev-parse', 'HEAD^{tree}']).out,
    files:[...files].sort().map(file => [relative(root, file), sha256File(file)])});
  return {digest, files};
}

export function reviewerRoles(run: WorkflowRun, phase: string) {
  const stem = phase === 'spec' ? 'spec-reviewer' : phase === 'gate' ? 'gate-evaluator' : 'visual-reviewer';
  return phase === 'visual' ? [stem] : run.risk_tier === 'tier-2' ? [stem+'-a',stem+'-b'] : [stem+'-a'];
}

export function validPerspectiveReview(row: Fields, role: string, phase: string, digest: string) {
  if (row.role !== role || row.review_inputs_sha256 !== digest || row.verdict !== 'PASS' ||
      typeof row.digest_before !== 'string' || !/^[a-f0-9]{64}$/.test(row.digest_before) || row.digest_before !== row.digest_after) return false;
  const perspective = row.perspectives as Fields | undefined;
  const count = phase === 'spec' ? 6 : phase === 'gate' ? 5 : 0;
  return Array.from({length:count}, (_, i) => (phase === 'spec' ? 'P' : 'G')+(i+1)).every(key =>
    perspective?.[key] === 'PASS' || (perspective?.[key] as Fields | undefined)?.status === 'PASS');
}

/** The checkout owns its index, refs and object database. Checks cannot write to the source repository. */
export async function inCheckCheckout<T>(root: string, head: string, files: Set<string>, fn: (cwd: string) => Promise<T>) {
  const temp = mkdtempSync(join(tmpdir(), 'forge-evaluator-'));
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
    if (!existsSync(join(cwd,'node_modules')) && existsSync(join(root,'node_modules'))) {
      const modules = join(root, 'node_modules');
      if (realpathSync(modules) !== modules) blocked('EXTERNAL_DEPENDENCY_DIRECTORY', modules);
      cpSync(modules, join(cwd, 'node_modules'), {
        recursive: true,
        verbatimSymlinks: true,
        filter: path => !relative(modules, path).split(sep).some(part => part.startsWith('.env')),
      });
    }
    return await fn(cwd);
  } finally { rmSync(temp, {recursive:true,force:true}); }
}

/** A private index and refs preserve Git semantics. The kernel only permits reads of the shared objects. */
function verificationGit(root: string, cwd: string, head: string) {
  const source = join(root,'.git');
  const dest = join(cwd,'.git');
  const ordinary = lstatSync(source).isDirectory() &&
    !['reftable','commondir','shallow','objects/info/alternates'].some(name => existsSync(join(source,name))) &&
    !readdirSync(source).some(name => name.startsWith('sharedindex.')) &&
    head.length === 40;
  if (!ordinary) {
    execFileSync('git',['clone','--quiet','--no-local','--no-checkout','--',root,cwd],{stdio:'pipe',timeout:60000});
    // A linked worktree can be on a different branch than the clone's default HEAD.
    execFileSync('git',['-C',cwd,'update-ref','--no-deref','HEAD',head],{stdio:'pipe',timeout:60000});
    const index = execFileSync('git',['-C',root,'rev-parse','--path-format=absolute','--git-path','index'],{encoding:'utf8'}).trim();
    if (existsSync(index)) copyFileSync(index,join(dest,'index'));
    for (const name of readdirSync(dirname(index)).filter(n => /^sharedindex\.[a-f0-9]+$/.test(n))) {
      copyFileSync(join(dirname(index),name),join(dest,name));
    }
    return [];
  }
  const objects = join(source,'objects');
  if (realpathSync(objects) !== objects) blocked('INVALID_OBJECT_DIRECTORY',objects);
  mkdirSync(join(dest,'objects/info'),{recursive:true});
  mkdirSync(join(dest,'refs'),{recursive:true});
  for (const name of ['HEAD','index','packed-refs','refs']) {
    const from = join(source,name);
    if (existsSync(from)) cpSync(from,join(dest,name),{recursive:true,verbatimSymlinks:true});
  }
  writeFileSync(join(dest,'objects/info/alternates'),objects+'\n');
  return [objects];
}

function copyWorkingInputs(from: string, to: string, prefix = '') {
  for (const entry of readdirSync(from,{withFileTypes:true})) {
    const name = entry.name, rel = prefix + name;
    if (name.startsWith('.env') || name !== 'node_modules' && excludedWorktreeInput(rel,name)) continue;
    const input = join(from,name), out = join(to,name);
    if (entry.isDirectory()) {
      mkdirSync(out,{mode:0o700});
      copyWorkingInputs(input,out,rel+'/');
      chmodSync(out,lstatSync(input).mode & 0o777);
    } else if (entry.isFile()) copyFileSync(input,out);
    else if (entry.isSymbolicLink()) symlinkSync(readlinkSync(input),out);
    else blocked('UNSUPPORTED_WORKTREE_ENTRY',rel);
  }
}

/** Give tests a writable copy of the current inputs, including unstaged edits and deletions. */
export async function inVerificationCopy<T>(root: string, head: string, fn: (cwd: string, objectDirs: string[]) => Promise<T>) {
  root = realpathSync(root);
  const cwd = mkdtempSync(join(tmpdir(), 'forge-verify-'));
  try {
    const objects = verificationGit(root,cwd,head);
    copyWorkingInputs(root,cwd);
    return await fn(cwd,objects);
  } finally { rmSync(cwd,{recursive:true,force:true}); }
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
    ...(run?.spec_baseline_sha256 && {spec_baseline_sha256:run.spec_baseline_sha256})};
  const receipt = {...body, evidence_sha256:jcsSha256(body)};
  const dir = run ? join(root,'changes',run.change_id,'evidence') : join(root,'.forge/evidence');
  mkdirSync(dir,{recursive:true});
  if (realpathSync(dir) !== join(realpathSync(root),relative(root,dir))) blocked('INVALID_EVIDENCE_PATH',dir);
  writeAtomic(join(dir,(!run && name === 'verify' ? 'last-verify' : name)+'.json'),JSON.stringify(receipt)+'\n');
  return receipt;
}

export function readQualityReceipt(root: string, run: WorkflowRun, name: string): Fields {
  const file = join(root,'changes',run.change_id,'evidence',name+'.json');
  if (!existsSync(file)) blocked('GATE_EVIDENCE_REQUIRED',name);
  const value = JSON.parse(readFileSync(local(root,file),'utf8')) as Fields;
  const {evidence_sha256,...body} = value;
  if (evidence_sha256 !== jcsSha256(body) || body.change_id !== run.change_id || body.run_id !== run.run_id ||
      body.status !== 'PASS' || body.spec_baseline_sha256 !== run.spec_baseline_sha256 ||
      body.source_command !== (name.startsWith('eval-') ? 'eval' : name)) blocked('GATE_EVIDENCE_INVALID',name);
  return value;
}

export function gateEvidence(root: string, run: WorkflowRun, to: WorkflowState) {
  const names = requiredGateReceipts(run.state,to,run.risk_tier);
  if (!names.length) return {};
  const bindings: Record<string,string> = {};
  const head = gitHead(root);
  const digest = computeWorktreeStateDigest(root);
  for (const name of names) {
    const receipt = readQualityReceipt(root,run,name);
    if (receipt.head_sha !== head || receipt.worktree_digest !== digest) blocked('STALE_GATE_EVIDENCE',name);
    if (name === 'verify') {
      cleanHead(root);
      const calibration = verifiedCalibrationHash(root,resolve(import.meta.dirname,'../..'));
      if (!calibration || receipt.gate_calibration_verified !== true || calibration !== receipt.gate_calibration_sha256) blocked('UNCALIBRATED_GATE',name);
    }
    if (name.startsWith('eval-')) {
      const phase = name.slice(5);
      const inputs = reviewInputs(root,run,phase).digest;
      const rows = receipt.evaluators;
      const roles = reviewerRoles(run,phase);
      if (receipt.review_inputs_sha256 !== inputs || !Array.isArray(rows) || rows.length !== roles.length ||
          !roles.every(role => rows.some(row => validPerspectiveReview(row,role,phase,inputs)))) blocked('PERSPECTIVE_INCOMPLETE',name);
    }
    if (name === 'interrogate' && (!Array.isArray(receipt.findings) || receipt.findings.some(row => row.blocking !== false))) blocked('BLOCKING_FINDINGS',name);
    const content = JSON.stringify(receipt)+'\n';
    const hash = sha256Hex(content);
    const archive = join(root,'changes',run.change_id,'evidence',hash+'.json');
    if (!existsSync(archive)) writeAtomic(archive,content);
    bindings[name]=hash;
  }
  return bindings;
}
