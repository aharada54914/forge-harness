// Zero-dependency YAML 1.2 subset: block maps/sequences, flow collections, quoted/plain scalars,
// block scalars (| |- > >-) and comments. Enough for every Forge contract file; anything outside
// the subset throws YamlError instead of guessing.

export class YamlError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(`YAML line ${line}: ${message}`);
    this.line = line;
  }
}

interface Line {
  indent: number;
  text: string;
  no: number;
}

const stripComment = (s: string): string => {
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || s[i - 1] === ' ' || s[i - 1] === '\t')) return s.slice(0, i).trimEnd();
  }
  return s.trimEnd();
};

const parseQuoted = (s: string, no: number): string => {
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new YamlError('unterminated single-quoted string', no);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  try {
    return JSON.parse(s) as string;
  } catch {
    throw new YamlError(`invalid double-quoted string ${s}`, no);
  }
};

const scalar = (raw: string, no: number): unknown => {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"') || s.startsWith("'")) return parseQuoted(s, no);
  if (s.startsWith('[') || s.startsWith('{')) return parseFlow(s, no);
  if (/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?$/.test(s)) return Number(s);
  if (s.startsWith('&') || s.startsWith('*') || s.startsWith('!')) throw new YamlError(`unsupported YAML feature: ${s}`, no);
  return s;
};

const parseFlow = (src: string, no: number): unknown => {
  let i = 0;
  const ws = (): void => {
    while (i < src.length && /\s/.test(src[i] ?? '')) i++;
  };
  const token = (stops: string): string => {
    ws();
    const c = src[i];
    if (c === '"' || c === "'") {
      const start = i++;
      while (i < src.length) {
        if (src[i] === '\\' && c === '"') i += 2;
        else if (src[i] === c) {
          if (c === "'" && src[i + 1] === "'") i += 2;
          else break;
        } else i++;
      }
      i++;
      return src.slice(start, i);
    }
    const start = i;
    while (i < src.length && !stops.includes(src[i] ?? '')) i++;
    return src.slice(start, i).trim();
  };
  const value = (): unknown => {
    ws();
    if (src[i] === '[') {
      i++;
      const out: unknown[] = [];
      ws();
      if (src[i] === ']') {
        i++;
        return out;
      }
      for (;;) {
        if (src[i] === ',') throw new YamlError('missing sequence entry', no);
        out.push(value());
        ws();
        if (src[i] === ',') {
          i++;
          ws();
          if (src[i] !== ']') continue;
        }
        if (src[i] === ']') {
          i++;
          return out;
        } else throw new YamlError(`bad flow sequence: ${src}`, no);
      }
    }
    if (src[i] === '{') {
      i++;
      const out: Record<string, unknown> = {};
      ws();
      if (src[i] === '}') {
        i++;
        return out;
      }
      for (;;) {
        const k = token(':,}');
        ws();
        if (src[i] !== ':') throw new YamlError(`bad flow mapping: ${src}`, no);
        i++;
        const key = String(scalar(k, no));
        if (Object.hasOwn(out, key)) throw new YamlError(`duplicate key ${key}`, no);
        Object.defineProperty(out, key, { value: value(), writable: true, configurable: true, enumerable: true });
        ws();
        if (src[i] === ',') {
          i++;
          ws();
          if (src[i] !== '}') continue;
        }
        if (src[i] === '}') {
          i++;
          return out;
        } else throw new YamlError(`bad flow mapping: ${src}`, no);
      }
    }
    return scalar(token(',]}'), no);
  };
  const v = value();
  ws();
  if (i !== src.length) throw new YamlError(`trailing characters in flow value: ${src}`, no);
  return v;
};

const keyMatch = (text: string): { key: string; rest: string } | null => {
  const m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"{[\]}-][^:#]*?|-[^\s:#][^:#]*?)\s*:(?:\s+(.*))?$/.exec(text);
  if (!m) return null;
  const rawKey = m[1] ?? '';
  const key = rawKey.startsWith('"') || rawKey.startsWith("'") ? parseQuoted(rawKey, 0) : rawKey.trim();
  return { key, rest: m[2] ?? '' };
};

const isSeqLine = (text: string): boolean => text === '-' || text.startsWith('- ');

class Parser {
  private readonly lines: Line[] = [];
  private readonly raw: string[];
  private pos = 0;

  constructor(src: string) {
    this.raw = src.replace(/\r\n?/g, '\n').split('\n');
    this.raw.forEach((rawLine, idx) => {
      if (/^\t/.test(rawLine)) throw new YamlError('tab indentation is not allowed', idx + 1);
      const text = stripComment(rawLine);
      const t = text.trim();
      if (t === '' || t === '---' || t === '...') return;
      this.lines.push({ indent: text.length - text.trimStart().length, text: t, no: idx + 1 });
    });
  }

  parse(): unknown {
    if (this.lines.length === 0) return null;
    const v = this.block(this.lines[0]?.indent ?? 0);
    const extra = this.lines[this.pos];
    if (extra) throw new YamlError('unexpected content', extra.no);
    return v;
  }

  private block(indent: number): unknown {
    const first = this.lines[this.pos];
    if (!first || first.indent < indent) return null;
    if (isSeqLine(first.text)) return this.seq(first.indent);
    if (keyMatch(first.text)) return this.map(first.indent);
    this.pos++;
    return this.inline(first.text, first.no, first.indent);
  }

  private seq(indent: number): unknown[] {
    const out: unknown[] = [];
    for (let l = this.lines[this.pos]; l && l.indent === indent && isSeqLine(l.text); l = this.lines[this.pos]) {
      const rest = l.text === '-' ? '' : l.text.slice(2).trimStart();
      this.pos++;
      if (rest === '') out.push(this.block(indent + 1));
      else if (keyMatch(rest)) {
        const childIndent = indent + (l.text.length - rest.length);
        this.lines.splice(this.pos, 0, { indent: childIndent, text: rest, no: l.no });
        out.push(this.map(childIndent));
      } else out.push(this.inline(rest, l.no, indent));
    }
    return out;
  }

  private map(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (let l = this.lines[this.pos]; l && l.indent === indent && !isSeqLine(l.text); l = this.lines[this.pos]) {
      const kv = keyMatch(l.text);
      if (!kv) throw new YamlError(`expected "key: value", got ${l.text}`, l.no);
      if (Object.hasOwn(out, kv.key)) throw new YamlError(`duplicate key ${kv.key}`, l.no);
      Object.defineProperty(out, kv.key, { value: null, writable: true, configurable: true, enumerable: true });
      this.pos++;
      if (kv.rest === '') {
        const next = this.lines[this.pos];
        out[kv.key] = next && (next.indent > indent || (next.indent === indent && isSeqLine(next.text))) ? this.block(next.indent) : null;
      } else out[kv.key] = this.inline(kv.rest, l.no, indent);
    }
    const stray = this.lines[this.pos];
    if (stray && stray.indent > indent) throw new YamlError('bad indentation', stray.no);
    return out;
  }

  private inline(rest: string, no: number, parentIndent: number): unknown {
    const bs = /^([|>])([+-]?)$/.exec(rest);
    if (!bs) return scalar(rest, no);
    const body: string[] = [];
    let blockIndent = -1;
    let rawIdx = no;
    while (rawIdx < this.raw.length) {
      const rawLine = this.raw[rawIdx] ?? '';
      if (rawLine.trim() !== '') {
        const ind = rawLine.length - rawLine.trimStart().length;
        if (ind <= parentIndent) break;
        if (blockIndent < 0) blockIndent = ind;
        if (ind < blockIndent) break;
      }
      body.push(rawLine);
      rawIdx++;
    }
    // split() adds a sentinel after the final break. It is not a physical empty line.
    const finalBreak = rawIdx < this.raw.length || this.raw.at(-1) === '';
    if (rawIdx === this.raw.length && this.raw.at(-1) === '') body.pop();
    while (this.pos < this.lines.length && (this.lines[this.pos]?.no ?? 0) <= rawIdx) this.pos++;
    const linesOut = body.map((b) => b.slice(Math.max(blockIndent, 0)));
    const text = bs[1] === '|' ? linesOut.join('\n') : linesOut.join('\n').replace(/([^\n])\n(?=[^\n])/g, '$1 ');
    const full = text + (finalBreak && body.length ? '\n' : '');
    if (bs[2] === '+') return full;
    const stripped = full.replace(/\n+$/, '');
    return bs[2] === '-' || !stripped || full === stripped ? stripped : stripped + '\n';
  }
}

export const parseYaml = (src: string): unknown => new Parser(src).parse();

const PLAIN_SAFE = /^[A-Za-z_./][A-Za-z0-9_ ./@()+-]*$/;
const RESERVED = new Set(['true', 'false', 'null', '~', 'yes', 'no', 'on', 'off']);

const emitString = (s: string): string =>
  s !== '' && PLAIN_SAFE.test(s) && !RESERVED.has(s.toLowerCase()) && !s.endsWith(' ') ? s : JSON.stringify(s);

const emitKey = (k: string): string => (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k) ? k : JSON.stringify(k));

const emitScalar = (v: unknown): string => {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return v.includes('\n') ? JSON.stringify(v) : emitString(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new TypeError(`cannot emit ${typeof v} as YAML scalar`);
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmpty = (v: unknown): boolean => (Array.isArray(v) ? v.length > 0 : isPlainObject(v) && Object.keys(v).length > 0);

const emitInline = (v: unknown): string => {
  if (Array.isArray(v)) return v.length === 0 ? '[]' : `[${v.map(emitInline).join(', ')}]`;
  if (isPlainObject(v)) {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    return entries.length === 0 ? '{}' : `{${entries.map(([k, x]) => `${emitKey(k)}: ${emitInline(x)}`).join(', ')}}`;
  }
  return emitScalar(v);
};

const emitNode = (v: unknown, indent: number, out: string[]): void => {
  const pad = ' '.repeat(indent);
  if ((Array.isArray(v) || isPlainObject(v)) && !isNonEmpty(v)) {
    out.push(pad + emitInline(v));
    return;
  }
  if (Array.isArray(v)) {
    for (const item of v) {
      if (isPlainObject(item) && isNonEmpty(item)) {
        const sub: string[] = [];
        emitNode(item, indent + 2, sub);
        out.push(`${pad}- ${(sub[0] ?? '').trimStart()}`, ...sub.slice(1));
      } else if (Array.isArray(item) && item.length > 0) {
        out.push(`${pad}-`);
        emitNode(item, indent + 2, out);
      } else out.push(`${pad}- ${emitInline(item)}`);
    }
    return;
  }
  if (!isPlainObject(v)) {
    out.push(`${pad}${emitScalar(v)}`);
    return;
  }
  for (const [k, val] of Object.entries(v)) {
    if (val === undefined) continue;
    if (typeof val === 'string' && val.includes('\n')) {
      out.push(`${pad}${emitKey(k)}: |${!val.endsWith('\n') ? '-' : /\n\n$|^\n$/.test(val) ? '+' : ''}`);
      for (const line of val.replace(/\n$/, '').split('\n')) out.push(line === '' ? '' : `${pad}  ${line}`);
    } else if (isNonEmpty(val)) {
      out.push(`${pad}${emitKey(k)}:`);
      emitNode(val, Array.isArray(val) ? indent + 2 : indent + 2, out);
    } else out.push(`${pad}${emitKey(k)}: ${emitInline(val)}`);
  }
};

export const toYaml = (v: unknown): string => {
  const out: string[] = [];
  emitNode(v, 0, out);
  return `${out.join('\n')}\n`;
};
