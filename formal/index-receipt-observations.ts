import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeWorktreeStateDigest } from '../src/ledger/worktree-digest.ts';
import { commitTree, git, scratch } from './fixture.ts';

// Measure every point of the TLA+ input domain with real Git and the production digest.
const repo = scratch();
try {
  const { root } = repo;
  git(root, ['init', '-qb', 'main']);
  const tree = git(root, ['write-tree']);
  const heads = ['first', 'second'].map(label => commitTree(root, tree, label));
  const blobs = ['first', 'second'].map(content => git(root, ['hash-object', '-w', '--stdin'], content));
  const keys: string[] = [];
  for (const head of heads) {
    git(root, ['update-ref', 'HEAD', head]);
    for (const content of ['before', 'after']) {
      writeFileSync(join(root, 'tracked'), content);
      for (const blob of blobs) {
        git(root, ['update-index', '--add', '--cacheinfo', '100644', blob, 'tracked']);
        for (const version of ['2', '4']) {
          git(root, ['update-index', '--index-version', version]);
          keys.push(JSON.stringify(computeWorktreeStateDigest(root)));
        }
      }
    }
  }
  console.log([
    '---- MODULE IndexReceiptObserved ----',
    'EXTENDS IndexReceiptIdentity',
    'Keys == <<' + keys.join(', ') + '>>',
    'ObservedKey(s) == Keys[1 + 8*s[1][1] + 4*s[1][2] + 2*s[1][3] + s[2]]',
    '====',
  ].join('\n'));
} finally {
  repo.close();
}
