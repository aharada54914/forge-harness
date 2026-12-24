// Usage: node check-diff.mjs <base commit> <head commit>
// Reads both commits as data. Run it from a checkout of the base branch, so that a pull request cannot change the rules.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { APPROVALS, checkDiff } from '../../../src/security/diff-guard.ts';

const [target, head, ...rest] = process.argv.slice(2);
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
assert.ok(rest.length === 0 && commit.test(target) && commit.test(head), 'Expected two full commit hashes');

const root = process.cwd();
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
// Judge what the base branch would become. A common ancestor is not enough: with two of them, a deletion can stay out of sight.
const merge = spawnSync('git', ['merge-tree', '--write-tree', target, head], { cwd: root, encoding: 'utf8' });
if (merge.status === 1) {
  console.log('::error::The pull request has a conflict with the base branch, so its result cannot be read. Update the branch.');
  process.exit(1);
}
assert.equal(merge.status, 0, merge.stderr);
const merged = merge.stdout.trim();
// The approval must already be on the base branch.
const listed = git('ls-tree', '--name-only', target, '--', APPROVALS).trim() !== '';
const approvals = listed ? JSON.parse(git('show', target + ':' + APPROVALS)) : [];

// The runner reads commands from this output, and a pull request chooses the file names in it.
const escape = value => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const property = value => escape(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
const { findings, review } = checkDiff({ root, base: target, head: merged, approvals, now: Date.now() });
for (const path of review) console.log(`::warning file=${property(path)}::This file decides what the checks do. Read the change before you merge.`);
for (const { code, path, detail } of findings) console.log(`::error file=${property(path)}::${code}: ${escape(detail)}`);
if (findings.length) {
  console.log(`To make such a change on purpose, first merge an entry for the exact old content into ${APPROVALS}.`);
  process.exitCode = 1;
}
console.log(`Compared ${target} with the merge of ${head}: ${findings.length} refused, ${review.length} to review.`);
