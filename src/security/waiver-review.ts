import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { authenticatedAttestation } from '../packs/support.ts';
import { githubApprover } from '../pure/human-approver.ts';
import { jcsSha256 } from '../pure/jcs.ts';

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

function ownersOfWaivers(root: string): string[] {
  for (const path of ['.github/CODEOWNERS', 'CODEOWNERS']) {
    const file = join(root, path);
    if (!lstatSync(file, {throwIfNoEntry: false})) continue;
    if (realpathSync(file) !== file || !lstatSync(file).isFile()) return [];
    let owners: string[] = [];
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const [pattern, ...handles] = line.split('#')[0].trim().split(/\s+/);
      if (matchesWaiverPath(pattern)) owners = handles.map(handle => handle.toLowerCase());
    }
    return owners; // GitHub uses the first CODEOWNERS file, and the last matching rule within it.
  }
  return [];
}

/** Inline reviews can be transported alongside the waiver as {waiver, approval}. */
export function hasWaiverReview(repoRoot: string, entry: JsonObject, inlineReview?: unknown): boolean {
  const approver = githubApprover(entry.approved_by);
  if (!approver) return false;
  try {
    const root = realpathSync(repoRoot);
    const owners = ownersOfWaivers(root);
    if (!owners.length) return false;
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
        if (realpathSync(file) !== file || !lstatSync(file).isFile()) return false;
        envelope = JSON.parse(readFileSync(file, 'utf8'));
        break;
      }
    }
    const review = authenticatedAttestation(root, 'github-pr-review', envelope)?.payload;
    if (!review || review.mechanism !== 'github-pr-review' || review.verified !== true ||
        !isId(review.pr_number) || !isId(review.review_id) || githubApprover(review.approver) !== approver ||
        typeof review.approved_commit_sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(review.approved_commit_sha) ||
        review.waivers_sha256 !== digest) return false;
    if (['pr_number', 'review_id', 'approved_commit_sha'].some(key => entry[key] !== undefined && entry[key] !== review[key])) return false;
    const teams: unknown[] = Array.isArray(review.approver_teams) ? review.approver_teams : [];
    return owners.includes(approver) || teams.some(team => typeof team === 'string' &&
      /^@[a-z\d-]+\/[a-z\d-]+$/i.test(team) && owners.includes(team.toLowerCase()));
  } catch { return false; }
}
