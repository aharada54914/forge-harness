import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gitWorktree } from '../ledger/git-head.ts';
import { join } from 'node:path';
import { authenticatedAttestation, git } from '../packs/support.ts';
import { githubApprover } from '../pure/human-approver.ts';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';

type JsonObject = Record<string, unknown>;
const isId = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

// CODEOWNERS follows gitignore-style path matching. A directory match includes its descendants.
function matchesWaiverPath(pattern: string): boolean {
  if (!pattern || /[!\[\]\\]/.test(pattern)) return false;
  const rooted = pattern.startsWith('/') || pattern.replace(/\/$/, '').includes('/');
  const parts = pattern.replace(/^\/|\/$/g, '').split('/');
  const regex = parts.map((part, i) => {
    if (part === '**') return i === parts.length - 1 ? '.*' : '(?:[^/]+/)*';
    const segment = part.replace(/[.\\^$+(){}|]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    return segment + (i < parts.length - 1 ? '/' : '');
  }).join('');
  const matcher = new RegExp((rooted ? '^' : '(?:^|/)') + regex + '$');
  return matcher.test('.forge') || !pattern.endsWith('/') && matcher.test('.forge/waivers.json');
}

const ownerPaths = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];

function ownersOfWaivers(root: string, review: JsonObject, target: string): string[] {
  if (gitWorktree(root).root !== root) return [];
  const base = String(review.base_commit_sha), approved = String(review.approved_commit_sha);
  const run = (...args: string[]) => git(root, ['--no-replace-objects', ...args]);
  const ancestor = (older: string, newer: string) => run('merge-base', '--is-ancestor', older, newer).ok;
  if (![base, approved].every(sha => run('cat-file', '-t', sha).out === 'commit' && ancestor(sha, 'HEAD')) ||
      !ancestor(base, approved)) return [];
  if (!/^[A-Za-z0-9._/-]+$/.test(target) || target.includes('..') ||
      !run('check-ref-format', 'refs/heads/' + target).ok) return [];
  const refs = ['refs/remotes/origin/' + target, 'refs/heads/' + target];
  const tips = refs.map(ref => run('show-ref', '--verify', '--hash', ref)).filter(ref => ref.ok);
  if (!tips.length || !tips.every(tip => ancestor(base, tip.out) &&
      run('merge-base', tip.out, approved).out === base)) return [];

  for (const path of ownerPaths) {
    const file = join(root, path);
    const stat = lstatSync(file, {throwIfNoEntry: false});
    if (stat && (!stat.isFile() || realpathSync.native(file) !== file)) return [];
  }
  // Resolve precedence, file type and ownership from the signed base tree.
  const entries = run('ls-tree', base, '--', ...ownerPaths).out.split('\n');
  const policy = ownerPaths.map(path => entries.find(row => row.endsWith('\t' + path))).find(Boolean);
  if (!policy || !/^100(?:644|755) blob /.test(policy)) return [];
  const path = policy.split('\t')[1];
  const bytes = execFileSync('git', ['--no-replace-objects', 'show', base + ':' + path], {cwd:root});
  if (sha256Hex(bytes) !== review.codeowners_sha256) return [];
  let owners: string[] = [];
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    const [pattern, ...handles] = line.split('#')[0].trim().split(/\s+/);
    if (matchesWaiverPath(pattern)) owners = handles.map(handle => handle.toLowerCase());
  }
  return owners;
}

/** Inline reviews can be transported alongside the waiver as {waiver, approval}. */
export function hasWaiverReview(repoRoot: string, entry: JsonObject, inlineReview?: unknown): boolean {
  const approver = githubApprover(entry.approved_by);
  if (!approver) return false;
  try {
    const root = realpathSync.native(repoRoot);
    const {waivers_sha256, ...subject} = entry;
    const digest = jcsSha256(subject);
    if (waivers_sha256 !== undefined && waivers_sha256 !== digest) return false;
    let envelope = inlineReview;
    if (!envelope) {
      const ids = [entry.waiver_id, isId(entry.pr_number) ? String(entry.pr_number) : undefined];
      for (const id of ids) {
        if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) continue;
        const file = join(root, '.forge/approvals', id + '.json');
        if (!lstatSync(file, {throwIfNoEntry: false})) continue;
        if (realpathSync.native(file) !== file || !lstatSync(file).isFile()) return false;
        envelope = JSON.parse(readFileSync(file, 'utf8'));
        break;
      }
    }
    const file = join(root, '.forge/approvers.json');
    if (realpathSync.native(file) !== file) return false;
    const registry = JSON.parse(readFileSync(file, 'utf8'));
    const publicKey = registry.approvers[approver].public_key;
    if (typeof publicKey !== 'string') return false;
    const attestation = authenticatedAttestation(root, 'github-pr-review', envelope, publicKey);
    if (!attestation) return false;
    const review = attestation.payload;
    const protection = review.branch_protection;
    const target = git(root, ['config', '--get', 'forge.targetBranch']).out || 'main';
    if (review.base_branch !== target || protection?.require_code_owner_reviews !== true ||
        !isId(protection.required_approving_review_count)) return false;
    if (!review || review.mechanism !== 'github-pr-review' || review.verified !== true ||
        !isId(review.pr_number) || !isId(review.review_id) || githubApprover(review.approver) !== approver ||
        ![review.base_commit_sha, review.approved_commit_sha].every(sha => typeof sha === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) ||
        review.waivers_sha256 !== digest) return false;
    if (['pr_number', 'review_id', 'base_commit_sha', 'approved_commit_sha'].some(key => entry[key] !== undefined && entry[key] !== review[key])) return false;
    const teams: unknown[] = Array.isArray(review.approver_teams) ? review.approver_teams : [];
    const owners = ownersOfWaivers(root, review, target);
    return owners.includes(approver) || teams.some(team => typeof team === 'string' &&
      /^@[a-z\d-]+\/[a-z\d-]+$/i.test(team) && owners.includes(team.toLowerCase()));
  } catch { return false; }
}
