import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

type Classification = 'KILLED' | 'SURVIVED' | 'INVALID_MUTANT';
interface Mutant {
  id: string;
  path: string;
  find: string;
  replace: string;
  test: string;
  title: string;
  expected: 'KILLED' | 'INVALID_MUTANT';
}

const harness = resolve(import.meta.dirname, '../..');
const catalog = readFileSync(join(harness, '.mutations'), 'utf8').trim().split('\n').map(s => JSON.parse(s) as Mutant);
assert.equal(new Set(catalog.map(m => m.id)).size, catalog.length);
assert.equal(new Set(catalog.map(m => JSON.stringify([m.path, m.find, m.replace]))).size, catalog.length);
assert.ok(catalog.filter(m => m.expected === 'KILLED').length >= 8, 'at least eight distinct semantic mutants required');
assert.ok(catalog.some(m => m.expected === 'INVALID_MUTANT'), 'syntax control required');

const cwd = mkdtempSync(join(tmpdir(), 'forge-calibration-'));
function run(args: string[], input?: string) {
  const child = spawnSync(process.execPath, args, { cwd, input, encoding: 'utf8', timeout: 90_000 });
  if (child.error) throw child.error;
  assert.equal(child.signal, null);
  return { code: child.status, output: child.stdout + child.stderr };
}

function trial(m: Mutant) {
  // An exact TAP test name and assertion failure distinguish a killed mutant from a missing test or broken harness.
  assert.match(m.test, /^tests\/(?:unit|mutations)\/[\w-]+\.test\.ts$/);
  const pattern = '^' + m.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
  return run(['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, m.test]);
}

function plant(m: Mutant): { classification: Classification; exit: number } {
  assert.match(m.path, /^(?:src\/|tests\/mutations\/fixtures\/)(?:[\w-]+\/)*[\w-]+\.(?:ts|tla)$/);
  const file = join(cwd, m.path);
  const original = readFileSync(file, 'utf8');
  assert.ok(m.find && m.find !== m.replace && original.split(m.find).length === 2, m.id + ' anchor must match exactly once');
  writeFileSync(file, original.replace(m.find, () => m.replace));
  try {
    if (m.path.endsWith('.ts')) {
      const strip = run(['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
        "import {readFileSync} from 'node:fs'; import {stripTypeScriptTypes} from 'node:module';" +
        "process.stdout.write(stripTypeScriptTypes(readFileSync(process.argv[1], 'utf8')))", m.path]);
      const syntax = strip.code === 0 ? run(['--input-type=module', '--check'], strip.output) : strip;
      if (syntax.code !== 0) {
        assert.match(syntax.output, /SyntaxError/);
        return { classification: 'INVALID_MUTANT', exit: syntax.code! };
      }
    }
    const result = trial(m);
    if (result.code === 0) return { classification: 'SURVIVED', exit: 0 };
    assert.ok(result.output.includes('not ok 1 - ' + m.title + '\n')
      && result.output.includes("code: 'ERR_ASSERTION'"), 'Unexpected test failure for ' + m.id + '\n' + result.output);
    return { classification: 'KILLED', exit: result.code! };
  } finally { writeFileSync(file, original); }
}

try {
  // Only the private copy is changed. Each child imports new module instances, including for the baseline.
  for (const name of ['src', 'schemas', 'tests/unit', 'tests/mutations', 'package.json', 'forge-manifest.json']) {
    cpSync(join(harness, name), join(cwd, name), { recursive: true, dereference: true });
  }
  for (const m of catalog) {
    const baseline = trial(m);
    assert.ok(baseline.code === 0 && baseline.output.includes('ok 1 - ' + m.title + '\n')
      && baseline.output.includes('# pass 1\n'), 'Baseline failed for ' + m.id + '\n' + baseline.output);
  }
  const results = catalog.map(m => ({ id: m.id, expected: m.expected, ...plant(m) }));
  const semantic = results.filter(r => r.expected === 'KILLED');
  const killed = semantic.filter(r => r.classification === 'KILLED').length;
  console.log(JSON.stringify({ semantic: semantic.length, killed, sensitivity: killed / semantic.length, results }, null, 2));
  if (results.some(r => r.classification !== r.expected)) process.exitCode = 1;
} finally { rmSync(cwd, { recursive: true, force: true }); }
