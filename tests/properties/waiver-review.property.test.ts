// P7 — waiver provenance (aee5a0b..046c987 waiver-review.ts / anti-alibi.ts): CODEOWNERS precedence and last-match-wins
// resolved from the signed PR base, gitignore-style directory patterns, case-insensitive handles and teams, symlinked
// policy files (the base/approved/target-tip topology lives in waiver-topology.property.test.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { waiverErrors } from '../../src/security/anti-alibi.ts';
import { hasWaiverReview } from '../../src/security/waiver-review.ts';
import { jcsSha256, sha256Hex } from '../../src/pure/jcs.ts';
import { put, reviewSigner, reviewTrust, tempRepo } from '../unit/fixtures.ts';
import { array, bool, elements, frequency, int, oneOf, property, record, subarray, tuple, type Arbitrary } from './shrinking-pbt.ts';

const ROLE = 'github-pr-review';
const OWNER_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@localhost', GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'f@localhost', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };

function world(t: TestContext) {
  reviewTrust(t);
  const root = tempRepo(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: GIT_ENV }).trim();
  git('init', '-qb', 'main');
  git('config', 'core.autocrlf', 'false');
  const signer = reviewSigner(t, root);
  /** Signs a github-pr-review attestation for `waiver` and pins the approver's key, exactly like a real receipt. */
  const sign = (waiver: { approved_by: string }, fields: Record<string, unknown>) => {
    const review = { role: ROLE, mechanism: ROLE, pr_number: 42, review_id: 712, approver: waiver.approved_by, approver_teams: [],
      base_branch: 'main', branch_protection: { require_code_owner_reviews: true, required_approving_review_count: 1 },
      waivers_sha256: jcsSha256(waiver), verified: true, ...fields };
    const public_key = signer(JSON.parse(JSON.stringify(review)));
    put(root, '.forge/approvers.json', { approvers: { ['@' + waiver.approved_by]: { public_key } } });
    return JSON.parse(readFileSync(join(root, 'changes/CHG-001/reviews', ROLE + '.json'), 'utf8'));
  };
  return { root, git, sign };
}

// ---------------------------------------------------------------------------------------------------
// CODEOWNERS policy oracle
// ---------------------------------------------------------------------------------------------------

// Hand-labelled gitignore semantics for the path .forge/waivers.json (a directory match covers descendants).
const MATCHING = ['*', '**', '/.forge/', '.forge/', '.forge', '/.forge', '/.forge/waivers.json', '.forge/waivers.json', '/.forge/*',
  '/.forge/*.json', '**/waivers.json', '/**/waivers.json', 'waivers.json', '*.json', '/.forge/**', '.forge/**', '/.forge/w*',
  '/.forge/waivers.js?n', '/.f*/'];
const MISSING = ['/src/', '*.ts', '/docs/**', '/.forge/approvals/', '/.forge/waivers.json.bak', 'forge/', '/a/.forge/', '!/.forge/',
  '[.]forge/', '/.forge/*/', 'waivers.yaml', '/.forge/waivers', '/.forge/waivers.json/', 'docs/.forge/'];
const HANDLES = ['@alice', '@Alice', '@bob', '@DANA', '@dana', '@example/security', '@Example/Security', '@org/team-x'];

interface Rule { pattern: string; matches: boolean; handles: string[]; comment: boolean }
type Line = { kind: 'rule'; rule: Rule } | { kind: 'comment' } | { kind: 'blank' };
const rule: Arbitrary<Rule> = record({
  matches: bool(),
  index: int(0, 50),
  handles: array(elements(...HANDLES), { maxLength: 3 }),
  comment: bool(),
}).map(r => ({ pattern: (r.matches ? MATCHING : MISSING)[r.index % (r.matches ? MATCHING.length : MISSING.length)],
  matches: r.matches, handles: r.handles, comment: r.comment }));
const line: Arbitrary<Line> = frequency<Line>([6, rule.map((r): Line => ({ kind: 'rule', rule: r }))],
  [1, elements<Line>({ kind: 'comment' }, { kind: 'blank' })]);
const policyFile = tuple(array(line, { maxLength: 6 }), bool()).map(([lines, crlf]) => ({ lines, crlf }));

const render = (f: { lines: Line[]; crlf: boolean }) => f.lines.map(l => l.kind === 'blank' ? '' : l.kind === 'comment'
  ? '# /.forge/ @mallory' : [l.rule.pattern, ...l.rule.handles].join(' ') + (l.rule.comment ? ' # owners for ' + l.rule.pattern : ''))
  .join(f.crlf ? '\r\n' : '\n') + '\n';
const ownersOf = (f: { lines: Line[] }) => f.lines.reduce<string[]>((owners, l) =>
  l.kind === 'rule' && l.rule.matches ? l.rule.handles.map(h => h.toLowerCase()) : owners, []);

const TEAMS = ['@example/security', '@Org/Team-X', '@example/other', 'example/security', '@example/'];
const maybeFile = oneOf(policyFile.map(f => f as typeof f | null), elements(null));
const policyCase = record({
  files: tuple(maybeFile, maybeFile, maybeFile),
  approver: elements('alice', 'bob', 'dana', 'erin'),
  teams: subarray(TEAMS),
  digestFrom: elements<'policy' | 'other' | 'garbage'>('policy', 'policy', 'policy', 'other', 'garbage'),
  symlink: process.platform === 'win32' ? elements(false) : frequency<boolean>([9, elements(false)], [1, elements(true)]),
});

test('P7: the waiver approver must own .forge/waivers.json under the first CODEOWNERS file and its last matching rule', t => {
  const { root, git, sign } = world(t);
  const verdicts = new Set<boolean>();
  property(t, policyCase, c => {
    for (const path of OWNER_PATHS) rmSync(join(root, path), { force: true });
    c.files.forEach((f, i) => { if (f) put(root, OWNER_PATHS[i], render(f)); });
    if (c.symlink) {
      mkdirSync(join(root, 'docs'), { recursive: true });
      rmSync(join(root, 'docs/CODEOWNERS'), { force: true });
      symlinkSync(join('..', 'CODEOWNERS'), join(root, 'docs/CODEOWNERS'), 'file');
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'policy');
    const head = git('rev-parse', 'HEAD');
    const chosen = c.symlink ? -1 : c.files.findIndex(Boolean);
    const policy = chosen >= 0 ? render(c.files[chosen]!) : '';
    const other = c.files.find((f, i) => f && i !== chosen);
    const digest = c.digestFrom === 'policy' ? sha256Hex(policy) : c.digestFrom === 'other' && other ? sha256Hex(render(other)) : '0'.repeat(64);
    const waiver = { approved_by: c.approver };
    const approval = sign(waiver, { approver_teams: c.teams, base_commit_sha: head, approved_commit_sha: head, codeowners_sha256: digest });
    const owners = chosen >= 0 ? ownersOf(c.files[chosen]!) : [];
    const expected = chosen >= 0 && digest === sha256Hex(policy) && (owners.includes('@' + c.approver) ||
      c.teams.some(team => /^@[a-z\d-]+\/[a-z\d-]+$/i.test(team) && owners.includes(team.toLowerCase())));
    assert.equal(hasWaiverReview(root, waiver, approval), expected, JSON.stringify({ chosen, owners, policy }));
    verdicts.add(expected);
  }, { runs: 28 });
  assert.equal(verdicts.size, 2, 'both granted and refused reviews were generated');
});

// ---------------------------------------------------------------------------------------------------
// Waiver field validation oracle (hand-labelled values)
// ---------------------------------------------------------------------------------------------------

const NOW = Date.parse('2026-06-01T00:00:00Z');
type Labelled<T> = [T, boolean];
const labelled = <T>(...xs: Labelled<T>[]) => elements(...xs);
const fields = record({
  waiver_id: labelled<unknown>(['W-1', true], ['', false], ['  ', false], [7, false]),
  path: labelled<unknown>(['src/a.ts', true], ['', false], [null, false]),
  rule: labelled<unknown>(['ALIBI_SUPPRESSION', true], [' ', false]),
  reason: labelled<unknown>(['Upstream SDK publishes no types', true], ['0123456789', true], ['because', false],
    ['          x', false], [' 012345678 ', false], [42, false]),
  tracking_id: labelled<unknown>(['CHG-001', true], ['CHG-01', true], ['#12', true], ['ORD-12', true], ['A1-9', true],
    ['later', false], ['chg-001', false], ['#', false], ['A-1', false], ['CHG-001 ', false], [12, false]),
  approved_by: labelled<unknown>(['dana', true], ['Alice Smith', true], ['robot', true], ['forger', true], ['abbot', true],
    ['release-bot', false], ['claude', false], ['Forge', false], ['codex-1', false], ['agent_smith', false], [' ', false], ['BOT', false]),
  approved_at: labelled<unknown>(['2026-01-01', true], ['2026-06-01T00:00:00Z', true], ['2026-05-31T23:59:59.5+00:00', true],
    ['2026-06-01T09:00+09:00', true], ['2026-06-02', false], ['yesterday', false], ['2026-01-01T00:00:00', false], [20260101, false]),
  expires_at: labelled<unknown>(['2099-01-01', true], ['2026-06-01T00:00:01Z', true], ['2026-06-01T00:00:00Z', false],
    ['2026-06-01T09:00+09:00', false], ['2000-01-01', false], ['never', false]),
  snippet_sha256: labelled<unknown>(['a'.repeat(64), true], ['A'.repeat(64), false], ['a'.repeat(63), false], ['g'.repeat(64), false]),
  line: labelled<unknown>([undefined, true], [1, true], [9000, true], [0, false], [-3, false], [1.5, false], ['5', false]),
});
const MESSAGES: Record<string, string> = {
  waiver_id: 'waiver_id is required', path: 'path is required', rule: 'rule is required',
  reason: 'reason must have at least 10 characters', tracking_id: 'tracking_id must be CHG-NNN, #N or PROJECT-N',
  approved_by: 'approved_by must name a human approver', approved_at: 'approved_at must be a past ISO-8601 instant',
  expires_at: 'expires_at must be a future ISO-8601 instant', snippet_sha256: 'snippet_sha256 must be a SHA-256 digest',
  line: 'line must be a positive integer',
};

test('P7: waiverErrors reports exactly the invalid fields, and a clean entry still needs a bound CODEOWNER review', t => {
  const cwd = tempRepo(t);
  property(t, tuple(fields, bool()), ([f, wrapped]) => {
    const entry = Object.fromEntries(Object.entries(f).filter(([, [v]]) => v !== undefined).map(([k, [v]]) => [k, v]));
    const expected = Object.entries(f).filter(([, [, ok]]) => !ok).map(([k]) => MESSAGES[k]);
    const errors = waiverErrors(wrapped ? { waiver: entry, approval: {} } : entry, NOW, cwd);
    assert.deepEqual([...errors].sort(), (expected.length ? expected : ['waiver requires a bound PR review by a CODEOWNER']).sort());
  }, { runs: 600 });
});
