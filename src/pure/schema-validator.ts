import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ValidationResult } from '../contracts.ts';

/**
 * Draft 2020-12 JSON Schema validator compiled to closures. Supports the keyword set used by
 * schemas/*.schema.json with format assertions enabled (01-core-kernel §1 validateFormats: true).
 * $ref resolution is limited to same-document JSON pointers (including via the root $id).
 */

type SchemaNode = boolean | Record<string, unknown>;
type Validator = (data: unknown, at: string, errors: string[]) => boolean;
type Compile = (node: SchemaNode) => Validator;

const MAX_ERRORS = 100;
const DEFAULT_HARNESS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCHEMA_FILE_NAME = /^[a-z0-9][a-z0-9-]*\.schema\.json$/;

const fileCache = new Map<string, {mtimeMs: number; size: number; validator: Validator}>();
const objectCache = new WeakMap<object, { source: string; validator: Validator }>();

export function validateAgainstSchemaFile(schemaName: string, data: unknown, harnessRoot?: string): ValidationResult {
  if (!SCHEMA_FILE_NAME.test(schemaName)) {
    return { valid: false, errors: [`invalid schema name: ${schemaName}`] };
  }
  const file = path.join(harnessRoot ?? DEFAULT_HARNESS_ROOT, 'schemas', schemaName);
  const stat = fs.statSync(file);
  let cached = fileCache.get(file);
  if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
    cached = { mtimeMs: stat.mtimeMs, size: stat.size, validator: compileRoot(JSON.parse(fs.readFileSync(file, 'utf8'))) };
    fileCache.set(file, cached);
  }
  return run(cached.validator, data);
}

export function validateSchemaObject(schema: Record<string, unknown>, data: unknown): ValidationResult {
  const source = JSON.stringify(schema);
  let cached = objectCache.get(schema);
  if (!cached || source !== cached.source) {
    cached = { source, validator: compileRoot(schema) };
    objectCache.set(schema, cached);
  }
  return run(cached.validator, data);
}

function run(validator: Validator, data: unknown): ValidationResult {
  const errors: string[] = [];
  const valid = validator(data, '', errors);
  return { valid, errors: valid ? [] : errors.length ? errors : ['/: invalid'] };
}

function compileRoot(root: Record<string, unknown>): Validator {
  const rootId = typeof root.$id === 'string' ? root.$id.split('#')[0] : '';
  const byPointer = new Map<string, Validator>();

  const resolveRef = (ref: string): Validator => {
    const pointer = rootId && ref.startsWith(rootId) ? ref.slice(rootId.length) : ref;
    if (pointer !== '#' && !pointer.startsWith('#/')) throw new Error(`unsupported $ref: ${ref}`);
    const cached = byPointer.get(pointer);
    if (cached) return cached;
    // Late-bound so recursive references compile without infinite recursion.
    let target: Validator;
    const lazy: Validator = (d, at, errs) => {
      return target(d, at, errs);
    };
    byPointer.set(pointer, lazy);
    target = compile(resolvePointer(root, pointer.slice(1)));
    return lazy;
  };

  const compile: Compile = (node) => {
    if (node === true) return () => true;
    if (node === false) return (_d, at, errs) => fail(errs, at, 'false schema');
    if (!isObject(node)) throw new Error('schema must be object or boolean');
    return compileObject(node, compile, resolveRef);
  };

  return compile(root);
}

function resolvePointer(root: unknown, pointer: string): SchemaNode {
  let cur: unknown = root;
  if (pointer === '') return cur as SchemaNode;
  for (const raw of pointer.split('/').slice(1)) {
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) {
      throw new Error(`unresolvable $ref pointer #${pointer}`);
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur as SchemaNode;
}

function fail(errors: string[], at: string, message: string): false {
  if (errors.length < MAX_ERRORS) errors.push(`${at || '/'}: ${message}`);
  return false;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function matchesType(v: unknown, t: string): boolean {
  switch (t) {
    case 'null':
      return v === null;
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v);
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'object':
      return isObject(v);
    case 'array':
      return Array.isArray(v);
    default:
      return typeof v === t;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => deepEqual(x, bb[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  return keys.length === Object.keys(bo).length && keys.every((k) => Object.hasOwn(bo, k) && deepEqual(ao[k], bo[k]));
}

function makeRegExp(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'u');
  } catch {
    return new RegExp(pattern);
  }
}

const pointerEscape = (k: string): string => k.replace(/~/g, '~0').replace(/\//g, '~1');

const KEYWORDS = new Set((
  '$schema $id $ref $defs $comment title description examples default deprecated readOnly writeOnly ' +
  'type const enum minLength maxLength pattern format minimum maximum exclusiveMinimum exclusiveMaximum multipleOf ' +
  'minItems maxItems uniqueItems prefixItems items contains minContains maxContains required minProperties maxProperties ' +
  'dependentRequired dependentSchemas propertyNames properties patternProperties additionalProperties allOf anyOf oneOf not if then else'
).split(' '));

function compileObject(s: Record<string, unknown>, compile: Compile, resolveRef: (ref: string) => Validator): Validator {
  for (const key of Object.keys(s)) if (!KEYWORDS.has(key)) throw new Error(`unsupported schema keyword: ${key}`);
  const assert = (ok: boolean, keyword: string): void => {
    if (!ok) throw new Error(`invalid schema keyword: ${keyword}`);
  };
  const strings = (v: unknown): boolean => Array.isArray(v) && v.every(x => typeof x === 'string') && new Set(v).size === v.length;
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minContains', 'maxContains', 'minProperties', 'maxProperties']) {
    if (key in s) assert(Number.isInteger(s[key]) && (s[key] as number) >= 0, key);
  }
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']) {
    if (key in s) assert(Number.isFinite(s[key]), key);
  }
  for (const key of ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'dependentRequired']) {
    if (key in s) assert(isObject(s[key]), key);
  }
  for (const key of ['$ref', 'pattern', 'format']) if (key in s) assert(typeof s[key] === 'string', key);
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    if (key in s) assert(Array.isArray(s[key]) && s[key].length > 0, key);
  }
  if ('required' in s) assert(strings(s.required), 'required');
  if ('enum' in s) assert(Array.isArray(s.enum), 'enum');
  if ('uniqueItems' in s) assert(typeof s.uniqueItems === 'boolean', 'uniqueItems');
  if (isObject(s.dependentRequired)) assert(Object.values(s.dependentRequired).every(strings), 'dependentRequired');
  if ('type' in s) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    assert(strings(types) && types.length > 0 && types.every(t => ['string','null','boolean','object','array','number','integer'].includes(t)), 'type');
  }
  if (isObject(s.$defs)) for (const def of Object.values(s.$defs)) compile(def as SchemaNode);
  const checks: Validator[] = [];

  if (typeof s.$ref === 'string') checks.push(resolveRef(s.$ref));
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    checks.push((d, at, errs) => types.some((t) => matchesType(d, t)) || fail(errs, at, `must be of type ${types.join('|')}`));
  }
  if ('const' in s) {
    const c = s.const;
    checks.push((d, at, errs) => deepEqual(d, c) || fail(errs, at, `must equal const ${JSON.stringify(c)}`));
  }
  if (Array.isArray(s.enum)) {
    const values = s.enum as unknown[];
    checks.push((d, at, errs) => values.some((v) => deepEqual(d, v)) || fail(errs, at, 'must be one of the enum values'));
  }

  addStringChecks(s, checks);
  addNumberChecks(s, checks);
  addArrayChecks(s, checks, compile);
  addObjectChecks(s, checks, compile);
  addCombinatorChecks(s, checks, compile);

  return (d, at, errs) => {
    let ok = true;
    for (const check of checks) if (!check(d, at, errs)) ok = false;
    return ok;
  };
}

function addStringChecks(s: Record<string, unknown>, checks: Validator[]): void {
  const push = (fn: (v: string, at: string, errs: string[]) => boolean): void => {
    checks.push((d, at, errs) => typeof d !== 'string' || fn(d, at, errs));
  };
  if (typeof s.minLength === 'number') {
    const n = s.minLength;
    push((v, at, errs) => [...v].length >= n || fail(errs, at, `must have length >= ${n}`));
  }
  if (typeof s.maxLength === 'number') {
    const n = s.maxLength;
    push((v, at, errs) => [...v].length <= n || fail(errs, at, `must have length <= ${n}`));
  }
  if (typeof s.pattern === 'string') {
    const re = makeRegExp(s.pattern);
    const src = s.pattern;
    push((v, at, errs) => re.test(v) || fail(errs, at, `must match pattern ${src}`));
  }
  if (typeof s.format === 'string') {
    if (!Object.hasOwn(FORMATS, s.format)) throw new Error(`unsupported schema format: ${s.format}`);
    const check = FORMATS[s.format];
    const name = s.format;
    push((v, at, errs) => check(v) || fail(errs, at, `must match format ${name}`));
  }
}

function decimal(n: number): [bigint, number] {
  const [mantissa, exp = '0'] = n.toString().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return [BigInt(whole + fraction), Number(exp) - fraction.length];
}

function addNumberChecks(s: Record<string, unknown>, checks: Validator[]): void {
  const bound = (key: string, ok: (v: number, n: number) => boolean, op: string): void => {
    if (typeof s[key] !== 'number') return;
    const n = s[key] as number;
    checks.push((d, at, errs) => typeof d !== 'number' || ok(d, n) || fail(errs, at, `must be ${op} ${n}`));
  };
  bound('minimum', (v, n) => v >= n, '>=');
  bound('maximum', (v, n) => v <= n, '<=');
  bound('exclusiveMinimum', (v, n) => v > n, '>');
  bound('exclusiveMaximum', (v, n) => v < n, '<');
  if (s.multipleOf !== undefined) {
    if (typeof s.multipleOf !== 'number' || !Number.isFinite(s.multipleOf) || s.multipleOf <= 0) throw new Error('multipleOf must be positive');
    const [divisor, exponent] = decimal(s.multipleOf);
    bound('multipleOf', (v) => {
      if (!Number.isFinite(v)) return false;
      const [coefficient, power] = decimal(v);
      const shift = power - exponent;
      return shift >= 0 ? (coefficient * 10n ** BigInt(shift)) % divisor === 0n
        : coefficient % (divisor * 10n ** BigInt(-shift)) === 0n;
    }, 'a multiple of');
  }
}

function addArrayChecks(s: Record<string, unknown>, checks: Validator[], compile: Compile): void {
  const push = (fn: (v: unknown[], at: string, errs: string[]) => boolean): void => {
    checks.push((d, at, errs) => !Array.isArray(d) || fn(d, at, errs));
  };
  if (typeof s.minItems === 'number') {
    const n = s.minItems;
    push((v, at, errs) => v.length >= n || fail(errs, at, `must have >= ${n} items`));
  }
  if (typeof s.maxItems === 'number') {
    const n = s.maxItems;
    push((v, at, errs) => v.length <= n || fail(errs, at, `must have <= ${n} items`));
  }
  if (s.uniqueItems === true) {
    push((v, at, errs) => {
      for (let i = 0; i < v.length; i++) {
        for (let j = i + 1; j < v.length; j++) {
          if (deepEqual(v[i], v[j])) return fail(errs, at, `items ${i} and ${j} must be unique`);
        }
      }
      return true;
    });
  }
  const prefix = Array.isArray(s.prefixItems) ? (s.prefixItems as SchemaNode[]).map(compile) : [];
  const items = s.items !== undefined ? compile(s.items as SchemaNode) : undefined;
  if (prefix.length || items) {
    push((v, at, errs) => {
      let ok = true;
      v.forEach((item, i) => {
        const validator = i < prefix.length ? prefix[i] : items;
        if (validator && !validator(item, `${at}/${i}`, errs)) ok = false;
      });
      return ok;
    });
  }
  if (s.contains !== undefined) {
    const contains = compile(s.contains as SchemaNode);
    const min = typeof s.minContains === 'number' ? s.minContains : 1;
    const max = typeof s.maxContains === 'number' ? s.maxContains : Infinity;
    push((v, at, errs) => {
      const count = v.filter((item, i) => contains(item, `${at}/${i}`, [])).length;
      if (count < min) return fail(errs, at, `must contain >= ${min} matching items (found ${count})`);
      if (count > max) return fail(errs, at, `must contain <= ${max} matching items (found ${count})`);
      return true;
    });
  }
}

function addObjectChecks(s: Record<string, unknown>, checks: Validator[], compile: Compile): void {
  const push = (fn: (v: Record<string, unknown>, at: string, errs: string[]) => boolean): void => {
    checks.push((d, at, errs) => !isObject(d) || fn(d, at, errs));
  };
  if (Array.isArray(s.required)) {
    const required = s.required as string[];
    push((v, at, errs) => {
      let ok = true;
      for (const k of required) if (!Object.hasOwn(v, k)) ok = fail(errs, at, `must have required property '${k}'`);
      return ok;
    });
  }
  if (typeof s.minProperties === 'number') {
    const n = s.minProperties;
    push((v, at, errs) => Object.keys(v).length >= n || fail(errs, at, `must have >= ${n} properties`));
  }
  if (typeof s.maxProperties === 'number') {
    const n = s.maxProperties;
    push((v, at, errs) => Object.keys(v).length <= n || fail(errs, at, `must have <= ${n} properties`));
  }
  if (isObject(s.dependentRequired)) {
    const deps = Object.entries(s.dependentRequired as Record<string, string[]>);
    push((v, at, errs) => {
      let ok = true;
      for (const [k, needs] of deps) {
        if (!Object.hasOwn(v, k)) continue;
        for (const n of needs) if (!Object.hasOwn(v, n)) ok = fail(errs, at, `property '${k}' requires '${n}'`);
      }
      return ok;
    });
  }
  if (isObject(s.dependentSchemas)) {
    const deps = Object.entries(s.dependentSchemas).map(([k, node]) => [k, compile(node as SchemaNode)] as const);
    push((v, at, errs) => deps.map(([k, val]) => !Object.hasOwn(v, k) || val(v, at, errs)).every(Boolean));
  }
  if (s.propertyNames !== undefined) {
    const names = compile(s.propertyNames as SchemaNode);
    push((v, at, errs) => {
      let ok = true;
      for (const k of Object.keys(v)) {
        if (!names(k, `${at}/${pointerEscape(k)}`, errs)) ok = fail(errs, at, `property name '${k}' is invalid`);
      }
      return ok;
    });
  }

  const props = new Map(
    Object.entries(isObject(s.properties) ? s.properties : {}).map(([k, node]) => [k, compile(node as SchemaNode)] as const),
  );
  const patterns = Object.entries(isObject(s.patternProperties) ? s.patternProperties : {}).map(
    ([p, node]) => [makeRegExp(p), compile(node as SchemaNode)] as const,
  );
  const additional = s.additionalProperties !== undefined ? compile(s.additionalProperties as SchemaNode) : undefined;
  const additionalForbidden = s.additionalProperties === false;
  if (!props.size && !patterns.length && !additional) return;

  push((v, at, errs) => {
    let ok = true;
    for (const k of Object.keys(v)) {
      const childAt = `${at}/${pointerEscape(k)}`;
      let matched = false;
      const pv = props.get(k);
      if (pv) {
        matched = true;
        if (!pv(v[k], childAt, errs)) ok = false;
      }
      for (const [re, pval] of patterns) {
        if (!re.test(k)) continue;
        matched = true;
        if (!pval(v[k], childAt, errs)) ok = false;
      }
      if (matched || !additional) continue;
      if (additionalForbidden) ok = fail(errs, childAt, 'additional property not allowed');
      else if (!additional(v[k], childAt, errs)) ok = false;
    }
    return ok;
  });
}

function addCombinatorChecks(s: Record<string, unknown>, checks: Validator[], compile: Compile): void {
  const list = (k: string): Validator[] => (Array.isArray(s[k]) ? (s[k] as SchemaNode[]).map(compile) : []);
  const allOf = list('allOf');
  if (allOf.length) checks.push((d, at, errs) => allOf.map((v) => v(d, at, errs)).every(Boolean));

  const anyOf = list('anyOf');
  if (anyOf.length) {
    checks.push((d, at, errs) => {
      const local: string[] = [];
      if (anyOf.some((v) => v(d, at, local))) return true;
      errs.push(...local.slice(0, 10));
      return fail(errs, at, 'must match at least one schema in anyOf');
    });
  }
  const oneOf = list('oneOf');
  if (oneOf.length) {
    checks.push((d, at, errs) => {
      const local: string[] = [];
      const count = oneOf.filter((v) => v(d, at, local)).length;
      if (count === 1) return true;
      if (count === 0) errs.push(...local.slice(0, 10));
      return fail(errs, at, `must match exactly one schema in oneOf (matched ${count})`);
    });
  }
  if (s.not !== undefined) {
    const not = compile(s.not as SchemaNode);
    checks.push((d, at, errs) => !not(d, at, []) || fail(errs, at, 'must NOT match the schema in not'));
  }
  const then = s.then !== undefined ? compile(s.then as SchemaNode) : undefined;
  const otherwise = s.else !== undefined ? compile(s.else as SchemaNode) : undefined;
  if (s.if !== undefined) {
    const cond = compile(s.if as SchemaNode);
    checks.push((d, at, errs) => {
      const branch = cond(d, at, []) ? then : otherwise;
      return branch ? branch(d, at, errs) : true;
    });
  }
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/;

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

const FORMATS: Record<string, (v: string) => boolean> = {
  date: (v) => {
    const m = DATE_RE.exec(v);
    return !!m && validDate(+m[1], +m[2], +m[3]);
  },
  'date-time': (v) => {
    const m = DATE_TIME_RE.exec(v);
    if (!m || !validDate(+m[1], +m[2], +m[3])) return false;
    if (+m[4] > 23 || +m[5] > 59 || +m[6] > 60) return false;
    return m[7] === undefined || (+m[7] <= 23 && +m[8] <= 59);
  },
  uri: (v) => /^[A-Za-z][A-Za-z0-9+.-]*:[^\s"<>\\^`{|}]*$/.test(v),
  'uri-reference': (v) => /^[^\s"<>\\^`{|}]*$/.test(v),
};

/** Parse a calendar-valid ISO timestamp with an explicit time zone. */
export function parseIsoInstant(value: unknown): number {
  return typeof value === 'string' && FORMATS['date-time'](value) ? Date.parse(value) : NaN;
}
