import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { ForgeError, type WorkflowRun } from '../contracts.ts';
import { readState, withChangeLock, writeStateAtomic } from '../ledger/epoch-store.ts';
import { appendDecisionRow, assertDecisionCellsSafe, readDecisionRows } from '../ledger/worktree-digest.ts';
import { isDeepStrictEqual } from 'node:util';
import type { DomainGraph, StateMachine } from '../packs/ddd.ts';
import { gitHead, nowIso, readText, safeRepoOutputPath, scrubSecrets, sha256File, writeAtomic } from '../packs/support.ts';
import { parseYaml, toYaml } from '../packs/yaml.ts';
import { validateAgainstSchemaFile } from '../pure/schema-validator.ts';

export type AdrStatus = 'provisional' | 'accepted' | 'overridden' | 'blocked';
export interface AdrOption {
  id: string;
  label: string;
  summary: string;
}
export interface MiniAdr {
  adr_id: string;
  question: string;
  context?: string;
  options: AdrOption[];
  provisional_choice: string | null;
  crosses_irreversible_door: boolean;
  blast_radius: string[];
  status: AdrStatus;
  human_choice?: string;
  decided_by?: string;
  decided_at?: string;
  created_at: string;
}
export interface AdrLedger {
  schema: 'forge-mini-adr/v1';
  change_id: string;
  items: MiniAdr[];
}
export interface AdrRecordInput {
  question: string;
  options: AdrOption[];
  provisional?: string;
  context?: string;
  blastRadius?: string[];
  irreversible?: boolean;
}

const CHANGE_ID = /^CHG-\d{3,}$/;
const ledgerRel = (id: string) => `changes/${id}/assumptions.yaml`;

const checkedChange = (id: string): string => {
  if (!CHANGE_ID.test(id)) throw new ForgeError('INVALID_CHANGE_ID', 2, 'expected CHG-NNN');
  return id;
};

const checkOptionId = (id: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || scrubSecrets(id) !== id)
    throw new ForgeError('INVALID_ADR_OPTION', 2, 'Option IDs must be short, secret-free identifiers');
  return id;
};

export const parseAdrOption = (raw: string): AdrOption => {
  const [id = '', label = '', ...rest] = raw.split(':');
  const summary = rest.join(':').trim() || label.trim();
  if (!id.trim() || !label.trim()) throw new ForgeError('INVALID_ADR_OPTION', 2, '--option expects ID:LABEL[:SUMMARY]');
  return { id: checkOptionId(id.trim()), label: label.trim(), summary };
};

const validLedger = (value: unknown, harness: string, id: string): AdrLedger => {
  const checked = validateAgainstSchemaFile('mini-adr.schema.json', value, harness);
  if (!checked.valid) throw new ForgeError('INVALID_ADR_LEDGER', 2, `${ledgerRel(id)}: ${checked.errors.join('; ')}`);
  const ledger = value as AdrLedger;
  if (ledger.change_id !== id) throw new ForgeError('INVALID_ADR_LEDGER', 2, `${ledgerRel(id)} belongs to ${ledger.change_id}`);
  for (const item of ledger.items) {
    const ids = new Set(item.options.map((o) => o.id));
    const choices = [item.provisional_choice, item.human_choice].filter((c): c is string => typeof c === 'string');
    if (ids.size !== item.options.length || choices.some((c) => !ids.has(c)))
      throw new ForgeError('INVALID_ADR_LEDGER', 2, `${ledgerRel(id)}: ${item.adr_id} has duplicate options or a choice outside its options`);
  }
  return ledger;
};

export const readAdrLedger = (root: string, harness: string, id: string): AdrLedger => {
  const text = readText(join(root, ledgerRel(checkedChange(id))));
  if (text === null) return { schema: 'forge-mini-adr/v1', change_id: id, items: [] };
  const ledger = validLedger(parseYaml(text), harness, id);
  return { ...ledger, items: ledger.items.map(scrubAdr) };
};

/** Validates the whole ledger before anything is written, so a rejected change leaves every file untouched. */
const saveLedger = (root: string, harness: string, ledger: AdrLedger): void => {
  const text = toYaml(ledger);
  validLedger(parseYaml(text), harness, ledger.change_id);
  writeAtomic(join(root, ledgerRel(ledger.change_id)), text);
};

/** Secret-free copy of an ADR for persistence and for every rendered surface. */
export const scrubAdr = (item: MiniAdr): MiniAdr => ({
  ...item,
  question: scrubSecrets(item.question),
  ...(item.context !== undefined && { context: scrubSecrets(item.context) }),
  options: item.options.map((o) => ({ ...o, id: scrubSecrets(o.id), label: scrubSecrets(o.label), summary: scrubSecrets(o.summary) })),
  ...(typeof item.provisional_choice === 'string' && { provisional_choice: scrubSecrets(item.provisional_choice) }),
  ...(item.human_choice !== undefined && { human_choice: scrubSecrets(item.human_choice) }),
  blast_radius: item.blast_radius.map(scrubSecrets),
  ...(item.decided_by !== undefined && { decided_by: scrubSecrets(item.decided_by) }),
});

/**
 * Converges derived state on the ledger: `open_questions_count` is assigned from the blocked items (never moved by a
 * delta) and the decision row is appended only when it is not already the latest row for this ADR, so a retry after a
 * crash between the ledger write and these writes lands on exactly the same state.
 */
const settle = (root: string, harness: string, run: WorkflowRun, prior: AdrLedger, ledger: AdrLedger, item: MiniAdr, decision: string): void => {
  const evidence = `${ledgerRel(run.change_id)}#${item.adr_id}`;
  const row = { run_id: run.run_id, phase: run.state, decision: `${item.adr_id} ${decision}`, why: item.question, evidence, result: item.status };
  assertDecisionCellsSafe([row.run_id, row.phase, row.decision, row.why, row.evidence, row.result]);
  if (ledger !== prior) saveLedger(root, harness, ledger);
  const blocked = ledger.items.filter((i) => i.status === 'blocked').length;
  if (run.open_questions_count !== blocked) writeStateAtomic(root, run.change_id, (state) => ({ ...state, open_questions_count: blocked }));
  const last = readDecisionRows(root, run.change_id).filter((r) => r.evidence === evidence).at(-1);
  if (last?.result !== row.result || (row.result !== 'accepted' && last.decision !== row.decision))
    appendDecisionRow(root, run.change_id, row);
};

export const recordAdr = (root: string, harness: string, id: string, input: AdrRecordInput) => withChangeLock(root, checkedChange(id), () => {
  const ids = new Set(input.options.map((o) => checkOptionId(o.id)));
  if (input.provisional !== undefined) checkOptionId(input.provisional);
  if (!input.question.trim()) throw new ForgeError('INVALID_ADR_QUESTION', 2, '--question must not be empty');
  if (input.options.length < 2 || ids.size !== input.options.length) throw new ForgeError('INVALID_ADR_OPTION', 2, 'provide at least two --option values with distinct IDs');
  if (input.irreversible && input.provisional !== undefined)
    throw new ForgeError('IRREVERSIBLE_DECISION_REQUIRES_HUMAN', 2, 'An irreversible one-way door cannot continue on a provisional choice; record it without --provisional and wait for `forge adr resolve`.');
  if (!input.irreversible && (input.provisional === undefined || !ids.has(input.provisional)))
    throw new ForgeError('INVALID_ADR_CHOICE', 2, '--provisional must name one of the --option IDs');
  const run = readState(root, id);
  const ledger = readAdrLedger(root, harness, id);
  const fields = {
    question: scrubSecrets(input.question.trim()),
    ...(input.context?.trim() ? { context: scrubSecrets(input.context.trim()) } : {}),
    options: input.options.map(o => ({ id: o.id, label: scrubSecrets(o.label), summary: scrubSecrets(o.summary) })),
    provisional_choice: input.provisional ?? null,
    crosses_irreversible_door: input.irreversible === true,
    blast_radius: (input.blastRadius ?? []).map(scrubSecrets),
  };
  let item = ledger.items.find(prior => (prior.status === 'provisional' || prior.status === 'blocked') &&
    prior.question === fields.question && prior.context === fields.context && prior.provisional_choice === fields.provisional_choice &&
    prior.crosses_irreversible_door === fields.crosses_irreversible_door && isDeepStrictEqual(prior.options, fields.options) &&
    isDeepStrictEqual(prior.blast_radius, fields.blast_radius));
  let updated = ledger;
  if (!item) {
    const next = ledger.items.reduce((max, adr) => Math.max(max, Number(adr.adr_id.slice(4))), 0) + 1;
    item = { ...fields, adr_id: 'ADR-' + String(next).padStart(3, '0'), status: input.irreversible ? 'blocked' : 'provisional', created_at: nowIso() };
    updated = { ...ledger, items: [...ledger.items, item] };
  }
  settle(root, harness, run, ledger, updated, item, item.status === 'blocked' ? 'awaits a human decision' : `continues on ${item.provisional_choice}`);
  return { status: 'PASS', exitCode: 0, change_id: id, awaiting_human: item.status === 'blocked', adr: item };
});

const findAdr = (ledger: AdrLedger, adrId: string): MiniAdr => {
  const item = ledger.items.find((x) => x.adr_id === adrId);
  if (!item) throw new ForgeError('ADR_NOT_FOUND', 2, `${adrId} is not recorded in ${ledgerRel(ledger.change_id)}`);
  return item;
};

const replaceAdr = (ledger: AdrLedger, item: MiniAdr): AdrLedger => ({ ...ledger, items: ledger.items.map((x) => (x.adr_id === item.adr_id ? item : x)) });

export const resolveAdr = (root: string, harness: string, id: string, adrId: string, choice: string, actor: string) => withChangeLock(root, checkedChange(id), () => {
  checkOptionId(choice);
  const by = scrubSecrets(actor.trim());
  if (!by) throw new ForgeError('INVALID_ADR_ACTOR', 2, '--by must name the deciding human');
  const run = readState(root, id);
  const ledger = readAdrLedger(root, harness, id);
  const prior = findAdr(ledger, adrId);
  const status: AdrStatus = prior.provisional_choice === choice ? 'accepted' : 'overridden';
  const settled = (item: MiniAdr, next: AdrLedger) => {
    settle(root, harness, run, ledger, next, item, `${item.status} by ${item.decided_by}: ${choice}`);
    return { status: 'PASS', exitCode: 0, change_id: id, adr: item };
  };
  if (prior.human_choice === choice && prior.decided_by === by && prior.status === status) return settled(prior, ledger);
  if (prior.status === 'accepted') throw new ForgeError('ADR_ALREADY_ACCEPTED', 2, `${adrId} is already accepted`);
  if (!prior.options.some((o) => o.id === choice)) throw new ForgeError('INVALID_ADR_CHOICE', 2, `--choice must be one of ${prior.options.map((o) => o.id).join(', ')}`);
  const item: MiniAdr = { ...prior, human_choice: choice, decided_by: by, decided_at: nowIso(), status };
  return settled(item, replaceAdr(ledger, item));
});

export const reconcileAdr = (root: string, harness: string, id: string, adrId: string) => withChangeLock(root, checkedChange(id), () => {
  const run = readState(root, id);
  const ledger = readAdrLedger(root, harness, id);
  let updated = ledger;
  const prior = findAdr(ledger, adrId);
  let item = prior;
  if (prior.status === 'overridden' && prior.human_choice !== undefined) {
    item = { ...prior, provisional_choice: prior.human_choice, status: 'accepted' };
    updated = replaceAdr(ledger, item);
  } else if (prior.status !== 'accepted' || prior.human_choice === undefined || prior.provisional_choice !== prior.human_choice) {
    throw new ForgeError('ADR_NOT_OVERRIDDEN', 2, adrId + ' has no human override to reconcile');
  }
  settle(root, harness, run, ledger, updated, item, 'reconciled to ' + item.human_choice);
  return { status: 'PASS', exitCode: 0, change_id: id, adr: item };
});

export const listAdrs = (root: string, harness: string, id?: string) => {
  const dir = join(root, 'changes');
  const ids = id !== undefined ? [checkedChange(id)]
    : existsSync(dir) ? readdirSync(dir).filter((name) => CHANGE_ID.test(name) && existsSync(join(dir, name, 'assumptions.yaml'))).sort() : [];
  return { status: 'PASS', exitCode: 0, changes: ids.map(change => readAdrLedger(root, harness, change)) };
};

/** Messages that keep `forge verify` failing until every human override is reconciled and every one-way door is decided. */
export const adrBlockers = (root: string, harness: string, id: string): string[] =>
  readAdrLedger(root, harness, id).items.flatMap((item) =>
    item.status === 'overridden' ? [`ADR_OVERRIDE_UNRECONCILED: ${item.adr_id} (human chose ${item.human_choice}, code follows ${item.provisional_choice})`]
      : item.status === 'blocked' ? [`ADR_BLOCKED_ON_HUMAN: ${item.adr_id} ${item.question}`] : []);

// ============================================================ PR brief
const PHASES = ['SCOPING', 'SPEC_EVALUATING', 'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING', 'READY_TO_SHIP', 'DELIVERED'];
const HOTFIX_PHASES = ['HOTFIX_EXPEDITED', 'RECONCILING', 'RECONCILED'];
const PHASE_JA: Readonly<Record<string, string>> = {
  INIT: '初期化', SCOPING: '範囲定義', SPEC_EVALUATING: '仕様評価', SPEC_APPROVED: '仕様承認', IMPLEMENTING: '実装',
  SELF_CHECKING: '自己検証', EVALUATING: '独立評価', READY_TO_SHIP: '出荷待ち', DELIVERED: '納品済み',
  HOTFIX_EXPEDITED: '緊急修正', RECONCILING: '事後整合', RECONCILED: '整合済み', BLOCKED: '停止中', FAILED: '失敗', UNKNOWN: '状態不明',
};
const STATUS_JA: Readonly<Record<AdrStatus, string>> = { provisional: '仮採用で続行', accepted: '確定', overridden: '人が上書き（未整合）', blocked: '人の判断待ち' };

const cell = (v: unknown): string => scrubSecrets(String(v ?? '—')).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|') || '—';
const mermaidText = (s: string): string => scrubSecrets(s).replace(/["\n\r]/g, "'").replace(/[<>]/g, ' ');

const workflowFlow = (state: string, hotfix: boolean): string[] => {
  const lane = hotfix ? HOTFIX_PHASES : PHASES;
  const at = lane.indexOf(state);
  const node = (phase: string) => `  ${phase}["${PHASE_JA[phase] ?? phase}<br/>${phase}"]`;
  const lines = ['flowchart LR', '  classDef done fill:#e6f5ec,stroke:#197a4b,color:#1a1a1a', '  classDef current fill:#e8f1fe,stroke:#0017c1,stroke-width:3px,color:#1a1a1a',
    '  classDef alert fill:#fdeeee,stroke:#ec0000,stroke-width:3px,color:#1a1a1a', ...lane.map(node)];
  for (let i = 1; i < lane.length; i++) lines.push(`  ${lane[i - 1]} --> ${lane[i]}`);
  lane.forEach((phase, i) => { if (at >= 0 && i < at) lines.push(`  class ${phase} done`); });
  if (at >= 0) lines.push(`  class ${state} current`);
  else lines.push(node(state), `  class ${state} alert`);
  return lines;
};

const machineDiagram = (sm: StateMachine): string[] => {
  const ids = new Map(sm.states.map((s, i) => [s, `s${i}`]));
  return [
    'stateDiagram-v2',
    ...sm.states.map((s) => `  state "${mermaidText(s)}" as ${ids.get(s)}`),
    `  [*] --> ${ids.get(sm.initial)}`,
    ...sm.transitions.map((t) => `  ${ids.get(t.from)} --> ${ids.get(t.to)}: ${mermaidText(t.event)}${t.guard ? ` [${mermaidText(t.guard)}]` : ''}`),
    ...(sm.terminal_states ?? []).filter((s) => ids.has(s)).map((s) => `  ${ids.get(s)} --> [*]`),
  ];
};

const affectedMachines = (graph: DomainGraph | null, contexts: readonly string[]): { scope: string; machines: StateMachine[] } => {
  const machines = graph?.state_machines ?? [];
  const aggregates = new Set((graph?.contexts ?? []).filter((c) => contexts.includes(c.id)).flatMap((c) => (c.aggregates ?? []).map((a) => a.id)));
  const affected = machines.filter((sm) => aggregates.has(sm.aggregate_id));
  return affected.length ? { scope: '影響コンテキストの状態機械', machines: affected } : { scope: '全状態機械（影響コンテキストに紐づく状態機械なし）', machines };
};

interface ChangeDeclaration {
  title?: string;
  blast_radius?: { affected_contexts?: string[]; affected_layers?: string[]; breaking_change?: boolean };
}

const STALE_RECEIPT = '· 要再検証（古いコミット/実行の証跡）';

/** One evidence row; a receipt bound to another commit or another run of this change is marked for re-verification. */
const receiptRow = (root: string, run: WorkflowRun, head: string | null, file: string): [string, string] => {
  const text = readText(join(root, 'changes', run.change_id, file));
  if (text === null) return [file, '未実行'];
  try {
    const r = JSON.parse(text) as {
      status?: string; exitCode?: number; exit_code?: number; audit_status?: string; code?: string; head_sha?: unknown; run_id?: unknown; audited_run_ids?: unknown; decisions_tsv_sha256?: unknown;
    };
    const exit = r.exitCode ?? r.exit_code;
    const stale = (typeof r.head_sha === 'string' && head !== null && r.head_sha !== head) || (typeof r.run_id === 'string' && r.run_id !== run.run_id) ||
      (Array.isArray(r.audited_run_ids) && !r.audited_run_ids.includes(run.run_id));
    let trailStale = false;
    if (file === 'trail-audit.json' && r.audit_status !== 'UNAUDITED') {
      const trail = join(root, 'changes', run.change_id, 'decisions.tsv');
      trailStale = r.decisions_tsv_sha256 !== (existsSync(trail) ? sha256File(trail) : undefined);
    }
    return [file, [r.audit_status ?? r.status ?? '記録あり', exit === undefined ? '' : `(exit ${exit})`, r.code ? `· ${r.code}` : '', stale ? STALE_RECEIPT : '', trailStale ? '· 要再検証（decisions.tsv 更新済み）' : ''].filter(Boolean).join(' ')];
  } catch {
    return [file, '読み取り不能'];
  }
};

const briefTarget = (root: string, id: string, out: string | undefined): string => {
  const path = safeRepoOutputPath(root, out ?? `changes/${id}/brief.md`);
  if (path === null || !path.endsWith('.md')) throw new ForgeError('INVALID_BRIEF_PATH', 2, '--out must be a Markdown file inside the repository');
  return path;
};

export const writeBrief = (root: string, harness: string, id: string, out?: string) => {
  const run = readState(root, checkedChange(id));
  const path = briefTarget(root, id, out);
  const change = (parseYaml(readText(join(root, 'changes', id, 'change.yaml')) ?? '{}') ?? {}) as ChangeDeclaration;
  const domainText = readText(join(root, 'domain/domain.yaml'));
  const graph = domainText === null ? null : (parseYaml(domainText) as DomainGraph);
  const adrs = readAdrLedger(root, harness, id).items;
  const blast = change.blast_radius ?? {};
  const summary = run.exit_predicate?.summary;
  const title = change.title ?? summary;
  const { scope, machines } = affectedMachines(graph, blast.affected_contexts ?? []);
  const evidenceDir = join(root, 'changes', id, 'evidence');
  const evals = existsSync(evidenceDir) ? readdirSync(evidenceDir).filter((f) => /^eval-[a-z]+\.json$/.test(f)).sort() : [];
  const head = gitHead(root);
  const receipts = [...['verify.json', ...evals, 'interrogate.json'].map((f) => receiptRow(root, run, head, `evidence/${f}`)), receiptRow(root, run, head, 'trail-audit.json')];
  const decisions = readDecisionRows(root, id).length;
  const md = [
    `# PR レビュー解説: ${id} — ${cell(title)}`,
    '',
    '## 変更の目的・完了条件・影響範囲',
    '',
    '| 項目 | 内容 |',
    '|---|---|',
    `| 変更種別 (change_kind) | ${cell(run.change_kind)} |`,
    `| リスク階層 (risk_tier) | ${cell(run.risk_tier)} |`,
    `| 現在の状態 (state) | ${cell(`${PHASE_JA[run.state] ?? run.state} (${run.state})`)} |`,
    `| 完了条件 (exit_predicate.summary) | ${cell(summary)} |`,
    `| 検証コマンド (check_commands) | ${(run.exit_predicate?.check_commands ?? []).map((c) => '`' + cell(c) + '`').join('<br>') || '—'} |`,
    `| 影響コンテキスト | ${cell((blast.affected_contexts ?? []).join(', ') || 'なし')} |`,
    `| 影響レイヤー | ${cell((blast.affected_layers ?? []).join(', ') || 'なし')} |`,
    `| 破壊的変更 | ${blast.breaking_change ? 'あり' : 'なし'} |`,
    '',
    '## 状態遷移・進行フロー',
    '',
    '```mermaid',
    ...workflowFlow(run.state, run.change_kind === 'hotfix'),
    '```',
    ...machines.flatMap((sm) => ['', `### ドメイン状態機械: ${sm.id}（${scope}）`, '', '```mermaid', ...machineDiagram(sm), '```']),
    '',
    '## 仕様の相談（小粒 ADR / 仮採用一覧）',
    '',
    ...(adrs.length
      ? ['| ADR | 論点 | 選択肢 | 仮採用 | 人の決定 | 状態 | 一方通行の扉 |', '|---|---|---|---|---|---|---|',
        ...adrs.map((a) => `| ${a.adr_id} | ${cell(a.question)} | ${a.options.map((o) => cell(`${o.id}: ${o.label}`)).join('<br>')} | ${cell(a.provisional_choice)} | ${cell(a.human_choice && `${a.human_choice}（${a.decided_by}）`)} | ${STATUS_JA[a.status]} | ${a.crosses_irreversible_door ? 'はい' : 'いいえ'} |`)]
      : ['記録された未決論点はありません']),
    '',
    '## 検証・独立レビュー証跡サマリ',
    '',
    '| 証跡 | 結果 |',
    '|---|---|',
    ...receipts.map(([file, status]) => `| ${cell(file)} | ${cell(status)} |`),
    `| decisions.tsv | ${decisions} 件 |`,
    '',
  ].join('\n');
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, md);
  return {
    status: 'PASS', exitCode: 0, change_id: id, path: relative(realpathSync.native(root), path).split(sep).join('/'),
    open_adrs: adrs.filter((a) => a.status === 'provisional' || a.status === 'blocked').length,
    overridden_adrs: adrs.filter((a) => a.status === 'overridden').length, markdown: md,
  };
};
