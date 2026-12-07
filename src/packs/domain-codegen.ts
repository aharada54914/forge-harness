import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type TS from 'typescript';
import { jcsSha256 } from '../pure/jcs.ts';
import { referentialFindings, validateDomain, type DomainGraph, type StateMachine } from './ddd.ts';
import { finding, makeDiagnostic, readText, rel, safeRepoOutputPath, sha256, walk, writeAtomic, type Diagnostic, type Finding, type FindingExtra } from './support.ts';

const ENGINE = 'domain-codegen';
const DOC = 'docs/spec/specs/02-pack-ddd.md';
export const DEFAULT_CODEGEN_DIR = 'domain/generated';
export const CODEGEN_MANIFEST = '.forge/domain-codegen.json';
const MANIFEST_SCHEMA = 'forge-domain-codegen/v1';
const LOCKED: ReadonlySet<string> = new Set(['Verified-Locked', 'Locked']);
const MACHINE_FILE = /^[a-z][a-z0-9-]*\.machine\.ts$/;

const f = (code: string, message: string, remediation: string, extra: Partial<FindingExtra> = {}): Finding =>
  finding(code, message, remediation, { engine: ENGINE, doc_ref: DOC, ...extra });

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ============================================================ codegen
const lit = (s: string): string => `'${JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
const propertyKey = (s: string): string => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : lit(s));
const constPrefix = (id: string): string => id.toUpperCase().replace(/-/g, '_');
const pascal = (id: string): string => id.split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');
const unionType = (members: string[]): string => members.map((m) => `\n  | ${m}`).join('');
const CONST_SUFFIXES = ['DOMAIN_SHA256', 'MACHINE_ID', 'INITIAL_STATE', 'STATES', 'TERMINAL_STATES', 'TRANSITIONS'] as const;
const constName = (sm: StateMachine, suffix: typeof CONST_SUFFIXES[number]): string => `${constPrefix(sm.id)}__${suffix}`;
const hasGuards = (sm: StateMachine): boolean => sm.transitions.some((t) => t.guard !== undefined);

/** Every identifier one machine module exports; codegen refuses a graph where two machines share any of them. */
const exportedNames = (sm: StateMachine): string[] => {
  const P = pascal(sm.id);
  return [...CONST_SUFFIXES.map((s) => constName(sm, s)), ...['Status', 'State', 'Event', ...(hasGuards(sm) ? ['Guards'] : []), 'TransitionResult'].map((s) => P + s), `transition${P}`];
};

const renderMachine = (sm: StateMachine, contentSha256: string): string => {
  const P = pascal(sm.id);
  const table = constName(sm, 'TRANSITIONS');
  const events = [...new Set(sm.transitions.map((t) => t.event))];
  const guards = [...new Set(sm.transitions.flatMap((t) => (t.guard === undefined ? [] : [t.guard])))];
  const accept = `return { ok: true, state: { status: row.to } as ${P}State };`;
  const list = (items: readonly string[]) => `[${items.map(lit).join(', ')}]`;
  return [
    `export const ${constName(sm, 'DOMAIN_SHA256')} = ${lit(contentSha256)} as const;`,
    `export const ${constName(sm, 'MACHINE_ID')} = ${lit(sm.id)} as const;`,
    `export const ${constName(sm, 'INITIAL_STATE')} = ${lit(sm.initial)} as const;`,
    `export const ${constName(sm, 'STATES')} = ${list(sm.states)} as const;`,
    `export const ${constName(sm, 'TERMINAL_STATES')} = ${list(sm.terminal_states ?? [])} as const;`,
    '',
    `export type ${P}Status = (typeof ${constName(sm, 'STATES')})[number];`,
    `export type ${P}State =${unionType(sm.states.map((s) => `{ readonly status: ${lit(s)} }`))};`,
    `export type ${P}Event =${unionType(events.map((e) => `{ readonly type: ${lit(e)} }`))};`,
    ...(guards.length ? [`export interface ${P}Guards {`, ...guards.map((g) => `  readonly ${propertyKey(g)}: boolean;`), '}'] : []),
    `export type ${P}TransitionResult =${unionType([
      `{ readonly ok: true; readonly state: ${P}State }`,
      `{ readonly ok: false; readonly code: 'INVALID_TRANSITION' | 'GUARD_REJECTED'; readonly from: ${P}Status; readonly event: ${P}Event['type'] }`,
    ])};`,
    '',
    `export const ${table} = [`,
    ...sm.transitions.map((t) => `  { from: ${lit(t.from)}, event: ${lit(t.event)}, to: ${lit(t.to)}${t.guard === undefined ? '' : `, guard: ${lit(t.guard)}`} },`),
    '] as const;',
    '',
    `export function transition${P}(state: ${P}State, event: ${P}Event${guards.length ? `, guards?: ${P}Guards` : ''}): ${P}TransitionResult {`,
    ...(guards.length ? ['  let guarded = false;'] : []),
    `  for (const row of ${table}) {`,
    '    if (row.from !== state.status || row.event !== event.type) continue;',
    ...(guards.length ? [`    if (!('guard' in row) || guards?.[row.guard] === true) ${accept}`, '    guarded = true;'] : [`    ${accept}`]),
    '  }',
    `  return { ok: false, code: ${guards.length ? "guarded ? 'GUARD_REJECTED' : 'INVALID_TRANSITION'" : "'INVALID_TRANSITION'"}, from: state.status, event: event.type };`,
    '}',
    '',
  ].join('\n');
};

/** Deterministic file map (name -> UTF-8 text) for every declared state machine plus the index. */
export const generateDomainMachines = (graph: DomainGraph, contentSha256: string): ReadonlyMap<string, string> => {
  const machines = [...(graph.state_machines ?? [])].sort((a, b) => byCodeUnit(a.id, b.id));
  const files = new Map<string, string>();
  for (const sm of machines) files.set(`${sm.id}.machine.ts`, renderMachine(sm, contentSha256));
  files.set('index.ts', machines.length ? machines.map((sm) => `export * from './${sm.id}.machine.ts';\n`).join('') : 'export {};\n');
  return files;
};

const collisionFindings = (graph: DomainGraph): Finding[] => {
  const out = new Map<string, Finding>();
  const collide = (a: string, b: string, name: string) => {
    const key = JSON.stringify([a, b, name]);
    if (!out.has(key)) out.set(key, f('DOMAIN_CODEGEN_COLLISION', `State machines "${a}" and "${b}" both generate the identifier "${name}".`, 'Rename one state machine id so every generated export stays unique.'));
  };
  const machines = graph.state_machines ?? [];
  for (const stem of [pascal, constPrefix]) {
    const owners = new Map<string, string>();
    for (const sm of machines) {
      const prior = owners.get(stem(sm.id));
      if (prior !== undefined) collide(prior, sm.id, stem(sm.id));
      else owners.set(stem(sm.id), sm.id);
    }
  }
  const owners = new Map<string, string>();
  for (const sm of machines)
    for (const name of exportedNames(sm)) {
      const prior = owners.get(name);
      if (prior !== undefined && prior !== sm.id) collide(prior, sm.id, name);
      else owners.set(name, sm.id);
    }
  return [...out.values()];
};

// ============================================================ manifest
interface CodegenManifest {
  schema: typeof MANIFEST_SCHEMA;
  out_dir: string;
  domain_content_sha256: string;
  files: string[];
}

const manifestOf = (outRel: string, contentSha256: string, files: ReadonlyMap<string, string>): CodegenManifest =>
  ({ schema: MANIFEST_SCHEMA, out_dir: outRel, domain_content_sha256: contentSha256, files: [...files.keys()].sort(byCodeUnit) });

const readManifest = (repoRoot: string): { manifest: CodegenManifest | null; error?: string } => {
  const text = readText(join(repoRoot, CODEGEN_MANIFEST));
  if (text === null) return { manifest: null };
  try {
    const m = JSON.parse(text) as Partial<CodegenManifest>;
    if (m.schema !== MANIFEST_SCHEMA || typeof m.out_dir !== 'string' || !m.out_dir || typeof m.domain_content_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.domain_content_sha256) ||
        !Array.isArray(m.files) || !m.files.every((x) => typeof x === 'string' && (x === 'index.ts' || MACHINE_FILE.test(x))))
      return { manifest: null, error: `${CODEGEN_MANIFEST} is not a ${MANIFEST_SCHEMA} manifest` };
    return { manifest: m as CodegenManifest };
  } catch (e) {
    return { manifest: null, error: `${CODEGEN_MANIFEST}: ${e instanceof Error ? e.message : String(e)}` };
  }
};

const codegenDrift = (outDir: string, outRel: string, expected: ReadonlyMap<string, string>): Finding[] => {
  if (!existsSync(outDir)) return [f('DOMAIN_CODEGEN_DRIFT', `${outRel} does not exist.`, 'Run `forge domain codegen` and commit the output.', { file: outRel })];
  const actual = readdirSync(outDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.ts')).map((e) => e.name);
  const out: Finding[] = [];
  for (const name of actual)
    if (!expected.has(name)) out.push(f('DOMAIN_CODEGEN_DRIFT', `${outRel}/${name} is not produced by domain/domain.yaml.`, 'Remove the file or regenerate with `forge domain codegen`.', { file: `${outRel}/${name}` }));
  for (const [name, text] of expected) {
    if (!actual.includes(name)) out.push(f('DOMAIN_CODEGEN_DRIFT', `${outRel}/${name} is missing.`, 'Regenerate with `forge domain codegen`.', { file: `${outRel}/${name}` }));
    else if (!readFileSync(join(outDir, name)).equals(Buffer.from(text, 'utf8')))
      out.push(f('DOMAIN_CODEGEN_DRIFT', `${outRel}/${name} differs from the code generated from domain/domain.yaml.`, 'Edit domain/domain.yaml instead of generated code, then regenerate.', { file: `${outRel}/${name}` }));
  }
  return out;
};

const manifestDrift = (recorded: ReturnType<typeof readManifest>, expected: CodegenManifest): Finding[] => {
  const drift = (why: string) => [f('DOMAIN_CODEGEN_DRIFT', `${CODEGEN_MANIFEST} ${why}.`, 'Regenerate with `forge domain codegen` and commit the manifest with the output.', { file: CODEGEN_MANIFEST })];
  if (recorded.error) return drift(`is unreadable (${recorded.error})`);
  if (!recorded.manifest) return drift('is missing');
  return jcsSha256(recorded.manifest) === jcsSha256(expected) ? [] : drift('does not match the code generated from domain/domain.yaml');
};

export interface CodegenOptions {
  outDir?: string;
  check?: boolean;
  allowDraft?: boolean;
}

export interface CodegenResult {
  diagnostic: Diagnostic;
  out_dir: string;
  files: Array<{ path: string; sha256: string }>;
}

/** True when a repository carries generated domain code that `forge verify` must keep in sync. */
export const hasDomainCodegen = (repoRoot: string): boolean =>
  existsSync(join(repoRoot, CODEGEN_MANIFEST)) || existsSync(join(repoRoot, DEFAULT_CODEGEN_DIR));

export const runDomainCodegen = (repoRoot: string, harnessRoot: string, opts: CodegenOptions = {}): CodegenResult => {
  const started = performance.now();
  const command = opts.check ? 'forge domain codegen --check' : 'forge domain codegen';
  const recorded = readManifest(repoRoot);
  const outRel = opts.outDir ?? recorded.manifest?.out_dir ?? DEFAULT_CODEGEN_DIR;
  const result = (findings: Finding[], files: CodegenResult['files'] = [], status?: 'BLOCKED') =>
    ({ diagnostic: makeDiagnostic(command, 'eval', findings, repoRoot, { startedAt: started, ...(status && { status }) }), out_dir: outRel, files });
  const outDir = safeRepoOutputPath(repoRoot, outRel);
  const manifestPath = safeRepoOutputPath(repoRoot, CODEGEN_MANIFEST);
  if (!outDir) return result([f('DOMAIN_CODEGEN_OUT_OF_REPO', `--out ${outRel} leaves the repository.`, 'Choose an output directory inside the repository.')], [], 'BLOCKED');
  if (!manifestPath) return result([f('DOMAIN_CODEGEN_OUT_OF_REPO', `${CODEGEN_MANIFEST} leaves the repository.`, 'Make .forge a real directory inside the repository.')], [], 'BLOCKED');
  const validation = validateDomain(repoRoot, harnessRoot);
  if (validation.diagnostic.exit_code !== 0 || !validation.graph || !validation.contentSha256)
    return { diagnostic: { ...validation.diagnostic, command }, out_dir: outRel, files: [] };
  if (!opts.allowDraft && !LOCKED.has(validation.effectiveStatus ?? ''))
    return result([f('DOMAIN_NOT_LOCKED', `domain/domain.yaml is ${validation.effectiveStatus ?? 'unknown'}; codegen reads only a locked graph.`, 'Lock the graph with `forge domain lock`, or pass --allow-draft for a local preview.')], [], 'BLOCKED');
  const collisions = collisionFindings(validation.graph);
  if (collisions.length) return result(collisions);
  const files = generateDomainMachines(validation.graph, validation.contentSha256);
  const posixOut = rel(realpathSync.native(repoRoot), outDir);
  const listing = [...files].map(([name, text]) => ({ path: `${posixOut}/${name}`, sha256: sha256(text) }));
  const manifest = manifestOf(posixOut, validation.contentSha256, files);
  if (opts.check)
    return result(existsSync(outDir) ? [...codegenDrift(outDir, posixOut, files), ...manifestDrift(recorded, manifest)] : codegenDrift(outDir, posixOut, files), listing);
  const recordedFiles = new Set(recorded.manifest?.out_dir === posixOut ? recorded.manifest.files : []);
  const present = existsSync(outDir) ? readdirSync(outDir, { withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name) : [];
  const unmanaged = present.filter((name) => !recordedFiles.has(name));
  if (unmanaged.length)
    return result(unmanaged.map((name) => f('DOMAIN_CODEGEN_UNMANAGED_FILE', `${posixOut}/${name} was not written by \`forge domain codegen\`; refusing to overwrite or delete it.`,
      'Move hand-written code out of the generated directory, then re-run `forge domain codegen`.', { file: `${posixOut}/${name}` })), [], 'BLOCKED');
  mkdirSync(outDir, { recursive: true });
  for (const name of present) if (!files.has(name)) rmSync(join(outDir, name));
  for (const [name, text] of files) {
    const path = join(outDir, name);
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) writeAtomic(path, text);
  }
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  mkdirSync(dirname(manifestPath), { recursive: true });
  if (readText(manifestPath) !== manifestText) writeAtomic(manifestPath, manifestText);
  return result([], listing);
};

export const checkDomainCodegen = (repoRoot: string, harnessRoot: string, opts: Omit<CodegenOptions, 'check'> = {}): CodegenResult =>
  runDomainCodegen(repoRoot, harnessRoot, { ...opts, check: true });

// ============================================================ boundary audit
const load = createRequire(import.meta.url);

const IMPURE_MODULES: ReadonlySet<string> = new Set([
  'node:fs', 'fs', 'fs/promises', 'node:fs/promises', 'node:net', 'net', 'node:http', 'http', 'node:https', 'https',
  'node:child_process', 'child_process', 'node:dgram', 'dgram', 'node:tls', 'tls', 'node:Cluster', 'node:cluster', 'cluster',
  'pg', 'mysql', 'mysql2', 'better-sqlite3', 'sqlite3', '@prisma/client', 'drizzle-orm', 'typeorm', 'knex', 'redis', 'ioredis', 'axios', 'undici',
]);
const IMPURE_PREFIXES = ['@aws-sdk/', '@azure/', '@google-cloud/'];
const IMPURE_CALLS: ReadonlySet<string> = new Set([
  'fetch', 'Date', 'Date.now', 'performance.now', 'Math.random', 'crypto.randomUUID', 'crypto.randomBytes', 'crypto.getRandomValues',
  'setTimeout', 'setInterval', 'setImmediate', 'XMLHttpRequest', 'WebSocket',
]);
const IMPURE_CONSTRUCTORS: ReadonlySet<string> = new Set(['Date', 'XMLHttpRequest', 'WebSocket']);
const GLOBAL_OBJECTS = ['globalThis.', 'window.', 'self.'];
const packageOf = (m: string): string => m.split('/').slice(0, m.startsWith('@') ? 2 : 1).join('/');
const impureModule = (m: string): boolean => IMPURE_MODULES.has(m) || IMPURE_MODULES.has(packageOf(m)) || IMPURE_PREFIXES.some((p) => m.startsWith(p));
const SOURCE = /\.tsx?$/;
const TEST_FILE = /\.(?:test|spec)\.tsx?$/;
const SQL_PREDICATE = /\b(?:WHERE|AND|OR|SET|HAVING)\b/i;
const ORM_CLAUSES: ReadonlySet<string> = new Set(['where', 'data', 'set']);
const isTableName = (name: string): boolean => name.endsWith('_TRANSITIONS');

export interface Triple {
  machine_id: string | null;
  from: string;
  event: string;
  to: string;
}
export interface CodeTransition extends Triple {
  file: string;
  line: number;
}
export interface BoundaryAuditOptions {
  domainDir?: string;
  appDir?: string;
  stateField?: string;
}
export interface BoundaryAudit {
  diagnostic: Diagnostic;
  alignment: { matched: Triple[]; undocumented_in_code: CodeTransition[]; missing_in_code: Triple[] };
}

interface Context {
  from?: string[];
  event?: string[];
  tableDriven?: boolean;
}

/** One domain source file: transition tables, transitions decided by executable reducer code, and the tables reducers look up. */
interface ModuleScan {
  file: string;
  machineId?: string;
  tables: Map<string, CodeTransition[]>;
  reducers: CodeTransition[];
  tableLookups: Set<string>;
  findings: Finding[];
}

const parseSource = (ts: typeof TS, file: string, text: string): TS.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

const unwrap = (ts: typeof TS, e: TS.Expression): TS.Expression => {
  let x = e;
  while (ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isParenthesizedExpression(x) || ts.isTypeAssertionExpression(x) || ts.isNonNullExpression(x)) x = x.expression;
  return x;
};

const stringValue = (ts: typeof TS, e: TS.Expression | undefined): string | undefined => {
  const x = e && unwrap(ts, e);
  return x && ts.isStringLiteralLike(x) ? x.text : undefined;
};

const propertyName = (ts: typeof TS, name: TS.PropertyName): string | undefined =>
  ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;

const property = (ts: typeof TS, obj: TS.ObjectLiteralExpression, name: string, constants?: ReadonlyMap<string, string>): TS.Expression | undefined => {
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const key = ts.isComputedPropertyName(p.name) ? unwrap(ts, p.name.expression) : undefined;
    const value = key ? (ts.isIdentifier(key) ? constants?.get(key.text) : stringValue(ts, key)) : propertyName(ts, p.name);
    if (value === name) return p.initializer;
  }
  return undefined;
};

const accessName = (ts: typeof TS, e: TS.Expression): string | undefined => {
  const x = unwrap(ts, e);
  if (ts.isPropertyAccessExpression(x)) return x.name.text;
  if (ts.isElementAccessExpression(x)) return stringValue(ts, x.argumentExpression);
  return undefined;
};

/** `a.b.c` for identifier / property-access chains, with a leading `globalThis.` / `window.` / `self.` removed. */
const dottedName = (ts: typeof TS, e: TS.Expression): string | undefined => {
  const x = unwrap(ts, e);
  let name: string | undefined;
  if (ts.isIdentifier(x)) name = x.text;
  else if (ts.isPropertyAccessExpression(x)) {
    const head = dottedName(ts, x.expression);
    name = head === undefined ? undefined : `${head}.${x.name.text}`;
  }
  const global = name === undefined ? undefined : GLOBAL_OBJECTS.find((g) => name!.startsWith(g));
  return global ? name!.slice(global.length) : name;
};

/** Bind only the audited sources, so relative imports resolve without reading the application's dependencies. */
const domainProgram = (ts: typeof TS, sources: ReadonlyMap<string, string>): TS.Program => {
  const options = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force, noLib: true, types: [] };
  const files = { fileExists: (file: string) => sources.has(file), readFile: (file: string) => sources.get(file) };
  return ts.createProgram([...sources.keys()], options, {
    ...files,
    resolveModuleNames: (names, from) => names.map(name => name.startsWith('./') || name.startsWith('../')
      ? ts.resolveModuleName(name, from, options, files).resolvedModule : undefined),
    getSourceFile(file, options) {
      const source = sources.get(file);
      return source === undefined ? undefined : ts.createSourceFile(file, source, options, true);
    },
    getCurrentDirectory: () => '/',
    getDefaultLibFileName: () => 'lib.d.ts',
    getCanonicalFileName: file => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    writeFile: () => {},
  });
};

const tableKey = (ts: typeof TS, checker: TS.TypeChecker, ref: TS.Identifier): string | undefined => {
  let symbol = checker.getSymbolAtLocation(ref);
  const seen = new Set<TS.Symbol>();
  while (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
    if (seen.has(symbol) || symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return;
    seen.add(symbol);
    symbol = checker.getImmediateAliasedSymbol(symbol);
  }
  const decl = symbol?.valueDeclaration;
  if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || !isTableName(decl.name.text) ||
      !decl.initializer || !ts.isArrayLiteralExpression(unwrap(ts, decl.initializer))) return;
  const owner = decl.getSourceFile();
  if (!seen.size && owner !== ref.getSourceFile()) return;
  return owner.fileName.slice(1) + '::' + decl.name.text;
};

const looksUpTable = (ts: typeof TS, checker: TS.TypeChecker, fn: TS.SignatureDeclaration, stateField: string, constants: ReadonlyMap<string, string>, found: Set<string>): boolean => {
  if (!(ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body) return false;
  const [state, event] = fn.parameters.map(p => ts.isIdentifier(p.name) ? p.name.text : undefined);
  if (!state || !event) return false;
  const requiresMatch = (expr: TS.Expression, truth: boolean, rowField: string, inputField: string): boolean => {
    const x = unwrap(ts, expr);
    if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken)
      return requiresMatch(x.operand, !truth, rowField, inputField);
    if (!ts.isBinaryExpression(x)) return false;
    const op = x.operatorToken.kind;
    if ((truth && op === ts.SyntaxKind.AmpersandAmpersandToken) || (!truth && op === ts.SyntaxKind.BarBarToken))
      return requiresMatch(x.left, truth, rowField, inputField) || requiresMatch(x.right, truth, rowField, inputField);
    const comparison = truth ? [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]
      : [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken];
    if (!comparison.includes(op)) return false;
    const pair = [dottedName(ts, x.left), dottedName(ts, x.right)];
    return pair.includes(rowField) && pair.includes(inputField);
  };
  const matchesBoth = (row: string, guards: [TS.Expression, boolean][]): boolean => {
    const matches = (column: string, input: string) => guards.some(([expr, truth]) => requiresMatch(expr, truth, row + '.' + column, input));
    return row !== state && row !== event && matches('from', state + '.' + stateField) && matches('event', event + '.type');
  };
  const search = (expr: TS.Expression, method: 'find' | 'filter'): string | undefined => {
    const call = unwrap(ts, expr);
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== method) return;
    const table = call.expression.expression;
    const cb = call.arguments[0];
    if (!ts.isIdentifier(table) || !cb || !(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return;
    const row = cb.parameters[0]?.name;
    const only = ts.isBlock(cb.body) && cb.body.statements.length === 1 ? cb.body.statements[0] : undefined;
    const predicate = ts.isBlock(cb.body) ? (only && ts.isReturnStatement(only) ? only.expression : undefined) : cb.body;
    if (row && ts.isIdentifier(row) && predicate && matchesBoth(row.text, [[predicate, true]])) return tableKey(ts, checker, table);
    return undefined;
  };
  const searchedRow = (expr: TS.Expression): string | undefined => {
    const row = unwrap(ts, expr);
    return ts.isElementAccessExpression(row) ? search(row.expression, 'filter') : search(row, 'find');
  };
  // An earlier mismatch-and-continue or an enclosing matching branch must guard the loop's return.
  const guardsAt = (use: TS.Node, loop: TS.ForOfStatement): [TS.Expression, boolean][] => {
    const guards: [TS.Expression, boolean][] = [];
    for (let here = use; here !== loop; here = here.parent) {
      const parent = here.parent;
      if (ts.isIfStatement(parent)) guards.push([parent.expression, here === parent.thenStatement]);
      if (ts.isBlock(parent)) for (const st of parent.statements) {
        if (st === here) break;
        if (!ts.isIfStatement(st)) continue;
        const then = ts.isBlock(st.thenStatement) ? st.thenStatement.statements[0] : st.thenStatement;
        if (then && ts.isContinueStatement(then)) guards.push([st.expression, false]);
      }
    }
    return guards;
  };
  type Row = { table: string; loop?: TS.ForOfStatement };
  type Bindings = Map<string, Row | undefined>;
  let matched = false;
  const inspectReturn = (expr: TS.Expression, bindings: Bindings): void => {
    const obj = unwrap(ts, expr);
    if (ts.isConditionalExpression(obj)) {
      inspectReturn(obj.whenTrue, bindings);
      inspectReturn(obj.whenFalse, bindings);
      return;
    }
    if (!ts.isObjectLiteralExpression(obj)) return;
    const nested = property(ts, obj, 'state');
    if (nested) inspectReturn(nested, bindings);
    const target = property(ts, obj, stateField, constants);
    const to = target && unwrap(ts, target);
    if (!to || !(ts.isPropertyAccessExpression(to) || ts.isElementAccessExpression(to)) || accessName(ts, to) !== 'to') return;
    const row = unwrap(ts, to.expression);
    const bound = ts.isIdentifier(row) ? bindings.get(row.text) : undefined;
    if (bound?.loop && ts.isIdentifier(row) && !matchesBoth(row.text, guardsAt(row, bound.loop))) return;
    const table = bound?.table ?? searchedRow(row);
    if (table) { found.add(table); matched = true; }
  };
  const walkBody = (node: TS.Node, bindings: Bindings): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const row = node.initializer.declarations[0]?.name;
      if (!row || !ts.isIdentifier(row)) return;
      const iterable = unwrap(ts, node.expression);
      const direct = ts.isIdentifier(iterable);
      const table = direct ? tableKey(ts, checker, iterable) : search(iterable, 'filter');
      walkBody(node.statement, new Map(bindings).set(row.text, table ? { table, loop: direct ? node : undefined } : undefined));
      return;
    }
    if (ts.isBlock(node)) bindings = new Map(bindings);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const table = node.initializer && searchedRow(node.initializer);
      bindings.set(node.name.text, table ? { table } : undefined);
    }
    if (ts.isReturnStatement(node) && node.expression) inspectReturn(node.expression, bindings);
    ts.forEachChild(node, child => walkBody(child, bindings));
  };
  if (ts.isBlock(fn.body)) walkBody(fn.body, new Map());
  else inspectReturn(fn.body, new Map());
  return matched;
};

/** Transition tables, reducer transitions guarded on the state field and `event.type`, and fail-closed findings for non-literal state targets. */
const scanModule = (ts: typeof TS, checker: TS.TypeChecker, sf: TS.SourceFile, file: string, stateField: string): ModuleScan => {
  const scan: ModuleScan = { file, tables: new Map(), reducers: [], tableLookups: new Set(), findings: [] };
  const lineOf = (n: TS.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const reducerKeys = new Set<string>();
  const addReducer = (from: string, event: string, to: string, node: TS.Node) => {
    const key = JSON.stringify([from, event, to]);
    if (!reducerKeys.has(key)) {
      reducerKeys.add(key);
      scan.reducers.push({ machine_id: null, from, event, to, file, line: lineOf(node) });
    }
  };
  const constStrings = new Map<string, string>();
  const collectConsts = (node: TS.Node): void => {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) !== 0)
      for (const d of node.declarations) {
        const value = ts.isIdentifier(d.name) ? stringValue(ts, d.initializer) : undefined;
        if (value !== undefined) constStrings.set((d.name as TS.Identifier).text, value);
      }
    ts.forEachChild(node, collectConsts);
  };
  collectConsts(sf);
  /** Literal targets, `'copy'` for a value that keeps the current state (or a table row target in a table-driven reducer), or null when unanalyzable. */
  const targetsOf = (e: TS.Expression, tableDriven: boolean): string[] | 'copy' | null => {
    const x = unwrap(ts, e);
    if (ts.isStringLiteralLike(x)) return [x.text];
    if (ts.isIdentifier(x) && constStrings.has(x.text)) return [constStrings.get(x.text)!];
    if (ts.isConditionalExpression(x)) {
      const branches = [targetsOf(x.whenTrue, tableDriven), targetsOf(x.whenFalse, tableDriven)];
      if (branches.includes(null)) return null;
      const literal = branches.flatMap((b) => (Array.isArray(b) ? b : []));
      return literal.length ? literal : 'copy';
    }
    const name = accessName(ts, x);
    if (name === stateField || (tableDriven && name === 'to')) return 'copy';
    return null;
  };
  const dynamic = (node: TS.Node, value: TS.Expression, tableDriven: boolean) => {
    if (targetsOf(value, tableDriven) === null)
      scan.findings.push(f('UNANALYZABLE_DYNAMIC_TRANSITION', `${file}: ${stateField} is set from "${value.getText(sf).slice(0, 80)}", which cannot be resolved to a declared state.`,
        `Write each target as a string literal (or look it up from the generated *__TRANSITIONS table) so the audit can compare it with domain/domain.yaml.`, { file, line: lineOf(node) }));
  };
  const literalsOf = (e: TS.Expression, field: string): string[] | undefined => {
    const x = unwrap(ts, e);
    if (!ts.isBinaryExpression(x)) return undefined;
    const op = x.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken) {
      const l = literalsOf(x.left, field);
      const r = literalsOf(x.right, field);
      return l && r ? [...l, ...r] : undefined;
    }
    if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.EqualsEqualsToken) return undefined;
    const [ref, value] = stringValue(ts, x.right) !== undefined ? [x.left, x.right] : [x.right, x.left];
    const text = stringValue(ts, value);
    return text !== undefined && accessName(ts, ref) === field ? [text] : undefined;
  };
  const narrow = (cond: TS.Expression, ctx: Context): Context => {
    const x = unwrap(ts, cond);
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return narrow(x.right, narrow(x.left, ctx));
    const from = literalsOf(x, stateField);
    const event = literalsOf(x, 'type');
    return { ...ctx, from: from ?? ctx.from, event: event ?? ctx.event };
  };
  const emit = (e: TS.Expression, ctx: Context): void => {
    const x = unwrap(ts, e);
    if (ts.isConditionalExpression(x)) {
      emit(x.whenTrue, narrow(x.condition, ctx));
      emit(x.whenFalse, ctx);
      return;
    }
    if (!ts.isObjectLiteralExpression(x) || !ctx.from || !ctx.event) return;
    const ok = property(ts, x, 'ok');
    if (ok && unwrap(ts, ok).kind === ts.SyntaxKind.FalseKeyword) return;
    const nested = property(ts, x, 'state');
    const inner = nested && unwrap(ts, nested);
    const target = inner && ts.isObjectLiteralExpression(inner) ? inner : x;
    const value = property(ts, target, stateField);
    const to = value === undefined ? null : targetsOf(value, ctx.tableDriven === true);
    if (!Array.isArray(to)) return;
    for (const from of ctx.from) for (const event of ctx.event) for (const t of to) addReducer(from, event, t, x);
  };
  const visit = (node: TS.Node, ctx: Context): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(ts, node.initializer);
      if (node.name.text.endsWith('_MACHINE_ID') && ts.isStringLiteralLike(init)) scan.machineId = init.text;
      if (isTableName(node.name.text) && ts.isArrayLiteralExpression(init)) {
        const rows: CodeTransition[] = [];
        for (const el of init.elements) {
          const row = unwrap(ts, el);
          if (!ts.isObjectLiteralExpression(row)) continue;
          const [from, event, to] = ['from', 'event', 'to'].map((k) => stringValue(ts, property(ts, row, k)));
          if (from !== undefined && event !== undefined && to !== undefined) rows.push({ machine_id: null, from, event, to, file, line: lineOf(row) });
        }
        scan.tables.set(node.name.text, rows);
      }
    }
    if (ts.isPropertyAssignment(node) && propertyName(ts, node.name) === stateField) dynamic(node, node.initializer, ctx.tableDriven === true);
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === stateField) dynamic(node, node.name, ctx.tableDriven === true);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && accessName(ts, node.left) === stateField) dynamic(node, node.right, ctx.tableDriven === true);
    if (ts.isFunctionLike(node)) {
      const inner: Context = { tableDriven: looksUpTable(ts, checker, node, stateField, constStrings, scan.tableLookups) };
      if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) emit(node.body, inner);
      ts.forEachChild(node, (child) => visit(child, inner));
      return;
    }
    if (ts.isIfStatement(node)) {
      visit(node.expression, ctx);
      visit(node.thenStatement, narrow(node.expression, ctx));
      if (node.elseStatement) visit(node.elseStatement, ctx);
      return;
    }
    if (ts.isSwitchStatement(node)) {
      const field = accessName(ts, node.expression);
      const key = field === stateField ? 'from' : field === 'type' ? 'event' : undefined;
      let labels: string[] = [];
      for (const clause of node.caseBlock.clauses) {
        const label = ts.isCaseClause(clause) ? stringValue(ts, clause.expression) : undefined;
        if (label !== undefined) labels.push(label);
        if (!clause.statements.length) continue;
        const inner = key && labels.length && ts.isCaseClause(clause) ? { ...ctx, [key]: labels } : ctx;
        for (const st of clause.statements) visit(st, inner);
        labels = [];
      }
      return;
    }
    if (ts.isReturnStatement(node) && node.expression) emit(node.expression, ctx);
    ts.forEachChild(node, (child) => visit(child, ctx));
  };
  visit(sf, {});
  const machine = scan.machineId ?? null;
  for (const t of [...scan.reducers, ...[...scan.tables.values()].flat()]) t.machine_id = machine;
  return scan;
};

const purityFindings = (ts: typeof TS, sf: TS.SourceFile, file: string): Finding[] => {
  const out: Finding[] = [];
  const at = (n: TS.Node) => ({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
  const importHit = (n: TS.Node, spec: string | undefined) => {
    if (spec === undefined) out.push(f('IMPURE_DOMAIN_IMPORT', `${file}: a module is loaded through a computed specifier.`, 'Load modules statically outside the domain layer.', at(n)));
    else if (impureModule(spec)) out.push(f('IMPURE_DOMAIN_IMPORT', `${file}: the pure domain layer imports effectful module "${spec}".`, 'Move I/O to an adapter outside the domain directory; import only `import type` from effectful modules.', at(n)));
  };
  const callHit = (n: TS.Node, what: string) =>
    out.push(f('IMPURE_DOMAIN_CALL', `${file}: the pure domain layer uses ${what}.`, 'Pass the value (time, randomness, configuration, fetched data, scheduling) in as an argument from the application shell.', at(n)));
  const visit = (node: TS.Node): void => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) importHit(node, stringValue(ts, node.moduleSpecifier));
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) importHit(node, stringValue(ts, node.moduleSpecifier));
    else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference))
      importHit(node, stringValue(ts, node.moduleReference.expression));
    else if (ts.isCallExpression(node)) {
      const callee = unwrap(ts, node.expression);
      const name = dottedName(ts, callee);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || name === 'require') importHit(node, stringValue(ts, node.arguments[0]));
      else if (name !== undefined && IMPURE_CALLS.has(name)) callHit(node, `${name}(...)`);
    } else if (ts.isNewExpression(node)) {
      const name = dottedName(ts, node.expression);
      if (name !== undefined && IMPURE_CONSTRUCTORS.has(name)) callHit(node, `new ${name}(...)`);
    } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && dottedName(ts, node.expression) === 'process' && accessName(ts, node) === 'env')
      callHit(node, 'process.env');
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
};

const scatteredFindings = (ts: typeof TS, sf: TS.SourceFile, file: string, stateField: string, states: ReadonlySet<string>): Finding[] => {
  const out: Finding[] = [];
  const field = new RegExp(`\\b${stateField.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  const at = (n: TS.Node) => ({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
  const quoted = (text: string) => [...states].find((s) => text.includes(`'${s}'`) || text.includes(`"${s}"`));
  const stateLiterals = (e: TS.Expression): string[] => {
    const x = unwrap(ts, e);
    if (ts.isStringLiteralLike(x)) return states.has(x.text) ? [x.text] : [];
    if (ts.isArrayLiteralExpression(x)) return x.elements.flatMap((el) => stateLiterals(el));
    if (ts.isObjectLiteralExpression(x)) return x.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? stateLiterals(p.initializer) : []));
    return [];
  };
  const visit = (node: TS.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && accessName(ts, node.left) === stateField) {
      const value = stringValue(ts, node.right);
      if (value !== undefined && states.has(value))
        out.push(f('SCATTERED_STATE_TRANSITION', `${file}: assigns ${stateField} = '${value}' outside the domain transition function.`, 'Call the generated pure transition function and persist its resulting state.', at(node)));
    }
    if (ts.isPropertyAssignment(node) && ORM_CLAUSES.has(propertyName(ts, node.name) ?? '')) {
      const clause = unwrap(ts, node.initializer);
      const value = ts.isObjectLiteralExpression(clause) ? property(ts, clause, stateField) : undefined;
      const leaked = value === undefined ? [] : stateLiterals(value);
      if (leaked.length)
        out.push(f('SCATTERED_STATE_TRANSITION', `${file}: an ORM ${propertyName(ts, node.name)} clause hard-codes ${stateField} '${leaked[0]}', leaking the state machine into the repository layer.`,
          'Derive the state from the generated domain module (transition results / *__STATES) and pass it in as a value.', at(node)));
    }
    const text = ts.isStringLiteralLike(node) ? node.text
      : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((span) => '${}' + span.literal.text).join('') : undefined;
    const leaked = text !== undefined && SQL_PREDICATE.test(text) && field.test(text) ? quoted(text) : undefined;
    if (leaked !== undefined)
      out.push(f('SCATTERED_STATE_TRANSITION', `${file}: a query hard-codes ${stateField} '${leaked}', leaking the state machine into the repository layer.`, 'Derive the state set from the generated domain module (e.g. *__STATES / transition results) and bind it as a parameter.', at(node)));
    if (!ts.isTemplateExpression(node)) ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
};

const tripleKey = (t: { from: string; event: string; to: string }) => JSON.stringify([t.from, t.event, t.to]);

export const auditDomainBoundary = (repoRoot: string, harnessRoot: string, opts: BoundaryAuditOptions = {}): BoundaryAudit => {
  const started = performance.now();
  const command = 'forge domain audit-boundary';
  const empty = { matched: [], undocumented_in_code: [], missing_in_code: [] };
  const stateField = opts.stateField ?? 'status';
  const appRel = opts.appDir ?? 'src';
  const dirs = (opts.domainDir !== undefined ? [opts.domainDir] : [DEFAULT_CODEGEN_DIR, 'src/domain']).map((d) => ({ rel: d, abs: safeRepoOutputPath(repoRoot, d) }));
  const appAbs = safeRepoOutputPath(repoRoot, appRel);
  const escaped = [...dirs.filter((d) => !d.abs).map((d) => d.rel), ...(appAbs ? [] : [appRel])];
  if (escaped.length)
    return { diagnostic: makeDiagnostic(command, 'eval', escaped.map((d) => f('DOMAIN_AUDIT_OUT_OF_REPO', `${d} leaves the repository.`, 'Audit directories inside the repository.')), repoRoot, { status: 'BLOCKED', startedAt: started }), alignment: empty };
  const validation = validateDomain(repoRoot, harnessRoot);
  if (!validation.graph) return { diagnostic: { ...validation.diagnostic, command }, alignment: empty };
  const machines = validation.graph.state_machines ?? [];
  const ts: typeof TS = load('typescript');
  const root = realpathSync.native(repoRoot);
  const domainRoots = dirs.flatMap((d) => (d.abs && existsSync(d.abs) ? [realpathSync.native(d.abs)] : []));
  const inDomain = (file: string) => domainRoots.some((d) => file === d || file.startsWith(d + sep));
  const findings: Finding[] = [...referentialFindings(validation.graph)];
  const sources = new Map<string, string>();
  for (const dir of domainRoots)
    for (const file of walk(dir, (p) => SOURCE.test(p))) {
      const name = '/' + rel(root, file);
      sources.set(name, readFileSync(file, 'utf8'));
    }
  const program = domainProgram(ts, sources);
  const checker = program.getTypeChecker();
  const modules = program.getSourceFiles().map(sf => {
    const name = sf.fileName.slice(1);
    const scan = scanModule(ts, checker, sf, name, stateField);
    findings.push(...purityFindings(ts, sf, name), ...scan.findings);
    return scan;
  });
  const states = new Set(machines.flatMap((sm) => sm.states));
  if (appAbs && existsSync(appAbs))
    for (const file of walk(appAbs, (p) => SOURCE.test(p))) {
      const name = rel(root, file);
      if (inDomain(realpathSync.native(file)) || TEST_FILE.test(basename(file)) || name.split('/').some((part) => part === 'tests' || part === '__tests__')) continue;
      findings.push(...scatteredFindings(ts, parseSource(ts, name, readFileSync(file, 'utf8')), name, stateField, states));
    }
  const lookedUp = new Set(modules.flatMap((m) => [...m.tableLookups]));
  const executable = (m: ModuleScan): CodeTransition[] => [...m.reducers, ...[...m.tables].filter(([name]) => lookedUp.has(m.file + '::' + name)).flatMap(([, rows]) => rows)];
  const declared = new Map(machines.map((sm) => [sm.id, new Set(sm.transitions.map(tripleKey))]));
  const undocumented: CodeTransition[] = [];
  for (const t of modules.flatMap((m) => [...m.reducers, ...[...m.tables.values()].flat()])) {
    const known = t.machine_id !== null ? declared.get(t.machine_id)?.has(tripleKey(t)) === true : [...declared.values()].some((keys) => keys.has(tripleKey(t)));
    if (known) continue;
    undocumented.push(t);
    findings.push(f('UNDOCUMENTED_CODE_TRANSITION', `${t.file}: code transition ${t.from} --${t.event}--> ${t.to}${t.machine_id ? ` (${t.machine_id})` : ''} is not declared in domain/domain.yaml.`,
      'Declare the transition in domain/domain.yaml#state_machines (and regenerate), or remove it from code.', { file: t.file, line: t.line }));
  }
  const matched: Triple[] = [];
  const missing: Triple[] = [];
  for (const sm of machines) {
    const own = new Set(sm.states);
    const implementing = modules.filter((m) => m.machineId === sm.id || (m.machineId === undefined && executable(m).some((t) => own.has(t.from) && own.has(t.to))));
    const coded = new Set(implementing.flatMap(executable).map(tripleKey));
    const where = coded.size ? 'has no implementation in the domain layer' : 'has no executable reducer in the domain layer (a transition table alone is not an implementation)';
    for (const t of sm.transitions) {
      const triple = { machine_id: sm.id, from: t.from, event: t.event, to: t.to };
      if (coded.has(tripleKey(t))) matched.push(triple);
      else {
        missing.push(triple);
        findings.push(f('MISSING_CODE_TRANSITION', `State machine "${sm.id}": declared transition ${t.from} --${t.event}--> ${t.to} ${where}.`,
          'Regenerate with `forge domain codegen` or implement the transition in a pure reducer function.'));
      }
    }
  }
  return { diagnostic: makeDiagnostic(command, 'eval', findings, repoRoot, { startedAt: started }), alignment: { matched, undocumented_in_code: undocumented, missing_in_code: missing } };
};
