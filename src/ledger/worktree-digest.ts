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
const fileHashes = new Map<string, FileStamp & {sha256: string}>();
const maxFileHashes = 8192;

function contentHash(file: string, stat: fs.BigIntStats) {
  const cached = fileHashes.get(file);
  if (cached && cached.dev === stat.dev && cached.ino === stat.ino && cached.mode === stat.mode &&
      cached.size === stat.size && cached.mtimeNs === stat.mtimeNs && cached.ctimeNs === stat.ctimeNs) return cached.sha256;
  const sha256 = sha256Hex(stat.isSymbolicLink() ? fs.readlinkSync(file, {encoding:'buffer'}) : fs.readFileSync(file));
  if (!cached && fileHashes.size >= maxFileHashes) fileHashes.delete(fileHashes.keys().next().value!);
  const {dev, ino, mode, size, mtimeNs, ctimeNs} = stat;
  fileHashes.set(file, {dev, ino, mode, size, mtimeNs, ctimeNs, sha256});
  return sha256;
}

function worktreeRows(dir: string, prefix: string, rows: string[]) {
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    const name = entry.name;
    const rel = prefix + name;
    if (excludedWorktreeInput(rel, name)) continue;
    if (name.startsWith('.env')) throw new ForgeError('ENV_FILE_PRESENT', EXIT_CODES.BLOCKED, 'Cannot fingerprint an environment file');
    const file = path.join(dir, name);
    if (entry.isDirectory()) worktreeRows(file, rel + '/', rows);
    else {
      const stat = fs.lstatSync(file, {bigint:true});
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new ForgeError('UNSUPPORTED_WORKTREE_ENTRY', EXIT_CODES.BLOCKED, rel);
      rows.push(JSON.stringify([rel, stat.isSymbolicLink() ? 'link' : Number(stat.mode & 0o777n), contentHash(file, stat)]));
    }
  }
}

export function worktreeFingerprint(cwd: string) {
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
    worktreeRows(root, '', rows);
    if (headSha === head() && index === indexHash()) {
      return {head:headSha, digest:sha256Hex([headSha,index,...rows.sort()].join('\n'))};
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
