import { createRequire } from 'node:module';
import type TS from 'typescript';

const load = createRequire(import.meta.url);
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|cs|rb|php|swift|c|cc|cpp|cxx|h|hpp|m|mm|scala|vue|svelte|sh|bash|zsh|ps1|psm1|sql|lua|dart)$/i;
export const isScannableSource = (file: string) => SOURCE.test(file) && !/(?:^|[/\\])\.env[^/\\]*/i.test(file);
const TRACKING_ID = /\bCHG-\d+\b|#\d+\b/;
const ALIBI = /\b(?:hack|hacky|workaround|work-around|kludge|quick[- ]?fix|temp(?:orary)?\s+(?:fix|hack|workaround|patch))\b|一時的|とりあえず|暫定対応|テストが通らない/i;
const SUPPRESSION = /@ts-(?:ignore|nocheck)\b|\beslint-disable(?:-next-line|-line)?\b|\bbiome-ignore\b|#\s*(?:noqa\b|type:\s*ignore\b)/;
const CODE_LINE = /;\s*$|^(?:const|let|var|if|else|for|while|function|class|return|throw|import|export|async|await|switch|case|break|continue)\b/;

export interface AlibiHit { line: number; rule: string; excerpt: string }

function jsSyntax(file: string, text: string, comment: (startLine: number, body: string) => void, cast: (line: number) => void) {
  const ts: typeof TS = load('typescript');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const literals = new Map<number, number>();
  const line = (offset: number) => source.getLineAndCharacterOfPosition(offset).line + 1;
  const visit = (node: TS.Node): void => {
    // The parser disambiguates regex/division, JSX text and template tails, including nested substitutions.
    if (ts.isLiteralExpression(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      literals.set(ts.isJsxText(node) ? node.pos : node.getStart(source), node.end);
    }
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
    if (end !== undefined && end > offset) { scanner.setTextPos(end); continue; }
    const token = scanner.scan();
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia)
      comment(line(offset), scanner.getTokenText());
  }
}

export function scanAntiAlibi(file: string, text: string): AlibiHit[] {
  if (!isScannableSource(file)) return [];
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/);
  const hits: AlibiHit[] = [];
  const codeLines = new Set<number>();
  const hit = (line: number, rule: string) => hits.push({ line, rule, excerpt: lines[line - 1].trim().slice(0, 160) });
  const comment = (start: number, body: string) => {
    body.split(/\r\n|[\r\n\u2028\u2029]/).forEach((raw, i) => {
      const line = start + i;
      if (SUPPRESSION.test(raw) || /@ts-expect-error\b/.test(raw) && !TRACKING_ID.test(raw)) hit(line, 'ALIBI_SUPPRESSION');
      if (ALIBI.test(raw) && !TRACKING_ID.test(raw)) hit(line, 'ALIBI_COMMENT');
      const code = raw.trim().replace(/^(?:\/\*+|\/+|\*|#|--|<!--)\s*/, '').replace(/\s*\*\/$/, '');
      if (CODE_LINE.test(code)) codeLines.add(line);
    });
  };
  if (/\.[cm]?[jt]sx?$/i.test(file)) jsSyntax(file, text, comment, line => hit(line, 'ALIBI_SUPPRESSION'));
  else lines.forEach((line, i) => {
    const part = /(?:^|\s)((?:\/\/+|\/\*+|\*|#|--|<!--).*)$/.exec(line);
    if (part) comment(i + 1, part[1]);
  });
  for (const n of codeLines) {
    if (codeLines.has(n - 1) && codeLines.has(n + 1) || codeLines.has(n + 1) && codeLines.has(n + 2) ||
      codeLines.has(n - 1) && codeLines.has(n - 2)) hit(n, 'COMMENTED_OUT_CODE');
  }
  return hits.sort((a, b) => a.line - b.line);
}

export function activeWaiver(entries: unknown, file: string, hit: AlibiHit): boolean {
  const waivers = Array.isArray(entries) ? entries : entries && typeof entries === 'object' && 'waivers' in entries ? entries.waivers : null;
  if (!Array.isArray(waivers)) throw new TypeError('Expected a waivers array in .forge/waivers.json');
  return waivers.some(e => e && typeof e === 'object' && typeof e.expires_at === 'string' &&
    Date.parse(e.expires_at) > Date.now() && e.path === file && e.rule === hit.rule && e.line === hit.line);
}
