import * as crypto from 'node:crypto';

/** RFC 8785 JSON Canonicalization Scheme. Throws on values JSON cannot represent. */
export function canonicalizeJcs(value: unknown): string {
  return serialize(value, new Set());
}

function serialize(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('JCS: non-finite number');
      // ECMAScript Number::toString is the RFC 8785 number serialization; -0 becomes "0".
      return Object.is(value, -0) ? '0' : String(value);
    case 'string':
      return serializeString(value);
    case 'object':
      break;
    default:
      throw new TypeError(`JCS: unsupported type ${typeof value}`);
  }
  const obj = value as object;
  if (seen.has(obj)) throw new TypeError('JCS: circular structure');
  seen.add(obj);
  let out: string;
  if (Object.getOwnPropertySymbols(obj).length) throw new TypeError('JCS: symbol property');
  if (Array.isArray(obj)) {
    const parts: string[] = [];
    if (Object.keys(obj).length !== obj.length) throw new TypeError('JCS: non-JSON array');
    for (let i = 0; i < obj.length; i++) {
      if (!Object.hasOwn(obj, i)) throw new TypeError('JCS: sparse array');
      parts.push(serialize(obj[i], seen));
    }
    out = '[' + parts.join(',') + ']';
  } else {
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null && proto !== Object.prototype) throw new TypeError('JCS: expected plain JSON object');
    const record = obj as Record<string, unknown>;
    // Default sort compares UTF-16 code units, exactly what RFC 8785 §3.2.3 requires.
    const keys = Object.keys(record).sort();
    out = '{' + keys.map((k) => serializeString(k) + ':' + serialize(record[k], seen)).join(',') + '}';
  }
  seen.delete(obj);
  return out;
}

function serializeString(s: string): string {
  if (!s.isWellFormed()) throw new TypeError('JCS: lone surrogate in string');
  return JSON.stringify(s);
}

type HashFn = (algorithm: string, data: string | Uint8Array, outputEncoding: 'hex') => string;
const oneShotHash: HashFn | undefined =
  typeof (crypto as { hash?: unknown }).hash === 'function' ? (crypto as unknown as { hash: HashFn }).hash : undefined;

export function sha256Hex(input: string | Uint8Array): string {
  if (oneShotHash) return oneShotHash('sha256', input, 'hex');
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function jcsSha256(value: unknown): string {
  return sha256Hex(canonicalizeJcs(value));
}
