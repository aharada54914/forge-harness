import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type TS from 'typescript';
import { scrubSecrets } from '../packs/support.ts';
import { isHumanApprover } from '../pure/human-approver.ts';
import { hasWaiverReview } from './waiver-review.ts';

const load = createRequire(import.meta.url);
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|cs|rb|php|swift|c|cc|cpp|cxx|h|hpp|m|mm|scala|vue|svelte|sh|bash|zsh|ps1|psm1|sql|lua|dart|ya?ml|toml)$/i;
export const isScannableSource = (file: string) => SOURCE.test(file) && !/(?:^|[/\\])\.env[^/\\]*/i.test(file);
const TRACKING_ID = /\bCHG-\d+\b|#\d+\b/;
const ALIBI = /\b(?:hack|hacky|workaround|work-around|kludge|quick[- ]?fix|temp(?:orary)?\s+(?:fix|hack|workaround|patch))\b|一時的|とりあえず|暫定対応|テストが通らない/i;
const SUPPRESSION = /@ts-(?:ignore|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b|\bbiome-ignore\b|#\s*(?:noqa\b|type:\s*ignore\b)/;
const CODE_LINE = /;\s*$|^(?:const|let|var|if|else|for|while|function|class|return|throw|import|export|async|await|switch|case|break|continue)\b/;
// U+2028 and U+2029 are the Unicode line and paragraph separators.
const LINE_BREAK = /\r\n|[\r\n\p{Zl}\p{Zp}]/u;

export interface AlibiHit { line: number; rule: string; excerpt: string; snippet_sha256: string }

export const snippetSha256 = (line: string) => createHash('sha256').update(line.trim()).digest('hex');

type CommentSink = (startLine: number, body: string, offset: number) => void;
type LiteralSink = (from: number, to: number, wholeLine?: boolean) => void;

interface SyntaxObservations {
  commentLine?: (line: number) => void;
  explicitAny?: (line: number) => void;
}

function jsSyntax(file: string, text: string, comment: CommentSink, cast: (line: number) => void, literal?: LiteralSink, observations?: SyntaxObservations) {
  const ts: typeof TS = load('typescript');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const literals = new Map<number, number>();
  const line = (offset: number) => source.getLineAndCharacterOfPosition(offset).line + 1;
  const visit = (node: TS.Node): void => {
    // The parser disambiguates regex/division, JSX text and template tails, including nested substitutions.
    if (ts.isLiteralExpression(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      literals.set(ts.isJsxText(node) ? node.pos : node.getStart(source), node.end);
    }
    if (observations?.explicitAny && node.kind === ts.SyntaxKind.AnyKeyword) observations.explicitAny(line(node.getStart(source)));
    if (ts.isAsExpression(node)) {
      let left = node.expression;
      while (ts.isParenthesizedExpression(left)) left = left.expression;
      if (node.type.kind === ts.SyntaxKind.AnyKeyword || ts.isAsExpression(left) && left.type.kind === ts.SyntaxKind.UnknownKeyword) {
        const keyword = node.getChildren(source).find(n => n.kind === ts.SyntaxKind.AsKeyword);
        cast(line(keyword?.getStart(source) ?? node.type.getStart(source)));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, source.languageVariant, text);
  while (scanner.getTextPos() < text.length) {
    const offset = scanner.getTextPos();
    const end = literals.get(offset);
    if (end !== undefined && end > offset) { literal?.(offset, end); scanner.setTextPos(end); continue; }
    const token = scanner.scan();
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia)
      comment(line(scanner.getTokenStart()), scanner.getTokenText(), scanner.getTokenStart());
  }
}

// ---------------------------------------------------------------------------------------------------
// Character-level lexers for the other supported languages
// ---------------------------------------------------------------------------------------------------

type Family = 'c' | 'hash' | 'sql';
interface Dialect {
  family: Family;
  /** Single quotes delimit multi-character strings rather than character literals. */
  quoteStrings?: boolean;
  /** Block comments may nest (Rust, Swift, Kotlin, Scala, PostgreSQL). */
  nested?: boolean;
  /** '#' begins a comment anywhere outside a string, not only at a word boundary. */
  hashAnywhere?: boolean;
  /** C-family dialects that also accept '#' line comments (PHP). */
  hashComments?: boolean;
  /** Backticks delimit strings (Go raw strings, Kotlin/Scala identifiers, shell command text). */
  backtick?: boolean;
  /** Triple-quoted strings ('''/""" in Python and TOML, """ in Java/Kotlin/Swift/Scala/Dart). */
  triple?: boolean;
  /** PowerShell <# ... #> block comments. */
  psBlock?: boolean;
  /** YAML plain scalars: quotes delimit strings only at the start of a value. */
  plainScalars?: boolean;
  heredocs?: boolean;
  dollarQuotes?: boolean;
}

function dialectOf(file: string): Dialect | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase() ?? '';
  switch (ext) {
    case 'c': case 'h': case 'cc': case 'cpp': case 'cxx': case 'hpp': case 'm': case 'mm': case 'java': case 'cs':
      return { family: 'c' };
    case 'go': return { family: 'c', backtick: true };
    case 'rs': return { family: 'c', nested: true };
    case 'kt': case 'kts': case 'scala': return { family: 'c', nested: true, backtick: true, triple: true };
    case 'swift': return { family: 'c', nested: true, triple: true };
    case 'dart': return { family: 'c', quoteStrings: true, triple: true };
    case 'php': return { family: 'c', quoteStrings: true, hashComments: true };
    case 'vue': case 'svelte': return { family: 'c', quoteStrings: true, backtick: true };
    case 'py': return { family: 'hash', hashAnywhere: true, triple: true };
    case 'rb': return { family: 'hash', hashAnywhere: true };
    case 'sh': case 'bash': case 'zsh': return { family: 'hash', backtick: true, heredocs: true };
    case 'ps1': case 'psm1': return { family: 'hash', psBlock: true };
    case 'toml': return { family: 'hash', triple: true };
    case 'yaml': case 'yml': return { family: 'hash', plainScalars: true };
    case 'sql': return { family: 'sql', nested: true, dollarQuotes: true };
    case 'lua': return { family: 'sql' };
    default: return undefined;
  }
}

const isNewline = (code: number) => code === 10 || code === 13 || code === 0x2028 || code === 0x2029;

/**
 * One left-to-right pass with explicit string, character-literal and comment states. Each comment is
 * reported with its first line and raw text (delimiters included), like the TypeScript scanner callback.
 * Line numbers follow LINE_BREAK exactly (CRLF counts once; CR, LF, U+2028 and U+2029 count once each).
 */
export function lexComments(text: string, dialect: Dialect, comment: CommentSink, literal?: LiteralSink): void {
  const n = text.length;
  const at = (k: number) => text.charCodeAt(k);
  const starts = (s: string, k: number) => text.startsWith(s, k);
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const moveTo = (to: number) => {
    const end = Math.min(to, n);
    while (i < end) {
      const c = at(i);
      if (c === 13 && at(i + 1) === 10) { i += 2; line++; lineStart = i; continue; }
      if (isNewline(c)) { line++; lineStart = i + 1; }
      i++;
    }
  };
  const lineEnd = (k: number) => { while (k < n && !isNewline(at(k))) k++; return k; };
  const quotedEnd = (k: number, quote: string, escapes: boolean, doubled: boolean) => {
    k += quote.length;
    while (k < n) {
      if (escapes && at(k) === 92) { k += 2; continue; }
      if (starts(quote, k)) {
        if (doubled && starts(quote, k + quote.length)) { k += quote.length * 2; continue; }
        return k + quote.length;
      }
      k++;
    }
    return n;
  };
  const blockEnd = (k: number, open: string, close: string, nested: boolean) => {
    let depth = 1;
    k += open.length;
    while (k < n) {
      if (nested && starts(open, k)) { depth++; k += open.length; continue; }
      if (starts(close, k)) {
        k += close.length;
        if (--depth === 0) return k;
        continue;
      }
      k++;
    }
    return n;
  };
  const emit = (end: number) => {
    const from = i;
    const first = line;
    moveTo(end);
    comment(first, text.slice(from, end), from);
  };
  const str = (end: number, wholeLine = false) => {
    literal?.(i, Math.min(end, n), wholeLine);
    moveTo(end);
  };
  const word = (k: number) => k > 0 && /[\w$]/.test(text[k - 1]);
  const heredocs: Array<{delimiter: string; stripTabs: boolean}> = [];
  let readingHeredoc = false;
  let arithmeticDepth = 0;
  const shellHeader = /<<(-?)[ \t]*(?:'([^'\r\n]*)'|"([^"\r\n]*)"|\\?([\w.-]+))(?=$|[\s;|&<>()])/y;
  const dollarTag = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy;
  let scalarIndent: {parent: number; content: number | undefined} | undefined;
  const nextLine = (end: number) => Math.min(n, end + (starts('\r\n', end) ? 2 : 1));
  while (i < n) {
    const c = text[i];
    if (readingHeredoc) {
      const {delimiter, stripTabs} = heredocs[0];
      const end = lineEnd(i);
      const row = text.slice(i, end);
      if ((stripTabs ? row.replace(/^\t+/, '') : row) === delimiter) {
        heredocs.shift();
        readingHeredoc = heredocs.length > 0;
      }
      str(nextLine(end), true);
      continue;
    }
    if (i === lineStart && scalarIndent) {
      const end = lineEnd(i);
      const row = text.slice(i, end);
      const indent = row.length - row.trimStart().length;
      if (!row.trim() || indent >= (scalarIndent.content ?? scalarIndent.parent + 1)) {
        if (row.trim()) scalarIndent.content ??= indent;
        str(nextLine(end), true);
        continue;
      }
      scalarIndent = undefined;
    }
    const boundary = i === 0 || /\s/.test(text[i - 1]) || /[;(|&]/.test(text[i - 1]);
    if (dialect.family === 'c') {
      if (starts('//', i)) { emit(lineEnd(i)); continue; }
      if (starts('/*', i)) { emit(blockEnd(i, '/*', '*/', !!dialect.nested)); continue; }
      if (dialect.hashComments && c === '#') { emit(lineEnd(i)); continue; }
      if (dialect.triple && starts('"""', i)) { str(quotedEnd(i, '"""', false, false)); continue; }
      // C++ R"delim(...)delim", Rust r#"..."#, C# @"...".
      const cppRaw = c === 'R' && text[i + 1] === '"' && !word(i) ? /^R"([^()\\\s]{0,16})\(/.exec(text.slice(i, i + 20)) : null;
      if (cppRaw) {
        const close = ')' + cppRaw[1] + '"';
        const end = text.indexOf(close, i + cppRaw[0].length);
        str(end < 0 ? n : end + close.length);
        continue;
      }
      const rustRaw = c === 'r' && !word(i) ? /^r(#*)"/.exec(text.slice(i, i + 258)) : null;
      if (rustRaw) {
        const close = '"' + rustRaw[1];
        const end = text.indexOf(close, i + rustRaw[0].length);
        str(end < 0 ? n : end + close.length);
        continue;
      }
      if (c === '@' && text[i + 1] === '"') { str(quotedEnd(i + 1, '"', false, true)); continue; }
      if (c === '"') { str(quotedEnd(i, '"', true, false)); continue; }
      if (dialect.backtick && c === '`') { str(quotedEnd(i, '`', false, false)); continue; }
      if (c === "'") {
        if (dialect.quoteStrings) { str(quotedEnd(i, "'", true, false)); continue; }
        // A character literal ('x', '\n', '\u{1F600}'); otherwise a Rust lifetime or Scala symbol ('a).
        if (text[i + 1] === '\\') {
          const end = text.indexOf("'", i + 2);
          if (end > 0 && end - i <= 14) { str(end + 1); continue; }
        } else {
          const width = (at(i + 1) & 0xfc00) === 0xd800 ? 2 : 1;
          if (text[i + 1 + width] === "'" && !isNewline(at(i + 1))) { str(i + 2 + width); continue; }
        }
      }
    } else if (dialect.family === 'sql') {
      if (dialect.dollarQuotes && c === '$' && !word(i)) {
        dollarTag.lastIndex = i;
        const tag = dollarTag.exec(text)?.[0];
        if (tag) {
          const close = text.indexOf(tag, i + tag.length);
          str(close < 0 ? n : close + tag.length);
          continue;
        }
      }
      if (starts('--', i)) { emit(lineEnd(i)); continue; }
      if (starts('/*', i)) { emit(blockEnd(i, '/*', '*/', !!dialect.nested)); continue; }
      // Standard SQL doubles the quote character inside literals and quoted identifiers.
      if (c === "'" || c === '"') { str(quotedEnd(i, c, false, true)); continue; }
    } else {
      if (dialect.heredocs && c === '\\') { moveTo(i + 2); continue; }
      if (heredocs.length && isNewline(at(i))) readingHeredoc = true;
      if (dialect.heredocs && !arithmeticDepth && starts('((', i) && (boundary || text[i - 1] === '$')) {
        arithmeticDepth = 2;
        moveTo(i + 2);
        continue;
      }
      if (arithmeticDepth && c === '(') arithmeticDepth++;
      if (arithmeticDepth && c === ')') arithmeticDepth--;
      if (dialect.heredocs && !arithmeticDepth && starts('<<', i) && text[i - 1] !== '<') {
        shellHeader.lastIndex = i;
        const header = shellHeader.exec(text);
        if (header) {
          heredocs.push({delimiter: header[2] ?? header[3] ?? header[4], stripTabs: header[1] === '-'});
          moveTo(shellHeader.lastIndex);
          continue;
        }
      }
      if (dialect.plainScalars && (c === '|' || c === '>')) {
        const prefix = text.slice(lineStart, i);
        const header = /^[|>]([+-]?[1-9]?|[1-9][+-]?)[ \t]*(?:#.*)?$/.exec(text.slice(i, lineEnd(i)));
        if (header && /(?:^\s*|:\s+|(?:^|\s)-\s+)(?:[!&]\S+\s+)*$/.test(prefix)) {
          const sequence = /^ *(?:- +)*/.exec(prefix)![0];
          const parent = sequence === prefix && prefix.includes('-') ? prefix.lastIndexOf('-') : sequence.length;
          const explicit = /[1-9]/.exec(header[1]);
          scalarIndent = {parent, content: explicit ? parent + Number(explicit[0]) : undefined};
        }
      }
      if (dialect.psBlock && starts('<#', i)) { emit(blockEnd(i, '<#', '#>', false)); continue; }
      if (c === '#' && (dialect.hashAnywhere || boundary)) { emit(lineEnd(i)); continue; }
      if (dialect.triple && (starts('"""', i) || starts("'''", i))) {
        str(quotedEnd(i, text.slice(i, i + 3), !!dialect.hashAnywhere, false));
        continue;
      }
      const valueStart = !dialect.plainScalars || i === 0 || /[\s:[{,-]/.test(text[i - 1]);
      if (c === '"' && valueStart) { str(quotedEnd(i, '"', true, false)); continue; }
      // Shell, YAML and TOML single quotes are literal; Python and Ruby treat a backslash as an escape.
      // YAML's doubled '' escape closes and reopens the literal, which this state machine handles naturally.
      // A YAML quoted scalar starts only at a value boundary, so an apostrophe in plain text stays text.
      if (c === "'" && valueStart) {
        str(quotedEnd(i, "'", !!dialect.hashAnywhere, false));
        continue;
      }
      if (dialect.backtick && c === '`') { str(quotedEnd(i, '`', true, false)); continue; }
    }
    moveTo(i + 1);
  }
}

function commentsOf(file: string, text: string, comment: CommentSink, cast: (line: number) => void, literal?: LiteralSink, observations?: SyntaxObservations) {
  if (/\.[cm]?[jt]sx?$/i.test(file)) jsSyntax(file, text, comment, cast, literal, observations);
  else {
    const dialect = dialectOf(file);
    if (dialect) lexComments(text, dialect, comment, literal);
  }
}

/**
 * Returns executable code only: comment bodies and string literal contents are blanked (line breaks kept),
 * so token counts cannot be satisfied by text inside comments or strings.
 */
export function executableCode(file: string, text: string): string {
  const spans: Array<[number, number]> = [];
  commentsOf(file, text, (_line, body, offset) => spans.push([offset, offset + body.length]), () => undefined,
    (from, to, wholeLine) => spans.push(wholeLine ? [from, to] : [from + 1, Math.max(from + 1, to - 1)]));
  let out = '';
  let cursor = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (from < cursor) continue;
    out += text.slice(cursor, from) + text.slice(from, to).replace(/[^\r\n]/g, ' ');
    cursor = to;
  }
  return out + text.slice(cursor);
}

export function scanAntiAlibi(file: string, text: string, observations?: SyntaxObservations): AlibiHit[] {
  if (!isScannableSource(file)) return [];
  const lines = text.split(LINE_BREAK);
  const hits: AlibiHit[] = [];
  const codeLines = new Set<number>();
  const hit = (line: number, rule: string) => {
    const source = lines[line - 1] ?? '';
    hits.push({ line, rule, excerpt: scrubSecrets(source.trim()).slice(0, 160), snippet_sha256: snippetSha256(source) });
  };
  const comment = (start: number, body: string) => {
    body.split(LINE_BREAK).forEach((raw, i) => {
      const line = start + i;
      if (raw.trim()) observations?.commentLine?.(line);
      if (SUPPRESSION.test(raw) || /@ts-expect-error\b/.test(raw) && !TRACKING_ID.test(raw)) hit(line, 'ALIBI_SUPPRESSION');
      if (ALIBI.test(raw) && !TRACKING_ID.test(raw)) hit(line, 'ALIBI_COMMENT');
      const code = raw.trim().replace(/^(?:\/\*+|\/+|\*|<#|#|--|<!--)\s*/, '').replace(/\s*(?:\*\/|#>)$/, '');
      if (CODE_LINE.test(code)) codeLines.add(line);
    });
  };
  commentsOf(file, text, comment, line => hit(line, 'ALIBI_SUPPRESSION'), undefined, observations);
  for (const n of codeLines) {
    if (codeLines.has(n - 1) && codeLines.has(n + 1) || codeLines.has(n + 1) && codeLines.has(n + 2) ||
      codeLines.has(n - 1) && codeLines.has(n - 2)) hit(n, 'COMMENTED_OUT_CODE');
  }
  return hits.sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------------------------------
// Waivers (.forge/waivers.json): every exception needs human provenance and an exact source binding
// ---------------------------------------------------------------------------------------------------

const WAIVER_TRACKING_ID = /^(CHG-\d{3,}|#\d+|[A-Z][A-Z0-9]+-\d+)$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function waiverSubject(entry: unknown) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
  const {approval, ...fields} = entry as Record<string, unknown>;
  const waiver = fields.waiver ?? fields;
  if (!waiver || typeof waiver !== 'object' || Array.isArray(waiver)) return;
  return {waiver: waiver as Record<string, unknown>, approval};
}

/** Lists every reason an entry cannot act as a waiver. An empty list means a well-formed, current waiver. */
export function waiverErrors(entry: unknown, now = Date.now(), repoRoot = process.cwd()): string[] {
  const subject = waiverSubject(entry);
  if (!subject) return ['waiver must be an object'];
  const {waiver: e, approval} = subject;
  const errors: string[] = [];
  const text = (key: string) => typeof e[key] === 'string' && (e[key] as string).trim() !== '';
  for (const key of ['waiver_id', 'path', 'rule']) if (!text(key)) errors.push(key + ' is required');
  if (typeof e.reason !== 'string' || e.reason.trim().length < 10) errors.push('reason must have at least 10 characters');
  if (typeof e.tracking_id !== 'string' || !WAIVER_TRACKING_ID.test(e.tracking_id)) errors.push('tracking_id must be CHG-NNN, #N or PROJECT-N');
  if (!isHumanApprover(e.approved_by)) errors.push('approved_by must name a human approver');
  const instant = (key: string) => typeof e[key] === 'string' && ISO_INSTANT.test(e[key] as string) ? Date.parse(e[key] as string) : NaN;
  const approved = instant('approved_at');
  const expires = instant('expires_at');
  if (!Number.isFinite(approved) || approved > now) errors.push('approved_at must be a past ISO-8601 instant');
  if (!Number.isFinite(expires) || expires <= now) errors.push('expires_at must be a future ISO-8601 instant');
  if (typeof e.snippet_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(e.snippet_sha256)) errors.push('snippet_sha256 must be a SHA-256 digest');
  if (e.line !== undefined && (!Number.isSafeInteger(e.line) || (e.line as number) < 1)) errors.push('line must be a positive integer');
  if (!errors.length && !hasWaiverReview(repoRoot, e, approval)) errors.push('waiver requires a bound PR review by a CODEOWNER');
  return errors;
}

export function activeWaiver(entries: unknown, file: string, hit: AlibiHit, now = Date.now(), repoRoot = process.cwd()): boolean {
  const waivers = Array.isArray(entries) ? entries : entries && typeof entries === 'object' && 'waivers' in entries ? entries.waivers : null;
  if (!Array.isArray(waivers)) throw new TypeError('Expected a waivers array in .forge/waivers.json');
  return waivers.some(entry => {
    const e = waiverSubject(entry)?.waiver;
    return e?.path === file && e.rule === hit.rule && e.snippet_sha256 === hit.snippet_sha256 &&
      (e.line === undefined || e.line === hit.line) && waiverErrors(entry, now, repoRoot).length === 0;
  });
}
