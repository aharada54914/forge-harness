# 01. `forge-core` カーネル＆多層独立評価ループ 技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-01`
- **所属コンテキスト**: Workflow & System Evolution Context（Supporting）＋ Verification & Multi-Loop Evaluation Context（Core）
- **集約ルート**: `WorkflowRun`（`changes/CHG-NNN/state.json`）, `ChangeRequest`（`changes/CHG-NNN/change.yaml`）, `EvaluationSession`（証跡ディレクトリ）, `DecisionTrail`（`changes/CHG-NNN/decisions.tsv` — v6.0 追記専用）
- **関連スキーマ**: [workflow-ledger.schema.json](../schemas/workflow-ledger.schema.json), [change-request.schema.json](../schemas/change-request.schema.json), [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json)
- **依存**: [00-concept.md](../00-concept.md), [05-security-and-governance.md](./05-security-and-governance.md), [08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md), [10-day2-evolution-amendment-and-bugfix.md](./10-day2-evolution-amendment-and-bugfix.md), [design/01](../design/01-system-architecture-and-modules.md), [design/02](../design/02-host-and-os-compatibility-matrix.md)
- **v6.0 不変条件**: INV-26（`Overdrive Mode` 完全自走＆不可逆境界ガード）・INV-27（Planted-Mutation 感度証明＆Run-Proven Interrogation＆Anti-Alibi）・INV-28（Attack-the-Premise 2 連敗ガード＆`decisions.tsv` 異系統監査）の実行契約を本書 §3・§5 に置く

---

## 1. 責務とランタイム規約

- **Node.js `>= 24.22.3`（Krypton Maintenance LTS）／推奨 `>= 26.13.1`（Lithium Active LTS）＋ TypeScript 7.0 GA（Go ネイティブコンパイラ `tsc`）**: Node Permission Model の境界バイパス修正（`CVE-2026-58043`, `CVE-2026-106071`, `CVE-2026-106073`, `CVE-2026-123829`）を満たすパッチ版以上を必須とし、`tsconfig.json` で `"erasableSyntaxOnly": true`, `"rewriteRelativeImportExtensions": true`, `"strict": true`, `"noEmit": true`, `"verbatimModuleSyntax": true` を強制してビルド不要で直接実行する。AST Lint は TS 7.0 で未提供の JS Programmatic API に依存しないネイティブ Rust 製 `@ast-grep/napi` を採用する。
- **3 OS ＆ Windows PowerShell 5.1 / 7 両対応実行（CVE-2024-27980 準拠 — `MUST`）**: macOS・Linux・Windows ネイティブ（`powershell.exe` 5.1 および `pwsh.exe` 7+ の双方）で `execFile(..., { shell: false })` を厳守し、OS 固有シム（Windows の `az`/`cdk`/`prisma` 等）および PowerShell エンコーディング／構文差分は [design/02](../design/02-host-and-os-compatibility-matrix.md) §2・§2.1 の OS 抽象ランチャーで吸収する。
- **ローカル OS/Arch/Node 版別 Compile Cache**: PreToolUse Hook の `p95 < 200ms` を達成するため、ローカル導入時に `${platform}-${arch}-${nodeVersion}` キーでキャッシュをウォームアップし、`module.enableCompileCache({ directory, portable: true, readOnly: true })`（Node 24 系は `readOnly` 省略）で自動有効化する。
- **JSON Schema 検証規約（`MUST`）**: 全 10 スキーマ（Draft 2020-12）のバリデータは必ず **`validateFormats: true`（`date-time` / `date` 形式アサーション有効）** で実行する。

---

## 2. 単一 CLI コマンド体系（`forge` — 全コマンド正本一覧）

ホスト固有 IPC プロトコルに従う `forge hook`、およびダッシュボード専用モデル（[status-dashboard.schema.json](../schemas/status-dashboard.schema.json)）を返す `forge status --format json` を除くすべてのサブコマンドは、`--json` フラグで [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json) 準拠 JSON を出力する（`MUST`）。

| コマンド | 役割 | 終了コード |
|---|---|---|
| `forge init` | `.forge/`（マシン・Node 版固有 `hook.node.json` 含む）・100 行以内 `AGENTS.md`・DDD ティア初期化・4 ホスト設定を生成 | 0 / 1 / 2 |
| `forge status [--dashboard] [--format summary\|json] [--json]` | 全アクティブ変更の統合状態表示（`--dashboard` で DADS 7 ビュー配信、`--format summary` で `< 1 MiB` CI 要約、`--format json` で `forge-dashboard/v1`、`--json` で診断結果） | 0 / 1 / 2 / 78 |
| `forge dashboard start\|status\|publish --url <https-origin>\|build-site\|html --parent <claude\|codex\|antigravity\|copilot\|local>\|stop` | DADS 7 ビュー進捗ダッシュボードの単一 Node スーパーバイザ・ChatGPT Sites Worker・Artifacts HTML 生成（[11](./11-ui-design-and-status-dashboard.md)） | 0 / 1 / 2 / 78 |
| `forge hook pre-tool\|post-tool --host <claude\|codex\|copilot\|antigravity>` | 手動テスト・デバッグ用 CLI エイリアス（実ホスト設定は `<200ms` 達成のため `packages/forge-core/src/hooks/pre-tool.ts --host <id>` を直接起動；`--host antigravity` は仕様上常時 `exit 0` + JSON 応答） | 0 / 2 |
| `forge diagnose <symptom> [--attack-premise]` | 赤再現ループ先行 5 フェーズバグ診断（再現→最小化→反証仮説→1 変数計測→回帰テスト設計）。`--attack-premise` は同一 `gate_id` 2 連敗後に共有前提を反証するプローブを実行し `premise_checks[]` へ記録（§3.3） | 0 / 1 / 2 |
| `forge overdrive "<goal>" [--playbook <auto\|feature\|bugfix\|refactor\|hillclimb\|autopilot-stack\|autopilot-full\|figure-it-out>] [--loop <interval>]` | **v6.0 自走ルーター**。`forge doctor --isolation-preflight` 通過後に `exit_predicate` を先に記録し、スコーピング→`forge compare` 試作→DDD／UI／SQL／Cloud synth→実装→`forge prove-findings`→`reconcile --prepare` まで人間の `Approved` 待ちなしで駆動（§3.2）。不可逆 One-Way Door では `IRREVERSIBLE_BOUNDARY_PAUSE` で停止 | 0 / 1 / 2 / 3 |
| `forge compare "<question-or-design>" [--candidates <2..3>]` | 2〜3 本の使い捨て Worktree 試作を並列実行し、実測で `OQ-*`・設計分岐を決着（人間への質問で止めない） | 0 / 1 / 2 |
| `forge plan <feature>` | Day 1 初期構築の要件整理・リスクレーン（Tier 0〜2）判定・`CHG-001` 起票（`execution_mode` 既定 `"overdrive"`） | 0 / 1 / 2 |
| `forge change --kind <feature\|spec-amendment\|bugfix\|refactor\|deprecation>` | Day 2+ 変更差分起票（`changes/CHG-NNN/`、`execution_mode` 既定 `"overdrive"`）＋ Blast-Radius 自動算出 | 0 / 1 / 2 |
| `forge hotfix start <incident-id>` | Break-Glass 緊急ホットフィックス開始（ハード安全ガード維持＋適用時 72h 精算負債記録） | 0 / 1 / 2 |
| `forge reconcile <CHG-NNN> [--prepare]` | `--prepare` で PR ブランチ内に Living System Spec 統合案を生成し、Hotfix 事後精算を完了 | 0 / 1 / 2 |
| `forge impact [--change <CHG-NNN>] [--check] [--rebase]` | Cross-Layer Blast-Radius 算出・TIA 影響検査・`origin/main` 更新時の Patch-ID／Merge-Result 最小再検証（§3.4） | 0 / 1 / 2 |
| `forge drift [--layer all\|spec\|domain\|sql\|cloud]` | 稼働中システムの 4 層継続ドリフト監視 | 0 / 1 / 2 |
| `forge worktree create\|clean` | 変更単位の隔離 `git worktree` 作成・安全破棄 | 0 / 1 / 2 |
| `forge verify [--scope all\|app\|ddd\|sql\|cloud] [--ticket <id>]` | 決定論センサー一括実行（型・`@ast-grep`・Spec Drift・Anti-Tampering・SQL・IaC） | 0 / 1 / 2 / 3 |
| `forge eval --phase spec\|gate\|visual` | 多層 Fresh-Context 独立評価者（Spec `P1〜P6` / Gate `G1〜G5` / Web Visual Verify 最大 5 回） | 0 / 1 / 2 |
| `forge prove-findings [--scope <diff\|files>]` | 異系統モデルの敵対的破壊パネル（`adversary-breaker`＋`comment-auditor`）。実行再現 `run_proof`（`command`, `exit_code`, `observed_excerpt`, `breaks_intent`）付き所見のみ残し、未実行の主観指摘は `DROPPED_UNPROVEN` として破棄・計数（§5.1） | 0 / 1 / 2 |
| `forge measure --metric "<cmd>" --target "<predicate>" [--min-runs <N>]` | 凍結・ノイズ検証済みベンチ（`median of N`）に対する 1 反復 1 変更の科学的最適化ループ。改善はコミット、非改善は即時破棄 | 0 / 1 / 2 |
| `forge domain model-check <spec.tla\|file.lean> [--theorem <name>] [--view <file>] [--mutations <file>]` | TLA+ 仕様／Lean 4 証明木を平易な Mermaid 状態図へ変換し、`--mutations` の人工ミュータントで検査感度を証明（§5.3） | 0 / 1 / 2 |
| `forge ship [--mode rebuild]` | ゲート通過・`baseline_sha256` 最新性・承認（`overdrive`: `autonomy_grant`／`governed`: 人間承認 `approval.verified === true`）・Hotfix 精算期限検証後に PR 作成 | 0 / 1 / 2 |
| `forge retro [--feature <name>] [--change <CHG-NNN>]` / `forge wfi audit [<WFI-NNN>]` | 自己改善メタハーネス（[08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md)） | 0 / 1 / 2 |
| `forge ablate [--target <skill-or-doc>]` | 盲検 3 アーム（Full / Domain-only / Minimal）反復 Ablation＋生トランスクリプトのファイル参照監査で、トークンに見合わない規約・スキルを削除候補化（[08](./08-meta-harness-and-self-improvement.md) §7） | 0 / 1 / 2 |
| `forge trail-audit [--since-last]` | Read-Only の朝会ブリーフ。`decisions.tsv` を生トランスクリプト・git コミットと異系統モデルで突合し、`attention_flags[]`・スクリーンショット・状態図を要約（§5.4） | 0 / 1 / 2 |
| `forge domain new [seed...]\|reverse [target]\|update\|validate\|diff\|review\|render\|tla-seed\|lock [--overdrive]` | `pack-ddd` 委譲（[02](./02-pack-ddd.md)）。`lock --overdrive` は `validate`＋2 観点 `review` PASS 時に `lock_proof` 付きで `"Verified-Locked"` へ自動遷移（人間署名の `"Locked"` は `governed` 用） | 0 / 1 / 2 |
| `forge sql validate\|verify\|observe\|handoff` | `pack-sql` 委譲（[03](./03-pack-sql.md)） | 0 / 1 / 2 / 3 |
| `forge cloud plan\|validate\|preview\|apply\|observe\|verify` | `pack-cloud` 委譲（[04](./04-pack-cloud.md)） | 0 / 1 / 2 / 3 |
| `forge manifest sync [--check]` | `forge.manifest.json`＋`agents/*.agent.yaml` から 4 ホストを自動生成・検証 | 0 / 1 / 2 |
| `forge doctor [--rebuild-cache] [--cloud] [--isolation-preflight]` | ランタイム・Windows PS 5.1/7・Compile Cache・Hook（Codex ハッシュ信頼含む）・4 ホスト整合・Cloud Read-Only 実権限・シャドーイング診断。`--isolation-preflight` は `autonomy_grant` 発行前の隔離検査（Hook 登録＆ハッシュ信頼 → 不合格は `HOOK_BYPASS_DETECTED`、環境変数・`.env*` のライブ書込 DB／クラウド資格情報 → 検出時 `UNISOLATED_LIVE_CREDENTIALS`、ネイティブカーネルサンドボックスのない OS では `--internal`／DevContainer 実行または検証済み Hook＋ライブ書込資格情報ゼロを要求 — [design/02](../design/02-host-and-os-compatibility-matrix.md) §1.3） | 0 / 1 / 2 |
| `forge unblock <CHG-NNN> [--reverify]` | `BLOCKED` からの復帰。`--reverify` は `exit_predicate`・`head_sha`（`approval.approved_sha` / `autonomy_grant.head_sha` と現 `HEAD` の一致）・`forge doctor --isolation-preflight` を再検証し、`overdrive` では **新しい `autonomy_grant`（`granted_at` 更新）を発行** して `BLOCKED → SELF_CHECKING` / `BLOCKED → RECONCILING` へ遷移する（再検証不合格なら `BLOCKED` 維持、再計画は `BLOCKED → SCOPING`） | 0 / 1 / 2 |

### 2.1 標準終了コード規約（`diagnostic-result.schema.json` と完全一致 — `MUST`）

```typescript
export const EXIT_CODES = {
  PASS: 0,              // 合格または NO_CHANGE
  FAIL: 1,              // 契約違反・決定論検証失敗（blocking finding >= 1・修復可能）
  BLOCKED: 2,           // 承認不足(governed)・環境前提不足・Anti-Tampering・Hook拒否・精算期限超過・IRREVERSIBLE_BOUNDARY_PAUSE・PREMISE_ATTACK_REQUIRED・INVALID_DURATION_PREDICATE・HOOK_BYPASS_DETECTED・UNISOLATED_LIVE_CREDENTIALS・FENCED_LOCK_LOST・FENCED_EPOCH_SUPERSEDED・UNSUPPORTED_NON_ATOMIC_FS
  UNKNOWN: 3,           // タイムアウト・外部副作用の結果未確定・STUCK_NO_SIDE_EFFECT（観測／回収完了まで再実行禁止）
  CONFIG_AUTH_ERROR: 78 // Dashboard Publisher 等の認証・トークン拒否（オペレータ介入必須）
} as const;
```

---

## 3. 変更単位 `WorkflowRun` 状態マシン＆実行モード（並列 PR 非競合・Tier 0 対応・Hotfix デッドロック解消・`overdrive` / `governed`）

状態集合と `ALLOWED_WORKFLOW_TRANSITIONS` は両実行モードで **同一** であり、モードが変えるのは遷移ガード（誰が・何を根拠に次へ進めるか）だけである（§3.2）。リポジトリ全体の運用状態（`OPERATING` / `DEGRADED_HOTFIX_DEBT`：アクティブな `changes/CHG-*/change.yaml` から動的算出）と、各変更ごとの **`WorkflowRun`（`changes/CHG-NNN/state.json`）** を分離する。これにより、複数 PR の同時進行・進行中機能がある最中の緊急 Hotfix 起動・複数 Hotfix 並走がデッドロックおよびマージ競合ゼロで成立する。

**通常の遷移**

```mermaid
flowchart TD
    INIT --> SCOPING
    INIT --> HOTFIX_EXPEDITED
    SCOPING --> SPEC_EVALUATING
    SCOPING --> SPEC_APPROVED
    SPEC_EVALUATING --> SCOPING
    SPEC_EVALUATING --> SPEC_APPROVED
    SPEC_APPROVED --> IMPLEMENTING
    IMPLEMENTING --> SELF_CHECKING
    SELF_CHECKING --> IMPLEMENTING
    SELF_CHECKING --> EVALUATING
    SELF_CHECKING --> READY_TO_SHIP
    EVALUATING --> IMPLEMENTING
    EVALUATING --> READY_TO_SHIP
    READY_TO_SHIP --> DELIVERED
    READY_TO_SHIP --> IMPLEMENTING
    HOTFIX_EXPEDITED --> RECONCILING
    RECONCILING --> RECONCILED
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `INIT` | `SCOPING` | forge plan / forge change |
| `INIT` | `HOTFIX_EXPEDITED` | forge hotfix start (任意タイミングで起動可) |
| `SCOPING` | `SPEC_EVALUATING` | Tier 1-2 着工前仕様評価 (P1-P6) |
| `SCOPING` | `SPEC_APPROVED` | Tier 0 自動通過 (overdrive: autonomy_grant発行) |
| `SPEC_EVALUATING` | `SCOPING` | NEEDS_FIX |
| `SPEC_EVALUATING` | `SPEC_APPROVED` | PASS + (overdrive: autonomy_grant発行 / governed: 人間承認検証) |
| `SPEC_APPROVED` | `IMPLEMENTING` | 隔離Worktree確保 |
| `IMPLEMENTING` | `SELF_CHECKING` | forge verify |
| `SELF_CHECKING` | `IMPLEMENTING` | FAIL (自己修復診断あり・同一gate_id 2連敗時はpremise_checks必須) |
| `SELF_CHECKING` | `EVALUATING` | Tier 1-2 全決定論ゲートPASS |
| `SELF_CHECKING` | `READY_TO_SHIP` | Tier 0 全決定論ゲートPASS + reconcile --prepare完了 |
| `EVALUATING` | `IMPLEMENTING` | Evaluator FAIL (上限回数内・同一gate_id 2連敗時はpremise_checks必須) |
| `EVALUATING` | `READY_TO_SHIP` | Evaluator G1-G5 PASS + interrogate PASS + reconcile --prepare完了 |
| `READY_TO_SHIP` | `DELIVERED` | ターゲットブランチ上のマージコミットSHA観測時のみ (autopilot-full自動マージ or 人間マージ) + Living Spec原子統合 |
| `READY_TO_SHIP` | `IMPLEMENTING` | 追加修正要求 |
| `HOTFIX_EXPEDITED` | `RECONCILING` | 緊急適用完了 (change.yamlに72h精算負債発行・overdrive: autonomy_grant発行) |
| `RECONCILING` | `RECONCILED` | Living Spec同期 + 事後フル評価PASS |

**BLOCKED**

```mermaid
flowchart LR
    SCOPING --> BLOCKED
    SPEC_EVALUATING --> BLOCKED
    SPEC_APPROVED --> BLOCKED
    IMPLEMENTING --> BLOCKED
    SELF_CHECKING --> BLOCKED
    EVALUATING --> BLOCKED
    READY_TO_SHIP --> BLOCKED
    HOTFIX_EXPEDITED --> BLOCKED
    RECONCILING --> BLOCKED
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `SCOPING` | `BLOCKED` | 実験で決着不能なOQ(製品方向性)・不可逆外部操作・前提不足 |
| `SPEC_EVALUATING` | `BLOCKED` | ブロッカー検出 |
| `SPEC_APPROVED` | `BLOCKED` | 承認失効(governed)・ベースライン乖離 |
| `IMPLEMENTING` | `BLOCKED` | 環境・権限不足 |
| `SELF_CHECKING` | `BLOCKED` | BLOCKED (Anti-Tampering・PREMISE_ATTACK_REQUIRED[governed]等) |
| `EVALUATING` | `BLOCKED` | 上限超過・人間介入 |
| `READY_TO_SHIP` | `BLOCKED` | baseline_sha256乖離・精算超過ブロック・IRREVERSIBLE_BOUNDARY_PAUSE |
| `HOTFIX_EXPEDITED` | `BLOCKED` | ハードガード違反 |
| `RECONCILING` | `BLOCKED` | 精算未達・期限超過 |

**FAILED**

```mermaid
flowchart LR
    SCOPING --> FAILED
    SPEC_EVALUATING --> FAILED
    IMPLEMENTING --> FAILED
    SELF_CHECKING --> FAILED
    EVALUATING --> FAILED
    HOTFIX_EXPEDITED --> FAILED
    RECONCILING --> FAILED
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `SCOPING` | `FAILED` | 計画失敗 |
| `SPEC_EVALUATING` | `FAILED` | 評価異常終了 |
| `IMPLEMENTING` | `FAILED` | 実装中断 |
| `SELF_CHECKING` | `FAILED` | 回復不能失敗 |
| `EVALUATING` | `FAILED` | 評価異常 |
| `HOTFIX_EXPEDITED` | `FAILED` | 適用失敗 |
| `RECONCILING` | `FAILED` | 精算失敗 |

**UNKNOWN**

```mermaid
flowchart TD
    SELF_CHECKING --> UNKNOWN
    HOTFIX_EXPEDITED --> UNKNOWN
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `SELF_CHECKING` | `UNKNOWN` | UNKNOWN (副作用未確定・STUCK_NO_SIDE_EFFECT) |
| `HOTFIX_EXPEDITED` | `UNKNOWN` | 適用結果未確定 |

**再開と再計画**

```mermaid
flowchart TD
    UNKNOWN --> SELF_CHECKING
    UNKNOWN --> RECONCILING
    UNKNOWN --> BLOCKED
    UNKNOWN --> FAILED
    BLOCKED --> SCOPING
    BLOCKED --> SELF_CHECKING
    BLOCKED --> RECONCILING
    BLOCKED --> FAILED
    FAILED --> SCOPING
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `UNKNOWN` | `SELF_CHECKING` | 観測完了後 (通常変更) |
| `UNKNOWN` | `RECONCILING` | 観測完了後 (Hotfix) |
| `UNKNOWN` | `BLOCKED` | 観測で不整合検出 |
| `UNKNOWN` | `FAILED` | 回復不能 |
| `BLOCKED` | `SCOPING` | 前提解消・再計画 (ショートカット禁止) |
| `BLOCKED` | `SELF_CHECKING` | forge unblock --reverify (overdrive: 新autonomy_grant発行) |
| `BLOCKED` | `RECONCILING` | forge unblock --reverify でHotfix精算再開 (overdrive: 新autonomy_grant発行) |
| `BLOCKED` | `FAILED` | 中止 |
| `FAILED` | `SCOPING` | 再起票 |

### 3.1 明示的遷移表（`ALLOWED_WORKFLOW_TRANSITIONS` — 違法ショートカット全廃）

```typescript
export type WorkflowState =
  | 'SCOPING'
  | 'SPEC_EVALUATING'
  | 'SPEC_APPROVED'
  | 'IMPLEMENTING'
  | 'SELF_CHECKING'
  | 'EVALUATING'
  | 'READY_TO_SHIP'
  | 'DELIVERED'
  | 'HOTFIX_EXPEDITED'
  | 'RECONCILING'
  | 'RECONCILED'
  | 'BLOCKED'
  | 'FAILED'
  | 'UNKNOWN';

export const ALLOWED_WORKFLOW_TRANSITIONS: Readonly<Record<WorkflowState | 'INIT', readonly WorkflowState[]>> = {
  INIT: ['SCOPING', 'HOTFIX_EXPEDITED'],
  SCOPING: ['SPEC_EVALUATING', 'SPEC_APPROVED', 'BLOCKED', 'FAILED'],
  SPEC_EVALUATING: ['SPEC_APPROVED', 'SCOPING', 'BLOCKED', 'FAILED'],
  SPEC_APPROVED: ['IMPLEMENTING', 'BLOCKED'],
  IMPLEMENTING: ['SELF_CHECKING', 'BLOCKED', 'FAILED'],
  SELF_CHECKING: ['EVALUATING', 'READY_TO_SHIP', 'IMPLEMENTING', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  EVALUATING: ['READY_TO_SHIP', 'IMPLEMENTING', 'BLOCKED', 'FAILED'],
  READY_TO_SHIP: ['DELIVERED', 'IMPLEMENTING', 'BLOCKED'],
  HOTFIX_EXPEDITED: ['RECONCILING', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  RECONCILING: ['RECONCILED', 'BLOCKED', 'FAILED'],
  UNKNOWN: ['SELF_CHECKING', 'RECONCILING', 'BLOCKED', 'FAILED'],
  BLOCKED: ['SCOPING', 'SELF_CHECKING', 'RECONCILING', 'FAILED'],
  FAILED: ['SCOPING'],
  DELIVERED: [],
  RECONCILED: [],
};
```

- **Tier 0 ガード条件（`MUST`）**: `SELF_CHECKING → READY_TO_SHIP` の直接遷移は `risk_tier === "tier-0"` かつ `coverage_complete === true` かつ `reconcile --prepare` 完了時のみ許可する（Tier 1/2 が `EVALUATING` を飛ばすことは物理拒否する）。
- **ショートカット禁止（`MUST`）**: `BLOCKED` から `SPEC_APPROVED` / `IMPLEMENTING` への直接復帰、および `FAILED` から完了系状態への直接遷移を禁止する。承認の有効性（`approved_sha === HEAD`）は必ず再検証する。
- **承認手段（`governed` モード — `MUST`）**: 偽装可能なローカル端末（TTY）自己申告承認を禁止し、**GitHub PR Review / GitHub Environment Protection / 暗号署名タグ（`signed-tag`：`CODEOWNERS` allowed-signers 照合）** のみを受理する（`approval.mechanism`: `github-pr-review` / `signed-tag` / `github-environment`）。`approval.verified === true` の必須範囲は Tier で異なる：**Tier 1/2** は `SPEC_APPROVED` / `IMPLEMENTING` / `SELF_CHECKING` / `EVALUATING` / `READY_TO_SHIP` / `DELIVERED` / `RECONCILED`、**Tier 0** は `SPEC_APPROVED`〜`READY_TO_SHIP` では人間承認を要求せず、`DELIVERED` / `RECONCILING` / `RECONCILED` のみで必須とする（[workflow-ledger.schema.json](../schemas/workflow-ledger.schema.json) の `allOf` と一致）。
- **自律付与（`overdrive` モード — `MUST`）**: `approval` の代わりにカーネルが `autonomy_grant`（`{ mode: "overdrive", granted_by_invocation: true, irreversible_boundary: "pause-at-apply", head_sha?, granted_at }`）を記録する。`SPEC_APPROVED` / `IMPLEMENTING` / `SELF_CHECKING` / `EVALUATING` / `READY_TO_SHIP` / `DELIVERED` / `RECONCILING` / `RECONCILED` では `autonomy_grant` と `exit_predicate` を必須とする。`autonomy_grant` は人間承認の偽装ではなく、不可逆 Plane 3 操作を一切許可しない（`approval` / `autonomy_grant` 欄へのエージェント書込は両モードで PreToolUse Hook が物理拒否）。発行前には必ず `forge doctor --isolation-preflight` を通過させる。
- **`autonomy_grant` の正準発行点（4 遷移のみ — `MUST`）**:
  1. Tier 1/2 通常フロー: `SPEC_EVALUATING → SPEC_APPROVED`（P1〜P6 PASS 時）
  2. Tier 0 ファストレーン: `SCOPING → SPEC_APPROVED`
  3. Break-Glass Hotfix 事後精算: `HOTFIX_EXPEDITED → RECONCILING`（`HOTFIX_EXPEDITED` 自体は `hotfix_justification` を要し `autonomy_grant` は不要。`RECONCILING` / `RECONCILED` は `overdrive` で `autonomy_grant` 必須のため、この遷移で発行する）
  4. `BLOCKED` からの復帰: `BLOCKED` 進入は既存 grant の再利用を無効化する。`BLOCKED → SELF_CHECKING` / `BLOCKED → RECONCILING` は `forge unblock --reverify`（`exit_predicate`・`head_sha`・`forge doctor --isolation-preflight` を再検証）が **新しい `autonomy_grant`（`granted_at` 更新）を発行** した場合のみ許可し、それ以外は `BLOCKED → SCOPING`（→ `SPEC_EVALUATING` での再評価）を経由する。
- **ショートカット禁止の `overdrive` 適用**: `overdrive` でも `BLOCKED → SPEC_APPROVED` / `IMPLEMENTING` の直接復帰は禁止し、上記 4 発行点以外で `autonomy_grant` を新規記録・再利用しない。

### 3.2 実行モード：`overdrive`（既定・完全自走）vs `governed`（opt-in・人間承認）

`WorkflowRun.execution_mode` と `ChangeRequest.execution_mode` は `"overdrive" | "governed"`（**既定 `"overdrive"`**）。`governed` は規制対象リポジトリ等が明示的に選ぶポリシーであり、モード切替は `change.yaml` の人間 PR 編集でのみ行う（エージェントによるモード書換は制御面改ざんとして拒否）。

| 項目 | `overdrive`（既定） | `governed`（opt-in） |
|---|---|---|
| 起動 | `forge overdrive "<goal>"`、または `forge plan` / `forge change` | `forge plan` / `forge change`（`change.yaml` で `execution_mode: "governed"`） |
| 完了条件 | **`exit_predicate`（`{ summary, check_commands[], metric_target? }`）を `SCOPING` 開始前に記録必須**。壁時計時間のみの述語（「4 時間回す」等）は `INVALID_DURATION_PREDICATE` で拒否 | AC・ゲート合否 |
| `OQ-*` の扱い | 実験で決着可能な `OQ-*` は `forge compare` の 2〜3 試作で実測決着し、結果を `decisions.tsv` に記録。`BLOCKED` にするのは製品方向性の真の曖昧さ・不可逆外部操作のみ | Tier 2 は未決 `OQ-*` ゼロ必須（人間回答） |
| `DomainGraph` ロック | `forge domain validate`＋2 観点 `forge domain review` PASS 後、`forge domain lock --overdrive` が `meta.status: "Verified-Locked"`＋`lock_proof`（`{ mode: "overdrive", content_sha256, validator_sha256, reviewer_verdicts_sha256, locked_at }`；`content_sha256` は RFC 8785 JCS 正規化した `domain.yaml` 本文の SHA-256 — 定義は [02](./02-pack-ddd.md)）を記録 | 人間署名の `"Locked"` |
| `SPEC_EVALUATING → SPEC_APPROVED` | P1〜P6 PASS（Tier 0 は `SCOPING → SPEC_APPROVED`）で `autonomy_grant` を記録し **即時遷移** | P1〜P6 PASS＋`approval.verified === true`（`approved_sha === HEAD`） |
| `ChangeRequest.status` | `Open → Approved → In-Progress → Reconciled` を決定論＋敵対的ゲート証明で自動前進 | 人間承認で前進 |
| `READY_TO_SHIP → DELIVERED` | 可逆操作（PR 作成・自 PR ブランチの `--force-with-lease` 更新・フィーチャースタックへのマージ）は自走し、PR 作成・更新の完了で `READY_TO_SHIP` に留まる。`autopilot-full` のみ、リポジトリのブランチ保護規則＋検証群 PASS を条件に自動マージを要求する（`DEGRADED_SINGLE_VENDOR` 時は不可 — §5）。それ以外の Playbook はマージ可能 PR を残して停止する。**いずれも `DELIVERED` はターゲットブランチ上でマージコミット SHA を観測した時点でのみ記録** する | PR マージ（マージコミット SHA 観測）＋人間レビュー検証 |
| 停止点 | **①不可逆 One-Way Door（[05](./05-security-and-governance.md) §5）到達時の `IRREVERSIBLE_BOUNDARY_PAUSE`、②`Attack the Premise`（§3.3）後も代替がない真の行き止まり** の 2 種のみ | 上記＋全承認ゲート |

**`overdrive` の無停止経路（`INIT → SCOPING → SPEC_EVALUATING → SPEC_APPROVED → IMPLEMENTING → SELF_CHECKING → EVALUATING → READY_TO_SHIP → DELIVERED`）と各遷移の機械的根拠**:

| 遷移 | 根拠（人間の `Approved` は不要） |
|---|---|
| `INIT → SCOPING` | `exit_predicate` 記録成功（形式検査 PASS） |
| `SCOPING → SPEC_EVALUATING` | `forge compare` で決着した `OQ-*` が `decisions.tsv` に記録済み、製品方向性の未決 `OQ-*` ゼロ |
| `SPEC_EVALUATING → SPEC_APPROVED` | P1〜P6 PASS（Tier 2 は `spec-reviewer-a/b` 2 体）＋`forge doctor --isolation-preflight` PASS → `autonomy_grant` 発行（Tier 0 は `SCOPING → SPEC_APPROVED` で発行） |
| `SPEC_APPROVED → IMPLEMENTING` | 隔離 Worktree 確保（`forge worktree create`） |
| `IMPLEMENTING ⇄ SELF_CHECKING` | `forge verify`。FAIL は自己修復、同一 `gate_id` 2 連敗は §3.3、停滞は §3.4 Watchdog |
| `SELF_CHECKING → EVALUATING` | 全決定論ゲート PASS（`GateCalibration` 済みゲートのみ計上 — §5.3） |
| `EVALUATING → IMPLEMENTING` | Evaluator / `interrogate` FAIL。同一 `gate_id` 2 連敗は §3.3（全リトライ経路共通） |
| `EVALUATING → READY_TO_SHIP` | G1〜G5 PASS＋`forge prove-findings` の生存所見ゼロ（生存所見はすべて `run_proof` 付き `blocking: true`）＋`reconcile --prepare` 完了＋`patch_identity` 記録＋PR 作成・更新完了 |
| `READY_TO_SHIP → DELIVERED` | 異系統 `trail_audit` 完了（§5.4）＋ターゲットブランチ上のマージコミット SHA 観測（上表のマージ条件） |

```typescript
export type ExecutionMode = 'overdrive' | 'governed';
export const DEFAULT_EXECUTION_MODE: ExecutionMode = 'overdrive';

/** overdrive で autonomy_grant を必須とする状態（workflow-ledger.schema.json の allOf と一致） */
const OVERDRIVE_GRANT_STATES: ReadonlySet<WorkflowState> = new Set([
  'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING',
  'READY_TO_SHIP', 'DELIVERED', 'RECONCILING', 'RECONCILED',
]);
/** governed Tier 1/2 で人間 approval を必須とする状態 */
const GOVERNED_T12_APPROVAL_STATES: ReadonlySet<WorkflowState> = new Set([
  'SPEC_APPROVED', 'IMPLEMENTING', 'SELF_CHECKING', 'EVALUATING',
  'READY_TO_SHIP', 'DELIVERED', 'RECONCILED',
]);
/** governed Tier 0 で人間 approval を必須とする状態（SPEC_APPROVED〜READY_TO_SHIP は不要） */
const GOVERNED_T0_APPROVAL_STATES: ReadonlySet<WorkflowState> = new Set([
  'DELIVERED', 'RECONCILING', 'RECONCILED',
]);

/**
 * ALLOWED_WORKFLOW_TRANSITIONS と併せて必ず評価する純粋ガード。
 * `crossesOneWayDoor` は遷移に伴う操作が Plane 3 不可逆 One-Way Door（[05] §5.2）に該当するかを
 * 純粋コアが事前判定した結果。overdrive の autonomy_grant はこれを決して許可しない。
 */
export function isAuthorizedToProceed(
  run: WorkflowRun,
  targetState: WorkflowState,
  ctx: { headSha: string; crossesOneWayDoor: boolean },
): boolean {
  if (run.execution_mode === 'governed') {
    const required = run.risk_tier === 'tier-0'
      ? GOVERNED_T0_APPROVAL_STATES
      : GOVERNED_T12_APPROVAL_STATES;
    if (!required.has(targetState)) return true; // Tier 0 の SPEC_APPROVED〜READY_TO_SHIP 等
    return run.approval?.verified === true && run.approval.approved_sha === ctx.headSha;
  }
  // overdrive: 不可逆 One-Way Door は autonomy_grant では越えられない（IRREVERSIBLE_BOUNDARY_PAUSE）
  if (ctx.crossesOneWayDoor) return false;
  if (!OVERDRIVE_GRANT_STATES.has(targetState)) return true;
  const g = run.autonomy_grant;
  return run.exit_predicate !== undefined
    && g?.mode === 'overdrive'
    && g.granted_by_invocation === true
    && g.irreversible_boundary === 'pause-at-apply'
    && (g.head_sha === undefined || g.head_sha === ctx.headSha);
}
```

- **`targetState` の扱い**: 4 発行点（§3.1）への遷移では、カーネルが Pre-Flight Isolation 通過後に `autonomy_grant` を先に記録してから本ガードを評価する。`governed` の `RECONCILING` は Tier 0 のみ必須、Tier 1/2 は `RECONCILED` で必須（スキーマ `allOf` と同一）。`crossesOneWayDoor === true` は `overdrive` では常に `false` を返し、呼出側は `IRREVERSIBLE_BOUNDARY_PAUSE`（終了コード `2`）で停止する。

### 3.3 Attack-the-Premise 2 連敗カーネルガード（INV-28 — `MUST`）

同じゲートで 2 回続けて落ちる場合、原因は修正不足ではなく **共有された誤前提**（誤った再現手順・テスト期待値・環境仮定）であることが多い。3 回目の盲目的リトライを物理的に禁止する。

1. **計数**: `consecutive_same_gate_failures` は同一 `gate_id` の連続失敗数。別 `gate_id` の失敗で `1` に、PASS で `0` にリセットする（カーネルのみ更新）。
2. **遮断（全リトライ／再突入経路共通）**: 同一 `gate_id` で `consecutive_same_gate_failures >= 2` となり、かつ 2 回目の失敗以降に当該 `gate_id` の `premise_checks[]` 記録がない間は、**`SELF_CHECKING → IMPLEMENTING`・`EVALUATING → IMPLEMENTING`、および各パックの内部修正ループ（UI Visual Verify・`forge sql verify`・`forge cloud validate` 等の再試行）** のすべてを `PREMISE_ATTACK_REQUIRED` で拒否する（3 回目の盲目的修正を経路によらず禁止）。`governed` では終了コード `2`（`BLOCKED`）、`overdrive` では内部ループを `forge diagnose --attack-premise` へ自動転送する。
3. **解除**: `forge diagnose <symptom> --attack-premise` が当該 `gate_id` の `premise_checks[]`（`{ gate_id, shared_premise, probe_command, probe_result, falsified, timestamp }`）を追記した時点でカウンタを `0` に戻す。`probe_command` は実行必須（未実行の推論だけでは追記不可）。
4. **行き止まり判定**: `falsified: true` なら前提を修正して `IMPLEMENTING` を再開（必要なら `BLOCKED → SCOPING` で再計画）。`falsified: false` かつ代替前提が尽きた場合のみ、`overdrive` でも人間へ停止する（§3.2 停止点②）。

### 3.4 Patch-ID & Merge-Result スマートリベース ＋ 副作用生存 Watchdog（INV-26 — `MUST`）

- **`patch_identity: { head_sha, base_sha, merge_tree_sha?, patch_id }`**: `READY_TO_SHIP` 到達時および各再検証時に `git patch-id --stable` と（仮想マージ時）`git merge-tree --write-tree` の結果ツリー SHA を記録する。`origin/main` 更新時、`forge impact --rebase` は次の統一 3 ケース表で判定する（`upstream_delta` = `base_sha..new_base` の変更パス、`touched_paths` = 本変更の Blast-Radius。[design/01](../design/01-system-architecture-and-modules.md) §6.1・[10](./10-day2-evolution-amendment-and-bugfix.md) と同一）：

| ケース | 判定条件 | 再検証範囲 | ゲートレシート |
|---|---|---|---|
| **Case 1: Blast-Radius 非交差＆仮想マージ clean** | `touched_paths ∩ upstream_delta == ∅` かつ `git merge-tree --write-tree <new_base> <head>` がコンフリクトなし | リベースを省略（または fast-restack）し、`merge_tree_sha` 上で軽量 `typecheck`＋影響ユニットスモークのみ | `G1–G5` と `interrogate` のレシートを再利用 |
| **Case 2: クリーンリベース＆`patch_id` 不変** | リベース後の `patch_id` が記録値と同一 | 新 `base_sha` の `merge_tree_sha` 上で決定論ビルド / `typecheck`＋影響レイヤーテスト | `touched_paths` が `upstream_delta` と重ならない限り LLM の `spec` / `domain` / `wfi` / `interrogate` 判定を再利用 |
| **Case 3: `patch_id` 変化・コンフリクト解決・契約重複** | `patch_id` 不一致、コンフリクト解決あり、または契約（スキーマ・API・`domain.yaml`・SQL / Cloud 契約）が `upstream_delta` と重複 | `SELF_CHECKING` へ戻し **フル再検証**（`L1–L4`＋`G1–G5`＋`interrogate`） | 全ゲートレシートを無効化 |

  - 自 PR ブランチの更新は `--force-with-lease` のみ（共有・既定ブランチへの強制プッシュは [05](./05-security-and-governance.md) §5 の One-Way Door）。
- **`stuck_after_ms` 役割別 Watchdog**: 書込可能な実装ワーカーは副作用（`computeWorktreeStateDigest(cwd)`・証跡ファイル数・`decisions.tsv` 行数）で、`read-only` / `read-and-verify` サブエージェントは JSONL / stdout ハートビート＋子検証プロセスの CPU / I/O 進捗＋ハード `timeout_ms` で判定する（Worktree 無変更を理由に読取専用役割を停止しない）。`stuck_after_ms` 超過で `STUCK_NO_SIDE_EFFECT`（`UNKNOWN`）として `killProcessTree` 回収後に再計画する（`computeWorktreeStateDigest` の正準定義・手順・Win32 `windowsHide: true` 規約は [design/02](../design/02-host-and-os-compatibility-matrix.md) §2.2）。
- **`decisions.tsv` 追記**: §3.2〜§3.4 のすべての自律判断（`arena` 勝者、`autonomy_grant`、`premise_checks`、リベース判定、`STUCK_NO_SIDE_EFFECT`、`IRREVERSIBLE_BOUNDARY_PAUSE`）を `changes/CHG-NNN/decisions.tsv`（`ts`, `run_id`, `phase`, `decision`, `why`, `evidence`, `result`）へ原子追記する（数式中和・追記専用規約は [design/01](../design/01-system-architecture-and-modules.md) §2）。

---

## 4. Risk-Adaptive Lanes（リスク適応型レーン）

| レーン | 判定基準（該当時は上位へ強制昇格・降格不可） | 必須評価構成 |
|---|---|---|
| **Tier 0 (Fast)** | 文書・テスト追加・挙動不変の局所リファクタ（`domain/`・`db/`・`infra/`・UI 契約・認証・`.forge/`・`policies/` 非変更） | 決定論ゲート（`SELF_CHECKING → READY_TO_SHIP`）＋ `DELIVERED`（`overdrive`: §3.2 マージ条件／`governed`: PR 人間レビュー） |
| **Tier 1 (Standard)** | 通常機能追加・API/UI 実装（UI 検出時は [11](./11-ui-design-and-status-dashboard.md) 自動起動）・後方互換 DB 追加（非 PII） | Spec 評価 **1 体（P1〜P6）** → 承認（`overdrive`: `autonomy_grant`／`governed`: 人間承認） → 実装 → 決定論検証 → Gate 評価 **1 体（G1〜G5）** ＋ `forge prove-findings` |
| **Tier 2 (High Risk)** | `PII`/`Secret`/`Financial`/`TenantScoped`、認証・認可・RLS、破壊的 DDL・大規模 Backfill、機能廃止（`deprecation`）、重要状態マシン、本番 Cloud | **未決 `OQ-*` ゼロ必須**（`overdrive` は `forge compare` 実測決着を含む） ＋ Spec 評価 **独立 2 体並列（`spec-reviewer-a/b`）** → 承認（`overdrive`: `autonomy_grant`／`governed`: 人間承認） → TDD Red→Green ＆隔離実機検証（必要時 CI TLA+、`forge domain model-check --mutations` で感度証明）→ Gate 評価 **独立 2 体並列（`gate-evaluator-a/b`）** ＋ 異系統 `forge prove-findings` ＋ `governed` 時は人間承認必須；`overdrive` 時は可逆な変更・検証・PR 作成まで完全自走し、不可逆 One-Way Door（本番 Cloud apply・非隔離 DB 適用・破壊的削除）実行時のみ Plane 3 CI OIDC Environment 承認で停止 |

---

## 5. 多層 Fresh-Context 独立評価ループ（Multi-Loop Evaluation）

全評価ループで **Perspective Parity** と **完全コンテキスト分離（実装会話履歴ゼロ共有・ファイル無変更保証）** を貫徹する（`MUST`）。v6.0 では「評価者の意見」ではなく **実行で証明された事実** だけをゲート根拠に数える（INV-27）。

- **評価者アクセス権限の 2 区分（`forge.manifest.json#agents[].access` 完全準拠）**:
  1. **`read-only`**（`spec-reviewer-a/b`, `domain-reviewer-a/b`, `wfi-auditor-a/b`, `comment-auditor`）: `{{READ_TOOLS}}`＋`{{SEARCH_TOOLS}}` のみ許可し、シェル実行およびファイル編集を全面禁止する。
  2. **`read-and-verify`**（`gate-evaluator-a/b`, `adversary-breaker`）: `{{READ_TOOLS}}`＋`{{SEARCH_TOOLS}}` に加え、検証実行専用の `{{VERIFY_TOOLS}}`（隔離された `forge verify`・テストスイート実行、`adversary-breaker` は使い捨て Worktree 内の再現コマンド実行のみ）を許可し、プロダクトコード・仕様・テスト・レジャーへの書込を PreToolUse Hook で物理遮断する。**特に OpenAI Codex では `.codex/agents/*.toml` が親の `sandbox_mode` を上書きできないため、`forge eval --phase gate` が `codex exec --sandbox read-only -c 'approval_policy="never"'` 子プロセスとして隔離起動する**（存在しない `--ask-for-approval never` フラグは使わない）。さらに全ホスト共通で評価実行前後の `computeWorktreeStateDigest(cwd)`（`HEAD`＋`.git/index`＋全変更・未追跡ファイル内容＋`.forge/` ツリーの SHA-256 — 正準定義は [design/02](../design/02-host-and-os-compatibility-matrix.md) §2.2）完全一致を検証する（1 ファイルでも差分があれば `BLOCKED`）。

| ループ | コマンド | 観点 / 役割 | Tier 別構成 | 固有不変条件 |
|---|---|---|---|---|
| **1. Domain Review** | `forge domain review` | 戦略（`domain-reviewer-a`）＋ 戦術（`domain-reviewer-b`） | 常時 **独立 2 体並列** | 生出力非共有、`UPSTREAM_CONCEPT_ISSUE` 分離 |
| **2. Spec Review** | `forge eval --phase spec` | **統一 6 観点 P1〜P6** | Tier 1: 1 体 / Tier 2: **2 体並列** | **`Review-Inputs-SHA256` 前後一致必須** |
| **3. Quality Gate** | `forge eval --phase gate` | **統一 5 観点 G1〜G5** | Tier 1: 1 体 / Tier 2: **2 体並列（`gate-evaluator-a/b`）** | `coverage_complete === true` 必須、未検証 AC 1 件でも `PASS` 不可 |
| **4. Visual Verify** | `forge eval --phase visual` | Web 実画面 UI（4 状態・2 ビューポート・axe-core） | UI スコープ時・最大 5 回 | 非ブロッキング（証跡保存し最終合否は Gate G1/G5 へ委譲） |
| **5. WFI Meta-Audit** | `forge wfi audit` | Cycle 1（`wfi-auditor-a`）→ Cycle 2（`wfi-auditor-b`） | 常時 **独立 2 サイクル** | `cycle1_integrated_summary`（`PASS` のみ）引継、1 始まり `audit_attempt`（`1..3`）：試行 3 の `PASS` は `Human-Pending`（Tier 1 自動ゲートは `Approved`）、試行 3 の `NEEDS_REVISION` または任意試行の `BLOCKED` で `Human-Blocked`（[08](./08-meta-harness-and-self-improvement.md) §4） |
| **6. Adversarial Interrogation** | `forge prove-findings` | `adversary-breaker`（破壊再現）＋ `comment-auditor`（Anti-Alibi） | Tier 1: 1 系統 / Tier 2: **実装者と異なる 2 系統以上** | `run_proof` なし所見は `DROPPED_UNPROVEN`、生存所見は全件 `blocking: true`（§5.1）。`comment-auditor` の `candidate_repro` は `adversary-breaker` が `run_proof` 化（§5.2） |
| **7. Gate Calibration** | `forge verify`・`forge domain model-check --mutations` | 人工ミュータントに対するゲート感度証明 | 新規・変更ゲート全件 | 未較正ゲートは合格根拠に計上不可（§5.3） |
| **8. Decision Trail Audit** | `forge trail-audit`（`READY_TO_SHIP → DELIVERED` 前に自動実行） | `wfi-auditor-b` または `adversary-breaker`（異系統モデル） | 無人 `overdrive` 実行時は常時 | `decisions.tsv` ↔ 生トランスクリプト ↔ git コミット突合（§5.4） |

- **P1〜P6**: P1(`REQ↔AC`/境界)・P2(設計整合/採らなかった設計)・P3(タスク/テスト戦略)・P4(セキュリティ/NFR)・P5(移行/ロールバック/回帰)・P6(`OQ-*`/DDD/UI 整合)。
- **G1〜G5**: G1(`AC-*` 実証/偽装完了検知)・G2(Spec Amendment/スコープ整合)・G3(回帰/異常系)・G4(セキュリティ/SQL/Cloud 安全性)・G5(DDD/UI トークン＆視覚証跡整合)。
- **モデル役割ポリシー（異系統モデル多様性）**: 自前モデルルーターを廃止しホスト標準機能へ委譲。Tier 2 並列評価（A/B）は生出力非共有とする。**Tier 2 および無人 `Overdrive Mode` では、`forge prove-findings`・`trail_audit`・Tier 2 並列評価に実装者と別系統モデル（例: Claude Opus 5.5 / Fable 5.2 の実装を OpenAI Codex Sol または Gemini が監査）を割り当てることを `MUST` とする**（Tier 1 の `governed` 対話実行では `SHOULD`）。単一ベンダー環境で `forge-manifest.json` に `runtime.allowSingleVendorFallback: true` が明示されている場合に限り同系統で続行できるが、その際は `attention_flags[]` に `SAME_FAMILY_AUDIT` を記録して `DEGRADED_SINGLE_VENDOR` とし、**`autopilot-full` の自動マージを禁止** する（人間マージ用の PR 作成までは可）。フラグ未設定で異系統を確保できない場合は `BLOCKED`。

### 5.1 Run-Proven Adversarial Interrogation（`forge prove-findings` — INV-27 `MUST`）

1. **入力**: `--scope diff`（既定: `git diff <base_sha>...HEAD`）または `--scope files`。実装会話履歴は渡さない。
2. **破壊試行**: `adversary-breaker` が使い捨て Worktree（`.forge/worktrees/<CHG-NNN>/interrogate-<n>/`）で diff を壊す入力・並行性・境界値・権限経路を探し、再現コマンドを実際に実行する。
3. **証明必須**: 出力は [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json) の `source_command: "interrogate"` とし、所見は `findings[].run_proof`（`{ command, exit_code, observed_excerpt, breaks_intent }`）を持つ場合のみ残す。**生存した所見はすべて `run_proof` 必須かつ `blocking: true`**（スキーマで強制、非ブロッキングの生存所見は存在しない）。`run_proof` がない主観的指摘（「保守性が低そう」「エッジケースがあるかも」）は破棄し、件数のみ最上位 `dropped_unproven_count` に記録する（`DROPPED_UNPROVEN`）。`observed_excerpt` はシークレットスキャン通過後の 1024 文字以内。
4. **再現性検証**: 親オーケストレータが `run_proof.command` を別プロセスで再実行し、`exit_code` と `observed_excerpt` が再現しない所見も破棄する（評価者の自己申告を信用しない）。
5. **判定**: 生存所見（`run_proof` 付き・`blocking: true`）が 1 件以上なら `FAIL`（`EVALUATING → IMPLEMENTING`、同一 `gate_id` 2 連敗は §3.3）。再現コマンドは回帰テスト化を `remediation` に必須記載する。

### 5.2 Anti-Alibi Hygiene（`comment-auditor` ＋ `@ast-grep/napi` — INV-27 `MUST`）

- **決定論層（`forge verify`）**: `@ast-grep/napi` 規則で、未承認の `@ts-ignore` / `@ts-expect-error` / `eslint-disable*` / `// biome-ignore`、コメントアウトされたコード塊、`TODO: workaround` 型の言い訳コメント（「一時的に」「とりあえず」「テストが通らないため」等）を `ALIBI_SUPPRESSION` / `ALIBI_COMMENT` / `COMMENTED_OUT_CODE` として検出し、`blocking: true` で返す。エラーメッセージには置換先（根本修正の API・型・規則名）を必ず含める（自己教示 Lint）。
- **推論層（`forge prove-findings`）**: `comment-auditor`（`read-only`・シェル実行不可）が決定論規則で拾えない言い訳（コード挙動と矛盾するコメント、問題の存在を認めつつ放置する記述）を検出する。静的に確定する AST / 言い訳コメント違反は `comment-auditor` が直接所見として出力し、コメントが隠している **疑わしい隠れ欠陥** は `candidate_repro`（再現コマンド案）として出力する。`candidate_repro` は `adversary-breaker`（`read-and-verify`）が使い捨て Worktree で実行し、再現できた場合のみ `run_proof` を付けた生存所見になる（§5.1、再現不能は `DROPPED_UNPROVEN`）。
- **承認済み抑制**: 抑制が真に必要な場合は理由・期限・追跡 ID 付きで `CODEOWNERS` 保護下の許可リストに人間 PR で登録したもののみ許可する（ガバナンス規約は [05](./05-security-and-governance.md) §6）。

### 5.3 Planted-Mutation `GateCalibration`（INV-27 `MUST`）

- 新規・変更された決定論ゲート（テスト・`@ast-grep` 規則・OPA ポリシー・SQL 検証・TLA+ / Lean 検査）は、対象コードへ人工ミュータント（境界値反転・条件削除・権限チェック除去等）を植えた状態で **赤になること** を証明して初めて有効ゲートとして計上する。証明レシートの SHA-256 を `mutation_proof_sha256` として証跡に記録し、診断出力の最上位 `gate_calibration_verified` に較正済みか否かを返す。
- ミュータントを検知できないゲートは `UNCALIBRATED_GATE`（`blocking: true`）とし、G1（`AC-*` 実証）の根拠に使えない。TLA+ / Lean は `forge domain model-check <spec> --mutations <file>` で同等の感度証明を行い、平易な Mermaid 状態図を `forge trail-audit` と Dashboard へ供給する。
- ミュータントは使い捨て Worktree 内でのみ適用し、検証前後で本体ツリーの `computeWorktreeStateDigest(cwd)` が一致することを確認する（本体ツリーへの混入は `BLOCKED`）。

### 5.4 Cross-Vendor Decision Trail Audit（`decisions.tsv` ＋ `forge trail-audit` — INV-28 `MUST`）

- **監査タイミング**: 無人 `overdrive` 実行（`--loop`・`autopilot-*`）は `READY_TO_SHIP → DELIVERED` の前に、実装者と別系統モデルの `wfi-auditor-b` または `adversary-breaker` が `decisions.tsv` を生セッショントランスクリプトおよび git コミット列と突合する。
- **突合規則**: ①トランスクリプトに存在するが TSV にない判断、②TSV の `evidence` が指すファイル／コミットが存在しない行、③`result` とコマンドの実終了コードの不一致、を検出したら既存行を変更せず **superseding 行を追記** し、`attention_flags[]` に記録する。結果は `trail_audit`（`{ reviewed_by_model, verified_rows, attention_flags[], audit_status, audited_run_ids[], decisions_tsv_sha256, transcript_sha256, audited_at }`、`audit_status` は `"VERIFIED" | "DEGRADED_SINGLE_VENDOR" | "UNAUDITED" | "GAP_DETECTED"`）として Dashboard View 6 に供給する（[design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §3.4）。
- **`forge trail-audit [--since-last]`**: 上記監査結果・`attention_flags[]`・Visual Verify スクリーンショット・`forge domain model-check` 状態図を Read-Only で 1 枚の朝会ブリーフに要約する（ファイル書込は `.forge/evidence/` の自レシートのみ）。

---

## 6. バグ診断（`forge diagnose`）・差分リビルド（`--mode rebuild`）・自己修復診断

- **`forge diagnose`**: 「赤になる単一再現コマンドを作る前に仮説を立てない」5 フェーズ規律を実行し、2 回以上再発した不具合を自動で `forge retro` 候補へ連携する。`--attack-premise` は §3.3 の前提反証プローブ専用モード。
- **`forge measure`**: `--metric` コマンドを凍結（ハッシュ固定）し、着手前に `--min-runs <N>` 回の無変更実行でノイズ幅を測る。各反復は 1 変更のみ、`median of N` がノイズ幅を超えて `--target` 方向に改善した場合のみコミットし、それ以外は自 Worktree 内で即時破棄して `decisions.tsv` に記録する。ベンチ本体・判定スクリプトの変更は Anti-Tampering（`BLOCKED`）。
- **`forge ship --mode rebuild`**: Characterization Test ＋改修前後 Differential 検証＋NFR 予算検証を強制する。
- **自己修復型構造化診断**: 全検証器が [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json) に従い `code`, `severity`, `engine`, `file`, `line`, `column`, `message`, `remediation`, `blocking` をシークレットスキャン通過後に返却する（`FAIL` 時は最低 1 件の `blocking: true` 必須 — `MUST`）。
