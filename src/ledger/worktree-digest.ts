import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, ForgeError } from '../contracts.ts';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { withChangeLock } from './epoch-store.ts';

/**
 * Canonical computeWorktreeStateDigest(cwd) (design/02 §2.2): SHA-256 over
 *   HEAD + sha256(index bytes) + sorted (relpath, mode, sha256(bytes)|"deleted") for every path
 *   `git status --porcelain=v2 -z --untracked-files=all` lists + sorted (relpath, sha256) of `.forge/`.
 * `.forge/run/` (daemon socket pointer, ephemeral IPC state) is excluded so a daemon idling out is not
 * mistaken for a worktree side effect.
 */

function git(cwd: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', cwd, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

function hashFile(abs: string): string {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'deleted';
    throw e;
  }
  if (st.isSymbolicLink()) return `symlink:${sha256Hex(fs.readlinkSync(abs, { encoding: 'buffer' }))}`;
  if (st.isDirectory()) return 'directory';
  return sha256Hex(fs.readFileSync(abs));
}

/** Parses NUL-delimited porcelain v2 records into [relpath, worktree mode]. */
function parsePorcelainV2(raw: string): Array<[string, string]> {
  const tokens = raw.split('\0');
  const out: Array<[string, string]> = [];
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (!rec) continue;
    const fields = (n: number): string[] => {
      const parts = rec.split(' ');
      return [...parts.slice(0, n), parts.slice(n).join(' ')];
    };
    switch (rec[0]) {
      case '1': {
        const f = fields(8); // 1 XY sub mH mI mW hH hI path
        out.push([f[8], f[5]]);
        break;
      }
      case '2': {
        const f = fields(9); // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
        out.push([f[9], f[5]]);
        const orig = tokens[++i];
        if (orig) out.push([orig, '000000']);
        break;
      }
      case 'u': {
        const f = fields(10); // u XY sub m1 m2 m3 mW h1 h2 h3 path
        out.push([f[10], f[6]]);
        break;
      }
      case '?':
      case '!':
        out.push([rec.slice(2), 'untracked']);
        break;
      default:
        break;
    }
  }
  return out;
}

function walkFiles(root: string, rel: string, skip: (rel: string) => boolean, out: Array<[string, string]>): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (skip(childRel)) continue;
    if (entry.isDirectory()) walkFiles(root, childRel, skip, out);
    else if (entry.isFile() || entry.isSymbolicLink()) out.push([childRel, hashFile(path.join(root, childRel))]);
  }
}

const byFirst = (a: readonly string[], b: readonly string[]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

export function computeWorktreeStateDigest(cwd: string): string {
  let top: string;
  try {
    top = git(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
  } catch {
    throw new ForgeError('NOT_A_GIT_WORKTREE', EXIT_CODES.BLOCKED, `${cwd} is not inside a git worktree`);
  }
  const indexPath = path.resolve(top, git(top, ['rev-parse', '--git-path', 'index']).toString('utf8').trim());
  const sampleIndex = () => {
    try {
      const fd = fs.openSync(indexPath, 'r');
      try {
        return { mtime: fs.fstatSync(fd, { bigint: true }).mtimeNs, hash: sha256Hex(fs.readFileSync(fd)) };
      } finally { fs.closeSync(fd); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { mtime: 0n, hash: 'absent' };
      throw e;
    }
  };
  const readHead = () => {
    try { return git(top, ['rev-parse', '--verify', '--quiet', 'HEAD']).toString('utf8').trim(); }
    catch (e) {
      if ((e as { status?: number }).status === 1) return 'UNBORN';
      throw e;
    }
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = readHead();
    const before = sampleIndex();
    const digest = scanWorktree(top, before.hash, head);
    const after = sampleIndex();
    if (before.hash === after.hash && before.mtime === after.mtime && head === readHead()) return digest;
  }
  throw new ForgeError('WORKTREE_INDEX_CHANGED', EXIT_CODES.BLOCKED, 'Git HEAD or index changed during both scans');
}

function scanWorktree(top: string, index: string, head: string): string {
  const status = git(top, ['status', '--porcelain=v2', '-z', '--untracked-files=all']).toString('utf8');
  const worktree = parsePorcelainV2(status)
    .filter(([rel]) => !rel.startsWith('.forge/run/'))
    .map(([rel, mode]) => [rel, mode, hashFile(path.join(top, rel))] as const)
    .sort(byFirst);

  const forge: Array<[string, string]> = [];
  walkFiles(path.join(top, '.forge'), '', (rel) => rel === 'run' || rel.startsWith('run/'), forge);
  forge.sort(byFirst);

  return jcsSha256({ head, index, worktree, forge });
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
