import { execFileSync } from 'node:child_process';
import { gitWorktree } from './git-head.ts';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, ForgeError } from '../contracts.ts';
import { sha256Hex } from '../pure/jcs.ts';
import { withChangeLock } from './epoch-store.ts';

// These generated outputs have their own integrity checks and cannot participate in the
// digest their writers attest. Keep declarations, specs, host adapters and unknown files.
export function excludedWorktreeInput(rel: string, name: string): boolean {
  return name === '.git' || name === 'node_modules' || name === '.DS_Store' ||
    /^\.forge\/(?:run|cache|bin|staged-plugins)$/.test(rel) ||
    /^\.forge\/evidence\/(?:verify|last-verify)\.json$/.test(rel) ||
    /^changes\/CHG-\d+\/(?:\.epochs|state\.lock|evidence|reviews|state\.json|decisions\.tsv|trail-audit(?:-input)?\.json|transcript\.jsonl)$/.test(rel);
}

type FileStamp = Pick<fs.BigIntStats, 'dev' | 'ino' | 'mode' | 'size' | 'mtimeNs' | 'ctimeNs'>;
type HashCache = {entries: Map<string, FileStamp & {sha256: string}>; limit: number};
const fileHashes: HashCache = {entries: new Map(), limit: 8192};
const dependencyHashes: HashCache = {entries: new Map(), limit: 262144};

function contentHash(file: string, stat: fs.BigIntStats, cache = fileHashes) {
  const cached = cache.entries.get(file);
  if (cached && cached.dev === stat.dev && cached.ino === stat.ino && cached.mode === stat.mode &&
      cached.size === stat.size && cached.mtimeNs === stat.mtimeNs && cached.ctimeNs === stat.ctimeNs) return cached.sha256;
  const sha256 = sha256Hex(stat.isSymbolicLink() ? fs.readlinkSync(file, {encoding:'buffer'}) : fs.readFileSync(file));
  if (!cached && cache.entries.size >= cache.limit) cache.entries.delete(cache.entries.keys().next().value!);
  const {dev, ino, mode, size, mtimeNs, ctimeNs} = stat;
  cache.entries.set(file, {dev, ino, mode, size, mtimeNs, ctimeNs, sha256});
  return sha256;
}

const LOCKFILES = ['Cargo.lock', 'Gemfile.lock', 'Pipfile.lock', 'bun.lock', 'bun.lockb', 'composer.lock', 'deno.lock',
  'go.sum', 'npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'poetry.lock', 'uv.lock', 'yarn.lock'];

function checkDependencyLink(root: string, file: string, rel: string) {
  const target = path.relative(root, fs.realpathSync(file));
  const parts = target.split(path.sep);
  if (!target || parts[0] === '..' || path.isAbsolute(target) || parts.some((part, i) =>
    part.startsWith('.env') || part !== 'node_modules' && excludedWorktreeInput(parts.slice(0,i+1).join('/'),part))) {
    throw new ForgeError('EXTERNAL_DEPENDENCY_DIRECTORY',EXIT_CODES.BLOCKED,rel);
  }
  return target;
}

// A workspace link also exposes the contents of its target as dependency inputs.
function fingerprintWorkspaceTarget(root: string, rel: string, deps: string[], seen: Set<string>) {
  if (seen.has(rel) || rel.split(path.sep).includes('node_modules')) return;
  seen.add(rel);
  const file = path.join(root, rel);
  const name = path.basename(rel);
  if (name.startsWith('.env') || excludedWorktreeInput(rel, name))
    throw new ForgeError('UNSUPPORTED_WORKSPACE_DEPENDENCY', EXIT_CODES.BLOCKED, rel);
  const stat = fs.lstatSync(file, {bigint:true});
  if (stat.isDirectory()) {
    deps.push(JSON.stringify([rel, 'directory', Number(stat.mode & 0o777n)]));
    for (const child of fs.readdirSync(file)) fingerprintWorkspaceTarget(root, path.join(rel, child), deps, seen);
  } else if (stat.isFile() || stat.isSymbolicLink()) {
    deps.push(JSON.stringify([rel, stat.isSymbolicLink() ? 'link' : Number(stat.mode & 0o777n), contentHash(file,stat,dependencyHashes)]));
    if (stat.isSymbolicLink()) fingerprintWorkspaceTarget(root, checkDependencyLink(root,file,rel), deps, seen);
  } else throw new ForgeError('UNSUPPORTED_WORKTREE_ENTRY', EXIT_CODES.BLOCKED, rel);
}

// Share directory enumeration and lockfile reads when verification needs both digests.
function scanTree(root: string, dir: string, prefix: string, work?: string[], deps?: string[], insideModules = false, workspaceTargets = new Set<string>()) {
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    const name = entry.name;
    const rel = prefix + name;
    const file = path.join(dir, name);
    if (name === 'node_modules') {
      if (!deps) continue;
      if (!entry.isDirectory()) throw new ForgeError('EXTERNAL_DEPENDENCY_DIRECTORY',EXIT_CODES.BLOCKED,rel);
      deps.push(JSON.stringify([rel, 'directory', fs.statSync(file).mode & 0o777]));
      scanTree(root, file, rel + '/', undefined, deps, true, workspaceTargets);
      continue;
    }
    if (!insideModules && excludedWorktreeInput(rel, name)) continue;
    if (name.startsWith('.env')) {
      if (work || insideModules) throw new ForgeError('ENV_FILE_PRESENT', EXIT_CODES.BLOCKED, 'Cannot fingerprint an environment file');
      continue;
    }
    if (entry.isDirectory()) {
      if (insideModules) deps!.push(JSON.stringify([rel, 'directory', fs.statSync(file).mode & 0o777]));
      scanTree(root, file, rel + '/', work, deps, insideModules, workspaceTargets);
      continue;
    }
    const dependency = deps && (insideModules || LOCKFILES.includes(name));
    if (!work && !dependency) continue;
    const stat = fs.lstatSync(file, {bigint:true});
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new ForgeError('UNSUPPORTED_WORKTREE_ENTRY',EXIT_CODES.BLOCKED,rel);
    if (dependency && stat.isSymbolicLink()) {
      if (!insideModules) throw new ForgeError('UNSUPPORTED_DEPENDENCY_LOCKFILE',EXIT_CODES.BLOCKED,rel);
      fingerprintWorkspaceTarget(root,checkDependencyLink(root,file,rel),deps,workspaceTargets);
    }
    const mode = stat.isSymbolicLink() ? 'link' : Number(stat.mode & 0o777n);
    const row = JSON.stringify([rel, mode, contentHash(file,stat,dependency ? dependencyHashes : fileHashes)]);
    work?.push(row);
    if (dependency) deps!.push(row);
  }
}

/** Installed dependencies and workspace lockfiles bind the execution environment of a proof. */
export function computeDependencyDigest(repoRoot: string): string {
  const rows: string[] = [];
  const root = fs.realpathSync(repoRoot);
  scanTree(root, root, '', undefined, rows);
  return sha256Hex(rows.sort().join('\n'));
}

export function worktreeFingerprint(cwd: string, includeDependencies = false) {
  const {root,dir,linked,head} = gitWorktree(cwd);
  const indexPath = linked ? execFileSync('git',['-C',root,'rev-parse','--path-format=absolute','--git-path','index'],{encoding:'utf8'}).trim() : path.join(dir, 'index');
  const indexHash = () => {
    const stat = fs.lstatSync(indexPath, {bigint:true, throwIfNoEntry:false});
    if (!stat) return 'absent';
    if (!stat.isFile() || fs.realpathSync.native(indexPath) !== indexPath) {
      throw new ForgeError('INVALID_GIT_METADATA', EXIT_CODES.BLOCKED, 'Invalid Git index path');
    }
    return contentHash(indexPath, stat);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const headSha = head(), index = indexHash();
    const rows: string[] = [];
    const deps: string[] | undefined = includeDependencies ? [] : undefined;
    scanTree(root, root, '', rows, deps);
    if (headSha === head() && index === indexHash()) {
      return {head:headSha, digest:sha256Hex([headSha,index,...rows.sort()].join('\n')),
        dependencyDigest:deps && sha256Hex(deps.sort().join('\n'))};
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
  ['connection-string-password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
];

function assertNoSecrets(values: string[]): void {
  for (const v of values) {
    for (const [name, re] of SECRET_PATTERNS) {
      if (re.test(v)) throw new ForgeError('SECRET_DETECTED', EXIT_CODES.FAIL, `decision row contains a ${name}; row not written`);
    }
  }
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
  if (cells.some((c) => typeof c !== 'string')) {
    throw new ForgeError('INVALID_DECISION_ROW', EXIT_CODES.FAIL, 'every decision column must be a string');
  }
  assertNoSecrets(cells);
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
