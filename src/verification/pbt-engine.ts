/**
 * Deterministic seeded property-based testing with integrated (rose-tree) shrinking.
 *
 * Zero dependencies. Every generator returns a lazy rose tree: the root is the generated value and
 * the children are strictly "smaller" candidates. Combinators (map, record, tuple, array, chain)
 * compose the trees, so every derived value shrinks structurally without hand-written shrinkers.
 *
 * Reproduce a failure with FORGE_PBT_SEED=<seed> (and optionally FORGE_PBT_RUNS=<n>); the failure
 * message names the seed, the failing run, the original input and the minimal shrunk input.
 */
import { inspect } from 'node:util';

// ---------------------------------------------------------------------------------------------------
// PRNG: SplitMix32 seeding + Mulberry32 stream
// ---------------------------------------------------------------------------------------------------

export interface Rng {
  /** Uniform unsigned 32-bit integer. */
  next(): number;
  /** Uniform float in [0, 1). */
  float(): number;
  /** Uniform integer in [lo, hi] (inclusive). */
  int(lo: number, hi: number): number;
  /** An independent generator derived from this stream. */
  fork(): Rng;
}

function splitMix32(x: number): number {
  x = (x + 0x9e3779b9) | 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

export function mulberry32(seed: number): Rng {
  let state = splitMix32(seed >>> 0);
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const rng: Rng = {
    next,
    float: () => next() / 0x1_0000_0000,
    int: (lo, hi) => {
      if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo) throw new RangeError(`bad range [${lo}, ${hi}]`);
      const span = hi - lo + 1;
      if (span <= 0x1_0000_0000) return lo + Math.floor((next() / 0x1_0000_0000) * span);
      const wide = next() * 0x1_0000_0000 + next();
      return lo + (wide % span);
    },
    fork: () => mulberry32(next()),
  };
  return rng;
}

/** FNV-1a 32-bit: derives a stable default seed from the property name. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

// ---------------------------------------------------------------------------------------------------
// Rose trees
// ---------------------------------------------------------------------------------------------------

export interface Rose<T> {
  readonly value: T;
  readonly children: () => Iterable<Rose<T>>;
}

const leaf = <T>(value: T): Rose<T> => ({ value, children: () => [] });

function mapRose<T, U>(r: Rose<T>, f: (t: T) => U): Rose<U> {
  return { value: f(r.value), children: function* () { for (const c of r.children()) yield mapRose(c, f); } };
}

function filterRose<T>(r: Rose<T>, keep: (t: T) => boolean): Rose<T> {
  return { value: r.value, children: function* () { for (const c of r.children()) if (keep(c.value)) yield filterRose(c, keep); } };
}

function zipRoses(roses: readonly Rose<unknown>[]): Rose<unknown[]> {
  return {
    value: roses.map(r => r.value),
    children: function* () {
      for (let i = 0; i < roses.length; i++) {
        for (const c of roses[i].children()) {
          const next = roses.slice();
          next[i] = c;
          yield zipRoses(next);
        }
      }
    },
  };
}

function listRose<T>(items: readonly Rose<T>[], minLength: number): Rose<T[]> {
  return {
    value: items.map(r => r.value),
    children: function* () {
      const n = items.length;
      // Remove contiguous chunks, largest first, then shrink individual elements in place.
      for (let size = n - minLength; size > 0; size = Math.floor(size / 2)) {
        for (let start = 0; start + size <= n; start += size) {
          yield listRose([...items.slice(0, start), ...items.slice(start + size)], minLength);
        }
      }
      for (let i = 0; i < n; i++) {
        for (const c of items[i].children()) {
          const next = items.slice();
          next[i] = c;
          yield listRose(next, minLength);
        }
      }
    },
  };
}

function intRose(value: number, origin: number): Rose<number> {
  return {
    value,
    children: function* () {
      let step = value - origin;
      while (step !== 0) {
        yield intRose(value - step, origin);
        step = Math.trunc(step / 2);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------------------------------

export class Arbitrary<T> {
  readonly generate: (rng: Rng, size: number) => Rose<T>;
  constructor(generate: (rng: Rng, size: number) => Rose<T>) {
    this.generate = generate;
  }

  map<U>(f: (t: T) => U): Arbitrary<U> {
    return new Arbitrary((rng, size) => mapRose(this.generate(rng, size), f));
  }

  filter(keep: (t: T) => boolean, maxTries = 200): Arbitrary<T> {
    return new Arbitrary((rng, size) => {
      for (let i = 0; i < maxTries; i++) {
        const r = this.generate(rng, size);
        if (keep(r.value)) return filterRose(r, keep);
      }
      throw new Error('Arbitrary.filter: predicate rejected ' + maxTries + ' consecutive candidates');
    });
  }

  /** Dependent generation. The outer value shrinks first; the inner value is regenerated from a fixed seed. */
  chain<U>(f: (t: T) => Arbitrary<U>): Arbitrary<U> {
    return new Arbitrary((rng, size) => {
      const outer = this.generate(rng, size);
      const seed = rng.next();
      const build = (o: Rose<T>): Rose<U> => {
        const inner = f(o.value).generate(mulberry32(seed), size);
        return {
          value: inner.value,
          children: function* () {
            for (const c of o.children()) yield build(c);
            yield* inner.children();
          },
        };
      };
      return build(outer);
    });
  }
}

export const constant = <T>(value: T): Arbitrary<T> => new Arbitrary(() => leaf(value));

export function int(min: number, max: number, origin?: number): Arbitrary<number> {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max < min) throw new RangeError(`int(${min}, ${max})`);
  const o = origin ?? (min <= 0 && max >= 0 ? 0 : Math.abs(min) <= Math.abs(max) ? min : max);
  if (o < min || o > max) throw new RangeError('int origin outside range');
  return new Arbitrary(rng => intRose(rng.int(min, max), o));
}

export const nat = (max: number): Arbitrary<number> => int(0, max);

export const bool = (): Arbitrary<boolean> => new Arbitrary(rng => {
  const value = (rng.next() & 1) === 1;
  return value ? { value, children: () => [leaf(false)] } : leaf(false);
});

/** Picks one of the given values; shrinks towards the first. */
export function elements<T>(...values: readonly T[]): Arbitrary<T> {
  if (!values.length) throw new RangeError('elements() needs at least one value');
  return int(0, values.length - 1, 0).map(i => values[i]);
}

/** Picks one of the given arbitraries; shrinks towards earlier alternatives, then within the alternative. */
export function oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
  if (!arbs.length) throw new RangeError('oneOf() needs at least one arbitrary');
  return int(0, arbs.length - 1, 0).chain(i => arbs[i]);
}

/** Weighted choice. */
export function frequency<T>(...entries: ReadonlyArray<readonly [number, Arbitrary<T>]>): Arbitrary<T> {
  const total = entries.reduce((n, [w]) => n + w, 0);
  return int(0, total - 1, 0).chain(pick => {
    let acc = 0;
    for (const [w, arb] of entries) {
      acc += w;
      if (pick < acc) return arb;
    }
    return entries[entries.length - 1][1];
  });
}

export interface LengthOptions { minLength?: number; maxLength?: number }

export function array<T>(item: Arbitrary<T>, opts: LengthOptions = {}): Arbitrary<T[]> {
  const min = opts.minLength ?? 0;
  return new Arbitrary((rng, size) => {
    const max = Math.max(min, opts.maxLength ?? Math.max(min, size));
    const n = rng.int(min, max);
    const items: Rose<T>[] = [];
    for (let i = 0; i < n; i++) items.push(item.generate(rng, size));
    return listRose(items, min);
  });
}

export function tuple<A extends readonly unknown[]>(...arbs: { [K in keyof A]: Arbitrary<A[K]> }): Arbitrary<A>;
export function tuple(...arbs: Arbitrary<unknown>[]): Arbitrary<readonly unknown[]> {
  return new Arbitrary((rng, size) => zipRoses(arbs.map(a => a.generate(rng, size))));
}

export function record<R extends Record<string, unknown>>(shape: { [K in keyof R]: Arbitrary<R[K]> }): Arbitrary<R> {
  const keys = Object.keys(shape) as (keyof R & string)[];
  return tuple(...keys.map(k => shape[k] as Arbitrary<unknown>)).map(values => {
    const out = {} as R;
    keys.forEach((k, i) => { out[k] = values[i] as R[typeof k]; });
    return out;
  });
}

/** An order-preserving subset of `values`; shrinks by dropping elements. */
export function subarray<T>(values: readonly T[], opts: { minLength?: number } = {}): Arbitrary<T[]> {
  const min = opts.minLength ?? 0;
  return tuple(...values.map(() => bool()))
    .map(picks => values.filter((_, i) => picks[i]))
    .filter(sub => sub.length >= min);
}

/** A uniformly random permutation (Fisher-Yates); shrinks towards the identity order. */
export function permutation<T>(values: readonly T[]): Arbitrary<T[]> {
  const n = values.length;
  const swaps = Array.from({ length: Math.max(0, n - 1) }, (_, i) => int(i, n - 1, i));
  return tuple(...swaps).map(js => {
    const out = values.slice();
    (js as number[]).forEach((j, i) => { [out[i], out[j]] = [out[j], out[i]]; });
    return out;
  });
}

// ---------------------------------------------------------------------------------------------------
// Characters and strings
// ---------------------------------------------------------------------------------------------------

/** Characters drawn from an explicit alphabet; shrinks towards the first character. */
export const charFrom = (alphabet: string): Arbitrary<string> => elements(...Array.from(alphabet));

/** Printable ASCII (U+0020..U+007E); shrinks towards 'a'. */
export const asciiChar = (): Arbitrary<string> => int(0x20, 0x7e, 0x61).map(c => String.fromCharCode(c));

/**
 * Well-formed Unicode scalar values with a bias towards edge cases: C0 controls, DEL, the line and
 * paragraph separators, BOM, non-BMP code points (surrogate pairs) and HTML/JSON metacharacters.
 */
export const unicodeChar = (): Arbitrary<string> => frequency<string>(
  [6, asciiChar()],
  [2, int(0x00, 0x1f, 0x00).map(c => String.fromCharCode(c))],
  [2, elements('\u2028', '\u2029', '\u007f', '\u0085', '﻿', ' ', '​', '<', '>', '&', '"', '\\', '/')],
  [2, int(0xa0, 0xd7ff, 0xa0).map(c => String.fromCharCode(c))],
  [1, int(0xe000, 0xfffd, 0xe000).map(c => String.fromCharCode(c))],
  [2, int(0x10000, 0x10ffff, 0x10000).map(c => String.fromCodePoint(c))],
);

export const loneSurrogate = (): Arbitrary<string> => int(0xd800, 0xdfff, 0xd800).map(c => String.fromCharCode(c));

export const string = (char: Arbitrary<string> = asciiChar(), opts: LengthOptions = {}): Arbitrary<string> =>
  array(char, opts).map(cs => cs.join(''));

export const ascii = (opts: LengthOptions = {}): Arbitrary<string> => string(asciiChar(), opts);
export const unicode = (opts: LengthOptions = {}): Arbitrary<string> => string(unicodeChar(), opts);
export const stringOf = (alphabet: string, opts: LengthOptions = {}): Arbitrary<string> => string(charFrom(alphabet), opts);

export const LOWER = 'abcdefghijklmnopqrstuvwxyz';
export const ALNUM = LOWER + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
export const HEX = '0123456789abcdef';
export const hex = (length: number): Arbitrary<string> => stringOf(HEX, { minLength: length, maxLength: length });

// ---------------------------------------------------------------------------------------------------
// JSON values
// ---------------------------------------------------------------------------------------------------

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Finite doubles biased towards JCS edge cases (-0, integers past 2^53, sub-normals, exponents). */
export const jsonNumber = (): Arbitrary<number> => frequency<number>(
  [3, int(-1000, 1000)],
  [2, elements(-0, 0, 1, -1, 0.1, 1e21, 1e-7, 5e-324, -5e-324, Number.MAX_VALUE, -Number.MAX_VALUE,
    Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 2 ** 53 + 2, 1e300, 123456789012345680000, 4.35, 0.000001)],
  [3, tuple(int(0, 0xffffffff, 0), int(0, 0xffffffff, 0)).map(([lo, hi]) => {
    const view = new DataView(new ArrayBuffer(8));
    view.setUint32(0, hi);
    view.setUint32(4, lo);
    const n = view.getFloat64(0);
    return Number.isFinite(n) ? n : lo;
  })],
);

export function json(opts: { maxDepth?: number; key?: Arbitrary<string>; text?: Arbitrary<string> } = {}): Arbitrary<Json> {
  const depth = opts.maxDepth ?? 3;
  const text = opts.text ?? unicode({ maxLength: 12 });
  const key = opts.key ?? text;
  const scalar: Arbitrary<Json> = oneOf<Json>(constant(null), bool(), jsonNumber(), text);
  const build = (d: number): Arbitrary<Json> => {
    if (d <= 0) return scalar;
    const child = build(d - 1);
    return frequency<Json>(
      [3, scalar],
      [1, array(child, { maxLength: 5 })],
      [2, array(tuple(key, child), { maxLength: 6 }).map(entries => {
        const out: { [key: string]: Json } = {};
        for (const [k, v] of entries) Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
        return out;
      })],
    );
  };
  return build(depth);
}

/** Structural JSON equality where -0 and 0 are the same number (RFC 8785 does not distinguish them). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => jsonEqual(v, bb[i]));
  }
  const ka = Object.keys(a), kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every(k => Object.hasOwn(b as object, k) &&
    jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

// ---------------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------------

export interface PropertyOptions {
  /** Set false for callers with their own seed and run budget. */
  useEnv?: boolean;
  /** Number of random cases. Overridden by FORGE_PBT_RUNS when set. */
  runs?: number;
  /** Base seed. Overridden by FORGE_PBT_SEED when set; defaults to a hash of the property name. */
  seed?: number;
  /** Maximum number of accepted shrink steps. */
  maxShrinks?: number;
  /** Upper bound of the size parameter (grows linearly over the runs). */
  maxSize?: number;
}

export interface PropertyReport {
  name: string;
  seed: number;
  runs: number;
}

export class PropertyFailure extends Error {
  readonly seed: number;
  readonly run: number;
  readonly original: unknown;
  readonly shrunk: unknown;
  readonly shrinkSteps: number;
  constructor(name: string, seed: number, run: number, original: unknown, shrunk: unknown, shrinkSteps: number, cause: unknown) {
    const show = (v: unknown) => inspect(v, { depth: 10, breakLength: Infinity, maxArrayLength: 50, maxStringLength: 2000 });
    super([
      `Property "${name}" falsified at run ${run} (seed ${seed}; reproduce with FORGE_PBT_SEED=${seed}).`,
      `Shrunk counterexample (${shrinkSteps} steps): ${show(shrunk)}`,
      `Original counterexample: ${show(original)}`,
      `Failure: ${cause instanceof Error ? cause.stack ?? cause.message : show(cause)}`,
    ].join('\n'), { cause });
    this.name = 'PropertyFailure';
    this.seed = seed;
    this.run = run;
    this.original = original;
    this.shrunk = shrunk;
    this.shrinkSteps = shrinkSteps;
  }
}

/** Process-wide counters, reported by the suites through test diagnostics. */
export const totals = { properties: 0, cases: 0 };

const envInt = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

function settings(name: string, opts: PropertyOptions) {
  const override = opts.useEnv === false ? () => undefined : envInt;
  return {
    seed: (override('FORGE_PBT_SEED') ?? opts.seed ?? hashSeed(name)) >>> 0,
    runs: Math.max(1, override('FORGE_PBT_RUNS') ?? opts.runs ?? 100),
    maxShrinks: opts.maxShrinks ?? 400,
    maxSize: opts.maxSize ?? 30,
  };
}

type Outcome = { ok: true } | { ok: false; error: unknown };

function outcome(run: () => unknown): Outcome {
  try {
    return run() === false ? { ok: false, error: new Error('predicate returned false') } : { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

async function outcomeAsync(run: () => unknown): Promise<Outcome> {
  try {
    return (await run()) === false ? { ok: false, error: new Error('predicate returned false') } : { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

const caseRng = (seed: number, run: number) => mulberry32(splitMix32(seed ^ Math.imul(run + 1, 0x9e3779b1)));
const sizeAt = (run: number, runs: number, maxSize: number) => Math.max(1, Math.round(((run + 1) / runs) * maxSize));

export type Gen<T> = Arbitrary<T>;

interface Counterexample<T> {
  run: number;
  original: T;
  minimal: T;
  shrinkSteps: number;
  error: string;
}

export type PropertyCheckReport<T> = PropertyReport & { passedRuns: number } & (
  { ok: true; failure?: never } | { ok: false; failure: Counterexample<T> }
);

// Keep thrown causes (including non-Errors) available to the assertion API without serializing them.
const causes = new WeakMap<object, unknown>();

function* cases<T>(name: string, gen: Gen<T>, opts: PropertyOptions): Generator<T, PropertyCheckReport<T>, Outcome> {
  const { seed, runs, maxSize, maxShrinks } = settings(name, opts);
  for (let run = 0; run < runs; run++) {
    const tree = gen.generate(caseRng(seed, run), sizeAt(run, runs, maxSize));
    totals.cases++;
    const first = yield tree.value;
    if (first.ok) continue;
    let current = tree, error = first.error, shrinkSteps = 0;
    shrinking: while (shrinkSteps < maxShrinks) {
      for (const candidate of current.children()) {
        const result = yield candidate.value;
        if (!result.ok) {
          current = candidate;
          error = result.error;
          shrinkSteps++;
          continue shrinking;
        }
      }
      break;
    }
    const failure = { run, original: tree.value, minimal: current.value, shrinkSteps,
      error: error instanceof Error ? error.message : inspect(error) };
    causes.set(failure, error);
    return { ok: false, name, seed, runs, passedRuns: run, failure };
  }
  totals.properties++;
  return { ok: true, name, seed, runs, passedRuns: runs };
}

export function checkProperty<T>(name: string, gen: Gen<T>, predicate: (value: T) => void | boolean,
  opts: PropertyOptions = {}): PropertyCheckReport<T> {
  const runner = cases(name, gen, opts);
  let step = runner.next();
  while (!step.done) {
    const value = step.value;
    step = runner.next(outcome(() => predicate(value)));
  }
  return step.value;
}

export async function checkPropertyAsync<T>(name: string, gen: Gen<T>, predicate: (value: T) => void | boolean | Promise<void | boolean>,
  opts: PropertyOptions = {}): Promise<PropertyCheckReport<T>> {
  const runner = cases(name, gen, opts);
  let step = runner.next();
  while (!step.done) {
    const value = step.value;
    step = runner.next(await outcomeAsync(() => predicate(value)));
  }
  return step.value;
}

function assertProperty<T>(report: PropertyCheckReport<T>): PropertyReport {
  const { name, seed, runs, failure } = report;
  if (failure) throw new PropertyFailure(name, seed, failure.run, failure.original, failure.minimal, failure.shrinkSteps, causes.get(failure));
  return { name, seed, runs };
}

export function forAll<T>(name: string, gen: Gen<T>, predicate: (value: T) => unknown, opts?: PropertyOptions): PropertyReport {
  return assertProperty(checkProperty(name, gen, value => predicate(value) !== false, opts));
}

export async function forAllAsync<T>(name: string, gen: Gen<T>, predicate: (value: T) => unknown, opts?: PropertyOptions): Promise<PropertyReport> {
  return assertProperty(await checkPropertyAsync(name, gen, async value => (await predicate(value)) !== false, opts));
}

interface Diagnostics { diagnostic(message: string): void; name: string }

/** Runs a property inside a node:test test and records its case count and seed as a diagnostic. */
export function property<T>(t: Diagnostics, arb: Arbitrary<T>, predicate: (value: T) => unknown, opts: PropertyOptions = {}): PropertyReport {
  const report = forAll(t.name, arb, predicate, opts);
  t.diagnostic(`pbt cases=${report.runs} seed=${report.seed}`);
  return report;
}

export async function propertyAsync<T>(t: Diagnostics, arb: Arbitrary<T>, predicate: (value: T) => unknown,
  opts: PropertyOptions = {}): Promise<PropertyReport> {
  const report = await forAllAsync(t.name, arb, predicate, opts);
  t.diagnostic(`pbt cases=${report.runs} seed=${report.seed}`);
  return report;
}

/** Deterministic in-test shuffle for values whose shape is only known after generation. */
export function shuffled<T>(values: readonly T[], seed: number): T[] {
  const rng = mulberry32(seed);
  const out = values.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
