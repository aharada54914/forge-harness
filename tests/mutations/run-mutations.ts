import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import assert from 'node:assert/strict';

import { calibrationPath, calibrationReceipt, mutationCatalog, type CalibrationMutant as Mutant, type MutationTrial } from '../../src/ledger/gate-calibration.ts';
import { runSandboxedCommand, tokenize } from '../../src/packs/support.ts';
import { sha256Hex } from '../../src/pure/jcs.ts';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { root: { type: 'string' } } });
const harness = resolve(import.meta.dirname, '../..');
const project = realpathSync(values.root ?? harness);
// Each project calibrates its own gate from its own catalog; the Harness's catalog never stands in.
assert.ok(existsSync(join(project, '.mutations')), 'MUTATION_CATALOG_REQUIRED: ' + join(project, '.mutations'));
const catalog = mutationCatalog(project);
assert.equal(new Set(catalog.map(m => m.id)).size, catalog.length);
assert.equal(new Set(catalog.map(m => JSON.stringify([m.path, m.find, m.replace]))).size, catalog.length);
assert.ok(catalog.some(m => m.expected === 'KILLED'), 'at least one semantic mutant required');
assert.ok(catalog.some(m => m.expected === 'INVALID_MUTANT'), 'syntax control required');
for (const m of catalog) assert.ok(calibrationPath(m.path) && calibrationPath(m.test), 'invalid mutant path for ' + m.id);

const cwd = mkdtempSync(join(tmpdir(), 'forge-calibration-'));
// A calibration launched from inside a test run must still start its own top-level test runner.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'));
function run(args: string[], input?: string) {
  const child = spawnSync(process.execPath, args, { cwd, env, input, encoding: 'utf8', timeout: 90_000 });
  if (child.error) throw child.error;
  assert.equal(child.signal, null);
  return { code: child.status, output: child.stdout + child.stderr };
}

const tapTest = /\.test\.(?:ts|mts|js|mjs|cjs)$/;
const syntaxDiagnostic = /(?:SyntaxError:|syntax error(?: at or near|:| near|,)|Parse error near line \d+:[^\n]*syntax error)/i;
const failureMarker = (m: Mutant) => m.failure_marker ?? 'FORGE_ASSERTION_FAILED: ' + m.title;

async function trial(m: Mutant) {
  if (tapTest.test(m.test)) {
    const pattern = '^' + m.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    return run(['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, m.test]);
  }
  const command = tokenize(m.check_command ?? m.gate_id);
  assert.ok(command.length && failureMarker(m).trim(), 'missing native command or assertion marker');
  const result = await runSandboxedCommand(command, {
    cwd, requireOsSandbox:true, readOnlyWorktree:true, isolatedInputs:true, timeoutMs:90_000,
  });
  assert.ok(!result.timedOut && !result.truncated, 'incomplete trial ' + m.id);
  return {code:result.exitCode, output:result.stdout + result.stderr};
}

async function plant(m: Mutant): Promise<Omit<MutationTrial, 'id' | 'baseline_output_sha256'>> {
  assert.match(m.path, /\.(?:ts|mts|js|mjs|cjs|tla|c|py|sql|sh|bash|zsh)$/);
  const file = join(cwd, m.path);
  assert.equal(realpathSync(file), join(realpathSync(cwd),m.path),'mutation source must be a local regular file');
  const original = readFileSync(file, 'utf8');
  assert.ok(m.find && m.find !== m.replace && original.split(m.find).length === 2, m.id + ' anchor must match exactly once');
  writeFileSync(file, original.replace(m.find, () => m.replace));
  try {
    if (/\.(?:m?ts|[mc]?js)$/.test(m.path)) {
      const strip = /\.m?ts$/.test(m.path) ? run(['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
        "import {readFileSync} from 'node:fs'; import {stripTypeScriptTypes} from 'node:module';" +
        "process.stdout.write(stripTypeScriptTypes(readFileSync(process.argv[1], 'utf8')))", m.path]) : undefined;
      const syntax = !strip ? run(['--check', m.path]) : strip.code === 0 ? run(['--input-type=module', '--check'], strip.output) : strip;
      if (syntax.code !== 0) {
        assert.match(syntax.output, /SyntaxError/);
        return { classification: 'INVALID_MUTANT', exit: syntax.code!, mutant_output_sha256: sha256Hex(syntax.output) };
      }
    }
    const result = await trial(m);
    if (result.code === 0) return { classification: 'SURVIVED', exit: 0, mutant_output_sha256: sha256Hex(result.output) };
    if (!tapTest.test(m.test) && syntaxDiagnostic.test(result.output)) {
      return { classification: 'INVALID_MUTANT', exit: result.code!, mutant_output_sha256: sha256Hex(result.output) };
    }
    const assertion = tapTest.test(m.test)
      ? result.output.includes('not ok 1 - ' + m.title + '\n') && result.output.includes("code: 'ERR_ASSERTION'")
      : result.code === 1 && result.output.split(/\r?\n/).includes(failureMarker(m));
    assert.ok(assertion, 'Unexpected test failure for ' + m.id + '\n' + result.output);
    return { classification: 'KILLED', exit: result.code!, mutant_output_sha256: sha256Hex(result.output) };
  } finally { writeFileSync(file, original); }
}

try {
  // Only the private copy is changed. Each child imports new module instances, including for the baseline.
  const skipped = new Set(['.git', '.forge', 'changes', 'node_modules']);
  cpSync(project, cwd, { recursive: true, verbatimSymlinks: true,
    filter: source => !skipped.has(relative(project, source).split(sep)[0]) && !relative(project,source).split(sep).some(part => part.startsWith('.env')) });
  if (existsSync(join(project, 'node_modules'))) symlinkSync(realpathSync(join(project, 'node_modules')), join(cwd, 'node_modules'), 'dir');
  const results: MutationTrial[] = [];
  for (const m of catalog) {
    const baseline = await trial(m);
    const clean = tapTest.test(m.test)
      ? baseline.output.includes('ok 1 - ' + m.title + '\n') && baseline.output.includes('# pass 1\n')
      : !baseline.output.split(/\r?\n/).includes(failureMarker(m));
    assert.ok(baseline.code === 0 && clean, 'Baseline failed for ' + m.id + '\n' + baseline.output);
    results.push({ id: m.id, baseline_output_sha256: sha256Hex(baseline.output), ...await plant(m) });
  }
  const receipt = calibrationReceipt(cwd, results, new Map(), harness, project === realpathSync(harness));
  assert.deepEqual(receipt, calibrationReceipt(project, results, new Map(), harness), 'gate inputs changed during calibration');
  const file = join(project, '.forge/evidence/gate-calibration.json');
  mkdirSync(dirname(file), { recursive: true });
  assert.equal(realpathSync(dirname(file)), dirname(file), 'invalid evidence directory');
  const tmp = file + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
  console.log(JSON.stringify({ ...receipt, semantic: receipt.total_valid_mutants, sensitivity: receipt.killed / receipt.total_valid_mutants }, null, 2));
} finally { rmSync(cwd, { recursive: true, force: true }); }
