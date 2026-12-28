// P7 — waiver review commit topology (aee5a0b..046c987 waiver-review.ts ownersOfWaivers): the signed base must be an
// ancestor of the approved commit and of HEAD, and the merge-base of the approved commit with EVERY existing target tip
// (refs/heads/main and refs/remotes/origin/main) must be exactly the signed base. Split from waiver-review so the two
// Git-heavy properties run in parallel.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hasWaiverReview } from '../../src/security/waiver-review.ts';
import { jcsSha256, sha256Hex } from '../../src/pure/jcs.ts';
import { put, reviewSigner, reviewTrust, tempRepo } from '../unit/fixtures.ts';
import { elements, property, record } from './shrinking-pbt.ts';

const ROLE = 'github-pr-review';
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@localhost', GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'f@localhost', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };

type Node = 'R' | 'B' | 'P1' | 'P2' | 'M1' | 'U';
const PARENT: Record<Node, Node | null> = { R: null, B: 'R', P1: 'B', P2: 'P1', M1: 'B', U: null };
const lineage = (n: Node): Node[] => { const out: Node[] = []; for (let x: Node | null = n; x; x = PARENT[x]) out.push(x); return out; };
const ancestor = (a: Node, b: Node) => lineage(b).includes(a);
const mergeBase = (a: Node, b: Node) => lineage(a).find(x => lineage(b).includes(x)) ?? null;

const tip = elements<Node | null>(null, 'B', 'M1', 'R', 'P1', 'P2', 'U');
const topology = record({
  approved: elements<Node>('B', 'P1', 'P2', 'U', 'R'),
  head: elements<Node>('P2', 'P2', 'M1', 'U'),
  local: tip,
  remote: tip,
});

test('P7: a waiver review binds only when the signed base is the merge-base of the approved commit and every target tip', t => {
  reviewTrust(t);
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', input: '', env: GIT_ENV }).trim();
  git('init', '-qb', 'main');
  git('config', 'core.autocrlf', 'false');
  const signer = reviewSigner(t, root);
  const sign = (waiver: { approved_by: string }, fields: Record<string, unknown>) => {
    const review = { role: ROLE, mechanism: ROLE, pr_number: 42, review_id: 712, approver: waiver.approved_by, approver_teams: [],
      base_branch: 'main', branch_protection: { require_code_owner_reviews: true, required_approving_review_count: 1 },
      waivers_sha256: jcsSha256(waiver), verified: true, ...fields };
    const public_key = signer(JSON.parse(JSON.stringify(review)));
    put(root, '.forge/approvers.json', { approvers: { ['@' + waiver.approved_by]: { public_key } } });
    return JSON.parse(readFileSync(join(root, 'changes/CHG-001/reviews', ROLE + '.json'), 'utf8'));
  };
  const policy = '/.forge/waivers.json @alice\n';
  put(root, 'CODEOWNERS', policy);
  git('add', 'CODEOWNERS');
  const owned = git('write-tree');
  const empty = git('mktree');
  const sha = {} as Record<Node, string>;
  const commit = (tree: string, message: string, parent?: string) =>
    git('commit-tree', tree, '-m', message, ...(parent ? ['-p', parent] : []));
  sha.R = commit(empty, 'R');
  sha.B = commit(owned, 'B', sha.R);
  sha.P1 = commit(owned, 'P1', sha.B);
  sha.P2 = commit(owned, 'P2', sha.P1);
  sha.M1 = commit(owned, 'M1', sha.B);
  sha.U = commit(empty, 'U');
  const setRef = (ref: string, node: Node | null) => node ? git('update-ref', '--no-deref', ref, sha[node]) : git('update-ref', '-d', ref);
  const verdicts = new Set<boolean>();
  property(t, topology, c => {
    setRef('HEAD', c.head);
    setRef('refs/heads/main', c.local);
    setRef('refs/remotes/origin/main', c.remote);
    const waiver = { approved_by: 'alice' };
    const approval = sign(waiver, { base_commit_sha: sha.B, approved_commit_sha: sha[c.approved], codeowners_sha256: sha256Hex(policy) });
    const tips = [c.local, c.remote].filter((n): n is Node => n !== null);
    const expected = ancestor('B', c.head) && ancestor(c.approved, c.head) && ancestor('B', c.approved) && tips.length > 0 &&
      tips.every(n => ancestor('B', n) && mergeBase(n, c.approved) === 'B');
    assert.equal(hasWaiverReview(root, waiver, approval), expected, JSON.stringify(c));
    verdicts.add(expected);
  }, { runs: 32 });
  assert.equal(verdicts.size, 2, 'both granted and refused topologies were generated');
});
