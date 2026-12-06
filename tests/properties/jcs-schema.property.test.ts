// P1 — RFC 8785 JCS structural hashing (653d4a3 jcs.ts: UTF-16 key order, -0, lone surrogates, U+2028).
// P2 — Draft 2020-12 schema validator against the shipped contracts (653d4a3/c1ee933 schema-validator.ts).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { canonicalizeJcs, jcsSha256 } from '../../src/pure/jcs.ts';
import { validateAgainstSchemaFile, validateSchemaObject } from '../../src/pure/schema-validator.ts';
import {
  ascii, constant, elements, frequency, int, json, jsonEqual, loneSurrogate, mulberry32, oneOf, property, record, shuffled,
  stringOf, tuple, unicode, type Json,
} from './shrinking-pbt.ts';

const harness = resolve(import.meta.dirname, '../..');

/** Independent RFC 8785 oracle: UTF-16 code-unit key order, ECMAScript number text, JSON string escapes. */
function oracle(value: Json): string {
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(oracle).join(',') + ']';
  const keys = Object.keys(value).sort((a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const d = a.charCodeAt(i) - b.charCodeAt(i);
      if (d) return d;
    }
    return a.length - b.length;
  });
  return '{' + keys.map(k => JSON.stringify(k) + ':' + oracle(value[k])).join(',') + '}';
}

const define = (out: { [key: string]: Json }, key: string, value: Json) =>
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });

/** Rebuilds every object with its keys inserted in a seeded random order. */
function permuteKeys(value: Json, seed: number): Json {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v, i) => permuteKeys(v, seed + i + 1));
  const out: { [key: string]: Json } = {};
  for (const k of shuffled(Object.keys(value), seed)) define(out, k, permuteKeys(value[k], seed ^ k.length));
  return out;
}

function negateZeros(value: Json): Json {
  if (value === 0) return -0;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(negateZeros);
  const out: { [key: string]: Json } = {};
  for (const k of Object.keys(value)) define(out, k, negateZeros(value[k]));
  return out;
}

/** Applies one seeded structural edit somewhere in the tree. */
function mutate(value: Json, seed: number): Json {
  const rng = mulberry32(seed);
  const edit = (v: Json, depth: number): Json => {
    const size = v !== null && typeof v === 'object' ? (Array.isArray(v) ? v.length : Object.keys(v).length) : 0;
    if (size && rng.int(0, 2) > 0) {
      if (Array.isArray(v)) {
        const i = rng.int(0, v.length - 1);
        return v.map((x, j) => (j === i ? edit(x, depth + 1) : x));
      }
      const obj = v as { [key: string]: Json };
      const keys = Object.keys(obj);
      const k = keys[rng.int(0, keys.length - 1)];
      const out: { [key: string]: Json } = {};
      for (const key of keys) define(out, key, key === k ? edit(obj[key], depth + 1) : obj[key]);
      return out;
    }
    switch (rng.int(0, 6)) {
      case 0: return typeof v === 'number' ? (v === Number.MAX_VALUE ? 0 : v + 1 === v ? v * 2 || 1 : v + 1) : 0;
      case 1: return typeof v === 'string' ? v + '\u2028' : 'x';
      case 2: return v === null ? false : null;
      case 3: return Array.isArray(v) ? [...v, null] : [v];
      case 4: {
        if (v === null || typeof v !== 'object' || Array.isArray(v)) return { v };
        const out: { [key: string]: Json } = {};
        for (const key of Object.keys(v)) define(out, key, v[key]);
        return define(out, 'k' + depth + '\u2029' + size, 1);
      }
      case 5: return typeof v === 'boolean' ? !v : true;
      default: {
        if (v !== null && typeof v === 'object' && !Array.isArray(v) && size) {
          const out: { [key: string]: Json } = {};
          for (const key of Object.keys(v).slice(1)) define(out, key, v[key]);
          return out;
        }
        return String(v) + '!';
      }
    }
  };
  return edit(value, 0);
}

const jcsText = frequency<string>(
  [4, unicode({ maxLength: 10 })],
  [1, elements('\u2028', '\u2029', '\u0000\u001f\u007f', '😀', '€', 'é', 'é', 'דּ', '\r\n', '</script>', '__proto__')],
);
const documents = json({ maxDepth: 4, text: jcsText });

test('P1: canonical bytes and hashes are invariant under object key permutation', t => {
  property(t, tuple(documents, int(0, 0xffffffff)), ([doc, seed]) => {
    const permuted = permuteKeys(doc, seed);
    assert.equal(canonicalizeJcs(permuted), canonicalizeJcs(doc));
    assert.equal(jcsSha256(permuted), jcsSha256(doc));
  }, { runs: 500 });
});

test('P1: canonical output matches an independent RFC 8785 oracle and is a parse/serialize fixpoint', t => {
  property(t, documents, doc => {
    const text = canonicalizeJcs(doc);
    assert.equal(text, oracle(doc));
    const parsed = JSON.parse(text) as Json;
    assert.ok(jsonEqual(parsed, doc));
    assert.equal(canonicalizeJcs(parsed), text);
  }, { runs: 500 });
});

test('P1: -0 hashes exactly like 0 at every position', t => {
  property(t, documents, doc => {
    assert.equal(jcsSha256(negateZeros(doc)), jcsSha256(doc));
    assert.equal(canonicalizeJcs(-0), '0');
  }, { runs: 300 });
});

test('P1: line/paragraph separators stay literal while control characters use lowercase \\u escapes', t => {
  property(t, tuple(unicode({ maxLength: 24 }), elements('\u2028', '\u2029'), int(0, 0x1f)), ([text, separator, control]) => {
    const s = text + separator + String.fromCharCode(control);
    const out = canonicalizeJcs({ [s]: s });
    assert.ok(out.includes(separator), 'U+2028/U+2029 are emitted raw per RFC 8785 §3.2.2.2');
    assert.ok(!/[\u0000-\u001f]/.test(out), 'C0 controls never appear raw');
    assert.ok((out.match(/\\u[0-9a-fA-F]{4}/g) ?? []).every(e => e === e.toLowerCase()), 'hex escapes are lowercase');
    assert.deepEqual(JSON.parse(out), { [s]: s });
  }, { runs: 300 });
});

test('P1: a lone surrogate anywhere (key or value) is rejected instead of hashed', t => {
  const site = oneOf<'key' | 'value' | 'nested'>(constant('key'), constant('value'), constant('nested'));
  property(t, tuple(documents, loneSurrogate(), ascii({ maxLength: 6 }), site), ([doc, lone, pad, where]) => {
    const bad = pad + lone + pad;
    const poisoned = where === 'key' ? { [bad]: doc } : where === 'value' ? { k: bad, doc } : [doc, [{ deep: [bad] }]];
    assert.throws(() => canonicalizeJcs(poisoned), TypeError);
    assert.throws(() => jcsSha256(poisoned), TypeError);
  }, { runs: 300 });
});

test('P1: any structural value mutation changes jcsSha256', t => {
  let changed = 0;
  property(t, tuple(documents, int(0, 0xffffffff)), ([doc, seed]) => {
    const edited = mutate(doc, seed);
    if (jsonEqual(edited, doc)) return;
    changed++;
    assert.notEqual(jcsSha256(edited), jcsSha256(doc));
  }, { runs: 500 });
  assert.ok(changed > 400, 'most cases apply a real mutation');
});

// ---------------------------------------------------------------------------------------------------
// P2 — schema validator
// ---------------------------------------------------------------------------------------------------

type Schema = Record<string, unknown>;
const schemaFiles = readdirSync(join(harness, 'schemas')).filter(f => f.endsWith('.schema.json')).sort();
const schemas = schemaFiles.map(file => ({ file, schema: JSON.parse(readFileSync(join(harness, 'schemas', file), 'utf8')) as Schema }));

function resolveRef(root: Schema, node: Schema): Schema {
  let current = node;
  for (let i = 0; i < 8 && current && typeof current.$ref === 'string'; i++) {
    const pointer = (current.$ref as string).replace(/^[^#]*#/, '');
    current = pointer.split('/').filter(Boolean)
      .reduce<unknown>((at, part) => (at as Schema)?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], root) as Schema;
  }
  return current;
}

type Mutation = 'extra' | 'missing' | 'enum' | 'pattern' | 'range' | 'type';
interface Target { prop: string; node: Schema }

function targets(root: Schema, kind: Mutation): Target[] {
  const props = (root.properties ?? {}) as Record<string, Schema>;
  return Object.entries(props).map(([prop, raw]) => ({ prop, node: resolveRef(root, raw) })).filter(({ node }) => {
    if (typeof node !== 'object' || node === null) return false;
    if (kind === 'enum') return Array.isArray(node.enum) || 'const' in node;
    if (kind === 'pattern') return node.type === 'string' && typeof node.pattern === 'string';
    if (kind === 'range') return (node.type === 'integer' || node.type === 'number') &&
      (typeof node.minimum === 'number' || typeof node.maximum === 'number' || typeof node.exclusiveMinimum === 'number');
    if (kind === 'type') return typeof node.type === 'string' && !node.oneOf && !node.anyOf;
    return true;
  });
}

const WRONG_TYPE: Record<string, unknown> = {
  string: 12345, integer: 'one', number: 'one', boolean: 'true', array: { not: 'an array' }, object: ['not', 'an', 'object'], null: 0,
};

const schemaCase = record({
  schemaIndex: int(0, schemas.length - 1),
  exampleIndex: int(0, 7),
  mutation: elements<Mutation>('extra', 'missing', 'enum', 'pattern', 'range', 'type'),
  pick: int(0, 1000),
  junk: unicode({ minLength: 1, maxLength: 12 }),
  extraKey: stringOf('abcdefghijklmnopqrstuvwxyz_', { minLength: 1, maxLength: 10 }),
  delta: int(1, 1_000_000),
  keySeed: int(0, 0xffffffff),
});

test('P2: every shipped example validates, regardless of key order and JSON round-tripping', t => {
  property(t, tuple(int(0, schemas.length - 1), int(0, 7), int(0, 0xffffffff)), ([si, ei, seed]) => {
    const { file, schema } = schemas[si];
    const examples = schema.examples as Json[];
    const example = JSON.parse(JSON.stringify(examples[ei % examples.length])) as Json;
    const permuted = permuteKeys(example, seed);
    assert.deepEqual(validateAgainstSchemaFile(file, permuted, harness), { valid: true, errors: [] }, file);
    assert.equal(validateSchemaObject(schema, permuted).valid, true, file);
  }, { runs: 200 });
});

test('P2: additionalProperties, required, enum, pattern, numeric range and type violations are always rejected', t => {
  let mutated = 0;
  property(t, schemaCase, c => {
    const { file, schema } = schemas[c.schemaIndex];
    const examples = schema.examples as Record<string, unknown>[];
    const doc = structuredClone(examples[c.exampleIndex % examples.length]);
    const choose = <T>(xs: T[]) => xs[c.pick % xs.length];
    switch (c.mutation) {
      case 'extra': {
        const key = 'x_' + c.extraKey;
        if (Object.hasOwn((schema.properties ?? {}) as object, key)) return;
        doc[key] = c.junk;
        break;
      }
      case 'missing': {
        const required = ((schema.required ?? []) as string[]).filter(k => Object.hasOwn(doc, k));
        if (!required.length) return;
        delete doc[choose(required)];
        break;
      }
      case 'enum': {
        const options = targets(schema, 'enum');
        if (!options.length) return;
        const { prop, node } = choose(options);
        const allowed = Array.isArray(node.enum) ? node.enum : [node.const];
        const value = 'not-' + c.junk;
        if (allowed.some(a => jsonEqual(a, value))) return;
        doc[prop] = value;
        break;
      }
      case 'pattern': {
        const options = targets(schema, 'pattern');
        if (!options.length) return;
        const { prop, node } = choose(options);
        const re = new RegExp(node.pattern as string, 'u');
        const value = [c.junk, ' ' + c.junk + ' ', '\u0000', '\u2028' + c.junk].find(v => !re.test(v));
        if (value === undefined) return;
        doc[prop] = value;
        break;
      }
      case 'range': {
        const options = targets(schema, 'range');
        if (!options.length) return;
        const { prop, node } = choose(options);
        if (typeof node.minimum === 'number') doc[prop] = node.minimum - c.delta;
        else if (typeof node.exclusiveMinimum === 'number') doc[prop] = node.exclusiveMinimum - (c.delta - 1);
        else doc[prop] = (node.maximum as number) + c.delta;
        break;
      }
      case 'type': {
        const options = targets(schema, 'type');
        if (!options.length) return;
        const { prop, node } = choose(options);
        doc[prop] = WRONG_TYPE[node.type as string];
        break;
      }
    }
    mutated++;
    const permuted = permuteKeys(JSON.parse(JSON.stringify(doc)) as Json, c.keySeed);
    const result = validateAgainstSchemaFile(file, permuted, harness);
    assert.equal(result.valid, false, `${file} accepted a ${c.mutation} mutation: ${JSON.stringify(doc).slice(0, 300)}`);
    assert.ok(result.errors.length > 0);
    assert.equal(validateSchemaObject(schema, permuted).valid, false);
  }, { runs: 600 });
  t.diagnostic(`applied mutations=${mutated}`);
  assert.ok(mutated > 300, 'most generated cases exercise a mutation');
});
