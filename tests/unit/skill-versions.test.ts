import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { SOURCES, applyChanges, newestTag, readRows, refresh, tagDate } from '../../tools/skill-versions.ts';
import { harness, tempRepo } from './fixtures.ts';

const table = `# Tools (read 2026-12-23)

Intro.

| Tool | Version, date | Note |
|---|---|---|
| alpha | v1.2.3, 2026-01-02 | needs 1.2.3 or later |
| beta | 2.0.0 (2026-01-02), Node 22.12+ | ok |
| gamma | 3.0.0 | no date |

| Tool | Exit codes |
|---|---|
| alpha | 1.2 is not a version here |
`;
const change = (tool: string, version: string, latest: string) =>
  ({ file: 'x', tool, version, date: null, latest: { version: latest, date: '2026-12-24' }, major: false });

test('every version row in the skill references has a registry source, and the reverse', () => {
  const skills = join(harness, 'skills');
  const files = readdirSync(skills, { recursive: true, encoding: 'utf8' }).map(f => f.replaceAll('\\', '/')).filter(f => /\/references\/[^/]+\.md$/.test(f));
  const rows = files.flatMap(f => readRows(f, readFileSync(join(skills, f), 'utf8'))).map(r => `${r.file}: ${r.tool}`);
  const sources = Object.entries(SOURCES).flatMap(([file, list]) => list.map(([tool]) => `${file}: ${tool}`));
  assert.ok(rows.length > 90, String(rows.length));
  assert.deepEqual(rows.sort(), sources.sort());
});

test('an update changes only the version and date cells of the named tools', () => {
  const next = applyChanges(table, [change('alpha', '1.2.3', '1.3.0'), change('beta', '2.0.0', '2.1.0'), change('gamma', '3.0.0', '3.0.1')], '2026-12-25');
  assert.ok(next.includes('| alpha | v1.3.0, 2026-12-24 | needs 1.2.3 or later |'));
  assert.ok(next.includes('| beta | 2.1.0 (2026-12-24), Node 22.12+ | ok |'));
  assert.ok(next.includes('| gamma | 3.0.1 | no date |'));
  assert.ok(next.includes('| alpha | 1.2 is not a version here |'));
  assert.ok(next.includes('Version cells updated 2026-12-25;'));
  const again = applyChanges(next, [change('alpha', '1.3.0', '1.4.0')], '2027-01-01');
  assert.equal(again.match(/Version cells updated/g)?.length, 1);
  assert.equal(again.split('\n').length, next.split('\n').length);
});

test('release candidates, dated builds and older lines are never the newest version', () => {
  assert.equal(newestTag(['v1.9.0', 'v1.10.0', 'v1.11.0-rc.1', 'v2026.12.24.201134', 'nightly'])?.version, '1.10.0');
  assert.equal(newestTag(['go1.27.4', 'go1.27.5', 'go1.28rc1'])?.tag, 'go1.27.5');
  assert.equal(newestTag(['nightly']), null);
});

test('one unreachable source is reported and does not stop or alter the others', async t => {
  const root = tempRepo(t);
  for (const file of Object.keys(SOURCES)) {
    const path = join(root, 'skills', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, readFileSync(join(harness, 'skills', file)));
  }
  const file = 'forge-verify-python/references/types.md', path = join(root, 'skills', file), before = readFileSync(path, 'utf8');
  const lookup = async (_kind: string, name: string) => {
    if (name === 'mypy') throw new Error('offline');
    return name === 'pyright' ? { version: '999.0.0', date: '2026-12-24' } : { version: '0.0.1', date: '2026-12-24' };
  };
  const report = await refresh(root, '2026-12-25', false, lookup);
  assert.deepEqual(report.failed, [{ file, tool: 'mypy', error: 'offline' }]);
  assert.deepEqual(report.changes.map(c => [c.tool, c.latest.version, c.major]), [['pyright', '999.0.0', true]]);
  assert.equal(readFileSync(path, 'utf8'), before);
  await refresh(root, '2026-12-25', true, lookup);
  assert.match(readFileSync(path, 'utf8'), /\| pyright \| 999\.0\.0 \(2026-12-24\) \|/);
  assert.deepEqual((await refresh(root, '2026-12-25', true, lookup)).changes, []);
});

test('an annotated tag gives its own date, not the date of the older commit', t => {
  const root = tempRepo(t);
  const git = (date: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  git('2026-12-01T12:00:00Z', 'init', '--quiet');
  git('2026-12-01T12:00:00Z', 'commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'work');
  git('2026-12-24T12:00:00Z', 'tag', '-a', 'v1.0.0', '-m', 'release');
  git('2026-12-24T12:00:00Z', 'tag', 'v0.9.0');
  assert.equal(tagDate(root, 'v1.0.0'), '2026-12-24');
  assert.equal(tagDate(root, 'v0.9.0'), '2026-12-01');
});
