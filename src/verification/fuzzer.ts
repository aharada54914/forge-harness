import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { safeRepoOutputPath, scrubReceipt, scrubSecrets, writeAtomic } from '../packs/support.ts';
import { sha256Hex } from '../pure/jcs.ts';
import {
  Arbitrary, array, checkPropertyAsync, constant, elements, frequency, hashSeed, int, json, loneSurrogate,
  oneOf, tuple, unicode, type Gen, type Json, type Rng, type Rose,
} from './pbt-engine.ts';

const keys = ['__proto__', 'constructor', 'prototype'];
const dictionary = [
  '', '\0', '\ud800', '\udfff', '\u202e', '\u2028', '\u2029', '../../etc/passwd', '..\\..\\',
  '$(id)', '\x60id\x60', '; rm -rf', '|', '&&', '> .env', "' OR '1'='1", 'DROP TABLE',
  ...keys, 'CON', 'NUL', '\\\\?\\C:\\',
];
const boundaries = [0, -0, -1, 2147483647, Number.MAX_SAFE_INTEGER];
const pick = <T>(values: T[], rng: Rng) => values[rng.int(0, values.length - 1)];

function adversarialString(maxLen = 8192): Gen<string> {
  const token = elements(...dictionary);
  const text = unicode({ maxLength: Math.min(maxLen, 64) });
  return frequency(
    [5, token], [1, loneSurrogate()], [2, text], [2, tuple(text, token, text).map(parts => parts.join(''))],
    [1, constant('x'.repeat(maxLen))],
  ).map(s => s.slice(0, maxLen));
}

function adversarialJson(maxDepth = 16): Gen<Json> {
  const text = adversarialString(128);
  const key = oneOf(elements(...keys), adversarialString(24));
  const values = json({ maxDepth: Math.min(maxDepth, 4), key, text });
  const scalar = oneOf<Json>(elements(...boundaries), text);
  if (maxDepth <= 0) return oneOf(values, scalar);
  return frequency<Json>(
    [5, values], [2, scalar],
    [1, tuple(key, scalar).map(([k, v]) => ({ [k]: v }))],
    [1, int(1, maxDepth).map(depth => {
      let value: Json = null;
      for (let i = 0; i < depth; i++) value = [value];
      return value;
    })],
    [1, int(0, 4096).map(n => Array<number>(n).fill(0))],
  );
}

function adversarialBytes(maxLen = 4096): Gen<Uint8Array> {
  return oneOf(
    elements([0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf0, 0x9f], [65, 0, 66], [0, 7, 13, 27, 31, 127], [255, 254]),
    array(int(0, 255), { maxLength: Math.min(128, maxLen) }),
    int(0x80, 0xff).map(byte => Array<number>(maxLen).fill(byte)),
  ).map(bytes => Uint8Array.from(bytes.slice(0, maxLen)));
}

export function mutateString(base: string, rng: Rng): string {
  const token = pick(dictionary.slice(1), rng);
  if (!base.length) return token;
  const at = rng.int(0, base.length - 1);
  const end = rng.int(at + 1, base.length);
  const left = base.slice(0, at);
  switch (rng.int(0, 4)) {
    case 0: return left + String.fromCharCode(base.charCodeAt(at) ^ (1 << rng.int(0, 15))) + base.slice(at + 1);
    case 1: return left + base.slice(end);
    case 2: return left + base.slice(at, end) + base.slice(at);
    case 3: return left + token + base.slice(at);
    default: return left + String(pick(boundaries, rng)) + base.slice(end);
  }
}

export function mutateJson(base: unknown, rng: Rng): unknown {
  if (typeof base === 'string') return mutateString(base, rng);
  if (Array.isArray(base)) {
    if (!base.length) return [pick(boundaries, rng)];
    const i = rng.int(0, base.length - 1);
    const copy = base.slice();
    switch (rng.int(0, 2)) {
      case 0: copy.splice(i, rng.int(1, base.length - i)); break;
      case 1: copy.splice(i, 0, copy[i]); break;
      case 2: copy[i] = mutateJson(copy[i], rng); break;
    }
    return copy;
  }
  if (base && typeof base === 'object') {
    const entries = Object.entries(base);
    if (!entries.length || rng.int(0, 2) === 0) return { ...base, [pick(keys, rng)]: pick(dictionary, rng) };
    const entry = pick(entries, rng);
    entry[1] = mutateJson(entry[1], rng);
    return Object.fromEntries(entries);
  }
  return pick(boundaries, rng);
}

export const fuzzGen = { adversarialString, adversarialJson, adversarialBytes, mutateString, mutateJson };

export interface FuzzTarget<T = unknown> {
  name: string;
  description?: string;
  generate: Gen<T>;
  mutate?(input: T, rng: Rng): T;
  check(input: T): void | boolean | Promise<void | boolean>;
}

export interface FuzzOptions {
  repoRoot?: string;
  corpusDir?: string;
  saveCorpus?: boolean;
  replayOnly?: boolean;
  runs?: number;
  seed?: number;
}

export interface FuzzCrashRecord {
  schema: 'forge-fuzz-crash/v1';
  target: string;
  seed: number;
  signature: string;
  error: string;
  originalInput: unknown;
  minimalInput: unknown;
  shrinkSteps: number;
  recordedAt: string;
}

export interface FuzzTargetResult {
  target: string;
  status: 'PASS' | 'FAIL';
  runs: number;
  corpusReplayed: number;
  crashes: FuzzCrashRecord[];
}

export interface FuzzSuiteReport {
  status: 'PASS' | 'FAIL';
  exitCode: 0 | 1;
  seed: number;
  totalTargets: number;
  totalRuns: number;
  corpusReplayed: number;
  crashes: FuzzCrashRecord[];
  results: FuzzTargetResult[];
}

function localPath(root: string, path: string): string {
  const file = safeRepoOutputPath(root, path);
  if (!file) throw new Error('Expected a path inside the project');
  let current = root;
  for (const part of relative(root, file).split(sep)) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Fuzz paths cannot use symlinks');
  }
  return file;
}

function targetDir(name: string): string {
  if (!name.trim() || scrubSecrets(name) !== name) throw new Error('Invalid fuzz target name');
  const safe = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
  return name === safe && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name) ? safe : safe + '-' + sha256Hex(name).slice(0, 12);
}

export async function loadFuzzTargets(repoRoot: string, path: string): Promise<FuzzTarget[]> {
  const file = localPath(realpathSync.native(repoRoot), path);
  if (!/\.(ts|mjs)$/.test(file) || !lstatSync(file).isFile()) throw new Error('Expected a .ts or .mjs target file');
  const mod = await import(pathToFileURL(file).href);
  const value: unknown = mod.default ?? mod.target ?? mod.targets;
  const targets = Array.isArray(value) ? value : [value];
  if (!targets.length || !targets.every(t => typeof t?.name === 'string' && typeof t.generate?.generate === 'function' &&
    typeof t.check === 'function' && (t.mutate === undefined || typeof t.mutate === 'function'))) {
    throw new Error('Expected a default, target or targets export of fuzz targets');
  }
  return targets;
}

// JSON preserves lone surrogates, but needs explicit handling for byte inputs and negative zero.
function artifact(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    const text = Buffer.from(value).toString('latin1');
    return { $forgeBytes: [...Buffer.from(scrubSecrets(text), 'latin1')] };
  }
  const clean = scrubReceipt(value);
  // Escape ordinary JSON that would otherwise be mistaken for an encoded byte sequence.
  if (clean && typeof clean === 'object' && ('$forgeBytes' in clean || '$forgeJson' in clean)) return { $forgeJson: clean };
  return clean;
}

function decode(value: unknown): unknown {
  if (value && typeof value === 'object' && Object.keys(value).length === 1) {
    if ('$forgeJson' in value) return value.$forgeJson;
    if ('$forgeBytes' in value && Array.isArray(value.$forgeBytes)) return Uint8Array.from(value.$forgeBytes);
  }
  return value;
}

function serialize(record: FuzzCrashRecord): string {
  return JSON.stringify(record, (_, value) => Object.is(value, -0) && 'rawJSON' in JSON && typeof JSON.rawJSON === 'function'
    ? JSON.rawJSON('-0') : value) + '\n';
}

function loadCorpus(root: string, dir: string, name: string): unknown[] {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  return readdirSync(dir).filter(file => file.endsWith('.json')).sort().map(file => {
    const path = localPath(root, join(dir, file));
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular corpus file');
    const entry = JSON.parse(readFileSync(path, 'utf8'));
    if (entry?.schema !== 'forge-fuzz-crash/v1' || entry.target !== name || !Object.hasOwn(entry, 'minimalInput')) {
      throw new Error('Invalid fuzz corpus record');
    }
    return decode(entry.minimalInput);
  });
}

async function failure(target: FuzzTarget, input: unknown): Promise<string | undefined> {
  try {
    if (await target.check(structuredClone(input)) === false) return 'Error: predicate returned false';
  } catch (error) {
    return scrubSecrets(error instanceof Error ? error.name + ': ' + error.message : 'Thrown: ' + String(error));
  }
}

const normalized = (message: string) => message.replace(/0x[\da-f]+/gi, '0x#').replace(/\s+/g, ' ').trim();

function* reductions(value: unknown): Generator<unknown> {
  if (typeof value === 'string' || Array.isArray(value) || value instanceof Uint8Array) {
    for (let size = value.length; size > 0; size = Math.floor(size / 2)) {
      for (let i = 0; i + size <= value.length; i += size) {
        if (typeof value === 'string') yield value.slice(0, i) + value.slice(i + size);
        else if (Array.isArray(value)) yield value.slice(0, i).concat(value.slice(i + size));
        else yield new Uint8Array([...value.subarray(0, i), ...value.subarray(i + size)]);
      }
    }
  } else if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    for (let i = 0; i < entries.length; i++) yield Object.fromEntries(entries.toSpliced(i, 1));
  }
}

async function minimize(target: FuzzTarget, input: unknown, error: string) {
  let minimal = input, shrinkSteps = 0, budget = 1000;
  shrinking: while (budget > 0) {
    for (const smaller of reductions(minimal)) {
      if (--budget < 0) break;
      const message = await failure(target, smaller);
      if (message !== undefined && normalized(message) === normalized(error)) {
        minimal = smaller;
        shrinkSteps++;
        continue shrinking;
      }
    }
    break;
  }
  return { minimal, shrinkSteps };
}

function mixedGenerator(target: FuzzTarget, corpus: unknown[]): Gen<unknown> {
  return new Arbitrary((rng, size): Rose<unknown> => {
    if (!target.mutate || rng.int(0, 1) === 0) return target.generate.generate(rng, size);
    const base = corpus.length && rng.int(0, 1) ? pick(corpus, rng) : target.generate.generate(rng, size).value;
    return { value: target.mutate(structuredClone(base), rng), children: () => [] };
  });
}

async function runTarget(target: FuzzTarget, options: FuzzOptions, seed: number, runs: number): Promise<FuzzTargetResult> {
  const root = realpathSync.native(options.repoRoot ?? process.cwd());
  const base = localPath(root, options.corpusDir ?? '.forge/fuzz-corpus');
  const dir = localPath(root, join(base, targetDir(target.name)));
  const corpus = loadCorpus(root, dir, target.name);
  const found = new Map<string, FuzzCrashRecord>();
  function record(original: unknown, minimal: unknown, error: string, shrinkSteps: number) {
    const signature = sha256Hex(JSON.stringify([target.name, normalized(error)]));
    if (found.has(signature)) return;
    const crash: FuzzCrashRecord = {
      schema: 'forge-fuzz-crash/v1', target: target.name, seed, signature, error,
      originalInput: artifact(original), minimalInput: artifact(minimal), shrinkSteps, recordedAt: new Date().toISOString(),
    };
    found.set(signature, crash);
    return crash;
  }

  for (const input of corpus) {
    const message = await failure(target, input);
    if (message !== undefined) record(input, input, message, 0);
  }

  let executed = 0;
  if (!options.replayOnly) {
    let firstError: string | undefined;
    const report = await checkPropertyAsync(target.name, mixedGenerator(target, corpus), async input => {
      const message = await failure(target, input);
      if (message === undefined) return;
      firstError ??= message;
      // Shrinking must preserve the failing invariant, even if a different check also fails.
      if (normalized(message) === normalized(firstError)) throw new Error(message);
    }, { seed, runs, useEnv: false });
    executed = report.passedRuns + Number(!report.ok);
    if (!report.ok) {
      const { original, minimal, error, shrinkSteps } = report.failure;
      const reduced = await minimize(target, minimal, error);
      const crash = record(original, reduced.minimal, error, shrinkSteps + reduced.shrinkSteps);
      if (crash && options.saveCorpus) {
        mkdirSync(localPath(root, dir), { recursive: true });
        const file = localPath(root, join(dir, crash.signature.slice(0, 16) + '.json'));
        writeAtomic(file, serialize(crash));
      }
    }
  }
  return { target: target.name, status: found.size ? 'FAIL' : 'PASS', runs: executed,
    corpusReplayed: corpus.length, crashes: [...found.values()] };
}

export async function runFuzzSuite(targets: readonly FuzzTarget[], options: FuzzOptions = {}): Promise<FuzzSuiteReport> {
  const seed = options.seed ?? hashSeed('forge-fuzz/v1');
  const runs = options.runs ?? 100;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('Invalid fuzz seed');
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 100000) throw new RangeError('Invalid fuzz run count');
  if (!targets.length || new Set(targets.map(t => t.name)).size !== targets.length) throw new Error('Expected distinct fuzz targets');
  const results: FuzzTargetResult[] = [];
  for (const target of targets) results.push(await runTarget(target, options, seed, runs));
  const crashes = results.flatMap(r => r.crashes);
  return {
    status: crashes.length ? 'FAIL' : 'PASS', exitCode: crashes.length ? 1 : 0, seed, totalTargets: targets.length,
    totalRuns: results.reduce((n, r) => n + r.runs, 0), corpusReplayed: results.reduce((n, r) => n + r.corpusReplayed, 0),
    crashes, results,
  };
}

export function runFuzzTarget<T>(target: FuzzTarget<T>, options: FuzzOptions = {}): Promise<FuzzSuiteReport> {
  return runFuzzSuite([target], options);
}
