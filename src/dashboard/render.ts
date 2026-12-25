import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { WorkflowRun } from '../contracts.ts';
import type { DomainGraph } from '../packs/ddd.ts';
import { parseYaml } from '../packs/yaml.ts';
import { clip, scrubSecrets } from '../packs/support.ts';
import { jcsSha256, sha256Hex } from '../pure/jcs.ts';
import { validateAgainstSchemaFile } from '../pure/schema-validator.ts';
import { readDecisionRows } from '../ledger/worktree-digest.ts';
import { ledgerKeptElsewhere } from '../ledger/epoch-store.ts';

type Surface = 'loopback' | 'static' | 'mcp-app';
export interface RenderOptions { surface?: Surface; nonce?: string; hostOrigin?: string }
const views = ['board', 'backlog', 'timeline', 'features', 'quality', 'observations', 'spec-decisions'] as const;
const names = ['ボード', '変更一覧', 'タイムライン', '機能', '品質', '判断証跡', '仕様の相談'];
type View = typeof views[number];
type AuditStatus = 'VERIFIED' | 'DEGRADED_SINGLE_VENDOR' | 'UNAUDITED' | 'GAP_DETECTED';
interface Audit {
  reviewed_by_model: string;
  verified_rows: number;
  attention_flags: string[];
  audit_status: AuditStatus;
  audited_run_ids: string[];
  decisions_tsv_sha256?: string;
  transcript_sha256?: string;
  audited_at: string;
}
interface Change {
  title: string; change_kind: WorkflowRun['change_kind']; risk_tier: string;
  blast_radius?: { affected_contexts?: string[] };
  hotfix_reconciliation_debt?: { due_at?: string; reconciled: boolean };
  hotfix_reconciliation?: { due_at?: string; reconciled: boolean };
}
interface Item {
  id: string; title: string; kind: WorkflowRun['change_kind']; state: string;
  risk_tier: string; execution_mode?: string; run_id: string | null; autonomy_grant_active: boolean;
  approval_verified: boolean; trail_audit_status: AuditStatus; next_command: string;
  context_id?: string; reconciliation_due_at: string | null;
}
interface Observation { timestamp: string; item_id: string; event: string; detail: string }
interface Decision { decision_id: string; question: string; options: string[]; status: 'open' | 'local-draft-selected' }
interface Assumptions { items: Array<{ adr_id: string; question: string; options: Array<{ id: string; label: string }>; provisional_choice: string | null; status: string }> }
const phases = ['SCOPING', 'SPEC_EVALUATING', 'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING', 'READY_TO_SHIP', 'DELIVERED'];
const alerts = new Set(['UNKNOWN', 'FAILED', 'BLOCKED']);
const auditAlert = (s: string) => s === 'DEGRADED_SINGLE_VENDOR' || s === 'GAP_DETECTED';
const attention = (i: Item) => alerts.has(i.state) || auditAlert(i.trail_audit_status);

/** Changes whose declaration here is the one on the remote's default branch. Git holds no more than that about a change of another clone. */
function mergedChanges(root: string): Set<string> {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args, '--', ':(glob)changes/*/change.yaml'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).split('\n').filter(Boolean);
  try {
    const different = new Set(git('diff', '--no-ext-diff', '--no-renames', '--relative', '--name-only', 'refs/remotes/origin/HEAD'));
    return new Set(git('ls-files').filter(file => !different.has(file)).map(file => file.split('/')[1]));
  } catch { return new Set(); } // Without a known default branch the state stays UNKNOWN.
}

function trustedPath(root: string, path: string) {
  // A project can contain symlinks into the user's home. The collector only serves local evidence.
  if (existsSync(path) && realpathSync.native(path) !== path) throw new Error(`Symlink in dashboard input: ${relative(root, path)}`);
  return path;
}

function entries(root: string, dir: string, pattern: RegExp, directories: boolean) {
  const path = trustedPath(root, join(root, dir));
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).filter(e =>
    pattern.test(e.name) && (directories ? e.isDirectory() : e.isFile())).map(e => e.name).sort();
}

function collect(root: string) {
  let latest = 0;
  function input(file: string) {
    const path = trustedPath(root, join(root, file));
    if (!existsSync(path)) return null;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error(`Invalid dashboard input: ${file}`);
    latest = Math.max(latest, stat.mtimeMs);
    return readFileSync(path, 'utf8');
  }
  function doc<T>(file: string): T | null {
    const raw = input(file);
    if (raw === null) return null;
    try {
      return (raw.trimStart().startsWith('{') || file.endsWith('.json') ? JSON.parse(raw) : parseYaml(raw)) as T;
    } catch {
      throw new Error(`Invalid dashboard document: ${file}`);
    }
  }
  const graph = doc<DomainGraph>('domain/domain.yaml');
  const contextIds = new Set(graph?.contexts.map(c => c.id));
  const items: Item[] = [];
  const observations: Observation[] = [];
  const evidence: Record<string, string> = {};
  if (graph) evidence['domain/domain.yaml'] = jcsSha256(graph);
  let overdue = 0;
  let merged: Set<string> | undefined;
  let audit: Audit | undefined;
  const adrDecisions: Decision[] = [];
  for (const id of entries(root, 'changes', /^CHG-\d{3,}$/, true)) {
    const dir = `changes/${id}`;
    // readState can repair an orphaned epoch. The read-only dashboard reads the published projection.
    const run = doc<WorkflowRun>(`${dir}/state.json`);
    const change = doc<Change>(`${dir}/change.yaml`);
    if (!run && change && ledgerKeptElsewhere(root, id)) {
      merged ??= mergedChanges(root);
      const owed = change.change_kind === 'hotfix' && !(change.hotfix_reconciliation_debt ?? change.hotfix_reconciliation)?.reconciled;
      items.push({
        id, title: scrubSecrets(change.title), state: merged.has(id) && !owed ? 'MERGED' : 'UNKNOWN', kind: change.change_kind, risk_tier: change.risk_tier,
        run_id: null, approval_verified: false, autonomy_grant_active: false,
        trail_audit_status: 'UNAUDITED', next_command: '', reconciliation_due_at: null,
      });
      continue;
    }
    if (!run || !change || run.change_id !== id) throw new Error(`Incomplete change: ${id}`);
    const state = run.state === 'INIT' ? 'UNKNOWN' : run.state;
    const context = change.blast_radius?.affected_contexts?.[0];
    const debt = change.hotfix_reconciliation_debt ?? change.hotfix_reconciliation;
    const due = debt?.due_at ?? null;
    if (due && !debt?.reconciled && Date.parse(due) < Date.now()) overdue++;
    const next = state === 'BLOCKED' ? `forge unblock --change ${id} --reverify`
      : state === 'DELIVERED' || state === 'RECONCILED' ? '' : state === 'SPEC_EVALUATING' ? `forge eval --phase spec --change ${id} --print-inputs`
      : `forge trail-audit --change ${id}`;
    items.push({
      id, title: scrubSecrets(change.title), state, kind: run.change_kind, risk_tier: run.risk_tier,
      ...(context ? { context_id: context } : {}), execution_mode: run.execution_mode,
      run_id: run.run_id, approval_verified: run.approval?.verified === true,
      autonomy_grant_active: run.execution_mode === 'overdrive' && state !== 'BLOCKED' && Boolean(run.autonomy_grant),
      trail_audit_status: 'UNAUDITED', next_command: next, reconciliation_due_at: due,
    });
    for (const event of run.events ?? run.history ?? []) observations.push({
      timestamp: event.timestamp, item_id: id, event: event.to,
      detail: clip(scrubSecrets(event.note ?? `${event.from ?? '開始'} → ${event.to}`), 512),
    });
    const trail = input(`${dir}/decisions.tsv`);
    if (trail !== null) {
      evidence[`decisions/${id}`] = sha256Hex(trail);
      for (const row of readDecisionRows(root, id)) observations.push({
        timestamp: row.ts, item_id: id, event: row.phase,
        detail: clip(scrubSecrets([row.decision, row.why, row.evidence, row.result].filter(Boolean).join(' · ')), 512),
      });
    }
    const assumptions = doc<Assumptions>(`${dir}/assumptions.yaml`);
    if (assumptions) {
      evidence[`assumptions/${id}`] = jcsSha256(assumptions);
      for (const item of assumptions.items.filter(a => a.status !== 'accepted')) adrDecisions.push({
        decision_id: `${id}:${item.adr_id}`,
        question: scrubSecrets(`[${id}] ${item.question}${item.provisional_choice ? ` (仮採用: ${item.provisional_choice})` : ''}`),
        options: item.options.map(o => scrubSecrets(`${o.id}: ${o.label}`)),
        status: item.status === 'provisional' ? 'local-draft-selected' : 'open',
      });
    }
    const receipt = doc<Audit>(`${dir}/trail-audit.json`);
    if (receipt) {
      evidence[`ketchup/${id}`] = jcsSha256(receipt);
      if (receipt.audit_status !== 'UNAUDITED' && receipt.decisions_tsv_sha256 !== evidence[`decisions/${id}`]) {
        receipt.audit_status = 'GAP_DETECTED';
        receipt.attention_flags = [...receipt.attention_flags, `${id}: decisions.tsv digest changed`];
      }
      if (receipt.audited_run_ids.includes(run.run_id)) items[items.length - 1].trail_audit_status = receipt.audit_status;
      if (!audit || Date.parse(receipt.audited_at) >= Date.parse(audit.audited_at)) {
        audit = receipt;
      }
    }
  }
  items.sort((a, b) => Number(alerts.has(b.state)) - Number(alerts.has(a.state)) ||
    Number(attention(b)) - Number(attention(a)) || a.id.localeCompare(b.id));
  const cutoff = Date.now() - 30 * 86400000;
  const recent = observations.filter(o => Date.parse(o.timestamp) >= cutoff)
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 200);
  const wfi = { draft: 0, human_pending: 0, human_blocked: 0, approved: 0, applied: 0, verified: 0, rejected: 0 };
  for (const file of entries(root, 'docs/workflow-improvements', /^WFI-\d{3,}\.yaml$/, false)) {
    const proposal = doc<{ status: string; audit_status: string }>(`docs/workflow-improvements/${file}`);
    if (!proposal) throw new Error(`Missing proposal: ${file}`);
    const key = proposal.status === 'Draft' && proposal.audit_status.startsWith('Human-')
      ? proposal.audit_status.toLowerCase().replace('-', '_') : proposal.status.toLowerCase();
    if (!Object.hasOwn(wfi, key)) throw new Error(`Invalid WFI status: ${file}`);
    wfi[key as keyof typeof wfi]++;
  }
  const features = items.filter(i => i.kind === 'feature').map(i => {
    const warnings = i.context_id && !contextIds.has(i.context_id) ? [`ドメイン定義に ${i.context_id} がありません`] : [];
    return { id: i.id, display_name: i.title, ...(i.context_id ? { context_id: i.context_id } : {}),
      phase: i.state, progress_pct: i.state === 'MERGED' ? 100 : Math.round(Math.max(0, phases.indexOf(i.state)) * 100 / (phases.length - 1)),
      next_command: i.next_command, warnings };
  });
  const data = {
    project: basename(root) || root, views: [...views], features, items,
    quality_summary: { mechanical_pass_rate: null as number | null, independent_verdict_pass_rate: null as number | null,
      drift_layers: { spec: 'not-run', domain: 'not-run', sql: 'not-run', cloud: 'not-run' },
      evidence_digests: evidence, hotfix_reconciliation_overdue: overdue },
    wfi_summary: wfi, observations: recent, ...(audit ? { trail_audit: audit } : {}),
    spec_decisions: [...(doc<Decision[]>('domain/spec-decisions.json') ?? []), ...adrDecisions],
  };
  return { data, changedAt: latest ? new Date(latest).toISOString() : null };
}
export interface DashboardSnapshot {
  schema: 'forge-dashboard/v1'; read_only_authority: true;
  design_system: { baseline: 'digital-agency-design-system'; tokens_version: '2.1.0'; wcag_level: 'AA'; jis_x_8341_3: true };
  presentation: { parent_host: string; surface: string; connection_state: string };
  revision: string | null; error: string | null;
  freshness: { checked_at: string | null; changed_at: string | null; last_success_at: string | null; attempted_at: string; stale: boolean };
  data: ReturnType<typeof collect>['data'] | null;
}
export function buildDashboardSnapshot(repoRoot: string, harnessRoot: string): DashboardSnapshot {
  const now = new Date().toISOString();
  const snapshot: DashboardSnapshot = {
    schema: 'forge-dashboard/v1', read_only_authority: true,
    design_system: { baseline: 'digital-agency-design-system', tokens_version: '2.1.0', wcag_level: 'AA', jis_x_8341_3: true },
    presentation: { parent_host: 'local', surface: 'local-loopback', connection_state: 'live' },
    revision: null, error: null, freshness: { checked_at: null, changed_at: null, last_success_at: null, attempted_at: now, stale: false },
    data: null,
  };
  try {
    const { data, changedAt } = collect(realpathSync.native(repoRoot));
    snapshot.data = data;
    snapshot.revision = jcsSha256(data);
    Object.assign(snapshot.freshness, { checked_at: now, changed_at: changedAt, last_success_at: now });
    const valid = validateAgainstSchemaFile('status-dashboard.schema.json', snapshot, harnessRoot);
    if (!valid.valid) throw new Error(`Invalid dashboard evidence: ${valid.errors.join(', ')}`);
  } catch (e) {
    snapshot.data = null;
    snapshot.revision = null;
    snapshot.error = clip(scrubSecrets((e as Error).message), 512) || 'Collection failed';
    snapshot.presentation.connection_state = 'error';
    snapshot.freshness = { checked_at: null, changed_at: null, last_success_at: null, attempted_at: now, stale: true };
    const valid = validateAgainstSchemaFile('status-dashboard.schema.json', snapshot, harnessRoot);
    if (!valid.valid) throw new Error(valid.errors.join(', '));
  }
  return snapshot;
}

export function escapeJsonForHtml(json: string): string {
  return json.replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function getCspHeader(surface: Surface, nonce = randomBytes(18).toString('base64'), hostOrigin?: string): string {
  if (!/^[a-zA-Z0-9+/_-]+=*$/u.test(nonce)) throw new Error('Invalid CSP nonce');
  const nonceSrc = `script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}';`;
  if (surface === 'loopback') return `default-src 'none'; connect-src 'self'; ${nonceSrc} img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`;
  const offline = `default-src 'none'; connect-src 'none'; ${nonceSrc} img-src data:; base-uri 'none'; form-action 'none';`;
  if (surface === 'static') return offline;
  const originPattern = /^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::[0-9]+)?$/;
  if (surface !== 'mcp-app' || !hostOrigin || !originPattern.test(hostOrigin) || new URL(hostOrigin).origin !== hostOrigin) {
    throw new Error('MCP Apps requires an exact HTTP(S) host origin');
  }
  return `${offline} frame-ancestors ${hostOrigin};`;
}

export const tokensCss = `:root{--dads-key-blue:#0017c1;--dads-ink-primary:#333333;--dads-muted:#666666;--dads-paper:#ffffff;--dads-page:#f2f2f2;--dads-border:#767676;--dads-error-bg:#fdeeee;--dads-error:#ec0000;--dads-warn-bg:#fbf5e0;--dads-warn-border:#927200;--dads-success:#197a4b;--dads-focus:#ffd43d}`;
const css = tokensCss + `
*{box-sizing:border-box}
body{margin:0;background:var(--dads-page);color:var(--dads-ink-primary);font:16px/1.7 'Noto Sans JP',-apple-system,BlinkMacSystemFont,sans-serif;overflow-wrap:anywhere}
main,header>div,nav,aside{max-width:78rem;margin:auto;padding:1.5rem clamp(1rem,4vw,4rem)}
header{background:var(--dads-paper);border-top:6px solid var(--dads-key-blue)}
h1{margin:0;font-size:clamp(1.8rem,4vw,3rem);line-height:1.3}h2{font-size:1.6rem;margin:0 0 1rem}h3{font-size:1.05rem;margin:0}
header dl,.metrics{display:flex;flex-wrap:wrap;gap:1rem 2rem}dt,small{color:var(--dads-muted)}dd{margin:0;font-variant-numeric:tabular-nums}
[role=tablist]{display:flex;gap:.35rem;flex-wrap:wrap}nav{padding-block:.7rem;background:var(--dads-paper)}a{color:var(--dads-key-blue)}
[role=tab]{padding:.5rem .75rem;min-height:44px;border-bottom:3px solid transparent;text-decoration:none}
[role=tab][aria-selected=true]{font-weight:700;border-color:var(--dads-key-blue)}
:focus-visible{outline:2px solid #ffd43d;outline-offset:2px;box-shadow:0 0 0 5px #000}
section{margin:0 0 2rem}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:.8rem}
article,.panel{background:var(--dads-paper);padding:1rem 1.2rem;border:1px solid var(--dads-border);border-radius:4px}
article p{margin:.4rem 0}.alert,.warning,.success{color:var(--dads-ink-primary);border-inline-start:5px solid;padding:.75rem 1rem}
.alert{border-color:var(--dads-error);background:var(--dads-error-bg)}.warning{border-color:var(--dads-warn-border);background:var(--dads-warn-bg)}
.success{border-color:var(--dads-success)}.badge{border:1px solid var(--dads-key-blue);border-radius:3px;padding:.1rem .4rem}
code{font: .9em 'Noto Sans Mono',ui-monospace,monospace}.table-wrap{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left}th,td{padding:.55rem;border-bottom:1px solid var(--dads-border);vertical-align:top}
time{font-variant-numeric:tabular-nums}li{margin:.4rem 0}progress{width:100%;accent-color:var(--dads-key-blue)}
@media(max-width:600px){main,header>div,aside{padding:1rem}nav{padding:.5rem}.table-wrap table,.table-wrap tbody,.table-wrap tr,.table-wrap td{display:block}.table-wrap th{position:absolute;clip-path:inset(50%)}.table-wrap td::before{content:attr(data-label) '　';font-weight:700}.table-wrap tr{margin-bottom:1rem}}
`;
const html = (v: unknown) => String(v ?? '—').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]!));
const list = (rows: string[], empty: string) => rows.length ? `<ul>${rows.map(r => `<li>${r}</li>`).join('')}</ul>` : `<p>${empty}</p>`;
function table(labels: string[], rows: unknown[][]) {
  return `<div class="table-wrap"><table><thead><tr>${labels.map(l => `<th scope="col">${html(l)}</th>`).join('')}</tr></thead><tbody>${rows.map(r =>
    `<tr>${r.map((v,i) => `<td data-label="${html(labels[i])}">${html(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function authText(i: Item) {
  if (i.execution_mode === 'overdrive') return i.autonomy_grant_active ? '自律付与済' : '自律付与なし';
  if (i.execution_mode === 'governed') return i.approval_verified ? '人間承認済み' : '人間承認待ち';
  return 'モード未記録';
}
function auditText(i: Item) {
  return i.trail_audit_status && i.trail_audit_status !== 'UNAUDITED' ? i.trail_audit_status : '監査未実施';
}
function content(data: NonNullable<DashboardSnapshot['data']>): Record<View, string> {
  const { items, features, quality_summary: quality, trail_audit: audit } = data;
  const card = (i: Item) => `<article><small>${html(i.id)} · ${html(i.risk_tier)}</small><h3>${html(i.title)}</h3><p>${html(i.state)}</p><span class="badge">${html(i.execution_mode ?? 'モード未記録')}</span> ${authText(i)}${i.execution_mode === 'overdrive' ? `<p class="${auditText(i) === '監査未実施' ? 'warning' : auditAlert(i.trail_audit_status) ? 'alert' : 'success'}">${html(auditText(i))}</p>` : ''}</article>`;
  const groups = [...new Set(items.map(i => i.state))].map(s => `<h3>${html(s)}</h3><div class="grid">${items.filter(i => i.state === s).map(card).join('')}</div>`);
  const flags = (audit?.attention_flags ?? []).map(f => `<p class="alert">${html(f)}</p>`).join('');
  return {
    board: groups.join('') || '<p>登録された変更はありません。</p>',
    backlog: table(['ID','変更','種別','リスク','モード','承認','次のコマンド'], items.map(i => [i.id,i.title,i.kind,i.risk_tier,i.execution_mode,authText(i),i.next_command])),
    timeline: list(features.map(f => `${html(f.display_name)} · ${html(f.phase)} <progress aria-label="${html(f.display_name)}" max="100" value="${html(f.progress_pct)}"></progress> ${html(f.progress_pct)}%`),'機能の進捗は未記録です。') +
      '<h3>Hotfix 精算期限</h3>' + list(items.filter(i => i.reconciliation_due_at).map(i => `${html(i.id)} · ${html(i.reconciliation_due_at)}`),'期限のある変更はありません。') +
      '<h3>ワークフロー改善</h3>' + table(['状態','件数'], Object.entries(data.wfi_summary)),
    features: list(features.map(f => `<strong>${html(f.display_name)}</strong> · ${html(f.phase)} · ${html(f.context_id ?? 'コンテキスト未指定')} ${f.warnings.map(w => html(w)).join(' ')}`),'登録された機能はありません。'),
    quality: table(['検証','結果'], [['決定論チェック合格率',quality.mechanical_pass_rate ?? 'N/A'],['独立評価合格率',quality.independent_verdict_pass_rate ?? 'N/A'],['精算期限超過',quality.hotfix_reconciliation_overdue],...Object.entries(quality.drift_layers)]) +
      '<h3>証跡 SHA-256</h3>' + list(Object.entries(quality.evidence_digests).map(([k,v]) => `${html(k)} <code>${html(v)}</code>`),'証跡はまだありません。'),
    observations: flags + (audit ? `<p>${html(audit.audit_status)} · ${html(audit.reviewed_by_model)} · ${html(audit.audited_at)}</p><p>照合済み行数 ${audit.audit_status === 'UNAUDITED' ? 'N/A' : html(audit.verified_rows)}</p>` : '<p class="warning">監査未実施 · 照合済み行数 N/A</p>') +
      table(['変更','実行 ID','監査'],items.map(i => [i.id,i.run_id,auditText(i)])) +
      list(data.observations.map(o => `<time>${html(o.timestamp)}</time> · ${html(o.item_id)} · ${html(o.event)}<br>${html(o.detail)}`),'観測記録はありません。'),
    'spec-decisions': list(data.spec_decisions.map(d => `<strong>${html(d.question)}</strong><br>${html(d.decision_id)} · ${html(d.status)}<br>${d.options.map(o => html(o)).join(' ／ ')}`),'未決事項はありません。'),
  };
}

export function renderDashboardHtml(snapshot: DashboardSnapshot, opts: RenderOptions = {}): string {
  const surface = opts.surface ?? 'static';
  const nonce = opts.nonce ?? randomBytes(18).toString('base64');
  const csp = getCspHeader(surface, nonce, opts.hostOrigin);
  const data = snapshot.data;
  const panels = data ? content(data) : null;
  const title = data?.project ?? 'Forge Harness';
  const alertItems = data?.items.filter(attention) ?? [];
  const script = `
const tabs = Array.from(document.querySelectorAll('[role=tab]'));
function activate(tab) {
  for (const el of tabs) {
    const active = el === tab;
    el.setAttribute('aria-selected', String(active)); el.tabIndex = active ? 0 : -1;
    document.getElementById(el.getAttribute('aria-controls')).hidden = !active;
  }
}
tabs.forEach((tab,i) => {
  tab.onclick = e => { e.preventDefault(); activate(tab); history.replaceState(null,'','#'+tab.dataset.view); };
  tab.onkeydown = e => {
    const j = {ArrowRight:(i+1)%tabs.length,ArrowLeft:(i+tabs.length-1)%tabs.length,Home:0,End:tabs.length-1}[e.key];
    if(j !== undefined){ e.preventDefault(); activate(tabs[j]); tabs[j].focus(); }
  };
});
if(tabs.length) activate(tabs.find(t => '#'+t.dataset.view === location.hash) || tabs[0]);
` + (surface === 'loopback' ? `
const source = new EventSource('/api/events');
const original = JSON.parse(document.getElementById('snapshot').textContent);
source.addEventListener('status', e => {
  const current = JSON.parse(e.data);
  if (current.revision !== original.revision || current.error !== original.error) location.reload();
  else document.getElementById('connection').textContent = current.error ? '更新エラー' : '接続中';
});
source.onerror = () => { document.getElementById('connection').textContent = '接続中断 · 表示は最終取得時点'; };
` : '');
  const result = `<!doctype html><html lang="ja"><head><meta charset="utf-8">${surface === 'static' ? `<meta http-equiv="Content-Security-Policy" content="${html(csp)}">` : ''}<meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(title)} | Forge Dashboard</title><style nonce="${nonce}">${css}</style></head><body>
<header><div><span>Forge Harness / Dashboard</span><h1>${html(title)}</h1><span aria-live="polite" id="connection">${snapshot.freshness.stale ? '更新エラー' : surface === 'loopback' ? '接続中' : '保存時点'}</span>
<dl>${[['確認',snapshot.freshness.checked_at],['最終変更',snapshot.freshness.changed_at],['最終成功',snapshot.freshness.last_success_at],['最終試行',snapshot.freshness.attempted_at]].map(([k,v]) => `<div><dt>${k}</dt><dd>${html(v)}</dd></div>`).join('')}</dl></div></header>
${snapshot.error || alertItems.length ? `<aside aria-label="要確認">${snapshot.error ? `<p class="alert">更新エラー · ${html(snapshot.error)}</p>` : ''}${alertItems.map(i=>`<p class="alert"><strong>${html(i.state)} · ${html(i.id)}</strong> ${html(i.title)} · ${html(i.trail_audit_status)}</p>`).join('')}</aside>` : ''}
<nav aria-label="ビュー"><div role="tablist" aria-label="ダッシュボード">${panels ? views.map((v,i) => `<a role="tab" href="#${v}" aria-controls="${v}" id="tab-${v}" data-view="${v}" aria-selected="${!i}">${names[i]}</a>`).join('') : ''}</div></nav>
<main>${panels ? views.map((v,i) => `<section id="${v}" role="tabpanel" aria-labelledby="tab-${v}"><h2>${names[i]}</h2>${panels[v]}</section>`).join('') : '<p>データを取得できませんでした。</p>'}</main>
<script type="application/json" nonce="${nonce}" id="snapshot">${escapeJsonForHtml(JSON.stringify(snapshot))}</script><script nonce="${nonce}">${script}</script></body></html>`;
  if (Buffer.byteLength(result) > 16 * 1024 * 1024) throw new Error('Dashboard HTML exceeds 16 MiB');
  return result;
}
