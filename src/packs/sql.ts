// pack-sql: contract validation, expand-contract destructive-DDL enforcement, planted-mutation
// applicability (role/constraint always, RLS iff tenant-scoped, PII iff classified) and hand-off bundle.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { jcsSha256 } from '../pure/jcs.ts';
import { computeDomainContentSha256, type DomainGraph } from './ddd.ts';
import { finding, git, gitHead, makeDiagnostic, nowIso, readText, rel, sha256, sha256File, schemaErrors, runCommand, runSandboxedCommand, safeEnv, scrubReceipt, tokenize, walk, writeAtomic, type Diagnostic, type Finding } from './support.ts';
import { parseYaml } from './yaml.ts';

export type MutationCategory = 'role' | 'constraint' | 'rls' | 'pii' | 'execution-limits';
type Family = 'postgresql' | 'mssql' | 'mysql';

interface SqlContract {
  schema: 'forge-sql-contract/v1';
  engine: { family: Family; version: string };
  target_product: string;
  migration_owner: { tool: string; tool_version: string; source_dir: string; owned_objects: string[] };
  domain_refs?: Array<{ aggregate_id: string; domain_sha256: string }>;
  change_kind: string;
  compatibility: { phase: 'none' | 'expand' | 'backfill' | 'contract'; dual_version_safe: boolean; predecessor_expand_ref?: string };
  execution_limits: { statement_timeout_ms: number; lock_timeout_ms: number; lock_strategy: string; concurrency_guard: string };
  recovery: { strategy: string; resume_key?: string; potential_data_loss?: string; ddl_atomicity: { post_failure_checks: string[] } };
  sandbox: { container_image: string };
  mutation_check_ref?: string;
}

export interface MutationPlan {
  tenantScoped: boolean;
  piiClassified: boolean;
  constraintCount: number;
  scopedTables?: string[];
  classifiedColumns?: string[];
  constraintTargets?: string[];
  required: Array<{ category: MutationCategory; min: number }>;
  declared: Record<MutationCategory, number>;
}

export interface SqlValidation {
  diagnostic: Diagnostic;
  contract?: SqlContract;
  repoRoot: string;
  migrations: string[];
  plan?: MutationPlan;
  baseline?: string | null;
}

const ENGINE = 'pack-sql';
const DOC = 'docs/spec/specs/03-pack-sql.md';
const sf = (code: string, message: string, remediation: string, extra: { file?: string; line?: number; blocking?: boolean } = {}): Finding =>
  finding(code, message, remediation, { engine: ENGINE, doc_ref: DOC, ...extra });

// Mask literal contents before recognizing SQL clauses. Reject opaque executable
// comments and procedural blocks whose effects require the native engine.
const scrubSql = (sql: string): string => {
  const re = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|[^'"`[/$-]+|./gsy;
  let out = '';
  for (const m of sql.matchAll(re)) {
    const t = m[0];
    if (t.startsWith('/*!') || /^\$[\w]*\$/.test(sql.slice(m.index)) ||
        (['"', "'", '`', '['].includes(t)) || (t === '/' && sql[m.index + 1] === '*')) throw new Error('unsupported or incomplete SQL quoting');
    if (t.startsWith('/*') || t.startsWith('--')) out += t.replace(/[^\n]/g, ' ');
    else if (t.startsWith("'")) out += t.replace(/[^\n]/g, ' ');
    else if (/^["`\[]/.test(t)) {
      const id = t.slice(1, -1);
      if (!/^\w+$/.test(id)) throw new Error('complex quoted identifier requires a native verifier');
      out += id;
    } else out += t;
  }
  return out;
};

interface Statement {
  text: string;
  line: number;
  annotation?: string;
}

const statements = (sql: string): Statement[] => {
  const out: Statement[] = [];
  let line = 1;
  let start = 1;
  let buf = '';
  // Preserve explicit SQL comment metadata while masking ordinary strings.
  // A classified aggregate can map individual physical columns this way.
  const annotations = new Map<number, string>();
  for (const m of sql.matchAll(/^\s*COMMENT ON (TABLE|COLUMN) ([a-z_][\w.]*) IS '(@forge-(?:aggregate|classification) [a-z][a-z0-9-]*)'\s*;/gim)) {
    annotations.set(sql.slice(0, m.index).split('\n').length + (m[0].match(/^\s*/)?.[0].match(/\n/g)?.length ?? 0), m[3]);
  }
  for (const ch of scrubSql(sql)) {
    if (ch === ';') {
      if (buf.trim()) out.push({ text: buf.replace(/\s+/g, ' ').trim(), line: start, annotation: annotations.get(start) });
      buf = '';
      continue;
    }
    if (buf.trim() === '' && /\S/.test(ch)) start = line;
    if (ch === '\n') line++;
    buf += ch;
  }
  if (buf.trim()) out.push({ text: buf.replace(/\s+/g, ' ').trim(), line: start, annotation: annotations.get(start) });
  return out;
};

/** ADD COLUMN clauses declaring NOT NULL without a DEFAULT (rewrites / fails on populated tables). */
const addsNotNullWithoutDefault = (s: string): boolean =>
  /\bALTER\s+TABLE\b/i.test(s) &&
  s
    .split(/,(?![^(]*\))/)
    .some((clause) => /\bADD\b(?!\s+(CONSTRAINT|INDEX|PRIMARY|UNIQUE|FOREIGN|CHECK)\b)/i.test(clause) && /\bNOT\s+NULL\b/i.test(clause) && !/\bDEFAULT\b/i.test(clause));

const DESTRUCTIVE: ReadonlyArray<{ label: string; test: (s: string, family: Family) => boolean }> = [
  { label: 'DROP TABLE', test: (s) => /\bDROP\s+TABLE\b/i.test(s) },
  { label: 'DROP COLUMN', test: (s) => /\bALTER\s+TABLE\b.*\bDROP\s+COLUMN\b/i.test(s) || (/\bALTER\s+TABLE\b/i.test(s) && /\bDROP\s+(?!CONSTRAINT|INDEX|DEFAULT|PRIMARY|FOREIGN|CHECK|COLUMN)\w+\s*(,|$)/i.test(s)) },
  {
    label: 'ALTER COLUMN TYPE',
    test: (s, family) =>
      /\bALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE\b/i.test(s) ||
      (family === 'mssql' && /\bALTER\s+TABLE\b.*\bALTER\s+COLUMN\s+\S+\s+(?!ADD\b|DROP\b)\w/i.test(s)) ||
      (family === 'mysql' && /\bALTER\s+TABLE\b.*\b(MODIFY|CHANGE)\s+(COLUMN\s+)?\S+/i.test(s)),
  },
  { label: 'RENAME', test: (s) => /\bRENAME\s+(COLUMN\b|TO\b)/i.test(s) || /\bsp_rename\b/i.test(s) },
  { label: 'NOT NULL without default', test: (s) => /\bALTER\s+COLUMN\s+\S+\s+SET\s+NOT\s+NULL\b/i.test(s) || addsNotNullWithoutDefault(s) },
];

const createdTables = (stmts: readonly Statement[]): Set<string> =>
  new Set(
    stmts
      .map((s) => /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."[\]]+)/i.exec(s.text)?.[1]?.replace(/["[\]]/g, '').toLowerCase())
      .filter((x): x is string => x !== undefined),
  );


const tableName = (s: string): string => s.replace(/["`[\]]/g, '').toLowerCase();
const qualified = '[a-z_][a-z_0-9$]*(?:\\.[a-z_][a-z_0-9$]*)?';
const targetTable = (s: string): string | null => {
  const patterns = [
    '^(?:CREATE|ALTER|DROP) TABLE (?:IF (?:NOT )?EXISTS )?(?:ONLY )?',
    '^(?:INSERT INTO|UPDATE|DELETE FROM|COMMENT ON TABLE) ',
    '^CREATE (?:UNIQUE )?INDEX .*? ON (?:ONLY )?',
    '^(?:CREATE|ALTER|DROP) POLICY .*? ON ',
    '^(?:GRANT|REVOKE) .*? ON (?:TABLE )?',
    '^CREATE (?:OR REPLACE )?VIEW .*? FROM ',
    '^(?:CREATE|ALTER) SECURITY POLICY .*? ON ',
  ];
  const comment = /^COMMENT ON COLUMN ([\w.]+) IS\b/i.exec(s);
  if (comment) return tableName(comment[1].split('.').slice(0, -1).join('.'));
  for (const prefix of patterns) {
    const id = new RegExp(prefix + '(' + qualified + ')', 'i').exec(s)?.[1];
    if (id) return tableName(id);
  }
  return null;
};

interface TableControls {
  columns: Set<string>;
  protectedColumns: Set<string>;
  policies: Set<string>;
  rls: boolean;
  filtered: boolean;
  aggregates: Set<string>;
  labels: Map<string, string>;
  tenantColumn: boolean;
}

// Commas inside column types, CHECK expressions and compound keys do not
// delimit DDL declarations. Names identify individual mutation obligations.
function ddlClauses(text: string): string[] {
  if (!/^(CREATE|ALTER) TABLE /i.test(text)) return [];
  const body = /^CREATE/i.test(text) ? text.slice(text.indexOf('(') + 1, text.lastIndexOf(')')) : text.replace(/^ALTER TABLE (?:ONLY )?\S+ /i, '');
  let depth = 0, start = 0;
  const clauses: string[] = [];
  for (let i = 0; i <= body.length; i++) {
    if (body[i] === '(') depth++;
    if (body[i] === ')') depth--;
    if (i === body.length || (body[i] === ',' && depth === 0)) {
      clauses.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  return clauses;
}

const constraintTargets = (changed: Statement[], canonical: (name: string) => string): string[] => {
  const result: string[] = [];
  for (const { text } of changed) {
    const table = targetTable(text);
    if (!table) continue;
    for (const clause of ddlClauses(text)) {
      if (/^DROP |\bDROP (?:NOT NULL|CONSTRAINT|CHECK|PRIMARY KEY)\b/i.test(clause)) continue;
      const part = clause.replace(/^(?:ADD|ALTER|MODIFY) (?:COLUMN )?/i, '');
      const name = /^CONSTRAINT (\w+)/i.exec(part)?.[1] ?? /^(?!PRIMARY |UNIQUE\b|FOREIGN |CHECK\b)(\w+)/i.exec(part)?.[1] ??
        /(?:PRIMARY KEY|FOREIGN KEY|UNIQUE)\s*\(\s*(\w+)/i.exec(part)?.[1];
      // REFERENCES is the body of the same FOREIGN KEY declaration.
      const kinds = part.replace(/\bFOREIGN KEY\b/gi, '').match(/\b(?:NOT NULL|PRIMARY KEY|UNIQUE|REFERENCES)\b|\bCHECK\s*\(/gi) ?? [];
      for (const _ of kinds) result.push(canonical(table) + (name ? '.' + name.toLowerCase() : ''));
    }
  }
  return result;
};

const constraintsAndControls = (all: Statement[], canonical: (name: string) => string) => {
  const tables = new Map<string, TableControls>();
  for (const { text, annotation } of all) {
    const raw = targetTable(text);
    if (!raw) continue;
    const name = canonical(raw);
    if (/^DROP TABLE /i.test(text)) { tables.delete(name); continue; }
    const t = tables.get(name) ?? { columns: new Set<string>(), protectedColumns: new Set<string>(), policies: new Set<string>(), rls: false, filtered: false, aggregates: new Set<string>(), labels: new Map<string, string>(), tenantColumn: false };
    tables.set(name, t);
    if (/^COMMENT ON TABLE /i.test(text) && annotation?.startsWith('@forge-aggregate ')) t.aggregates.add(annotation.split(' ')[1]);
    const column = /^COMMENT ON COLUMN ([\w.]+) IS/i.exec(text)?.[1]?.split('.').at(-1)?.toLowerCase();
    if (column && annotation?.startsWith('@forge-classification ')) t.labels.set(column, annotation.split(' ')[1].toLowerCase());
    if (/^CREATE TABLE /i.test(text) || /^ALTER TABLE /i.test(text)) {
      for (const clause of ddlClauses(text)) {
        const col = /^(?:(?:ADD|ALTER|MODIFY)\s+(?:COLUMN\s+)?)?([a-z_][\w$]*)\s+.+/i.exec(clause)?.[1]?.toLowerCase();
        if (!col || /^(constraint|primary|unique|foreign|check|enable|disable|drop|rename|add|alter|modify)$/.test(col)) continue;
        t.columns.add(col);
        if (col === 'tenant_id') t.tenantColumn = true;
        if (/\b(?:ENCRYPTED|MASKED) WITH\b/i.test(clause)) t.protectedColumns.add(col);
        if (/\bDROP\s+(?:MASKED|ENCRYPTION)\b/i.test(clause)) t.protectedColumns.delete(col);
      }
      if (/\b(?:ENABLE|DISABLE) ROW LEVEL SECURITY\b/i.test(text)) t.rls = /\bENABLE ROW LEVEL SECURITY\b/i.test(text);
      const dropped = /\bDROP COLUMN\s+(\w+)/i.exec(text)?.[1]?.toLowerCase();
      if (dropped) { t.columns.delete(dropped); t.protectedColumns.delete(dropped); t.labels.delete(dropped); }
    }
    const policy = /^(CREATE|ALTER|DROP) POLICY\s+(\w+)/i.exec(text);
    if (policy) {
      t.policies.delete(policy[2].toLowerCase());
      if (!/^drop$/i.test(policy[1]) && /\b(?:USING|WITH CHECK)\s*\(\s*(?:\w+\.)?tenant_id\s*=\s*(?:current_setting\s*\(|current_user\b|session_user\b|session_context\s*\()/i.test(text) && !/\bOR\b/i.test(text)) t.policies.add(policy[2].toLowerCase());
    }
    if (/^(CREATE|ALTER) SECURITY POLICY\b/i.test(text)) t.filtered = /\bFILTER PREDICATE\b.*\(\s*tenant_id\s*\)/i.test(text) && !/\bSTATE\s*=\s*OFF/i.test(text);
    if (/^CREATE (OR REPLACE )?VIEW\b/i.test(text)) t.filtered = /\bWHERE\s+(?:\w+\.)?tenant_id\s*=/i.test(text) && !/\bOR\b/i.test(text);
    const revoke = /^REVOKE SELECT\s*\(([^)]+)\) ON /i.exec(text);
    if (revoke) for (const column of revoke[1].split(',')) t.protectedColumns.add(column.trim().toLowerCase());
    const grant = /^GRANT SELECT(?:\s*\(([^)]+)\))? ON /i.exec(text);
    if (grant) {
      if (grant[1]) for (const column of grant[1].split(',')) t.protectedColumns.delete(column.trim().toLowerCase());
      else t.protectedColumns.clear();
    }
  }
  return tables;
};

const baselineFiles = (root: string, sourceDir: string, ref?: string) => {
  const head = gitHead(root);
  if (!head && !ref) return { commit: null, files: new Map<string, string>() };
  const branch = ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'].find(r => git(root, ['rev-parse', '--verify', '--quiet', r]).ok);
  const base = ref ?? (branch && head ? git(root, ['merge-base', head, branch]).out : head);
  if (!base || base.startsWith('-')) throw new Error('invalid migration baseline');
  const commit = git(root, ['rev-parse', '--verify', base + '^{commit}']).out;
  if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('unable to resolve migration baseline');
  const raw = execFileSync('git', ['ls-tree', '-rz', '--full-tree', commit, '--', sourceDir], { cwd: root, encoding: 'utf8' });
  const files = new Map<string, string>();
  for (const entry of raw.split('\0').filter(Boolean)) {
    const m = /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+\.sql)$/i.exec(entry);
    if (m) files.set(m[2], execFileSync('git', ['cat-file', 'blob', m[1]], { cwd: root, encoding: 'utf8' }));
  }
  return { commit, files };
};

const findRepoRoot = (contractPath: string): string => {
  let dir = dirname(resolve(contractPath));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, 'forge-manifest.json'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return dirname(dirname(resolve(contractPath)));
};

interface SqlMutation {
  id: string;
  category: MutationCategory;
  target: string;
  expected_failing_test: string;
  find?: string;
  replace?: string;
  file?: string;
}
const readMutationCounts = (path: string): { counts: Record<MutationCategory, number>; errors: string[]; entries: SqlMutation[] } => {
  const counts: Record<MutationCategory, number> = { role: 0, constraint: 0, rls: 0, pii: 0, 'execution-limits': 0 };
  const errors: string[] = [];
  const entries: SqlMutation[] = [];
  const ids = new Set<string>();
  (readText(path) ?? '').split('\n').forEach((raw, i) => {
    const l = raw.trim();
    if (!l || l.startsWith('#') || l.startsWith('//')) return;
    try {
      const o = JSON.parse(l) as SqlMutation;
      if (![o.id, o.category, o.target, o.expected_failing_test].every(v => typeof v === 'string' && v.trim())) errors.push(`line ${i + 1}: needs id, category, expected_failing_test`);
      else if (ids.has(o.id)) errors.push(`line ${i + 1}: duplicate mutation id`);
      else if (Object.hasOwn(counts, o.category)) { ids.add(o.id); entries.push(o); counts[o.category]++; }
      else errors.push(`line ${i + 1}: unknown category "${o.category}"`);
    } catch {
      errors.push(`line ${i + 1}: not valid JSON`);
    }
  });
  return { counts, errors, entries };
};

export const validateSqlContract = (contractPath: string, migrationsDir: string | undefined, harnessRoot: string, opts: { baselineRef?: string } = {}): SqlValidation => {
  const started = performance.now();
  const cmd = 'forge sql validate';
  const repoRoot = findRepoRoot(contractPath);
  const contractRel = rel(repoRoot, resolve(contractPath));
  const src = readText(contractPath);
  if (src === null)
    return { repoRoot, migrations: [], diagnostic: makeDiagnostic(cmd, 'sql-verify', [sf('SQL_CONTRACT_MISSING', `${contractRel} not found.`, 'Create db/sql-contract.yaml (forge-sql-contract/v1).')], repoRoot, { status: 'BLOCKED', startedAt: started }) };
  let raw: unknown;
  try {
    raw = parseYaml(src);
  } catch (e) {
    return { repoRoot, migrations: [], diagnostic: makeDiagnostic(cmd, 'sql-verify', [sf('SQL_CONTRACT_YAML_INVALID', e instanceof Error ? e.message : String(e), 'Fix the YAML syntax.', { file: contractRel })], repoRoot, { startedAt: started }) };
  }
  const errs = schemaErrors('sql-contract.schema.json', raw, harnessRoot);
  if (errs.length)
    return {
      repoRoot,
      migrations: [],
      diagnostic: makeDiagnostic(cmd, 'sql-verify', errs.slice(0, 25).map((e) => sf('SQL_CONTRACT_SCHEMA_VIOLATION', e, 'Make the contract conform to sql-contract.schema.json (engine, target_product and image must agree).', { file: contractRel })), repoRoot, { startedAt: started }),
    };
  const c = raw as SqlContract;
  const findings: Finding[] = [];
  const migDir = migrationsDir ? (isAbsolute(migrationsDir) ? migrationsDir : resolve(migrationsDir)) : join(repoRoot, c.migration_owner.source_dir);
  if (rel(repoRoot, migDir) !== c.migration_owner.source_dir.replace(/\/$/, ''))
    findings.push(sf('SQL_MIGRATION_DIR_MISMATCH', `Validating ${rel(repoRoot, migDir)} but migration_owner.source_dir is ${c.migration_owner.source_dir}.`, 'Keep a single migration owner directory.'));
  let migrations: string[] = [];
  let baseline: ReturnType<typeof baselineFiles>;
  let allStmts: Array<Statement & { file: string }>;
  let changed: typeof allStmts;
  let existing: Set<string>;
  try {
    if (isAbsolute(c.migration_owner.source_dir) || rel(repoRoot, migDir).startsWith('..') || (existsSync(migDir) && !realpathSync(migDir).startsWith(realpathSync(repoRoot) + sep)))
      throw new Error('migration directory must be inside the repository');
    migrations = existsSync(migDir) && statSync(migDir).isDirectory() ? walk(migDir, n => n.toLowerCase().endsWith('.sql')).sort() : [];
    if (!migrations.length)
      findings.push(sf('SQL_NO_MIGRATIONS', `No SQL migration or query files found under ${rel(repoRoot, migDir)}.`, 'Add the owned SQL files.'));
    baseline = baselineFiles(repoRoot, c.migration_owner.source_dir, opts.baselineRef);
    existing = createdTables([...baseline.files.values()].flatMap(statements));
    allStmts = [];
    changed = [];
    for (const path of migrations) {
      const file = rel(repoRoot, path);
      const sql = readFileSync(path, 'utf8');
      const current = statements(sql).map(s => ({ ...s, file }));
      allStmts.push(...current);
      const previous = baseline.files.get(file);
      if (sql === previous) continue;
      if (previous !== undefined && !sql.startsWith(previous)) {
        findings.push(sf('SQL_BASELINE_MIGRATION_REWRITTEN', 'Historical migration content was changed.', 'Keep immutable migration history and append a migration.', { file }));
      }
      changed.push(...(previous && sql.startsWith(previous) ? statements(sql.slice(previous.length)).map(s => ({ ...s, file, line: s.line + previous.split('\n').length - 1 })) : current));
    }
    for (const file of baseline.files.keys()) {
      if (!migrations.some(p => rel(repoRoot, p) === file)) findings.push(sf('SQL_BASELINE_MIGRATION_REMOVED', 'A baseline migration was removed.', 'Restore the migration and append a new one.', { file }));
    }
  } catch (e) {
    return { repoRoot, migrations, diagnostic: makeDiagnostic(cmd, 'sql-verify', [sf('SQL_BASELINE_OR_SYNTAX_INVALID', String(e), 'Select an existing baseline and use supported declarative SQL.')], repoRoot) };
  }
  const owned = c.migration_owner.owned_objects.map(tableName);
  const canonical = (name: string) => {
    const matches = owned.filter(o => o === name || (!name.includes('.') && o.split('.').at(-1) === name));
    return matches.length === 1 ? matches[0] : name;
  };
  const baselineTables = new Set([...existing].map(canonical));
  const newTables = new Set([...createdTables(changed)].map(canonical).filter(n => !baselineTables.has(n)));
  const touched = new Set<string>();
  for (const stmt of changed) {
    const target = targetTable(stmt.text);
    if (target) {
      const table = canonical(target);
      touched.add(table);
      if (!owned.includes(table)) findings.push(sf('SQL_OBJECT_NOT_OWNED', `Table ${table} is outside migration_owner.owned_objects.`, 'Declare the migration owner for this table.', { file: stmt.file, line: stmt.line }));
    } else if (!/^(?:SELECT|BEGIN|COMMIT|SET (?:LOCAL )?(?:statement_timeout|lock_timeout)|ROLLBACK)\b/i.test(stmt.text))
      findings.push(sf('SQL_UNSUPPORTED_STATEMENT', 'Cannot establish the affected object of this statement.', 'Use statically identifiable migration targets.', { file: stmt.file, line: stmt.line }));
  }

  let destructiveSeen = false;
  for (const s of changed) {
    for (const rule of DESTRUCTIVE) {
      if (!rule.test(s.text, c.engine.family)) continue;
      destructiveSeen = true;
      if (c.compatibility.phase !== 'contract')
        findings.push(
          sf('SQL_DESTRUCTIVE_DDL_WITHOUT_EXPAND_CONTRACT', `${rule.label} detected while compatibility.phase is "${c.compatibility.phase}".`, 'Split into an Expand PR (stop reads/writes in the app), backfill, verify dual-version compatibility, then a Tier 2 Contract PR with compatibility.phase: contract and predecessor_expand_ref.', { file: s.file, line: s.line }),
        );
    }
    if (c.engine.family === 'postgresql' && c.execution_limits.lock_strategy === 'online-concurrent') {
      const idx = /\bCREATE\s+(UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY)(?:\s+IF\s+NOT\s+EXISTS)?.*?\bON\s+(?:ONLY\s+)?([\w."]+)/i.exec(s.text);
      if (idx && !newTables.has(canonical(tableName(idx[2] ?? ''))))
        findings.push(sf('SQL_NON_CONCURRENT_INDEX', 'CREATE INDEX without CONCURRENTLY on an existing table under lock_strategy online-concurrent.', 'Use CREATE INDEX CONCURRENTLY in its own non-transactional migration and check pg_index.indisvalid afterwards.', { file: s.file, line: s.line }));
    }
  }
  if (destructiveSeen && c.change_kind !== 'destructive-ddl')
    findings.push(sf('SQL_CHANGE_KIND_MISMATCH', `Destructive DDL present but change_kind is "${c.change_kind}".`, 'Declare change_kind: destructive-ddl (Tier 2) or remove the destructive statements.', { file: contractRel }));

  // Domain classifications (Published Language) decide RLS / PII applicability.
  const controls = constraintsAndControls(allStmts, canonical);
  const scoped = new Set<string>();
  const classified = new Set<string>();
  for (const name of touched) {
    const table = controls.get(name);
    if (!table) continue;
    if (c.change_kind === 'security-rls' || table.tenantColumn) scoped.add(name);
    for (const [col, label] of table.labels) {
      if (!table.columns.has(col)) findings.push(sf('SQL_COLUMN_SCOPE_UNKNOWN', `Classified column ${name}.${col} has no declaration.`, 'Check the column name.'));
      if (['pii', 'secret', 'financial'].includes(label)) classified.add(name + '.' + col);
    }
  }
  if (c.domain_refs?.length) {
    const domainSrc = readText(join(repoRoot, 'domain', 'domain.yaml'));
    if (domainSrc === null) findings.push(sf('SQL_DOMAIN_REF_UNRESOLVED', 'domain_refs present but domain/domain.yaml is missing.', 'Restore the domain graph or drop domain_refs.', { file: contractRel }));
    else try {
      const graph = parseYaml(domainSrc) as DomainGraph;
      const current = computeDomainContentSha256(graph);
      const aggregates = new Map(graph.contexts.flatMap((ctx) => (ctx.aggregates ?? []).map((a) => [a.id, a] as const)));
      for (const name of touched) {
        for (const id of controls.get(name)?.aggregates ?? []) if (!c.domain_refs.some(ref => ref.aggregate_id === id))
          findings.push(sf('SQL_DOMAIN_REF_UNKNOWN', `Table ${name} names undeclared aggregate ${id}.`, 'Bind its aggregate in domain_refs.'));
      }
      for (const ref of c.domain_refs) {
        const agg = aggregates.get(ref.aggregate_id);
        if (!agg) {
          findings.push(sf('SQL_DOMAIN_REF_UNKNOWN', `Aggregate "${ref.aggregate_id}" is not in domain/domain.yaml.`, 'Fix domain_refs[].aggregate_id.', { file: contractRel }));
          continue;
        }
        if (ref.domain_sha256 !== current)
          findings.push(sf('SQL_DOMAIN_REF_STALE', `domain_sha256 for "${ref.aggregate_id}" (${ref.domain_sha256.slice(0, 12)}) differs from the current domain content (${current.slice(0, 12)}).`, 'Re-derive the contract from the current locked domain graph.', { file: contractRel }));
        // A SQL COMMENT ON TABLE may bind the physical object to an aggregate.
        // Unmapped objects inherit contract-wide classifications conservatively.
        for (const table of touched) {
          const controlsForTable = controls.get(table);
          if (!controlsForTable || (controlsForTable.aggregates.size && !controlsForTable.aggregates.has(agg.id))) continue;
          if (agg.data_classifications.includes('TenantScoped')) scoped.add(table);
          if (agg.data_classifications.some(d => ['PII', 'Secret', 'Financial'].includes(d))) {
            const columns = controls.get(table)?.columns;
            if (!columns?.size) findings.push(sf('SQL_COLUMN_SCOPE_UNKNOWN', `Missing column definitions for classified table ${table}.`, 'Include its baseline schema.'));
            for (const column of columns ?? []) {
              const label = controlsForTable.labels.get(column);
              if (!label || !['public', 'internal'].includes(label)) classified.add(table + '.' + column);
            }
          }
        }
      }
    } catch (error) {
      findings.push(sf('SQL_DOMAIN_REF_INVALID', String(error), 'Repair the domain graph before deriving SQL classifications.'));
    }
  }
  for (const name of scoped) {
    const t = controls.get(name);
    if (!(t?.filtered || (t?.rls && t.policies.size))) findings.push(sf('SQL_TENANT_CONTROL_MISSING', `Tenant-scoped table ${name} has no active tenant filter.`, 'Enable its row-level policy or a tenant-filtered view.', { file: contractRel }));
  }
  for (const target of classified) {
    const dot = target.lastIndexOf('.');
    if (!controls.get(target.slice(0, dot))?.protectedColumns.has(target.slice(dot + 1)))
      findings.push(sf('SQL_PII_CONTROL_MISSING', `Classified column ${target} has no masking, encryption or restricted column access.`, 'Protect this column explicitly.', { file: contractRel }));
  }
  const tenantScoped = scoped.size > 0;
  const piiClassified = classified.size > 0;
  const constraints = constraintTargets(changed, canonical);
  const constraintCount = constraints.length;
  const schemaChange = c.change_kind !== 'query-only' || changed.some(s => /^(CREATE|ALTER|DROP|RENAME|GRANT|REVOKE)\b/i.test(s.text));
  const required: MutationPlan['required'] = [];
  if (schemaChange) required.push({ category: 'role', min: 1 }, { category: 'execution-limits', min: 1 });
  if (schemaChange && constraintCount > 0) required.push({ category: 'constraint', min: constraintCount });
  if (tenantScoped) required.push({ category: 'rls', min: scoped.size });
  if (piiClassified) required.push({ category: 'pii', min: classified.size });

  let declared: Record<MutationCategory, number> = { role: 0, constraint: 0, rls: 0, pii: 0, 'execution-limits': 0 };
  if (required.length || c.mutation_check_ref) {
    const ref = c.mutation_check_ref;
    const path = ref ? join(repoRoot, ref) : null;
    if (!path || !existsSync(path) || !realpathSync(path).startsWith(realpathSync(repoRoot) + sep))
      findings.push(sf('SQL_MUTATION_SET_MISSING', `Planted-mutation set required (${required.map((r) => r.category).join(', ')}) but ${ref ?? 'mutation_check_ref'} is missing.`, 'Add mutation_check_ref (JSON Lines: id, category, target, expected_failing_test).', { file: contractRel }));
    else {
      const parsed = readMutationCounts(path);
      const mutRel = rel(repoRoot, path);
      declared = parsed.counts;
      for (const [category, targets] of [['rls', scoped], ['pii', classified]] as const)
        for (const target of targets) if (!parsed.entries.some(m => m.category === category && tableName(m.target) === target))
          findings.push(sf('SQL_MUTATION_TARGET_MISSING', `Missing ${category} mutation for ${target}.`, 'Bind a mutation to this exact object.', { file: mutRel }));
      for (const target of new Set(constraints)) {
        const min = constraints.filter(c => c === target).length;
        if (parsed.entries.filter(m => m.category === 'constraint' && tableName(m.target) === target).length < min)
          findings.push(sf('SQL_MUTATION_TARGET_MISSING', `Missing constraint mutation(s) for ${target} (${min} required).`, 'Bind one mutant to each changed constraint.', { file: mutRel }));
      }
      for (const e of parsed.errors) findings.push(sf('SQL_MUTATION_SET_INVALID', e, 'Fix the .mutations entry.', { file: mutRel }));
      for (const r of required)
        if (declared[r.category] < r.min)
          findings.push(sf('SQL_MUTATION_CATEGORY_MISSING', `Category "${r.category}" needs ${r.min} mutant(s), found ${declared[r.category]}.`, `Add ${r.category} mutants whose expected_failing_test turns red.`, { file: mutRel }));
      if (declared.rls > 0 && !tenantScoped)
        findings.push(sf('SQL_IMPOSSIBLE_MUTANT', 'RLS mutants declared for a change that is not tenant-scoped; they are not required.', 'Remove them or classify the aggregate TenantScoped.', { file: mutRel, blocking: false }));
      if (declared.pii > 0 && !piiClassified)
        findings.push(sf('SQL_IMPOSSIBLE_MUTANT', 'PII mutants declared but no PII/Secret/Financial aggregate is referenced.', 'Remove them or reference the classified aggregate in domain_refs.', { file: mutRel, blocking: false }));
    }
  }
  const plan: MutationPlan = { tenantScoped, piiClassified, constraintCount, required, declared, scopedTables: [...scoped], classifiedColumns: [...classified], constraintTargets: constraints };
  return { contract: c, repoRoot, migrations, plan, baseline: baseline.commit, diagnostic: makeDiagnostic(cmd, 'sql-verify', findings, repoRoot, { startedAt: started }) };
};

type SqlVerifyOptions = { baselineRef?: string; verifierCommand?: string };
type Migration = { path: string; sql: string };

// A fresh child and in-memory database for each variant keep state and timeouts
// independent. Only an explicit false assertion counts as a killed mutation.
const SQLITE_VERIFIER = `
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, constants as C } from 'node:sqlite';
const input = JSON.parse(readFileSync(0, 'utf8'));
const db = new DatabaseSync(':memory:', { allowExtension: false });
db.enableDefensive(true);
const denied = [C.SQLITE_ATTACH, C.SQLITE_DETACH, C.SQLITE_PRAGMA, C.SQLITE_CREATE_VTABLE, C.SQLITE_DROP_VTABLE];
db.setAuthorizer(action => denied.includes(action) ? C.SQLITE_DENY : C.SQLITE_OK);
for (const migration of input.migrations) db.exec(migration.sql);
db.setAuthorizer(action => [C.SQLITE_SELECT, C.SQLITE_READ, C.SQLITE_FUNCTION, C.SQLITE_RECURSIVE].includes(action) ? C.SQLITE_OK : C.SQLITE_DENY);
const tests = Object.create(null);
for (const test of input.tests) {
  const rows = db.prepare(test.sql).all();
  const cells = rows.length === 1 ? Object.values(rows[0]) : [];
  if (cells.length !== 1 || ![0, 1].includes(cells[0])) throw Error('test must return a single boolean (0 or 1)');
  tests[test.id] = cells[0] === 1;
}
db.close();
console.log(JSON.stringify({ input_sha256: input.input_sha256, instance_id: randomUUID(), applied: true, tests }));`;

const verifierIdentity = (argv: string[]) => {
  if (!argv[0]) throw new Error('empty verifier command');
  const extensions = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE').split(';')] : [''];
  const candidates = isAbsolute(argv[0]) || /[\\/]/.test(argv[0]) ? [resolve(argv[0])] :
    (process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap(dir => extensions.map(ext => join(dir, argv[0] + ext)));
  const binary = candidates.find(p => existsSync(p) && statSync(p).isFile());
  if (!binary) throw new Error('verifier executable not found');
  const command = [realpathSync(binary), ...argv.slice(1).map(a => {
    const path = resolve(a);
    return !a.startsWith('-') && existsSync(path) && statSync(path).isFile() ? realpathSync(path) : a;
  })];
  const files = command.filter(p => isAbsolute(p) && existsSync(p) && statSync(p).isFile()).map(path => {
    if (path.split(sep).some(part => part.startsWith('.env'))) throw new Error('Environment files cannot be SQL verifier inputs.');
    return { path, sha256: sha256File(path) };
  });
  return { command, files };
};

const verificationInputs = (v: SqlValidation, contractPath: string, harnessRoot: string, argv: string[] | null) => {
  const c = v.contract!;
  const artifact = (path: string) => {
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(v.repoRoot) + sep) || real.split(sep).some(part => part.startsWith('.env')) || !statSync(real).isFile())
      throw new Error('verification input must be a regular non-environment file within the repository');
    const bytes = readFileSync(real);
    return { path: rel(v.repoRoot, path), sha256: sha256(bytes), text: bytes.toString('utf8') };
  };
  const contract = artifact(resolve(contractPath));
  const inputs = [contract];
  const migrations = v.migrations.map(file => {
    const data = artifact(file);
    inputs.push(data);
    return { path: data.path, sql: data.text };
  });
  if (c.domain_refs?.length) inputs.push(artifact(join(v.repoRoot, 'domain/domain.yaml')));
  let entries: SqlMutation[] = [];
  if (c.mutation_check_ref) {
    const catalog = join(v.repoRoot, c.mutation_check_ref);
    inputs.push(artifact(catalog));
    const parsed = readMutationCounts(catalog);
    if (parsed.errors.length) throw new Error('invalid mutation catalog');
    entries = parsed.entries;
  }
  const tests = [...new Set(entries.map(e => e.expected_failing_test))].map(id => {
    if (!id.endsWith('.sql') && argv) return { id, sql: null };
    const data = artifact(resolve(v.repoRoot, id));
    if (statements(data.text).length !== 1 || !/^\s*(?:SELECT|WITH)\b/i.test(scrubSql(data.text))) throw new Error('SQLite assertions must be individual SELECT statements');
    inputs.push(data);
    return { id, sql: data.text };
  });
  const verifier = argv ? verifierIdentity(argv) : null;
  const artifacts = inputs.map(({ path, sha256 }) => ({ path, sha256 }));
  const binding = { artifacts, baseline_commit: v.baseline, revision: gitHead(v.repoRoot), engine: c.engine,
    sandbox: c.sandbox, verifier, node_version: process.version, sql_implementation: sha256(readFileSync(new URL(import.meta.url))),
    schema: sha256File(join(harnessRoot, 'schemas/sql-contract.schema.json')), plan: v.plan };
  return { artifacts, entries, tests, migrations, verifier, binding, digest: jcsSha256(binding) };
};

const mutate = (migrations: Migration[], mutation: SqlMutation | null, external: boolean): Migration[] => {
  if (!mutation) return migrations;
  if (mutation.find === undefined && mutation.replace === undefined && external) return migrations;
  if (typeof mutation.find !== 'string' || !mutation.find || typeof mutation.replace !== 'string' || mutation.find === mutation.replace)
    throw new Error('mutation requires distinct find/replace strings for local replay');
  let matches = 0;
  const result = migrations.map(m => {
    if (mutation.file && mutation.file !== m.path) return m;
    const parts = m.sql.split(mutation.find!);
    matches += parts.length - 1;
    return { ...m, sql: parts.join(mutation.replace!) };
  });
  if (matches !== 1) throw new Error('mutation must modify exactly one migration location');
  return result;
};

interface SqlTrial {
  mutation_id: string | null;
  expected_failing_test: string | null;
  input_sha256: string;
  instance_id: string;
  exit_code: number;
  tests: Record<string, boolean>;
  mutation_sha256: string | null;
}
const evidenceDir = (root: string) => join(root, '.forge', 'evidence', 'sql');

/**
 * Run every variant in a fresh SQLite database or invoke an operator-supplied
 * verifier. A command receives JSON on stdin and returns the request digest,
 * fresh instance_id, applied:true and boolean tests by id. Native adapters also
 * report the observed engine, pinned container_image and isolated:true. For
 * adapter-defined mutations they return the applied mutation_sha256.
 */
export const verifySqlMigrations = async (contractPath: string, migrationsDir: string | undefined, harnessRoot: string, opts: SqlVerifyOptions = {}): Promise<Diagnostic> => {
  const v = validateSqlContract(contractPath, migrationsDir, harnessRoot, opts);
  const command = 'forge sql verify';
  if (v.diagnostic.status !== 'PASS') return { ...v.diagnostic, command };
  const c = v.contract!;
  const findings: Finding[] = [];
  const trials: SqlTrial[] = [];
  const home = mkdtempSync(join(tmpdir(), 'forge-sql-'));
  try {
    const inputs = verificationInputs(v, contractPath, harnessRoot, opts.verifierCommand !== undefined ? tokenize(opts.verifierCommand) : null);
    const argv = inputs.verifier?.command ?? [process.execPath, '--input-type=module', '-e', SQLITE_VERIFIER];
    const instances = new Set<string>();
    const effects = new Set<string>();
    for (const mutation of [null, ...inputs.entries]) {
      try {
        const migrations = mutate(inputs.migrations, mutation, !!inputs.verifier);
        const payload = { schema: 'forge-sql-verifier/v1', binding_sha256: inputs.digest, engine: c.engine, sandbox: c.sandbox,
          migrations, mutation, tests: inputs.tests, execution_limits: c.execution_limits };
        const input_sha256 = jcsSha256(payload);
        const result = await runSandboxedCommand(argv, { cwd: home, env: safeEnv(home), allowedReadFiles: inputs.verifier?.files.map(f => f.path),
          input: JSON.stringify({ ...payload, input_sha256 }), timeoutMs: Math.min(c.execution_limits.statement_timeout_ms, 300000) });
        if (result.exitCode !== 0 || result.truncated || result.timedOut) throw new Error(`verifier exit ${result.exitCode}, truncated=${result.truncated}, timeout=${result.timedOut}: ${result.stderr.slice(-300)}`);
        const r = JSON.parse(result.stdout);
        if (r?.input_sha256 !== input_sha256 || r.applied !== true || typeof r.instance_id !== 'string' || !r.instance_id.trim() ||
            instances.has(r.instance_id) || !r.tests || Array.isArray(r.tests) || typeof r.tests !== 'object' || Object.keys(r.tests).length !== inputs.tests.length ||
            !inputs.tests.every(t => Object.hasOwn(r.tests, t.id) && typeof r.tests[t.id] === 'boolean')) throw new Error('invalid or reused verifier result');
        if (inputs.verifier && (r.engine?.family !== c.engine.family || r.engine?.version !== c.engine.version || r.container_image !== c.sandbox.container_image || r.isolated !== true))
          throw new Error('adapter failed to establish the isolated target engine, version and pinned image');
        const effect = !mutation ? null : migrations === inputs.migrations ? r.mutation_sha256 : jcsSha256(migrations);
        if (mutation && (!/^[0-9a-f]{64}$/.test(effect) || effects.has(effect))) throw new Error('missing or duplicate mutation effect');
        if (effect) effects.add(effect);
        instances.add(r.instance_id);
        trials.push({ mutation_id: mutation?.id ?? null, expected_failing_test: mutation?.expected_failing_test ?? null, input_sha256, instance_id: r.instance_id, exit_code: result.exitCode, tests: r.tests, mutation_sha256: effect });
        if (!mutation && Object.values(r.tests).some(p => p !== true)) throw new Error('unmodified baseline failed its assertions');
        if (mutation && r.tests[mutation.expected_failing_test] !== false) findings.push(sf('GATE_INSENSITIVE', `Mutant ${mutation.id} survived ${mutation.expected_failing_test}.`, 'Strengthen the bound test.'));
      } catch (error) {
        findings.push(sf(mutation ? 'SQL_INVALID_MUTANT' : 'SQL_BASELINE_FAILED', String(error), 'Repair the migration, assertion or verifier.'));
        if (!mutation) break;
      }
    }
    const fresh = validateSqlContract(contractPath, migrationsDir, harnessRoot, opts);
    if (fresh.diagnostic.status !== 'PASS' || verificationInputs(fresh, contractPath, harnessRoot, inputs.verifier?.command ?? null).digest !== inputs.digest)
      throw new Error('verification inputs changed while trials were running');
    const passed = findings.length === 0;
    const scope = inputs.verifier ? 'command-target-sandbox' : 'sqlite-compatibility';
    const receipt = { ...scrubReceipt({ schema: 'forge-sql-verify/v1', generated_at: nowIso(), scope,
      status: passed ? 'PASS' : 'FAIL', gate_calibration_verified: passed && inputs.entries.length > 0,
      binding_sha256: inputs.digest, binding: inputs.binding, trials, findings }), secrets_scrubbed: true };
    const body = JSON.stringify(receipt, null, 2) + '\n';
    const digest = sha256(body);
    const dir = evidenceDir(v.repoRoot);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'verify-' + digest + '.json');
    writeAtomic(path, body);
    writeAtomic(join(dir, 'verify-latest.json'), JSON.stringify({ receipt_sha256: digest }) + '\n');
    if (passed && !inputs.verifier)
      findings.push(sf('SQL_TARGET_ENGINE_UNVERIFIED', 'SQLite compatibility trials passed. The declared target engine requires an isolated command verifier.', 'Supply --verifier for the pinned target engine.'));
    return makeDiagnostic(command, 'sql-verify', findings, v.repoRoot, { status: passed && !inputs.verifier ? 'BLOCKED' : undefined, extra: { evidence_path: rel(v.repoRoot, path), evidence_sha256: digest } });
  } catch (error) {
    return makeDiagnostic(command, 'sql-verify', [sf('SQL_VERIFICATION_BLOCKED', String(error), 'Restore the verification inputs and run again.')], v.repoRoot, { status: 'BLOCKED' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

export interface SqlHandoff {
  diagnostic: Diagnostic;
  jsonPath?: string;
  markdownPath?: string;
  bundleSha256?: string;
}

/** Production application is an irreversible boundary: Forge stops here and hands off a structured bundle. */
export const generateSqlHandoff = (contractPath: string, migrationsDir: string | undefined, harnessRoot: string, opts: { baselineRef?: string } = {}): SqlHandoff => {
  const v = validateSqlContract(contractPath, migrationsDir, harnessRoot, opts);
  if (v.diagnostic.status !== 'PASS' || !v.contract || !v.plan) return { diagnostic: { ...v.diagnostic, command: 'forge sql handoff' } };
  const c = v.contract;
  const dir = evidenceDir(v.repoRoot);
  let localVerified = 'NOT VERIFIED (current receipt missing or stale)';
  let receiptDigest: string | null = null;
  let targetVerified = false;
  let artifacts = [resolve(contractPath), ...v.migrations].map(p => ({ path: rel(v.repoRoot, p), sha256: sha256File(p) }));
  try {
    const pointer = JSON.parse(readFileSync(join(dir, 'verify-latest.json'), 'utf8'));
    if (!/^[a-f0-9]{64}$/.test(pointer.receipt_sha256)) throw new Error('invalid digest');
    const body = readFileSync(join(dir, 'verify-' + pointer.receipt_sha256 + '.json'));
    if (sha256(body) !== pointer.receipt_sha256) throw new Error('altered receipt');
    const r = JSON.parse(body.toString());
    const native = r.scope === 'command-target-sandbox';
    if (r.schema !== 'forge-sql-verify/v1' || r.status !== 'PASS' || (!native && r.scope !== 'sqlite-compatibility') ||
        native !== !!r.binding?.verifier) throw new Error('incomplete receipt');
    const x = verificationInputs(v, contractPath, harnessRoot, r.binding.verifier?.command ?? null);
    const variants = [null, ...x.entries];
    if (r.binding_sha256 !== x.digest || jcsSha256(r.binding) !== x.digest || !Array.isArray(r.trials) ||
        r.trials.length !== variants.length || r.gate_calibration_verified !== (x.entries.length > 0) ||
        new Set(r.trials.map((t: SqlTrial) => t.instance_id)).size !== variants.length ||
        !variants.every((m, i) => {
          const t: SqlTrial = r.trials[i];
          const migrations = mutate(x.migrations, m, native);
          const input = { schema: 'forge-sql-verifier/v1', binding_sha256: x.digest, engine: c.engine, sandbox: c.sandbox, migrations, mutation: m, tests: x.tests, execution_limits: c.execution_limits };
          return t.input_sha256 === jcsSha256(input) && t.exit_code === 0 && t.mutation_id === (m?.id ?? null) &&
            t.expected_failing_test === (m?.expected_failing_test ?? null) && typeof t.instance_id === 'string' && t.instance_id.length > 0 &&
            x.tests.every(test => Object.hasOwn(t.tests, test.id) && typeof t.tests[test.id] === 'boolean') &&
            (m ? t.tests[m.expected_failing_test] === false && /^[a-f0-9]{64}$/.test(t.mutation_sha256 ?? '') : Object.values(t.tests).every(p => p === true));
        })) throw new Error('stale or incomplete verification');
    artifacts = x.artifacts;
    targetVerified = native;
    receiptDigest = pointer.receipt_sha256;
    localVerified = native ? 'VERIFIED by target-engine sandbox command' : 'SQLite compatibility passed; declared target engine NOT VERIFIED';
  } catch { /* A handoff must explicitly report missing or stale evidence. */ }
  const realEnv = 'NOT VERIFIED — acceptance, production performance and production recovery are pending in the target environment';
  const bundle = {
    schema: 'forge-sql-handoff/v1',
    generated_at: nowIso(),
    git_revision: gitHead(v.repoRoot),
    engine: c.engine,
    target_product: c.target_product,
    migration_owner: { tool: c.migration_owner.tool, tool_version: c.migration_owner.tool_version, source_dir: c.migration_owner.source_dir },
    change_kind: c.change_kind,
    compatibility: c.compatibility,
    artifacts,
    mutation_calibration: { required: v.plan.required, declared: v.plan.declared, tenant_scoped: v.plan.tenantScoped, pii_classified: v.plan.piiClassified },
    stop_conditions: c.execution_limits,
    recovery: { strategy: c.recovery.strategy, resume_key: c.recovery.resume_key ?? null, potential_data_loss: c.recovery.potential_data_loss ?? 'not declared', post_failure_checks: c.recovery.ddl_atomicity.post_failure_checks },
    pre_apply_commands: ['forge drift --layer sql', 'forge sql observe'],
    approvals_required: ['protected CI environment approval', 'DB operator sign-off'],
    verify_receipt_sha256: receiptDigest,
    verification_scope: { local_isolated_container: localVerified, real_environment: realEnv },
  };
  const body = `${JSON.stringify(scrubReceipt(bundle), null, 2)}\n`;
  const digest = sha256(body);
  mkdirSync(dir, { recursive: true });
  const jsonPath = join(dir, `handoff-${digest.slice(0, 12)}.json`);
  const markdownPath = join(dir, `handoff-${digest.slice(0, 12)}.md`);
  writeAtomic(jsonPath, body);
  writeAtomic(
    markdownPath,
    [
      `# SQL hand-off — ${c.engine.family} ${c.engine.version} → ${c.target_product}`,
      '',
      `Revision: \`${bundle.git_revision ?? 'uncommitted'}\` · bundle sha256: \`${digest}\``,
      '',
      '| Scope | Status |',
      '|---|---|',
      `| Local isolated container | ${localVerified} |`,
      `| Real environment | ${realEnv} |`,
      '',
      '## Artifacts',
      ...artifacts.map((a) => `- \`${a.path}\` \`${a.sha256}\``),
      '',
      '## Stop conditions',
      `- statement_timeout_ms: ${c.execution_limits.statement_timeout_ms}, lock_timeout_ms: ${c.execution_limits.lock_timeout_ms}`,
      `- recovery: ${c.recovery.strategy}; potential data loss: ${bundle.recovery.potential_data_loss}`,
      '',
      'Forge never applies migrations to shared or production databases. An operator applies this bundle through the protected pipeline.',
      '',
    ].join('\n'),
  );
  const findings = targetVerified ? [] : [sf('SQL_TARGET_ENGINE_UNVERIFIED', localVerified, 'Run the command verifier against the pinned isolated target engine before handoff.')];
  return { diagnostic: makeDiagnostic('forge sql handoff', 'sql-verify', findings, v.repoRoot, { status: targetVerified ? 'PASS' : 'BLOCKED', extra: { evidence_path: rel(v.repoRoot, jsonPath), evidence_sha256: digest } }), jsonPath, markdownPath, bundleSha256: digest };
};

export interface SqlObserveOptions {
  baselineRef?: string;
  observerCommand?: string;
  observationFile?: string;
  db?: string;
}

// Run integrity_check in a killable child. The read transaction binds integrity,
// catalog, lock marker and migration history to the same SQLite snapshot.
const SQLITE_OBSERVER = `
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1], { readOnly: true, allowExtension: false });
try {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw Error('Database integrity check failed');
  const schema_objects = db.prepare('SELECT name, type, sql FROM sqlite_master ORDER BY name').all();
  if (!schema_objects.some(o => o.type === 'table' && o.name === '_forge_migrations')) throw Error('Missing migration history');
  const applied_migrations = db.prepare('SELECT path FROM _forge_migrations ORDER BY rowid').all().map(row => row.path);
  const lock = schema_objects.find(o => o.name === 'partial_ddl_lock');
  if (lock && lock.type !== 'table') throw Error('Unexpected partial DDL marker');
  const partial_ddl_detected = !!lock && !!db.prepare('SELECT 1 FROM partial_ddl_lock LIMIT 1').get();
  const engine = {family: 'sqlite', version: db.prepare('SELECT sqlite_version() AS version').get().version};
  console.log(JSON.stringify({engine, integrity_check: 'ok', schema_objects, applied_migrations, partial_ddl_detected}));
} finally { db.close(); }`;

function observationInput(path: string, root: string) {
  const file = realpathSync(resolve(root, path));
  if (file.split(sep).some(p => p.startsWith('.env')) || !statSync(file).isFile())
    throw new Error('Expected a regular database or telemetry file');
  return file;
}

interface SqlTelemetry {
  engine?: { family?: string; version?: string };
  input_sha256?: string;
  schema_objects: unknown[];
  applied_migrations: string[];
  partial_ddl_detected: boolean;
  active_queries?: unknown[];
  open_transactions?: unknown[];
  blocking_locks?: unknown[];
  invalid_indexes?: unknown[];
  integrity_check?: string;
}

function decodeTelemetry(json: string, sqlite: boolean): SqlTelemetry {
  const r = JSON.parse(json);
  if (!Array.isArray(r?.schema_objects) || !Array.isArray(r.applied_migrations) ||
      !r.applied_migrations.every((p: unknown) => typeof p === 'string' && p.length > 0) ||
      typeof r.partial_ddl_detected !== 'boolean' || (sqlite ? r.integrity_check !== 'ok' :
        !['active_queries', 'open_transactions', 'blocking_locks', 'invalid_indexes'].every(k => Array.isArray(r[k]))))
    throw new Error('Missing or invalid engine telemetry');
  return r;
}

/** Observe a target after an unknown outcome. Local receipts never establish the database state. */
export const observeSqlState = async (contractPath: string, migrationsDir: string | undefined, harnessRoot: string,
  opts: SqlObserveOptions = {}): Promise<{ diagnostic: Diagnostic; observation?: Record<string, unknown> }> => {
  const command = 'forge sql observe';
  const v = validateSqlContract(contractPath, migrationsDir, harnessRoot, opts);
  if (v.diagnostic.status !== 'PASS') return { diagnostic: { ...v.diagnostic, command } };
  const c = v.contract!;
  const migrations = v.migrations.map(file => ({ path: rel(v.repoRoot, file), sha256: sha256File(file) }));
  const dir = evidenceDir(v.repoRoot);
  let local_evidence: { status: string; receipt_sha256?: string; current: boolean } = { status: 'MISSING', current: false };
  try {
    const digest = JSON.parse(readFileSync(join(dir, 'verify-latest.json'), 'utf8')).receipt_sha256;
    const body = readFileSync(join(dir, 'verify-' + digest + '.json'), 'utf8');
    const receipt = JSON.parse(body);
    const artifacts: Array<{ path: string; sha256: string }> = receipt.binding?.artifacts ?? [];
    const current = sha256(body) === digest && receipt.binding?.revision === gitHead(v.repoRoot) &&
      migrations.every(m => artifacts.some(a => a.path === m.path && a.sha256 === m.sha256));
    local_evidence = { status: sha256(body) === digest ? receipt.status : 'TAMPERED', receipt_sha256: digest, current };
  } catch { /* No local verification receipt. */ }
  const findings: Finding[] = [];
  let db_state = 'UNKNOWN';
  let applied: string[] | undefined;
  let observer: ReturnType<typeof verifierIdentity> | undefined;
  let catalog: Record<string, unknown> | undefined;
  if ([opts.db, opts.observationFile, opts.observerCommand].filter(Boolean).length !== 1) {
    findings.push(sf('SQL_OBSERVER_REQUIRED', 'One source of database telemetry is required.',
      'Supply --db, --observer-cmd, or --observation-file for the database before any retry.'));
  } else {
    const home = mkdtempSync(join(tmpdir(), 'forge-sql-observe-'));
    try {
      const payload = { schema: 'forge-sql-observe/v1', engine: c.engine, migrations };
      const input_sha256 = jcsSha256(payload);
      const timeoutMs = Math.min(c.execution_limits.statement_timeout_ms, 60000);
      let json: string;
      if (opts.observationFile) {
        const file = observationInput(opts.observationFile, v.repoRoot);
        if (statSync(file).size > 1_000_000) throw new Error('Telemetry exceeds the maximum report size');
        json = readFileSync(file, 'utf8');
      } else {
        const options = { cwd: home, env: safeEnv(home), timeoutMs };
        let result;
        if (opts.db) {
          const db = observationInput(opts.db, v.repoRoot);
          result = await runCommand([process.execPath, '--input-type=module', '-e', SQLITE_OBSERVER, '--', db], options);
        } else {
          observer = verifierIdentity(tokenize(opts.observerCommand!));
          result = await runSandboxedCommand(observer.command, { ...options, allowLocalhost: true,
            allowedReadFiles: observer.files.map(f => f.path), input: JSON.stringify({ ...payload, input_sha256 }) });
        }
        if (result.exitCode !== 0 || result.timedOut || result.truncated) throw new Error('Database observer failed or timed out');
        json = result.stdout;
      }
      const report = decodeTelemetry(json, !!opts.db);
      if ((opts.observerCommand || report.input_sha256 !== undefined) && report.input_sha256 !== input_sha256)
        throw new Error('Telemetry does not match the requested migration set');
      catalog = { source: opts.db ? 'sqlite' : opts.observationFile ? 'observation-file' : 'observer-command',
        engine: report.engine, schema_objects: report.schema_objects.length, schema_sha256: jcsSha256(report.schema_objects),
        partial_ddl_detected: report.partial_ddl_detected, ...(opts.db ? { integrity_check: report.integrity_check } :
          { active_queries: report.active_queries!.length, open_transactions: report.open_transactions!.length,
            blocking_locks: report.blocking_locks!.length, invalid_indexes: report.invalid_indexes!.length }) };
      if (report.partial_ddl_detected || report.invalid_indexes?.length || report.blocking_locks?.length ||
          report.open_transactions?.length || report.active_queries?.length) {
        findings.push(sf('SQL_STATE_UNKNOWN', 'The database reports activity, locks, invalid indexes or partially applied DDL.',
          'Resolve the observed condition and observe again before any retry.'));
      } else if (!opts.db && (opts.observerCommand || report.engine) &&
                 (report.engine?.family !== c.engine.family || report.engine?.version !== c.engine.version)) {
        db_state = 'ENGINE_MISMATCH';
        findings.push(sf('SQL_ENGINE_MISMATCH', 'The observed engine differs from the contract.', 'Point the observer at the declared target engine.'));
      } else {
        applied = report.applied_migrations;
        const declared = migrations.map(m => m.path);
        const prefix = applied.every((path, i) => declared[i] === path);
        db_state = !prefix ? 'DRIFTED' : applied.length === declared.length ? 'IN_SYNC' : 'PENDING';
        if (!prefix) findings.push(sf('SQL_STATE_DRIFT', 'Applied migrations are not a prefix of the declared order.', 'Reconcile the database with the migration history; never auto-repair.'));
      }
    } catch (error) {
      findings.push(sf('SQL_STATE_UNKNOWN', 'The database could not be observed: ' + String(error), 'Repair the observer and observe again before any retry.'));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  const status = db_state === 'IN_SYNC' || db_state === 'PENDING' ? 'PASS' : db_state === 'UNKNOWN' ? 'UNKNOWN' : 'FAIL';
  const observation = { ...scrubReceipt({ schema: 'forge-sql-observation/v1', observed_at: nowIso(), db_state, migrations,
    ...(applied && { applied, pending: migrations.slice(applied.length).map(m => m.path) }), local_evidence,
    ...(catalog && { catalog }), ...(observer && { observer: observer.files }) }), secrets_scrubbed: true };
  const body = JSON.stringify(observation, null, 2) + '\n';
  mkdirSync(dir, { recursive: true });
  const digest = sha256(body);
  const path = join(dir, 'observe-' + digest + '.json');
  writeAtomic(path, body);
  return { observation, diagnostic: makeDiagnostic(command, 'sql-verify', findings, v.repoRoot, { status,
    extra: { evidence_path: rel(v.repoRoot, path), evidence_sha256: digest } }) };
};
