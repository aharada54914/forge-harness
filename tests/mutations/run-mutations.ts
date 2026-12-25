import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import assert from 'node:assert/strict';

import { acceptanceCommand, calibrationPath, calibrationEnvironment, calibrationReceipt, mutationResults, mutationCatalog, staleMutants, type CalibrationMutant as Mutant, type MutationTrial } from '../../src/ledger/gate-calibration.ts';
import { copyWorkingInputs } from '../../src/ledger/quality-evidence.ts';
import { computeInputContentDigests, worktreeFingerprint } from '../../src/ledger/worktree-digest.ts';
import { runSandboxedCommand, tokenize } from '../../src/packs/support.ts';
import { sha256Hex } from '../../src/pure/jcs.ts';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { root: { type: 'string' }, 'write-receipt': {type:'boolean'}, out: {type:'string'} } });
const harness = resolve(import.meta.dirname, '../..');
const project = realpathSync(values.root ?? harness);
// Each project calibrates its own gate from its own catalog; the Harness's catalog never stands in.
assert.ok(existsSync(join(project, '.mutations')), 'MUTATION_CATALOG_REQUIRED: ' + join(project, '.mutations'));
const catalog = mutationCatalog(project);
assert.equal(new Set(catalog.map(m => m.id)).size, catalog.length);
assert.equal(new Set(catalog.map(m => JSON.stringify([m.path, m.find, m.replace]))).size, catalog.length);
assert.ok(catalog.some(m => m.expected === 'KILLED'), 'at least one semantic mutant required');
assert.ok(catalog.some(m => m.expected === 'INVALID_MUTANT'), '.mutations needs one row with "expected":"INVALID_MUTANT", whose replace is a syntax error. It proves that a broken file does not count as a caught fault.');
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

const selectedCommands = new Set<string>();
const changes = join(project, 'changes');
if (existsSync(changes)) {
  for (const entry of readdirSync(changes, {withFileTypes:true})) {
    if (!entry.isDirectory() || !/^CHG-\d+$/.test(entry.name)) continue;
    const predicate = join(changes, entry.name, 'exit-predicate.json');
    if (!existsSync(predicate) || realpathSync(predicate) !== predicate) continue;
    const commands = JSON.parse(readFileSync(predicate, 'utf8')).exit_predicate?.check_commands;
    if (Array.isArray(commands)) for (const command of commands) selectedCommands.add(command);
  }
}
const selectedCommand = (m: Mutant) => acceptanceCommand(m, selectedCommands.has(m.gate_id) ? m.gate_id : undefined);

async function trial(m: Mutant, exact = selectedCommand(m)) {
  if (!exact) {
    const pattern = '^' + m.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    return {...run(['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, m.test]), executed_command: undefined};
  }
  const command = tokenize(exact);
  assert.ok(command.length && failureMarker(m).trim(), 'missing native command or assertion marker');
  const result = await runSandboxedCommand(command, {
    cwd, requireOsSandbox:true, readOnlyWorktree:true, isolatedInputs:true, timeoutMs:90_000,
  });
  assert.ok(!result.timedOut && !result.truncated, 'incomplete trial ' + m.id);
  return {code:result.exitCode, output:result.stdout + result.stderr, executed_command: exact};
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
        const exact = selectedCommand(m);
        const result = exact ? await trial(m, exact) : syntax;
        return { ...(exact && {executed_command: exact}), classification: 'INVALID_MUTANT', exit: syntax.code!,
          mutant_output_sha256: sha256Hex(syntax.output + result.output) };
      }
    }
    const result = await trial(m);
    if (result.code === 0) return { ...(result.executed_command && {executed_command: result.executed_command}), classification: 'SURVIVED', exit: 0, mutant_output_sha256: sha256Hex(result.output) };
    if (!tapTest.test(m.test) && syntaxDiagnostic.test(result.output)) {
      return { ...(result.executed_command && {executed_command: result.executed_command}), classification: 'INVALID_MUTANT', exit: result.code!, mutant_output_sha256: sha256Hex(result.output) };
    }
    const lines = result.output.split(/\r?\n/);
    const failedTest = lines.some(line => line.replace(/^not ok \d+ - /, '') === m.title && line.startsWith('not ok ')) ||
      lines.some(line => line.startsWith('✖ ' + m.title + ' ('));
    const assertion = m.failure_marker || !tapTest.test(m.test)
      ? lines.includes(failureMarker(m))
      : failedTest && result.output.includes('ERR_ASSERTION');
    assert.ok(assertion, 'Unexpected test failure for ' + m.id + '\n' + result.output);
    return { ...(result.executed_command && {executed_command: result.executed_command}), classification: 'KILLED', exit: result.code!, mutant_output_sha256: sha256Hex(result.output) };
  } finally { writeFileSync(file, original); }
}

try {
  // Only the private copy is changed. Each child imports new module instances, including for the baseline.
  const localSuite = !values.root && process.env.npm_lifecycle_event === 'test' &&
    !process.env.FORGE_OS_SANDBOX_PROTECTED_ROOT && existsSync(join(project,'.git','HEAD'));
  const persist = values['write-receipt'] || values.out || localSuite;
  if (persist && !values.out) mkdirSync(join(project,'.forge/evidence'), {recursive:true});
  const original = persist ? worktreeFingerprint(project,true) : undefined;
  const environment = original && calibrationEnvironment(project,harness,original);
  copyWorkingInputs(project,cwd);
  const inputs = computeInputContentDigests(cwd);
  assert.deepEqual(inputs,computeInputContentDigests(project),'private calibration inputs differ from project');
  const results: MutationTrial[] = [];
  const stale = staleMutants(cwd, catalog);
  assert.deepEqual(stale, [], 'STALE_MUTANT: the text of these mutants must occur exactly once: ' + stale.join(', '));
  // Every baseline of one command runs the same inputs, so one run serves all of its mutants.
  const baselines = new Map<string, Awaited<ReturnType<typeof trial>>>();
  const baselineOf = async (m: Mutant, exact: string | undefined) => {
    if (!exact) return trial(m, exact);
    const known = baselines.get(exact) ?? await trial(m, exact);
    baselines.set(exact, known);
    return known;
  };
  for (const m of catalog) {
    // The Harness package runs this calibrator as its final npm test step. Its clean
    // assertion is checked directly to avoid recursively calibrating the same clean tree.
    // The planted trial always invokes the complete declared command.
    const recursiveSuite = project === realpathSync(harness) && m.check_command === 'npm test';
    const baseline = await baselineOf(m, recursiveSuite ? '' : selectedCommand(m));
    const clean = !baseline.executed_command && tapTest.test(m.test)
      ? baseline.output.includes('ok 1 - ' + m.title + '\n') && baseline.output.includes('# pass 1\n')
      : !baseline.output.split(/\r?\n/).includes(failureMarker(m));
    assert.ok(baseline.code === 0 && clean, 'Baseline failed for ' + m.id + '\n' + baseline.output);
    results.push({ id: m.id, baseline_output_sha256: sha256Hex(baseline.output), ...await plant(m) });
  }
  assert.deepEqual(computeInputContentDigests(cwd),inputs,'mutation trials changed the private inputs');
  assert.deepEqual(computeInputContentDigests(project),inputs,'project inputs changed during calibration');
  const measured = mutationResults(cwd,results,harness,project === realpathSync(harness));
  assert.deepEqual(measured,mutationResults(project,results,harness),'gate inputs changed during calibration');
  let receipt: typeof measured = measured;
  if (original) {
    const final = worktreeFingerprint(project,true);
    assert.deepEqual(final,original,'project revision changed during calibration');
    const runtime = calibrationEnvironment(project,harness,final);
    assert.deepEqual(runtime,environment,'Harness runtime changed during calibration');
    receipt = calibrationReceipt(project,results,harness,final,runtime);
    const requested = values.out ? resolve(values.out) : join(project, '.forge/evidence/gate-calibration.json');
    mkdirSync(dirname(requested), { recursive: true });
    const file = join(realpathSync(dirname(requested)), basename(requested));
    if (!values.out) assert.equal(file, requested, 'invalid evidence directory');
    const tmp = file + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
    } finally { rmSync(tmp, { force: true }); }
  }
  console.log(JSON.stringify({ ...receipt, semantic: receipt.total_valid_mutants, sensitivity: receipt.killed / receipt.total_valid_mutants }, null, 2));
} finally { rmSync(cwd, { recursive: true, force: true }); }
