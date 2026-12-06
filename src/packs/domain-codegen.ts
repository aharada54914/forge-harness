import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type TS from 'typescript';
import { validateDomain, type DomainGraph, type StateMachine } from './ddd.ts';
import { finding, makeDiagnostic, rel, sha256, walk, writeAtomic, type Diagnostic, type Finding, type FindingExtra } from './support.ts';

const ENGINE = 'domain-codegen';
const DOC = 'docs/spec/specs/02-pack-ddd.md';
export const DEFAULT_CODEGEN_DIR = 'domain/generated';
const LOCKED: ReadonlySet<string> = new Set(['Verified-Locked', 'Locked']);

const f = (code: string, message: string, remediation: string, extra: Partial<FindingExtra> = {}): Finding =>
  finding(code, message, remediation, { engine: ENGINE, doc_ref: DOC, ...extra });

const insideRepo = (repoRoot: string, path: string): string | null => {
  const root = realpathSync(repoRoot);
  const target = resolve(root, path);
  const relPath = relative(root, target);
  if (relPath === '..' || relPath.startsWith('..' + sep) || isAbsolute(relPath) || relPath.split(sep).some((part) => part.startsWith('.env'))) return null;
  if (existsSync(target) && relative(root, realpathSync(target)).startsWith('..')) return null;
  return target;
};

// ============================================================ codegen
const lit = (s: string): string => `'${JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
const propertyKey = (s: string): string => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : lit(s));
const constPrefix = (id: string): string => id.toUpperCase().replace(/-/g, '_');
const pascal = (id: string): string => id.split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');
const unionType = (members: string[]): string => members.map((m) => `\n  | ${m}`).join('');

const renderMachine = (sm: StateMachine, contentSha256: string): string => {
  const C = constPrefix(sm.id);
  const P = pascal(sm.id);
  const events = [...new Set(sm.transitions.map((t) => t.event))];
  const guards = [...new Set(sm.transitions.flatMap((t) => (t.guard === undefined ? [] : [t.guard])))];
  const groups = new Map<string, StateMachine['transitions']>();
  for (const t of sm.transitions) {
    const key = JSON.stringify([t.from, t.event]);
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const rejected = `{ ok: false, code: 'GUARD_REJECTED', from: state.status, event: event.type }`;
  const body: string[] = [];
  for (const candidates of groups.values()) {
    const { from, event } = candidates[0];
    body.push(`  if (state.status === ${lit(from)} && event.type === ${lit(event)}) {`);
    const unguarded = candidates.findIndex((t) => t.guard === undefined);
    for (const t of unguarded === -1 ? candidates : candidates.slice(0, unguarded + 1)) {
      const accepted = `return { ok: true, state: { status: ${lit(t.to)} } };`;
      body.push(t.guard === undefined ? `    ${accepted}` : `    if (guards?.[${lit(t.guard)}]() === true) ${accepted}`);
    }
    if (unguarded === -1) body.push(`    return ${rejected};`);
    body.push('  }');
  }
  const list = (items: readonly string[]) => `[${items.map(lit).join(', ')}]`;
  return [
    `export const ${C}_DOMAIN_SHA256 = ${lit(contentSha256)} as const;`,
    `export const ${C}_MACHINE_ID = ${lit(sm.id)} as const;`,
    `export const ${C}_INITIAL_STATE = ${lit(sm.initial)} as const;`,
    `export const ${C}_STATES = ${list(sm.states)} as const;`,
    `export const ${C}_TERMINAL_STATES = ${list(sm.terminal_states ?? [])} as const;`,
    '',
    `export type ${P}Status = (typeof ${C}_STATES)[number];`,
    `export type ${P}State =${unionType(sm.states.map((s) => `{ readonly status: ${lit(s)} }`))};`,
    `export type ${P}Event =${unionType(events.map((e) => `{ readonly type: ${lit(e)} }`))};`,
    ...(guards.length ? [`export interface ${P}Guards {`, ...guards.map((g) => `  readonly ${propertyKey(g)}: () => boolean;`), '}'] : []),
    `export type ${P}TransitionResult =${unionType([
      `{ readonly ok: true; readonly state: ${P}State }`,
      `{ readonly ok: false; readonly code: 'INVALID_TRANSITION' | 'GUARD_REJECTED'; readonly from: ${P}Status; readonly event: ${P}Event['type'] }`,
    ])};`,
    '',
    `export const ${C}_TRANSITIONS = [`,
    ...sm.transitions.map((t) => `  { from: ${lit(t.from)}, event: ${lit(t.event)}, to: ${lit(t.to)}${t.guard === undefined ? '' : `, guard: ${lit(t.guard)}`} },`),
    '] as const;',
    '',
    `export function transition${P}(state: ${P}State, event: ${P}Event${guards.length ? `, guards?: ${P}Guards` : ''}): ${P}TransitionResult {`,
    ...body,
    `  return { ok: false, code: 'INVALID_TRANSITION', from: state.status, event: event.type };`,
    '}',
    '',
  ].join('\n');
};

/** Deterministic file map (name -> UTF-8 text) for every declared state machine plus the index. */
export const generateDomainMachines = (graph: DomainGraph, contentSha256: string): ReadonlyMap<string, string> => {
  const machines = [...(graph.state_machines ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const files = new Map<string, string>();
  for (const sm of machines) files.set(`${sm.id}.machine.ts`, renderMachine(sm, contentSha256));
  files.set('index.ts', machines.length ? machines.map((sm) => `export * from './${sm.id}.machine.ts';\n`).join('') : 'export {};\n');
  return files;
};

const namingFindings = (graph: DomainGraph): Finding[] => {
  const out: Finding[] = [];
  for (const naming of [pascal, constPrefix]) {
    const owners = new Map<string, string>();
    for (const sm of graph.state_machines ?? []) {
      const prior = owners.get(naming(sm.id));
      if (prior !== undefined) out.push(f('DOMAIN_CODEGEN_NAME_COLLISION', `State machines "${prior}" and "${sm.id}" generate the same identifier "${naming(sm.id)}".`, 'Rename one state machine id.'));
      owners.set(naming(sm.id), sm.id);
    }
  }
  return out;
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

export const runDomainCodegen = (repoRoot: string, harnessRoot: string, opts: CodegenOptions = {}): CodegenResult => {
  const started = performance.now();
  const command = opts.check ? 'forge domain codegen --check' : 'forge domain codegen';
  const outRel = opts.outDir ?? DEFAULT_CODEGEN_DIR;
  const result = (findings: Finding[], files: CodegenResult['files'] = [], status?: 'BLOCKED') =>
    ({ diagnostic: makeDiagnostic(command, 'eval', findings, repoRoot, { startedAt: started, ...(status && { status }) }), out_dir: outRel, files });
  const outDir = insideRepo(repoRoot, outRel);
  if (!outDir) return result([f('DOMAIN_CODEGEN_OUT_OF_REPO', `--out ${outRel} leaves the repository.`, 'Choose an output directory inside the repository.')], [], 'BLOCKED');
  const validation = validateDomain(repoRoot, harnessRoot);
  if (validation.diagnostic.exit_code !== 0 || !validation.graph || !validation.contentSha256)
    return { diagnostic: { ...validation.diagnostic, command }, out_dir: outRel, files: [] };
  if (!opts.allowDraft && !LOCKED.has(validation.effectiveStatus ?? ''))
    return result([f('DOMAIN_NOT_LOCKED', `domain/domain.yaml is ${validation.effectiveStatus ?? 'unknown'}; codegen reads only a locked graph.`, 'Lock the graph with `forge domain lock`, or pass --allow-draft for a local preview.')], [], 'BLOCKED');
  const naming = namingFindings(validation.graph);
  if (naming.length) return result(naming);
  const files = generateDomainMachines(validation.graph, validation.contentSha256);
  const listing = [...files].map(([name, text]) => ({ path: `${outRel}/${name}`, sha256: sha256(text) }));
  if (opts.check) return result(codegenDrift(outDir, outRel, files), listing);
  mkdirSync(outDir, { recursive: true });
  for (const entry of readdirSync(outDir, { withFileTypes: true }))
    if (entry.isFile() && entry.name.endsWith('.ts') && !files.has(entry.name)) rmSync(join(outDir, entry.name));
  for (const [name, text] of files) {
    const path = join(outDir, name);
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) writeAtomic(path, text);
  }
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
const packageOf = (m: string): string => m.split('/').slice(0, m.startsWith('@') ? 2 : 1).join('/');
const impureModule = (m: string): boolean => IMPURE_MODULES.has(m) || IMPURE_MODULES.has(packageOf(m)) || IMPURE_PREFIXES.some((p) => m.startsWith(p));
const SOURCE = /\.tsx?$/;
const TEST_FILE = /\.(?:test|spec)\.tsx?$/;
const SQL_PREDICATE = /\b(?:WHERE|AND|OR|SET)\b/i;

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

const property = (ts: typeof TS, obj: TS.ObjectLiteralExpression, name: string): TS.Expression | undefined => {
  for (const p of obj.properties) if (ts.isPropertyAssignment(p) && propertyName(ts, p.name) === name) return p.initializer;
  return undefined;
};

const accessName = (ts: typeof TS, e: TS.Expression): string | undefined => {
  const x = unwrap(ts, e);
  if (ts.isPropertyAccessExpression(x)) return x.name.text;
  if (ts.isElementAccessExpression(x)) return stringValue(ts, x.argumentExpression);
  return undefined;
};

/** Transition triples written either as `*_TRANSITIONS` tables or as pure functions guarded on the state field and `event.type`. */
const extractTransitions = (ts: typeof TS, sf: TS.SourceFile, file: string, stateField: string): { machineId?: string; transitions: CodeTransition[] } => {
  let machineId: string | undefined;
  const found = new Map<string, CodeTransition>();
  const lineOf = (n: TS.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (from: string, event: string, to: string, node: TS.Node) => {
    const key = JSON.stringify([from, event, to]);
    if (!found.has(key)) found.set(key, { machine_id: null, from, event, to, file, line: lineOf(node) });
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
    return { from: from ?? ctx.from, event: event ?? ctx.event };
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
    const to = stringValue(ts, property(ts, target, stateField));
    if (to === undefined) return;
    for (const from of ctx.from) for (const event of ctx.event) add(from, event, to, x);
  };
  const visit = (node: TS.Node, ctx: Context): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(ts, node.initializer);
      if (node.name.text.endsWith('_MACHINE_ID') && ts.isStringLiteralLike(init)) machineId = init.text;
      if (node.name.text.endsWith('_TRANSITIONS') && ts.isArrayLiteralExpression(init))
        for (const el of init.elements) {
          const row = unwrap(ts, el);
          if (!ts.isObjectLiteralExpression(row)) continue;
          const [from, event, to] = ['from', 'event', 'to'].map((k) => stringValue(ts, property(ts, row, k)));
          if (from !== undefined && event !== undefined && to !== undefined) add(from, event, to, row);
        }
    }
    if (ts.isFunctionLike(node)) {
      if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) emit(node.body, {});
      ts.forEachChild(node, (child) => visit(child, {}));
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
  const machine = machineId ?? null;
  return { machineId, transitions: [...found.values()].map((t) => ({ ...t, machine_id: machine })) };
};

const purityFindings = (ts: typeof TS, sf: TS.SourceFile, file: string): Finding[] => {
  const out: Finding[] = [];
  const at = (n: TS.Node) => ({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
  const importHit = (n: TS.Node, spec: string | undefined) => {
    if (spec === undefined) out.push(f('IMPURE_DOMAIN_IMPORT', `${file}: a module is loaded through a computed specifier.`, 'Load modules statically outside the domain layer.', at(n)));
    else if (impureModule(spec)) out.push(f('IMPURE_DOMAIN_IMPORT', `${file}: the pure domain layer imports effectful module "${spec}".`, 'Move I/O to an adapter outside the domain directory; import only `import type` from effectful modules.', at(n)));
  };
  const callHit = (n: TS.Node, what: string) =>
    out.push(f('IMPURE_DOMAIN_CALL', `${file}: the pure domain layer uses ${what}.`, 'Pass the value (time, randomness, configuration, fetched data) in as an argument from the application shell.', at(n)));
  const is = (e: TS.Expression, object: string, name: string) =>
    ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === object && e.name.text === name;
  const visit = (node: TS.Node): void => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) importHit(node, stringValue(ts, node.moduleSpecifier));
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) importHit(node, stringValue(ts, node.moduleSpecifier));
    else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference))
      importHit(node, stringValue(ts, node.moduleReference.expression));
    else if (ts.isCallExpression(node)) {
      const callee = unwrap(ts, node.expression);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) importHit(node, stringValue(ts, node.arguments[0]));
      else if ((ts.isIdentifier(callee) && callee.text === 'fetch') || is(callee, 'globalThis', 'fetch')) callHit(node, 'fetch(...)');
      else if (is(callee, 'Date', 'now')) callHit(node, 'Date.now()');
      else if (is(callee, 'Math', 'random')) callHit(node, 'Math.random()');
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Date') callHit(node, 'new Date(...)');
    else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(node.expression) &&
             node.expression.text === 'process' && accessName(ts, node) === 'env') callHit(node, 'process.env');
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
  const visit = (node: TS.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && accessName(ts, node.left) === stateField) {
      const value = stringValue(ts, node.right);
      if (value !== undefined && states.has(value))
        out.push(f('SCATTERED_STATE_TRANSITION', `${file}: assigns ${stateField} = '${value}' outside the domain transition function.`, 'Call the generated pure transition function and persist its resulting state.', at(node)));
    }
    const text = ts.isStringLiteralLike(node) ? node.text
      : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((span) => '${}' + span.literal.text).join('') : undefined;
    const leaked = text !== undefined && SQL_PREDICATE.test(text) && field.test(text) ? quoted(text) : undefined;
    if (leaked !== undefined)
      out.push(f('SCATTERED_STATE_TRANSITION', `${file}: a query hard-codes ${stateField} '${leaked}', leaking the state machine into the repository layer.`, 'Derive the state set from the generated domain module (e.g. *_STATES / transition results) and bind it as a parameter.', at(node)));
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
  const dirs = (opts.domainDir !== undefined ? [opts.domainDir] : [DEFAULT_CODEGEN_DIR, 'src/domain']).map((d) => ({ rel: d, abs: insideRepo(repoRoot, d) }));
  const appAbs = insideRepo(repoRoot, appRel);
  const escaped = [...dirs.filter((d) => !d.abs).map((d) => d.rel), ...(appAbs ? [] : [appRel])];
  if (escaped.length)
    return { diagnostic: makeDiagnostic(command, 'eval', escaped.map((d) => f('DOMAIN_AUDIT_OUT_OF_REPO', `${d} leaves the repository.`, 'Audit directories inside the repository.')), repoRoot, { status: 'BLOCKED', startedAt: started }), alignment: empty };
  const validation = validateDomain(repoRoot, harnessRoot);
  if (!validation.graph) return { diagnostic: { ...validation.diagnostic, command }, alignment: empty };
  const machines = validation.graph.state_machines ?? [];
  const ts: typeof TS = load('typescript');
  const root = realpathSync(repoRoot);
  const domainRoots = dirs.flatMap((d) => (d.abs && existsSync(d.abs) ? [realpathSync(d.abs)] : []));
  const inDomain = (file: string) => domainRoots.some((d) => file === d || file.startsWith(d + sep));
  const findings: Finding[] = [];
  const modules: Array<{ machineId?: string; transitions: CodeTransition[] }> = [];
  for (const dir of domainRoots)
    for (const file of walk(dir, (p) => SOURCE.test(p))) {
      const name = rel(root, file);
      const sf = parseSource(ts, name, readFileSync(file, 'utf8'));
      findings.push(...purityFindings(ts, sf, name));
      modules.push(extractTransitions(ts, sf, name, stateField));
    }
  const states = new Set(machines.flatMap((sm) => sm.states));
  if (appAbs && existsSync(appAbs))
    for (const file of walk(appAbs, (p) => SOURCE.test(p))) {
      const name = rel(root, file);
      if (inDomain(realpathSync(file)) || TEST_FILE.test(basename(file)) || name.split('/').some((part) => part === 'tests' || part === '__tests__')) continue;
      findings.push(...scatteredFindings(ts, parseSource(ts, name, readFileSync(file, 'utf8')), name, stateField, states));
    }
  const declared = new Map(machines.map((sm) => [sm.id, new Set(sm.transitions.map(tripleKey))]));
  const undocumented: CodeTransition[] = [];
  for (const t of modules.flatMap((m) => m.transitions)) {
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
    const implementing = modules.filter((m) => m.machineId === sm.id || (m.machineId === undefined && m.transitions.some((t) => own.has(t.from) && own.has(t.to))));
    if (!implementing.length) continue;
    const coded = new Set(implementing.flatMap((m) => m.transitions).map(tripleKey));
    for (const t of sm.transitions) {
      const triple = { machine_id: sm.id, from: t.from, event: t.event, to: t.to };
      if (coded.has(tripleKey(t))) matched.push(triple);
      else {
        missing.push(triple);
        findings.push(f('MISSING_CODE_TRANSITION', `State machine "${sm.id}": declared transition ${t.from} --${t.event}--> ${t.to} has no implementation in the domain layer.`,
          'Regenerate with `forge domain codegen` or implement the transition in the pure domain function.'));
      }
    }
  }
  return { diagnostic: makeDiagnostic(command, 'eval', findings, repoRoot, { startedAt: started }), alignment: { matched, undocumented_in_code: undocumented, missing_in_code: missing } };
};
