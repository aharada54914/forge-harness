import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { excludedWorktreeInput, toPosix } from '../ledger/worktree-digest.ts';
import { array, checkPropertyAsync, type Gen } from '../verification/pbt-engine.ts';
import { safeEnv, safeRepoOutputPath, scrubReceipt, scrubSecrets } from './support.ts';

export interface OracleStep<Action = unknown> {
  step: number;
  action: Action;
  modelOutput: unknown;
  systemOutput: unknown;
}

export interface OracleLaw<Action = unknown, ModelState = unknown, System = unknown> {
  name: string;
  check: (trace: readonly OracleStep<Action>[], modelState: ModelState, system: System) => void | boolean | Promise<void | boolean>;
}

export interface OracleSpec<Action = unknown, ModelState = unknown, System = unknown> {
  name: string;
  description?: string;
  initModel: () => ModelState;
  initSystem: () => System | Promise<System>;
  actions: Gen<Action>;
  applyModel: (state: ModelState, action: Action) => { next: ModelState; output: unknown };
  applySystem: (system: System, action: Action) => unknown | Promise<unknown>;
  compare?: (modelOutput: unknown, systemOutput: unknown, modelState: ModelState, system: System) => boolean | string | void;
  laws?: readonly OracleLaw<Action, ModelState, System>[];
  teardown?: (system: System) => void | Promise<void>;
}

export function defineOracle<A, M, S>(spec: OracleSpec<A, M, S>): OracleSpec<A, M, S> {
  return spec;
}

interface OracleOptions { runs?: number; maxSteps?: number; seed?: number }

interface Divergence {
  divergingStep: number;
  failedLaw?: string;
  modelOutput?: unknown;
  systemOutput?: unknown;
  error: string;
}

export interface OracleWitness<A = unknown> extends Divergence {
  seed: number;
  run: number;
  shrinkSteps: number;
  minimalHistory: A[];
  replayHint: string;
}

export interface OracleReport<A = unknown> {
  status: 'PASS' | 'FAIL';
  exitCode: 0 | 1;
  name: string;
  seed: number;
  runs: number;
  passedRuns: number;
  maxSteps: number;
  witness?: OracleWitness<A>;
}

const message = (error: unknown) => scrubSecrets(error instanceof Error ? error.name + ': ' + error.message : String(error));

function replayHint(seed: number, runs: number, maxSteps: number, file = 'FILE') {
  return `forge oracle run ${file} --seed ${seed} --runs ${runs} --max-steps ${maxSteps}`;
}

async function replay<A, M, S>(spec: OracleSpec<A, M, S>, history: A[]): Promise<Divergence | undefined> {
  const trace: OracleStep<A>[] = [];
  let step = 0;
  let failedLaw: string | undefined;
  let modelOutput: unknown, systemOutput: unknown;
  try {
    let state = spec.initModel();
    const system = await spec.initSystem();
    const checkLaws = async () => {
      for (const law of spec.laws ?? []) {
        failedLaw = law.name;
        if (await law.check(trace, state, system) === false) throw new Error('Law failed: ' + law.name);
        failedLaw = undefined;
      }
    };
    try {
      for (const action of history) {
        step++;
        modelOutput = systemOutput = undefined;
        const result = spec.applyModel(state, action);
        state = result.next;
        modelOutput = result.output;
        systemOutput = await spec.applySystem(system, action);
        trace.push({ step, action, modelOutput, systemOutput });
        const agreement = spec.compare ? spec.compare(modelOutput, systemOutput, state, system)
          : isDeepStrictEqual(modelOutput, systemOutput);
        if (agreement === false || typeof agreement === 'string') {
          throw new Error(typeof agreement === 'string' ? agreement : 'Model and system outputs differ');
        }
        await checkLaws();
      }
      await checkLaws();
    } finally {
      await spec.teardown?.(system);
    }
  } catch (error) {
    return { divergingStep: step, ...(failedLaw !== undefined && { failedLaw }), modelOutput, systemOutput, error: message(error) };
  }
}

export async function runOracleSpec<A, M, S>(spec: OracleSpec<A, M, S>, opts: OracleOptions = {}): Promise<OracleReport<A>> {
  const { runs = 60, maxSteps = 16, seed } = opts;
  if (![runs, maxSteps].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError('Expected positive runs and maxSteps');
  if (seed !== undefined && (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)) throw new RangeError('Invalid seed');
  const histories = array(spec.actions, { minLength: 1, maxLength: maxSteps });
  const check = await checkPropertyAsync(spec.name, histories, async history => {
    const failure = await replay(spec, history);
    if (failure) throw new Error(failure.error);
  }, { runs, seed, useEnv: false });
  const info = { name: spec.name, seed: check.seed, runs, passedRuns: check.passedRuns, maxSteps };
  if (check.ok) return { ...info, status: 'PASS', exitCode: 0 };
  const { run, minimal, shrinkSteps, error } = check.failure;
  const failure = await replay(spec, minimal);
  return { ...info, status: 'FAIL', exitCode: 1, witness: {
    seed: check.seed, run, shrinkSteps, minimalHistory: minimal,
    ...(failure ?? { divergingStep: 0, error: 'Failure did not reproduce: ' + error }),
    replayHint: replayHint(check.seed, runs, maxSteps),
  } };
}

function projectFile(root: string, input: string): string {
  const path = safeRepoOutputPath(root, input);
  if (!path || input.split(/[\\/]/).includes('..') || realpathSync.native(path) !== path || !lstatSync(path).isFile())
    throw new Error('Expected a regular project file without symlinks: ' + input);
  return path;
}

export async function loadOracleSpecs(repoRoot: string, specPath: string): Promise<OracleSpec[]> {
  const file = projectFile(repoRoot, specPath);
  if (!/\.(ts|mjs)$/.test(file)) throw new Error('Expected a .ts or .mjs oracle file');
  const mod = await import(pathToFileURL(file).href);
  const value: unknown = mod.default ?? mod.oracle ?? mod.oracles;
  const specs: unknown[] = Array.isArray(value) ? value : [value];
  const valid = (item: unknown): item is OracleSpec => {
    const s = item as Partial<OracleSpec> | null;
    return typeof s?.name === 'string' && !!s.name.trim() && typeof s.actions?.generate === 'function' &&
      [s.initModel, s.initSystem, s.applyModel, s.applySystem].every(fn => typeof fn === 'function') &&
      [s.compare, s.teardown].every(fn => fn === undefined || typeof fn === 'function') &&
      (s.laws === undefined || Array.isArray(s.laws) && s.laws.every(l => typeof l?.name === 'string' && typeof l.check === 'function'));
  };
  if (!specs.length || !specs.every(valid)) throw new Error('Expected a default, oracle or oracles export of oracle specs');
  return specs;
}

export async function runOracleFile(root: string, path: string, options: OracleOptions) {
  const results: OracleReport[] = [];
  for (const spec of await loadOracleSpecs(root, path)) {
    const result = await runOracleSpec(spec, options);
    if (result.witness && /^[\w./-]+$/.test(path)) {
      result.witness.replayHint = replayHint(result.seed, result.runs, result.maxSteps, path);
    }
    results.push(result);
  }
  const failed = results.find(r => r.exitCode === 1);
  return scrubReceipt({ ...(results.length === 1 ? results[0] : { status: failed ? 'FAIL' : 'PASS',
    exitCode: failed ? 1 : 0, witness: failed?.witness }), results });
}

export interface ReadmeSpecBlock {
  name: string;
  file: string;
  line: number;
  lang: string;
  code: string;
}

interface ReadmeResult {
  name: string;
  file: string;
  line: number;
  status: 'PASS' | 'FAIL';
  durationMs: number;
  error?: string;
}

export interface ReadmeSpecReport {
  status: 'PASS' | 'FAIL';
  exitCode: 0 | 1;
  file: string;
  total: number;
  passed: number;
  failed: number;
  results: ReadmeResult[];
}

export function extractReadmeSpecs(markdown: string, file = 'README.md'): ReadmeSpecBlock[] {
  const blocks: ReadmeSpecBlock[] = [];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!open) continue;
    const line = i + 1;
    const [, fence, info] = open;
    const [lang, ...tags] = info.trim().split(/\s+/);
    const marker = tags.indexOf('forge-spec');
    const comment = /^\s*<!--\s*forge-spec:\s*(.+?)\s*-->\s*$/.exec(lines[i - 1] ?? '');
    const close = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}\\s*$');
    i++;
    while (i < lines.length && !close.test(lines[i])) i++;
    if (!['ts', 'js', 'mjs'].includes(lang) || marker < 0 && !comment) continue;
    const name = (marker >= 0 && tags.slice(marker + 1).join(' ')) || comment?.[1] || file + ':' + line;
    blocks.push({ name, file, line, lang, code: lines.slice(line, i).join('\n') });
  }
  return blocks;
}

export async function runReadmeSpecs(repoRoot: string, file = 'README.md', opts: { timeoutMs?: number } = {}): Promise<ReadmeSpecReport> {
  const root = realpathSync.native(repoRoot);
  const document = projectFile(root, file);
  const blocks = extractReadmeSpecs(readFileSync(document, 'utf8'), file);
  const timeout = opts.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new RangeError('Expected a positive timeoutMs');
  const results: ReadmeResult[] = [];
  for (const { name, line, code } of blocks) {
    const temp = mkdtempSync(join(tmpdir(), 'forge-readme-'));
    try {
      const script = join(temp, 'spec.mts');
      writeFileSync(script, code);
      // Resolve the block's imports beside the Markdown file without writing into the checkout.
      const preload = join(temp, 'resolve.mjs');
      writeFileSync(preload, `
        import { registerHooks } from 'node:module';
        const block = new URL('./spec.mts', import.meta.url).href;
        registerHooks({ resolve(specifier, context, next) {
          if (context.parentURL === block) context = { ...context, parentURL: ${JSON.stringify(pathToFileURL(document).href)} };
          return next(specifier, context);
        } });
      `);
      const start = performance.now();
      const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script], {
        cwd: root, env: safeEnv(temp, { FORGE_SPEC_ROOT: root }), encoding: 'utf8', timeout, killSignal: 'SIGKILL',
      });
      const item = { name, file, line, durationMs: Math.round(performance.now() - start) };
      if (child.status === 0 && !child.error) results.push({ ...item, status: 'PASS' });
      else {
        const error = child.error ? message(child.error) : scrubSecrets([child.stderr, child.stdout].join('\n').trim());
        results.push({ ...item, status: 'FAIL', error: error.slice(0, 4096) || 'Node exited with ' + (child.signal ?? child.status) });
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  const failed = results.filter(r => r.status === 'FAIL').length;
  return { status: failed ? 'FAIL' : 'PASS', exitCode: failed ? 1 : 0, file, total: results.length,
    passed: results.length - failed, failed, results };
}

interface Mutation {
  id: string;
  path: string;
  find: string;
  replace: string;
}

export interface OracleGapTrial {
  id: string;
  path: string;
  classification: 'KILLED' | 'SURVIVED' | 'INVALID_MUTANT';
  witness?: OracleWitness;
  gapKind?: 'GENERATOR_OR_COMPARISON_GAP';
  remediation?: string;
  error?: string;
}

export interface OracleGapReport {
  status: 'PASS' | 'FAIL';
  exitCode: 0 | 1;
  baselinePassed: boolean;
  baselineError?: string;
  killed: number;
  survived: number;
  invalid: number;
  sensitivity: number;
  trials: OracleGapTrial[];
  gaps: OracleGapTrial[];
}

function readMutations(root: string, file: string): Mutation[] {
  const lines = readFileSync(projectFile(root, file), 'utf8').split(/\r?\n/);
  const ids = new Set<string>();
  return lines.flatMap((line, i) => {
    if (!line.trim()) return [];
    const row: Mutation = JSON.parse(line);
    if (typeof row?.id !== 'string' || !row.id.trim() || ids.has(row.id) || typeof row.path !== 'string' ||
        typeof row.find !== 'string' || !row.find || typeof row.replace !== 'string' || row.replace === row.find)
      throw new Error('Invalid mutation in ' + file + ':' + (i + 1));
    ids.add(row.id);
    return [{ ...row, path: relative(root, projectFile(root, row.path)) }];
  });
}

// Keep the verdict separate from spec output, which may itself contain JSON.
async function childMain() {
  try {
    const report = await runOracleFile(process.cwd(), process.argv[2], JSON.parse(process.argv[3]));
    writeFileSync(3, JSON.stringify({ witness: report.witness }));
    process.exitCode = report.exitCode;
  } catch (error) {
    console.error(message(error));
    process.exitCode = 2;
  }
}

// Finish evaluating this module before the spec imports defineOracle from it.
if (import.meta.main) void childMain();

function oracleChild(root: string, spec: string, options: OracleOptions) {
  const child = spawnSync(process.execPath, [import.meta.filename, spec, JSON.stringify(options)], {
    cwd: root, env: safeEnv(root, { FORGE_SPEC_ROOT: root }), stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL',
  });
  if (child.error) throw child.error;
  if (child.signal) throw new Error('Oracle process terminated by ' + child.signal);
  if (child.output[3] && (child.status === 0 || child.status === 1)) {
    const { witness }: { witness?: OracleWitness } = JSON.parse(child.output[3]);
    if (child.status === 0) return { exitCode: 0 as const };
    if (witness && !witness.error.startsWith('SyntaxError:')) return { exitCode: 1 as const, witness };
    if (witness) return { exitCode: 2 as const, error: witness.error };
  }
  return { exitCode: 2 as const, error: scrubSecrets(child.stderr.trim()).slice(0, 2048) || 'Missing oracle verdict' };
}

function tryMutation(root: string, spec: string, options: OracleOptions, mutation: Mutation): OracleGapTrial {
  const { id, path, find, replace } = mutation;
  const file = projectFile(root, path);
  const original = readFileSync(file, 'utf8');
  if (!original.includes(find)) return { id, path, classification: 'INVALID_MUTANT', error: 'Mutation anchor not found' };
  try {
    writeFileSync(file, original.replace(find, () => replace));
    const result = oracleChild(root, spec, options);
    if (result.exitCode === 2) return { id, path, classification: 'INVALID_MUTANT', error: result.error };
    if (result.exitCode === 1) return { id, path, classification: 'KILLED', witness: result.witness };
    // A passing oracle may never have imported the mutated file.
    if (/\.[cm]?[jt]s$/.test(file)) {
      const syntax = spawnSync(process.execPath, ['--check', file], { cwd: root, env: safeEnv(root), encoding: 'utf8', timeout: 10000 });
      if (syntax.error) throw syntax.error;
      if (syntax.status !== 0) return { id, path, classification: 'INVALID_MUTANT', error: scrubSecrets(syntax.stderr).slice(0, 2048) };
    }
    return { id, path, classification: 'SURVIVED', gapKind: 'GENERATOR_OR_COMPARISON_GAP',
      remediation: `Generate actions reaching ${id} in ${path} and compare the affected output or add a state invariant.` };
  } finally {
    writeFileSync(projectFile(root, path), original);
  }
}

export async function runOracleGaps(input: OracleOptions & {
  repoRoot: string; specPath: string; mutationsPath: string;
}): Promise<OracleGapReport> {
  const { repoRoot, specPath, mutationsPath, ...options } = input;
  const root = realpathSync.native(repoRoot);
  const spec = relative(root, projectFile(root, specPath));
  const mutations = readMutations(root, mutationsPath);
  const temp = mkdtempSync(join(tmpdir(), 'forge-oracle-'));
  try {
    const copy = join(temp, 'project');
    cpSync(root, copy, { recursive: true, filter: source => {
      const path = toPosix(relative(root, source));
      if (excludedWorktreeInput(path) || /^(changes|\.forge\/worktrees)(\/|$)/.test(path) ||
          /(^|\/)(\.aws|\.ssh|\.npmrc|\.netrc|\.git-credentials|[^/]+\.(pem|key|p12|pfx))$/i.test(path)) return false;
      const stat = lstatSync(source);
      return stat.isFile() || stat.isDirectory();
    } });
    const baseline = oracleChild(copy, spec, options);
    const baselinePassed = baseline.exitCode === 0;
    const trials = baselinePassed ? mutations.map(m => tryMutation(copy, spec, options, m)) : [];
    const gaps = trials.filter(t => t.classification === 'SURVIVED');
    const killed = trials.filter(t => t.classification === 'KILLED').length;
    const survived = gaps.length;
    const invalid = trials.length - killed - survived;
    const failed = !baselinePassed || survived > 0 || killed === 0;
    return { status: failed ? 'FAIL' : 'PASS', exitCode: failed ? 1 : 0, baselinePassed,
      ...(!baselinePassed && { baselineError: baseline.error ?? baseline.witness?.error }),
      killed, survived, invalid, sensitivity: killed + survived ? killed / (killed + survived) : 0, trials, gaps };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
