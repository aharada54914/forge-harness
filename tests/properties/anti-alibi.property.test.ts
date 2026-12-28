// P6 — anti-alibi lexers (c1ee933..046c987 anti-alibi.ts): markers inside string literals, raw strings, dollar quotes,
// heredocs and YAML block scalars are never comments; real comments are reported on the exact 1-based line under every
// LINE_BREAK spelling (CRLF once; CR, LF, U+2028, U+2029 once each); tracking IDs silence only ALIBI_COMMENT; nested
// block comments (Rust/SQL) stay comments until the matching close; `as any` / `as unknown as` casts are suppressions.
import assert from 'node:assert/strict';
import test from 'node:test';
import { scanAntiAlibi } from '../../src/security/anti-alibi.ts';
import { array, bool, elements, int, oneOf, property, record, tuple, type Arbitrary } from './shrinking-pbt.ts';

type Rule = 'ALIBI_COMMENT' | 'ALIBI_SUPPRESSION' | 'COMMENTED_OUT_CODE';
type Lang = 'ts' | 'py' | 'rs' | 'sql' | 'sh' | 'yaml';
const LANGS: Lang[] = ['ts', 'py', 'rs', 'sql', 'sh', 'yaml'];
const FILE: Record<Lang, string> = { ts: 'src/order.ts', py: 'app/order.py', rs: 'src/order.rs', sql: 'db/001.sql', sh: 'bin/run.sh', yaml: 'ci/pipeline.yml' };

interface Marker { text: string; rule: Rule }
const marker: Arbitrary<Marker> = oneOf(
  elements('hack', 'hacky shortcut', 'workaround for the clock', 'kludge', 'quick fix', 'quick-fix', 'temporary fix', 'temp hack',
    'とりあえず動かす', '暫定対応', 'テストが通らない').map((text): Marker => ({ text, rule: 'ALIBI_COMMENT' })),
  elements('@ts-ignore', '@ts-nocheck', 'eslint-disable-next-line no-console', 'eslint-disable-line', 'biome-ignore lint/style')
    .map((text): Marker => ({ text, rule: 'ALIBI_SUPPRESSION' })),
);
const TRACKED = ' (CHG-042)';

/** One generated source item: its lines and the (line offset, rule) findings an oracle expects. */
interface Item { lines: string[]; expect: Array<[number, Rule]> }
const none = (...lines: string[]): Item => ({ lines, expect: [] });
const finding = (m: Marker, tracked: boolean): Rule[] => (tracked && m.rule === 'ALIBI_COMMENT' ? [] : [m.rule]);
const at = (offset: number, rules: Rule[]): Array<[number, Rule]> => rules.map(r => [offset, r]);

interface Syntax {
  code: (k: number) => string;
  comments: Array<(text: string) => string>;
  literals: Array<(k: number, text: string) => string[]>;
  /** A literal followed by a trailing comment on the same line. */
  mixed: Array<(k: number, literal: string, comment: string) => string>;
  /** Multi-line comments: lines plus the offset of the line that carries the text. */
  blocks: Array<(text: string) => { lines: string[]; offset: number }>;
}

const SYNTAX: Record<Lang, Syntax> = {
  ts: {
    code: k => `const v${k} = ${k};`,
    comments: [x => '// ' + x, x => '/* ' + x + ' */', x => '/** ' + x + ' */'],
    literals: [
      (k, x) => [`const s${k} = "// ${x}";`],
      (k, x) => [`const s${k} = '/* ${x} */';`],
      (k, x) => [`const s${k} = \`// ${x}\`;`],
      (k, x) => [`const s${k} = \`\${"// ${x}"}\`;`],
      (k, x) => [`const r${k} = /\\/\\/ ${x.replace(/[/\\]/g, '')}/u;`],
      (k, x) => [`const s${k} = \``, `// ${x}`, '`;'],
    ],
    mixed: [(k, l, c) => `const s${k} = "// ${l}"; // ${c}`, (k, l, c) => `const s${k} = \`/* ${l} */\`; /* ${c} */`],
    blocks: [x => ({ lines: ['/*', ' * ' + x, ' */'], offset: 1 })],
  },
  py: {
    code: k => `v${k} = ${k}`,
    comments: [x => '# ' + x, x => '    # ' + x],
    literals: [
      (k, x) => [`s${k} = "# ${x}"`],
      (k, x) => [`s${k} = '# ${x}'`],
      (k, x) => [`s${k} = """# ${x}"""`],
      (k, x) => [`s${k} = "\\"# ${x}"`],
      (k, x) => [`s${k} = """`, `# ${x}`, '"""'],
      (k, x) => [`s${k} = '''`, `# ${x}`, "'''"],
    ],
    mixed: [(k, l, c) => `s${k} = "# ${l}"  # ${c}`, (k, l, c) => `s${k} = '\\'# ${l}'  # ${c}`],
    blocks: [],
  },
  rs: {
    code: k => `let v${k} = ${k};`,
    comments: [x => '// ' + x, x => '/* ' + x + ' */', x => '/// ' + x, x => '/* a /* b */ ' + x + ' */'],
    literals: [
      (k, x) => [`let s${k} = "// ${x}";`],
      (k, x) => [`let s${k} = r#"// "${x}" /*"#;`],
      (k, x) => [`let s${k} = r"/* ${x}";`],
      (k, x) => [`let s${k} = "\\"// ${x}";`],
    ],
    mixed: [
      (k, l, c) => `let s${k} = "// ${l}"; // ${c}`,
      (k, _l, c) => `let c${k} = '"'; // ${c}`,
      (k, _l, c) => `fn f${k}<'a>(x: &'a str) -> &'a str { x } // ${c}`,
    ],
    blocks: [x => ({ lines: ['/*', ' * ' + x, ' */'], offset: 1 }), x => ({ lines: ['/* outer /* inner */', x + ' */'], offset: 1 })],
  },
  sql: {
    code: k => `SELECT ${k};`,
    comments: [x => '-- ' + x, x => '/* ' + x + ' */', x => '/* a /* b */ ' + x + ' */'],
    literals: [
      (_k, x) => [`SELECT '-- ${x}';`],
      (_k, x) => [`SELECT 'it''s -- ${x}';`],
      (_k, x) => [`SELECT $q$-- ${x}$q$;`],
      (_k, x) => [`SELECT $$/* ${x} */$$;`],
      (_k, x) => [`SELECT "col--${x.replace(/"/g, '')}" FROM t;`],
      (_k, x) => [`/* a /* b */ ' */ SELECT '-- ${x}';`],
    ],
    mixed: [(_k, l, c) => `SELECT '-- ${l}'; -- ${c}`, (_k, l, c) => `SELECT $t$/* ${l}$t$; /* ${c} */`],
    blocks: [x => ({ lines: ['/*', x, '*/'], offset: 1 }), x => ({ lines: ['/* outer /* inner */', x + ' */'], offset: 1 })],
  },
  sh: {
    code: k => `echo ${k}`,
    comments: [x => '# ' + x, x => '  # ' + x],
    literals: [
      (_k, x) => [`echo "# ${x}"`],
      (_k, x) => [`echo '# ${x}'`],
      (_k, x) => [`echo a#${x}`],
      (_k, x) => ['cat <<EOF', `# ${x}`, 'EOF'],
      (_k, x) => ['cat <<-"EOF"', `\t# ${x}`, '\tEOF'],
      (_k, x) => ["cat <<'END' | sort", `# ${x}`, 'END'],
    ],
    mixed: [(_k, l, c) => `echo "# ${l}" # ${c}`, (_k, l, c) => `echo '# ${l}'; # ${c}`],
    blocks: [],
  },
  yaml: {
    code: k => `k${k}: v${k}`,
    comments: [x => '# ' + x],
    literals: [
      (k, x) => [`k${k}: "# ${x}"`],
      (k, x) => [`k${k}: '# ${x}'`],
      (k, x) => [`k${k}: a#${x}`],
      (k, x) => [`k${k}: |`, `  # ${x}`, '  more'],
      (k, x) => [`k${k}: >-`, `  # ${x}`],
    ],
    mixed: [(k, l, c) => `k${k}: "# ${l}" # ${c}`],
    blocks: [],
  },
};

type Spec =
  | { kind: 'code' } | { kind: 'blank' } | { kind: 'cast'; unknown: boolean }
  | { kind: 'comment'; style: number; m: Marker; tracked: boolean }
  | { kind: 'literal'; style: number; m: Marker }
  | { kind: 'mixed'; style: number; inner: Marker; m: Marker; tracked: boolean }
  | { kind: 'block'; style: number; m: Marker; tracked: boolean };

const spec: Arbitrary<Spec> = oneOf<Spec>(
  elements<Spec>({ kind: 'code' }, { kind: 'blank' }),
  record({ style: int(0, 9), m: marker, tracked: bool() }).map((s): Spec => ({ kind: 'comment', ...s })),
  record({ style: int(0, 9), m: marker }).map((s): Spec => ({ kind: 'literal', ...s })),
  record({ style: int(0, 9), inner: marker, m: marker, tracked: bool() }).map((s): Spec => ({ kind: 'mixed', ...s })),
  record({ style: int(0, 9), m: marker, tracked: bool() }).map((s): Spec => ({ kind: 'block', ...s })),
  bool().map((unknown): Spec => ({ kind: 'cast', unknown })),
);

function render(lang: Lang, s: Spec, k: number): Item {
  const syn = SYNTAX[lang];
  const pick = <T>(xs: T[], i: number) => xs[i % xs.length];
  const tag = (m: Marker, tracked: boolean) => m.text + (tracked ? TRACKED : '');
  switch (s.kind) {
    case 'code': return none(syn.code(k));
    case 'blank': return none(' ');
    case 'cast':
      if (lang !== 'ts') return none(syn.code(k));
      return { lines: [s.unknown ? `const c${k} = (v${k} as unknown) as Order;` : `const c${k} = v${k} as any;`], expect: [[0, 'ALIBI_SUPPRESSION']] };
    case 'comment': return { lines: [pick(syn.comments, s.style)(tag(s.m, s.tracked))], expect: at(0, finding(s.m, s.tracked)) };
    case 'literal': return none(...pick(syn.literals, s.style)(k, s.m.text));
    case 'mixed': return { lines: [pick(syn.mixed, s.style)(k, s.inner.text, tag(s.m, s.tracked))], expect: at(0, finding(s.m, s.tracked)) };
    case 'block': {
      if (!syn.blocks.length) return { lines: [pick(syn.comments, s.style)(tag(s.m, s.tracked))], expect: at(0, finding(s.m, s.tracked)) };
      const b = pick(syn.blocks, s.style)(tag(s.m, s.tracked));
      return { lines: b.lines, expect: at(b.offset, finding(s.m, s.tracked)) };
    }
  }
}

const SEPARATORS = ['\n', '\r\n', '\r', '\u2028', '\u2029'];
const separators = array(elements(...SEPARATORS), { minLength: 1, maxLength: 5 });

/** Joins lines with the cycled separators; no generated line is empty, so a CR never fuses with a following LF. */
function assemble(items: Item[], seps: string[]) {
  const lines: string[] = [];
  const expected: string[] = [];
  for (const item of items) {
    for (const [offset, rule] of item.expect) expected.push(`${lines.length + offset + 1}:${rule}`);
    lines.push(...item.lines);
  }
  const text = lines.map((l, i) => (i === 0 ? '' : seps[(i - 1) % seps.length]) + l).join('');
  return { lines, text, expected: expected.sort() };
}

test('P6: findings land on the exact line of real comments and never on literals, under every line-break spelling', t => {
  const kinds = new Map<string, number>();
  property(t, tuple(elements(...LANGS), array(spec, { minLength: 1, maxLength: 14 }), separators, bool()), ([lang, specs, seps, trailing]) => {
    const { lines, text, expected } = assemble(specs.map((s, k) => render(lang, s, k + 1)), seps);
    const source = trailing ? text + seps[0] : text;
    const hits = scanAntiAlibi(FILE[lang], source);
    assert.deepEqual(hits.map(h => `${h.line}:${h.rule}`).sort(), expected, `${lang}\n${JSON.stringify(source)}`);
    for (const h of hits) assert.equal(h.excerpt, lines[h.line - 1].trim().slice(0, 160), 'excerpt follows the reported line');
    for (const s of specs) kinds.set(lang + ':' + s.kind, (kinds.get(lang + ':' + s.kind) ?? 0) + 1);
  }, { runs: 900 });
  assert.ok(kinds.size >= 30, 'every language exercised comments, literals, mixed lines and blocks: ' + [...kinds.keys()].join(','));
});

const COMMENT_PREFIX: Record<Lang, string> = { ts: '// ', py: '# ', rs: '// ', sql: '-- ', sh: '# ', yaml: '# ' };
const commentedCode = elements('const total = price * qty;', 'return order.total;', 'if (ready) {', 'await flush();', 'let x = 1;',
  'import os;', 'throw new Error("x");', 'export const v = 1;', 'for (const o of orders) {');

test('P6: COMMENTED_OUT_CODE fires on exactly the lines of runs of three or more commented code lines', t => {
  const run = tuple(int(0, 6), array(commentedCode, { minLength: 1, maxLength: 3 }));
  property(t, tuple(elements(...LANGS), array(run, { minLength: 1, maxLength: 5 }), separators), ([lang, runs, seps]) => {
    const items: Item[] = [];
    let k = 0;
    for (const [length, bodies] of runs) {
      items.push(none(SYNTAX[lang].code(++k)));
      const lines = Array.from({ length }, (_, i) => COMMENT_PREFIX[lang] + bodies[i % bodies.length]);
      if (lines.length) items.push({ lines, expect: length >= 3 ? lines.map((_, i): [number, Rule] => [i, 'COMMENTED_OUT_CODE']) : [] });
    }
    items.push(none(SYNTAX[lang].code(++k)));
    const { text, expected } = assemble(items, seps);
    const hits = scanAntiAlibi(FILE[lang], text).filter(h => h.rule === 'COMMENTED_OUT_CODE');
    assert.deepEqual(hits.map(h => `${h.line}:${h.rule}`).sort(), expected, `${lang}\n${JSON.stringify(text)}`);
  }, { runs: 500 });
});

test('P6: snippet digests bind to the trimmed line, so whitespace and separator changes keep waivers valid', t => {
  property(t, tuple(marker, elements(...SEPARATORS), elements(...SEPARATORS), int(0, 4), int(0, 4)), ([m, a, b, pad1, pad2]) => {
    const line = '// ' + m.text;
    const first = scanAntiAlibi('src/a.ts', 'const a = 1;' + a + ' '.repeat(pad1) + line);
    const second = scanAntiAlibi('src/a.ts', 'const a = 1;' + b + '\t'.repeat(pad2) + line + ' ');
    assert.equal(first.length, 1);
    assert.deepEqual(second.map(h => [h.line, h.rule, h.snippet_sha256]), first.map(h => [h.line, h.rule, h.snippet_sha256]));
  }, { runs: 300 });
});
