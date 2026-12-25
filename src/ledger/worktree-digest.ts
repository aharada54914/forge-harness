import { windowsIndex } from '../hostgen/windows-path.ts';
import { execFileSync } from 'node:child_process';
import { gitWorktree } from './git-head.ts';
import { hash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, ForgeError } from '../contracts.ts';
import { sha256Hex } from '../pure/jcs.ts';
import { withChangeLock } from './epoch-store.ts';

// These are POSIX ERE fragments, shared with Seatbelt. Anchoring at the project
// root distinguishes generated control-plane paths from ordinary nested names.
// Vite and Vitest rewrite their caches on every run. Like the other paths here, a check cannot read them.
const testCache = 'node_modules/[.](vite|vitest-cache)';
const excludedPaths = [
  '(.*/)?' + testCache,
  '(.*/)?([.]git|[.]DS_Store|[.]env[^/]*)',
  '[.]forge/(run|cache|bin|staged-plugins|evidence)',
  'changes/CHG-[0-9]+/([.]epochs|state[.]lock|evidence|reviews|state[.]json|decisions[.]tsv|trail-audit(-input)?[.]json|transcript[.]jsonl)',
].join('|');
const scopePattern = '(' + excludedPaths + ')(/|$)';
const excluded = new RegExp('^' + scopePattern, process.platform === 'win32' ? 'i' : '');
export const toPosix = (p: string): string => p.split(path.sep).join('/');
const testCachePath = new RegExp('(^|/)' + testCache + '$');
export const excludedWorktreeInput = (rel: string) => excluded.test(toPosix(rel));

export function seatbeltInputMask(root: string): string {
  return '(deny file-read-data (regex (string-append "^" (regex-quote ' + JSON.stringify(root) + ') #"/' + scopePattern + '")))';
}

type FileStamp = Pick<fs.BigIntStats, 'dev' | 'ino' | 'mode' | 'size' | 'mtimeNs' | 'ctimeNs'>;
type HashCache = {entries: Map<string, FileStamp & {sha256: string}>; limit: number};
const fileHashes: HashCache = {entries: new Map(), limit: 8192};
const dependencyHashes: HashCache = {entries: new Map(), limit: 262144};

const cacheCutoff = () => BigInt(Date.now() - 2000) * 1_000_000n;

function contentHash(file: string, stat: fs.BigIntStats, cache = fileHashes) {
  // Multiple writes can share a kernel timestamp tick. Cache only settled inode stamps.
  if (stat.ctimeNs >= cacheCutoff()) return sha256Hex(fs.readFileSync(file));
  const cached = cache.entries.get(file);
  if (cached && cached.dev === stat.dev && cached.ino === stat.ino && cached.mode === stat.mode &&
      cached.size === stat.size && cached.mtimeNs === stat.mtimeNs && cached.ctimeNs === stat.ctimeNs) return cached.sha256;
  const sha256 = sha256Hex(fs.readFileSync(file));
  if (!cached && cache.entries.size >= cache.limit) cache.entries.delete(cache.entries.keys().next().value!);
  const {dev, ino, mode, size, mtimeNs, ctimeNs} = stat;
  cache.entries.set(file, {dev, ino, mode, size, mtimeNs, ctimeNs, sha256});
  return sha256;
}

export function regularFileDigest(file: string): string {
  const stat = fs.lstatSync(file, {bigint:true});
  if (!stat.isFile()) throw new ForgeError('UNSUPPORTED_WORKTREE_ENTRY', EXIT_CODES.BLOCKED, file);
  return contentHash(file, stat);
}

const LOCKFILES = ['Cargo.lock', 'Gemfile.lock', 'Pipfile.lock', 'bun.lock', 'bun.lockb', 'composer.lock', 'deno.lock',
  'go.sum', 'npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'poetry.lock', 'uv.lock', 'yarn.lock'];

/** Resolve before hashing or copying. Alias spelling and checkout location are not inputs. */
export function inputSymlinkTarget(root: string, rel: string): string {
  const code = rel.split('/').includes('node_modules') ? 'EXTERNAL_DEPENDENCY_DIRECTORY' : 'EXTERNAL_WORKTREE_SYMLINK';
  let target: string;
  try { target = toPosix(path.relative(root, fs.realpathSync.native(path.join(root, rel)))); }
  catch { throw new ForgeError(code, EXIT_CODES.BLOCKED, rel); }
  if (target === '..' || target.startsWith('../') || path.isAbsolute(target) || excludedWorktreeInput(target)) {
    throw new ForgeError(code, EXIT_CODES.BLOCKED, rel);
  }
  return target;
}

type Rows = {entries: string[]; targets: Set<string>; testCache?: boolean};
const rows = (): Rows => ({entries: [], targets: new Set()});

// Include the observable contents of each linked target even when a dependency
// points into the workspace or a workspace link points into installed packages.
function fingerprintTarget(root: string, rel: string, result: Rows) {
  if (result.targets.has(rel) || excludedWorktreeInput(rel)) return;
  result.targets.add(rel);
  const file = path.join(root, rel);
  const stat = fs.lstatSync(file, {bigint:true});
  if (stat.isDirectory()) {
    result.entries.push(JSON.stringify(['target', rel, 'directory', Number(stat.mode & 0o777n)]));
    for (const name of fs.readdirSync(file)) fingerprintTarget(root, path.posix.join(rel, name), result);
  } else if (stat.isSymbolicLink()) {
    const target = inputSymlinkTarget(root, rel);
    result.entries.push(JSON.stringify(['target', rel, 'link', target]));
    fingerprintTarget(root, target, result);
  } else if (stat.isFile()) {
    result.entries.push(JSON.stringify(['target', rel, Number(stat.mode & 0o777n), contentHash(file, stat, dependencyHashes)]));
  } else throw new ForgeError('UNSUPPORTED_WORKTREE_ENTRY', EXIT_CODES.BLOCKED, rel);
}

type ObservedInputs = Map<string, {stat: FileStamp; target?: string}>;

function unchangedInputs(inputs: ObservedInputs) {
  for (const [file, {stat,target}] of inputs) {
    const now = fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
    if (!now || now.dev !== stat.dev || now.ino !== stat.ino || now.mode !== stat.mode ||
        now.size !== stat.size || now.ctimeNs !== stat.ctimeNs || now.mtimeNs !== stat.mtimeNs ||
        target !== undefined && fs.realpathSync.native(file) !== target) return false;
  }
  return true;
}

function scanTree(root: string, dir: string, prefix: string, work?: Rows, deps?: Rows, insideModules = false, observed?: ObservedInputs) {
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    const rel = path.posix.join(prefix, entry.name);
    if (excludedWorktreeInput(rel)) {
      if (deps && testCachePath.test(rel)) deps.testCache = true;
      continue;
    }
    const file = path.join(dir, entry.name);
    const modules = insideModules || entry.name === 'node_modules';
    const workRows = modules ? undefined : work;
    const depRows = modules || LOCKFILES.includes(entry.name) ? deps : undefined;
    if (modules && !deps) continue;
    if (entry.name === 'node_modules' && !entry.isDirectory() && !entry.isSymbolicLink()) {
      throw new ForgeError('EXTERNAL_DEPENDENCY_DIRECTORY', EXIT_CODES.BLOCKED, rel);
    }
    if (entry.isDirectory()) {
      const stat = fs.lstatSync(file,{bigint:true});
      observed?.set(file,{stat});
      if (workRows || depRows) {
        const row = JSON.stringify([rel, 'directory', Number(stat.mode & 0o777n)]);
        workRows?.entries.push(row);
        depRows?.entries.push(row);
      }
      scanTree(root, file, rel, workRows, deps, modules, observed);
      continue;
    }
    if (!workRows && !depRows) continue;
    let row: string;
    if (entry.isSymbolicLink()) {
      const target = inputSymlinkTarget(root, rel);
      observed?.set(file,{stat:fs.lstatSync(file,{bigint:true}),target:path.join(root,target)});
      row = JSON.stringify([rel, 'link', target]);
      if (workRows) fingerprintTarget(root, target, workRows);
      if (depRows) fingerprintTarget(root, target, depRows);
    } else if (entry.isFile()) {
      const stat = fs.lstatSync(file, {bigint:true});
      observed?.set(file,{stat});
      row = JSON.stringify([rel, Number(stat.mode & 0o777n), contentHash(file, stat, depRows ? dependencyHashes : fileHashes)]);
    } else throw new ForgeError('UNSUPPORTED_WORKTREE_ENTRY', EXIT_CODES.BLOCKED, rel);
    workRows?.entries.push(row);
    depRows?.entries.push(row);
  }
}

const hashRows = (result: Rows) => sha256Hex(result.entries.sort().join('\n'));

/** Includes the exact project files available to a mutation trial, excluding Git metadata. */
export function computeInputContentDigests(repoRoot: string) {
  const root = fs.realpathSync.native(repoRoot);
  const work = rows(), deps = rows();
  scanTree(root, root, '', work, deps);
  return {worktree:hashRows(work), dependencies:hashRows(deps)};
}

/** Installed dependencies and workspace lockfiles bind the execution environment of a proof. */
export function computeDependencyDigest(repoRoot: string): string {
  const deps = rows();
  const root = fs.realpathSync.native(repoRoot);
  scanTree(root, root, '', undefined, deps);
  return hashRows(deps);
}

// Only the parent verifier can associate a private checkout with its sibling Git directory.
const verificationMetadata = new Map<string,string>();
export async function withVerificationMetadata<T>(cwd: string, dir: string, fn: (cwd: string) => Promise<T>) {
  const root = fs.realpathSync.native(cwd);
  verificationMetadata.set(root,fs.realpathSync.native(dir));
  try { return await fn(root); } finally { verificationMetadata.delete(root); }
}

// Keep only the current project and installation. Recheck every file and directory
// synchronously, including directory membership and the resolution of symbolic links.
/** contentDigest omits the commit and the index, so it is equal before and after a commit of the same files. */
type Fingerprint = {head:string; digest:string; contentDigest:string; dependencyDigest:string | undefined;
  /** The project holds a test cache that is not part of any digest. */
  testCache:boolean};
const snapshots = new Map<string,{index:string; result:Fingerprint; inputs:ObservedInputs}>();

// Compared with staging an empty blob, intent-to-add has the same ls-files entry
// but is absent from a cached diff against the empty tree.
const emptyObjects = ['sha1', 'sha256'].map(algorithm => ({
  blob: Buffer.from(' ' + hash(algorithm, 'blob 0\0', 'hex') + ' 0\t'),
  tree: hash(algorithm, 'tree 0\0', 'hex'),
}));

function stagedIndexDigest(root: string, indexPath: string) {
  const stat = fs.lstatSync(indexPath, {throwIfNoEntry:false});
  if (stat && (!stat.isFile() || fs.realpathSync.native(indexPath) !== indexPath)) {
    throw new ForgeError('INVALID_GIT_METADATA', EXIT_CODES.BLOCKED, 'Invalid Git index path');
  }
  const defaultPath = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files','Git','cmd') : '/usr/bin:/bin';
  const index = indexPath === path.join(root,'.git','index') ? windowsIndex(root) : undefined;
  const location = index?.args ?? ['-C',root,'--git-dir',path.dirname(indexPath),'--work-tree',root];
  const git = (...args: string[]) => execFileSync('git', [
    ...location, '--no-optional-locks',
    '-c', 'core.fsmonitor=false', ...args,
  ], {cwd:index?.cwd, env:{...process.env, PATH:[process.env.PATH, defaultPath].filter(Boolean).join(path.delimiter), GIT_INDEX_FILE:index?.index ?? indexPath},
    stdio:['ignore','pipe','pipe'], maxBuffer:256 * 1024 * 1024});
  try {
    const entries = git('ls-files', '--full-name', '--stage', '-v', '-z');
    const hashLength = entries.indexOf(32, 9) - 9; // "H 100644 <oid> 0\t<path>\0"
    const empty = emptyObjects.find(({blob}) => blob.length === hashLength + 4 && entries.includes(blob));
    if (!empty) return sha256Hex(entries);
    const staged = git('diff', '--cached', '--name-only', '-z', '--no-renames', '--no-ext-diff',
      '--ignore-submodules=none', '--ita-invisible-in-index', '-O/dev/null', empty.tree, '--');
    return sha256Hex(sha256Hex(entries) + sha256Hex(staged));
  } catch {
    throw new ForgeError('INVALID_GIT_METADATA', EXIT_CODES.BLOCKED, 'Cannot read staged Git entries');
  }
}

export function worktreeFingerprint(cwd: string, includeDependencies = false) {
  const copy = fs.realpathSync.native(cwd);
  const privateDir = verificationMetadata.get(copy);
  const {root,dir,linked,head} = privateDir ? {
    root:copy, dir:privateDir, linked:false,
    head:() => execFileSync('git',['--git-dir',privateDir,'--work-tree',copy,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),
  } : gitWorktree(copy);
  const indexPath = linked ? path.resolve(execFileSync('git',['-C',root,'rev-parse','--path-format=absolute','--git-path','index'],{encoding:'utf8'}).trim()) : path.join(dir, 'index');
  const indexHash = () => stagedIndexDigest(root, indexPath);
  for (let attempt = 0; attempt < 2; attempt++) {
    const headSha = head(), index = indexHash();
    const prior = includeDependencies && snapshots.get(root);
    if (prior && prior.result.head === headSha && prior.index === index && unchangedInputs(prior.inputs) &&
        headSha === head() && index === indexHash()) return {...prior.result};
    const cutoff = cacheCutoff();
    const work = rows(), deps = includeDependencies ? rows() : undefined;
    const observed: ObservedInputs | undefined = includeDependencies ? new Map([[root,{stat:fs.lstatSync(root,{bigint:true})}]]) : undefined;
    scanTree(root, root, '', work, deps, false, observed);
    if (headSha === head() && index === indexHash() && (!observed || unchangedInputs(observed))) {
      const result = {head:headSha, digest:sha256Hex([headSha,index,...work.entries.sort()].join('\n')), contentDigest:hashRows(work),
        dependencyDigest:deps && hashRows(deps), testCache:deps?.testCache === true};
      if (observed && [...observed.values()].every(({stat}) => stat.ctimeNs < cutoff)) {
        if (!snapshots.has(root) && snapshots.size >= 2) snapshots.delete(snapshots.keys().next().value!);
        snapshots.set(root,{index,result,inputs:observed});
      }
      return {...result};
    }
  }
  throw new ForgeError('WORKTREE_INDEX_CHANGED', EXIT_CODES.BLOCKED, 'Git HEAD or index changed during both scans');
}

export function computeWorktreeStateDigest(cwd: string): string {
  return worktreeFingerprint(cwd).digest;
}

// ---------------------------------------------------------------------------------------------------
// decisions.tsv — append-only decision trail (design/01 §2, specs/01 §3.4)
// ---------------------------------------------------------------------------------------------------

export const DECISION_COLUMNS = ['ts', 'run_id', 'phase', 'decision', 'why', 'evidence', 'result'] as const;
const HEADER = `${DECISION_COLUMNS.join('\t')}\n`;
const FORMULA_LEAD = /^[=+\-@"]/;

/** Escapes \ TAB CR LF reversibly, then prefixes formula-leading cells with ' (CSV/TSV injection). */
export function neutralizeTsvCell(cell: string): string {
  const escaped = String(cell)
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return FORMULA_LEAD.test(escaped) ? `'${escaped}` : escaped;
}

const UNESCAPES: Record<string, string> = { '\\': '\\', t: '\t', r: '\r', n: '\n' };

function unescapeCell(cell: string): string {
  return cell.replace(/\\([\\trn])/g, (_m, c: string) => UNESCAPES[c]);
}

const SECRET_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['github-token', /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/],
  ['connection-string-password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:(?!\[REDACTED\]@)[^\s@/]+@/i],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
];

function assertNoSecrets(values: string[]): void {
  for (const v of values) {
    for (const [name, re] of SECRET_PATTERNS) {
      if (re.test(v)) throw new ForgeError('SECRET_DETECTED', EXIT_CODES.FAIL, `decision row contains a ${name}; row not written`);
    }
  }
}

export function assertDecisionCellsSafe(cells: string[]): void {
  if (cells.some((c) => typeof c !== 'string')) {
    throw new ForgeError('INVALID_DECISION_ROW', EXIT_CODES.FAIL, 'every decision column must be a string');
  }
  assertNoSecrets(cells);
}

function decisionsPath(repoRoot: string, changeId: string): string {
  if (!/^CHG-[0-9]{3,}$/.test(changeId)) {
    throw new ForgeError('INVALID_CHANGE_ID', EXIT_CODES.FAIL, `change id must match CHG-NNN: ${changeId}`);
  }
  return path.join(path.resolve(repoRoot), 'changes', changeId, 'decisions.tsv');
}

/** Atomic append: temp file holding existing bytes + new row -> fsync -> rename, under the change lock. */
export function appendDecisionRow(
  repoRoot: string,
  changeId: string,
  row: { run_id: string; phase: string; decision: string; why: string; evidence: string; result: string },
): void {
  const file = decisionsPath(repoRoot, changeId);
  const cells = [row.run_id, row.phase, row.decision, row.why, row.evidence, row.result];
  assertDecisionCellsSafe(cells);
  const line = [new Date().toISOString(), ...cells].map(neutralizeTsvCell).join('\t') + '\n';

  withChangeLock(repoRoot, changeId, () => {
    let existing: string;
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      existing = HEADER;
    }
    if (!existing.startsWith(HEADER) || !existing.endsWith('\n')) {
      throw new ForgeError('CONTROL_PLANE_TAMPERING', EXIT_CODES.BLOCKED, 'decisions.tsv header or row framing was altered');
    }
    const tmp = `${file}.tmp-${randomUUID()}`;
    const fd = fs.openSync(tmp, 'wx', 0o644);
    try {
      fs.writeFileSync(fd, existing + line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, file);
      if (process.env.FORGE_SESSION_EVENTS === '1') {
        process.stderr.write(JSON.stringify({type: 'forge.decision', change_id: changeId, ...row}) + '\n');
      }
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  });
}

export function readDecisionRows(repoRoot: string, changeId: string): Array<Record<string, string>> {
  let text: string;
  try {
    text = fs.readFileSync(decisionsPath(repoRoot, changeId), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const [header, ...rows] = text.split('\n').filter((l) => l.length > 0);
  const keys = header.split('\t');
  return rows.map((r) => {
    const cells = r.split('\t');
    return Object.fromEntries(keys.map((k, i) => [k, unescapeCell(cells[i] ?? '')]));
  });
}
