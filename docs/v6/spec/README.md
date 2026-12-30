# Forge Harness — 構想書・技術仕様書・基本設計書パッケージ (v6.0 — Overdrive Autonomous Verification Factory)

> **アーカイブ注記（v6.0 履歴資料）**: 本ディレクトリ配下の構想書・基本設計書・詳細仕様書は旧版 **v6.0**（固定コミット `5a94f7de4f27fbf7c6b6991d0697a34a3909eca2`）の記録です。現行の **v7.0.0** については [リポジトリ README](../../../README.md)・[ドキュメント一覧](../../README.md)・[v6 からの移行手順](../../migration.md) を参照してください。

> **可逆な作業は人間を待たずに自走し、実行で証明された証拠だけを信じ、不可逆な一方通行ドアでのみ止まる。**
> `cursor/plugins/pstack`（Lauren Tan — ランタイム翻訳）・`michael-denyer/pstack-claude`（`tools/forks.json` 宣言フォークによるコンパイル時翻訳）・Finatext「ハーネスは自作せよ」ほか 5 参照源（[00-concept.md](./00-concept.md) §2.0）の実践を批判的に統合し、決定論カーネル（5 スキル・状態レジャー・JSON Schema 10 本）の内側へ符号化した開発ハーネス。4 ホスト（Claude Code / OpenAI Codex / GitHub Copilot / Google Antigravity `agy`）× 3 OS（macOS / Linux / **Windows PowerShell 5.1 & 7 両対応**）対応。
> **構想書（1 本）・基本設計書（3 本）・詳細技術仕様書（11 本）・JSON Schema Draft 2020-12 定義（10 本）・本 README ＝全 26 ファイル** の実装直結パッケージ。

---

## 0. v6.0 の要点

| 項目 | 内容 |
|---|---|
| **実行モード** | `execution_mode: "overdrive"`（既定・自律完走）／`"governed"`（オプトイン・人間承認）。`overdrive` は `exit_predicate` を先に固定し、P1〜P6 PASS＋`forge doctor --isolation-preflight` PASS でカーネルが `autonomy_grant` を記録して `SPEC_APPROVED` 以降を人間待ちゼロで進む（Tier 0 は `SCOPING → SPEC_APPROVED`、Hotfix 精算は `HOTFIX_EXPEDITED → RECONCILING` で発行）。`BLOCKED` 進入で既存 grant は再利用不可となり、`forge unblock --reverify` が新しい `autonomy_grant` を発行した場合のみ復帰する |
| **Pre-Flight 隔離検査** | `forge doctor --isolation-preflight`：① ホスト Hook 登録＆ハッシュ信頼（不合格は `HOOK_BYPASS_DETECTED`）② 環境変数・`.env*` のライブ書込 DB／クラウド資格情報ゼロ（検出時 `UNISOLATED_LIVE_CREDENTIALS`、exit `2`）③ ネイティブカーネルサンドボックスのない OS（WSL2 / DevContainer 外の Windows）では `--internal`／DevContainer 実行または検証済み PreToolUse Hook＋ライブ書込資格情報ゼロ（[design/02](./design/02-host-and-os-compatibility-matrix.md) §1.3・[specs/05](./specs/05-security-and-governance.md) §2.0） |
| **出荷の到達点** | PR 作成・更新で `READY_TO_SHIP`（`autopilot-full` 以外はここで終了）。**`READY_TO_SHIP → DELIVERED` はターゲットブランチ上でマージコミット SHA を観測した時点でのみ**（`autopilot-full` のブランチ保護検証済み自動マージ、または人間マージ） |
| **不可逆ドア（両モードで物理停止）** | ① 本番 Cloud `apply` ② 非サンドボックス DB 書込 ③ 共有ブランチ `force-push` ④ 未同意 Egress ⑤ 破壊的削除 → `IRREVERSIBLE_BOUNDARY_PAUSE` |
| **Cloud CI（4 段階 OIDC ジョブ分離）** | Job 1a `synth`（非信頼 PR コード・`id-token: write` なし）→ Job 1b `attest`（信頼済み手順・PR コード実行ゼロ・`id-token: write`＋`attestations: write`・承認待ちなし `<env>-attest`＝Sigstore 署名専用でクラウド IAM の信頼対象外）→ Job 2 `preview`（`<env>-preview` **Prepare-Only**：AWS は ChangeSet 作成・参照・削除のみで `ExecuteChangeSet` を明示 `Deny`、Azure は `Reader`＋`whatIf/action`・`--validation-level ProviderNoRbac`）→ Job 3 `apply`（`<env>-apply` Required Reviewers・`autonomy_grant` では満たせない） |
| **検証の信頼基準** | Planted-Mutation で感度を証明したゲートのみ合格証拠に数える／`forge prove-findings` は `run_proof` のない指摘を `DROPPED_UNPROVEN` として破棄／同一ゲート 2 連敗で `PREMISE_ATTACK_REQUIRED` |
| **役割エージェント** | **10 役割**（下表） |
| **不変条件** | **28 不変条件（INV-01〜28）**。トレーサビリティ表は [specs/07](./specs/07-verification-and-acceptance.md) |
| **スキル** | 最小 5 本（`forge-workflow` / `forge-domain` / `forge-sql` / `forge-cloud-azure` / `forge-cloud-aws`）。AI による `AGENTS.md` / `SKILL.md` 長文追記は禁止し、`forge ablate` で無寄与散文を削除 |
| **ランタイム** | Node.js `>= 24.22.3`／推奨 `>= 26.13.1` ＋ TypeScript 7.0 GA |

### 0.1 v6.0 新コマンド

| コマンド | 役割 | 終了コード |
|---|---|---|
| `forge overdrive "<goal>" [--playbook auto\|feature\|bugfix\|refactor\|hillclimb\|autopilot-stack\|autopilot-full\|figure-it-out] [--loop <interval>]` | 自律完走ルーター。`forge doctor --isolation-preflight` 通過後、スコーピング→試作→DDD→UI→SQL→Cloud synth→実装→interrogate→reconcile→Merge-Ready PR（`READY_TO_SHIP`） | `0 / 1 / 2 / 3` |
| `forge doctor --isolation-preflight` | `autonomy_grant` 発行前の隔離検査（Hook 登録＆ハッシュ信頼・ライブ書込資格情報ゼロ・非サンドボックス OS での `--internal`／DevContainer 要求）。不合格は `HOOK_BYPASS_DETECTED` / `UNISOLATED_LIVE_CREDENTIALS` | `0 / 1 / 2` |
| `forge unblock <CHG-NNN> --reverify` | `BLOCKED` からの復帰。`exit_predicate`・`head_sha`・`forge doctor --isolation-preflight` を再検証し、`overdrive` では新しい `autonomy_grant`（`granted_at` 更新）を発行して `BLOCKED → SELF_CHECKING` / `BLOCKED → RECONCILING`（不合格なら `BLOCKED` 維持、再計画は `BLOCKED → SCOPING`） | `0 / 1 / 2` |
| `forge compare "<question-or-design>" [--candidates <2..3>]` | 2〜3 案を使い捨て Worktree で並列試作し、`OQ-*` を人間への質問ではなく測定で決着 | `0 / 1 / 2` |
| `forge prove-findings [--scope <diff\|files>]` | 異系統モデルの敵対的破壊テスト。`run_proof` 付き所見のみ残す | `0 / 1 / 2` |
| `forge measure --metric "<cmd>" --target "<predicate>" [--min-runs <N>]` | 固定ベンチ（median of N）に対する 1 変更 1 計測の最適化ループ。改善のみコミット、非改善は即 revert | `0 / 1 / 2` |
| `forge ablate [--target <skill-or-doc>]` | Full / Domain-only / Minimal の 3 アーム盲検アブレーション＋ファイル参照監査で無寄与散文を特定 | `0 / 1 / 2` |
| `forge domain model-check <spec.tla\|file.lean> [--theorem <name>] [--view <file>] [--mutations <file>]` | TLA+ / Lean 4 を運用者語彙の Mermaid に変換＋植込み変異で検査感度を証明 | `0 / 1 / 2` |
| `forge trail-audit [--since-last]` | Read-Only 朝報。`decisions.tsv` を生トランスクリプトと異系統監査し `Attention` を提示 | `0 / 1 / 2` |
| `forge diagnose <symptom> [--attack-premise]` | 5 フェーズ診断。`--attack-premise` で前提反証プローブを `premise_checks[]` に記録 | `0 / 1 / 2` |
| `forge domain lock --overdrive` | validate＋2 視点 review PASS で `Verified-Locked`＋`lock_proof`（人間承認不要） | `0 / 1 / 2` |

### 0.2 10 役割エージェント（全て隔離 Fresh-Context）

| 役割 | アクセス | Copilot `.github/agents/*.agent.md` `tools` | 担当 |
|---|---|---|---|
| `spec-reviewer-a` / `spec-reviewer-b` | `read-only` | `['read', 'search']` | 仕様評価 P1〜P6 |
| `gate-evaluator-a` / `gate-evaluator-b` | `read-and-verify` | `['read', 'search', 'execute']` | 実装ゲート G1〜G5＋Visual |
| `domain-reviewer-a` / `domain-reviewer-b` | `read-only` | `['read', 'search']` | Domain Review 2 視点（`lock_proof.reviewer_verdicts_sha256` の源泉） |
| `wfi-auditor-a` / `wfi-auditor-b` | `read-only` | `['read', 'search']` | WFI 2 サイクル監査（`b` は `decisions.tsv` 異系統監査も担当） |
| `adversary-breaker` | `read-and-verify` | `['read', 'search', 'execute']` | `forge prove-findings` の破壊再現を使い捨て Worktree で実行し `run_proof` を生成 |
| `comment-auditor` | `read-only` | `['read', 'search']` | Anti-Alibi：言い訳コメント・コメントアウト死骸・未承認 `@ts-ignore` / `eslint-disable` の検出と、隠れた欠陥の `candidate_repro` 提出（実行再現は `adversary-breaker`） |

- `read-and-verify` の `execute` は隔離 Worktree 内の検証実行に限定し、全ホスト共通で実行前後の `computeWorktreeStateDigest(cwd)`（[design/02](./design/02-host-and-os-compatibility-matrix.md) §2.2）完全一致を検証する。Codex の評価者は `codex exec --sandbox read-only -c 'approval_policy="never"'` で分離起動する（[specs/06](./specs/06-host-adapters-and-packaging.md) §1.2）。

### 0.3 v6.0 の不変条件（INV-01〜28 — INV-01 は改訂、INV-26〜28 は新設、INV-02〜25 は継承）

全 28 項目の正本（規定仕様書・機械検証手段）は [specs/07](./specs/07-verification-and-acceptance.md) §2。v6.0 で改訂・新設した項目の要旨：

| ID | 内容（[specs/07](./specs/07-verification-and-acceptance.md) §2 と同義） |
|---|---|
| **INV-01（改訂）** | 実行モード別の承認境界分離：`overdrive` は自律 `AutonomyGrant`＋反証可能 `ExitPredicate`＋不可逆一方通行ドアでの物理停止、`governed` は暗号学的／PR 人間承認。両モード共通でエージェントは人間承認を偽造せず、不可逆 Plane 3 ゲートを迂回しない |
| **INV-03（v6.0 強化）** | Fresh-Context 独立 Evaluator：会話履歴非共有・`read-only` / `read-and-verify` 物理強制・Codex `codex exec --sandbox read-only -c 'approval_policy="never"'`・実行前後の `computeWorktreeStateDigest` 一致 |
| **INV-14（v6.0 強化）** | WFI 2 サイクル独立監査：`auditor-a` / `b` 生出力非共有・Cycle 1 `PASS` 必須・試行 3 の `NEEDS_REVISION` または任意の `BLOCKED` で `Human-Blocked`・本文ハッシュガード・`Approved` 以降は PASS の `cycle2_audit` 必須 |
| **INV-22（v6.0 強化）** | ベンダー公式プラグイン・MCP への非依存＋任意利用時の MCP 書込境界 3 重防御（Cloud Read-Only IAM/RBAC・4 ホスト正規化 Hook・CI OIDC ジョブ分離：Job 1a `synth` 無 OIDC／Job 1b `attest` 信頼済み署名／Job 2 Prepare-Only `preview`／Job 3 `apply`） |
| **INV-26（新設）** | `Overdrive Mode` 完全自走＆不可逆境界ガード：人間 `Approved` 待ちを全廃し、`ExitPredicate`・`forge compare` 自己解決・`Patch-ID` 最小再検証・`stuck_after_ms` 副作用生存監視で PR 完了まで無停止自走しつつ、本番 Cloud `apply`・本番 DB・共有ブランチ `force-push` 等の不可逆操作のみ物理境界で停止 |
| **INV-27（新設）** | Planted-Mutation ゲート感度証明＆Run-Proven 敵対的 Interrogation＆Anti-Alibi 衛生：未較正ゲートは合格根拠にしない、`run_proof` のない指摘は全破棄、`comment-auditor`＆`@ast-grep` が言い訳コメント・未承認抑制を遮断 |
| **INV-28（新設）** | Attack-the-Premise 2 連敗ガード・改ざん防止 `decisions.tsv` 異系統モデル監査・`forge ablate` 盲検プロンプト削減（AI による `AGENTS.md` / `SKILL.md` 長文追記の禁止を含む） |

---

## 1. ドキュメント構成と読書順

### エントリ・構想書
| ファイル | 内容 | 対象読者 |
|---|---|---|
| [README.md](./README.md) | 本ファイル。v6.0 要点・新コマンド・10 役割・追加不変条件・全 26 ファイル索引・依存マップ・規範用語 | 全員（最初に読む） |
| [00-concept.md](./00-concept.md) | 構想書：先行事例（`pstack` / `pstack-claude` / Finatext）の批判的統合、7 設計原則、`overdrive` / `governed` 実行モード比較、Day 1〜Day 2+ 循環、ハーネス自身の DDD（Context Map・ユビキタス言語・7 集約）、3 プレーン構成（Plane 3＝Irreversible Delivery & Optional Governed Plane）、Phase 0〜3 | 意思決定者・アーキテクト・全員 |

### 基本設計書（`design/` — 全 3 本・実装直結）
| ファイル | 領域 | 主な設計内容 |
|---|---|---|
| [design/01-system-architecture-and-modules.md](./design/01-system-architecture-and-modules.md) | 基本設計書 I：全体構造＆モジュール | Functional Core / Imperative Shell、`forge overdrive` ルーター・`ExitPredicate` 評価器・`interrogate/`・`Patch-ID` Restack 追跡のモジュール構成、変更単位レジャー（`state.json`）＆`decisions.tsv` の Git 管理ポリシー、10 役割と担当コマンド、Node 24/26 分岐 PreToolUse 直接起動＋4 ホスト ACL、Win32/POSIX Stale ロック回復、統一終了コード（`0/1/2/3/78`） |
| [design/02-host-and-os-compatibility-matrix.md](./design/02-host-and-os-compatibility-matrix.md) | 基本設計書 II：4 ホスト × 3 OS 差分＆互換性 | Claude Code / OpenAI Codex / GitHub Copilot / Antigravity `agy` × macOS / Linux / Windows の実仕様差分（Antigravity `exit 0` JSON 拒否・Codex `codex exec --sandbox read-only -c 'approval_policy="never"'`＆ハッシュ信頼＆`apply_patch`・Copilot `<server>-<tool>` MCP 名＆`permissionDecisionReason`・Claude `Bash\|PowerShell` マッチャ）、`/loop`・非対話起動による `overdrive` 夜間実行と異系統モデル相互監査、`forge doctor --isolation-preflight`（§1.3）、正準 `computeWorktreeStateDigest(cwd)`＆役割別 Watchdog（§2.2）、**Windows PowerShell 5.1 & 7 両対応 6 原則**（Hook ランチャー `& node ".forge/hooks/entry.mjs"; exit $LASTEXITCODE`）、Fail-Closed フォールバック、Cursor 互換注記 |
| [design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md](./design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) | 基本設計書 III：公式ツールキット・CI OIDC・UI・DADS ダッシュボード | 任意利用時の AWS Managed MCP（`aws:ViaAWSMCPService` + `--read-only`）vs OSS MCP（`READ_OPERATIONS_ONLY=true`）＆ Azure `@azure/mcp --read-only` 3 重防御、CI OIDC 4 段階ジョブ分離（Job 1a `synth` / Job 1b `attest` / Job 2 `preview` Prepare-Only / Job 3 `apply` — `apply` は `IRREVERSIBLE_BOUNDARY_PAUSE`・`autonomy_grant` 無効）、UI パイプライン、公式 DADS `@digital-go-jp/design-tokens@2.1.0` 準拠 7 ビュー（View 6 に `decisions.tsv`＆`trail_audit` 表示）・厳格 CSP（`connect-src 'self'`） |

### 詳細技術仕様書（`specs/` — 全 11 本）
| ファイル | 領域 / Bounded Context | 主な規定内容 |
|---|---|---|
| [specs/01-core-kernel.md](./specs/01-core-kernel.md) | Workflow & Evaluation Core | Node `24.22.3+` / `26.13.1+` + TS 7.0 単一ランタイム、`forge` 全 CLI 正本（`overdrive` / `compare` / `prove-findings` / `measure` / `ablate` / `domain model-check` / `trail-audit` 含む）、`execution_mode` 別の完全状態マシン（`autonomy_grant` vs `approval`・`forge doctor --isolation-preflight`・`forge unblock --reverify` による新 grant 発行・マージコミット SHA 観測時のみ `READY_TO_SHIP → DELIVERED`）、`ExitPredicate`、Attack the Premise、Risk Lanes、多層独立評価ループ（P1〜P6 / G1〜G5・鮮度ハッシュ・Visual Verify）、`diagnose`、`--mode rebuild` |
| [specs/02-pack-ddd.md](./specs/02-pack-ddd.md) | Domain Modeling (`pack-ddd`) | 戦略的 DDD 3 ティア（Lite/Standard/Full）、Canonical Domain Graph（`domain.yaml`）、`Verified-Locked`（`lock_proof`）vs `Locked`（人間承認）、Domain Review Loop、Concept Test の `forge compare` 決着、`forge domain model-check`＋植込み変異感度証明、`forge domain diff`＆下流 `STALE` 波及 |
| [specs/03-pack-sql.md](./specs/03-pack-sql.md) | Data Evolution (`pack-sql`) | PG / MSSQL / MySQL、Single Migration Owner、Docker `--internal` 隔離実機検証＋Digest 固定イメージ、植込み変異ゲート較正（`GATE_INSENSITIVE`）、非トランザクション DDL、Flyway JSON `validate` exit 0 対策、Data Patch、`UNKNOWN` 観測、非サンドボックス書込は `forge sql handoff`（不可逆ドア） |
| [specs/04-pack-cloud.md](./specs/04-pack-cloud.md) | Cloud Delivery (`pack-cloud`) | ベンダー公式プラグイン・MCP に依存しない手順、生成 CI の Action の SHA 固定、ホスト正規化 Read-Only Allowlist、再計画復帰付き `ALLOWED_CLOUD_TRANSITIONS`、3 条件 Apply ガード（`autonomy_grant` では満たせない）、同一 ChangeSet `execute-change-set`、Brownfield 保護＆定期 Live Drift、CI OIDC 4 段階ジョブ分離（Job 1a `synth` / Job 1b `attest` / Job 2 `preview` Prepare-Only / Job 3 `apply`） |
| [specs/05-security-and-governance.md](./specs/05-security-and-governance.md) | Safety Boundary & Governance | `forge doctor --isolation-preflight`（`HOOK_BYPASS_DETECTED` / `UNISOLATED_LIVE_CREDENTIALS`）と境界別防御責務、PreToolUse 制御面全保護＋Node `--permission`（Seatbelt）、Evaluator の `computeWorktreeStateDigest` 無変更検証、不可逆ドア 5 種の物理遮断、承認偽装禁止、`git diff` Anti-Tampering、Anti-Alibi 衛生、Hotfix 不変ガード＆72h 超過時全非 Hotfix ブロック、`SAFE_TOOL_ENV_ALLOWLIST`（PS 5.1/7 対応）、Egress Consent、Slopsquatting（14 日／Provenance）、シークレットスキャナ |
| [specs/06-host-adapters-and-packaging.md](./specs/06-host-adapters-and-packaging.md) | Host Integration & Packaging | `forge.manifest.json`（`execution.defaultExecutionMode`）＋6 ブロック `agents/*.agent.yaml`（**10 役割**）→ 4 ホスト実パス自動生成（`forge manifest sync --check`）、PS 5.1/7 Hook ランチャー（`; exit $LASTEXITCODE`）、Codex `codex exec --sandbox read-only -c 'approval_policy="never"'`、Copilot `tools` の `read-only` / `read-and-verify` 分割、最小 5 スキル、`verify-<app>` Feature Map（`features/*.md`＋`.mutations`）スキルのオンデマンド生成、`AGENTS.md` 一本化（バイト一致 `copilot-instructions.md`・シャドーイング/加算重複検知）、ローカル Compile Cache、`forge doctor` |
| [specs/07-verification-and-acceptance.md](./specs/07-verification-and-acceptance.md) | Self-Verification & DoD | 5 層自己検証ピラミッド（全 10 スキーマ・7 集約・Forge CI TLA+ 固定 SHA）、**28 不変条件トレーサビリティ表（INV-01〜28）**、Phase 0〜3 完了定義（`overdrive` 完走・Windows PS 5.1/7・UI・DADS ダッシュボード含む）、運用 KPI |
| [specs/08-meta-harness-and-self-improvement.md](./specs/08-meta-harness-and-self-improvement.md) | Self-Improvement Meta-Harness | OTel GenAI / Factory Metrics、Workflow Retrospective（2 回再発・0 件正常・却下記録・インシデント取込）、WFI 2 軸状態マシン＆2 サイクル独立監査（1 始まり `audit_attempt`・`cycle2_audit` 受領証）、`overdrive-deterministic-gate`（Tier 1 のみ）vs `human-pr`、Tier 1 は承認経路を問わず `mutation_proof_sha256`・Tier 3/4 は `ablation_scorecard_ref` 必須、AI Prose Write-Ban、`forge ablate` 盲検剪定、`forge measure`、`decisions.tsv` 異系統監査、TIA、Self-Fitness |
| [specs/09-sdd-forge-diff-and-nfr.md](./specs/09-sdd-forge-diff-and-nfr.md) | 先行事例比較＆非機能要件 | 旧 `sdd-forge v2.3.0` 全機能の採否マトリクス、`pstack` / `pstack-claude` / Finatext 方式との採否・超越点、ISO/IEC 25010 準拠 NFR 定量対比（キャッシュ効率・性能・多層セキュリティ・3 OS + PS 5.1/7 移植性・変更容易性・MTTR・自己進化性） |
| [specs/10-day2-evolution-amendment-and-bugfix.md](./specs/10-day2-evolution-amendment-and-bugfix.md) | Day 2+ 継続進化・改訂・修正 | Living System Spec（コア 4 層＋`design-system/`）vs Change Delta 二層モデル、`execution_mode` 別の `ALLOWED_CHANGE_TRANSITIONS`、4 層欠陥トリアージ、`forge reconcile --prepare` PR 内原子統合、Blast-Radius＆`patch_identity` リベース再検証、Break-Glass Hotfix＋72h 精算（`change.yaml` 単一正本）、4 層ドリフト監視 |
| [specs/11-ui-design-and-status-dashboard.md](./specs/11-ui-design-and-status-dashboard.md) | UI 設計＆DADS 進捗ダッシュボード | UI 設計の標準フロー統合（`design-system/`・公式 DADS `@digital-go-jp/design-tokens@2.1.0`・4 状態モック・Web Visual Verify・G5）、DADS 準拠 Jira 風 7 ビュー Read-Only ダッシュボード（`UNKNOWN`/`FAILED`/`BLOCKED` ピン留め・`execution_mode` 表示・`trail_audit` の `Attention` 表示・ChatGPT Sites / Claude Artifacts / Antigravity / GitHub GHEC Pages） |

### 機械可読 JSON Schema 定義（`schemas/` — Draft 2020-12・`additionalProperties: false`・`validateFormats: true`・全 10 本）
| スキーマ | 用途（v6.0 の主な追加） | 参照元仕様 |
|---|---|---|
| [schemas/forge-manifest.schema.json](./schemas/forge-manifest.schema.json) | 4 ホスト＋**10 役割エージェント**（`minItems: 10`＋役割別 `access` の `contains` 強制）＋5 スキル（`minItems: 5`＋`contains`）＋`runtime.allowSingleVendorFallback`＋Hook 直接起動＋Node `24.22.3+`/`26.13.1+` の単一正本マニフェスト（`execution.defaultExecutionMode`） | [06](./specs/06-host-adapters-and-packaging.md) |
| [schemas/workflow-ledger.schema.json](./schemas/workflow-ledger.schema.json) | 変更単位イベントソーシング状態レジャー（`changes/CHG-NNN/state.json`）。`execution_mode` 必須、`overdrive` は `exit_predicate`＋`autonomy_grant`、`governed` は `approval`；`consecutive_same_gate_failures`・`premise_checks`・`patch_identity`（`merge_tree_sha`）・`history[].evidence_sha256` | [01](./specs/01-core-kernel.md) |
| [schemas/change-request.schema.json](./schemas/change-request.schema.json) | Day 2+ 変更差分集約（仕様改訂・4 層欠陥バグ修正・Hotfix 72h 精算負債唯一 SSOT・改善・廃止）。`execution_mode` 必須、`decision_trail_path`、`hotfix_severity`（`SEV1` / `SEV2`） | [10](./specs/10-day2-evolution-amendment-and-bugfix.md) |
| [schemas/domain-graph.schema.json](./schemas/domain-graph.schema.json) | Canonical Domain Graph（`domain/domain.yaml`・3 ティア条件制約）。`Verified-Locked`＋`lock_proof`（自律）／`Locked`＋`approval`（人間） | [02](./specs/02-pack-ddd.md) |
| [schemas/sql-contract.schema.json](./schemas/sql-contract.schema.json) | SQL 開発契約（Digest 固定コンテナ・非トランザクション DDL・性能/回復制約）。`mutation_check_ref` | [03](./specs/03-pack-sql.md) |
| [schemas/cloud-intent.schema.json](./schemas/cloud-intent.schema.json) | 最小 5 項目クラウド意図宣言（`infra/**/cloud-intent.yaml`） | [04](./specs/04-pack-cloud.md) |
| [schemas/cloud-receipt.schema.json](./schemas/cloud-receipt.schema.json) | カーネル自動導出クラウド証跡（Plan / Preview / Apply / Observation 状態束縛）。`cloud_state` 別条件付き必須（`PREVIEW_READY` の `preview_sha256` 等・`BLOCKED` / `FAILED` の `failure_reason`）。`apply` の `approval_ref` は両モード必須 | [04](./specs/04-pack-cloud.md) |
| [schemas/diagnostic-result.schema.json](./schemas/diagnostic-result.schema.json) | 全検証器・評価者・`forge prove-findings` 共通の構造化診断（`status`↔`exit_code`・`FAIL` 時 `blocking` 束縛）。`source_command`（`interrogate` 時は全 `findings[]` に `run_proof`＋`blocking: true`）・`dropped_unproven_count`・`gate_calibration_verified` | [01](./specs/01-core-kernel.md) |
| [schemas/improvement-proposal.schema.json](./schemas/improvement-proposal.schema.json) | 自己改善提案（WFI）2 軸状態マシン・`category`↔`promotion_tier` 束縛・2 サイクル独立監査。`approval.mechanism`（`human-pr` / `overdrive-deterministic-gate`）・`mutation_proof_sha256`（Tier 1 必須）・`ablation_scorecard_ref`（Tier 3/4 必須）・`cycle2_audit` | [08](./specs/08-meta-harness-and-self-improvement.md) |
| [schemas/status-dashboard.schema.json](./schemas/status-dashboard.schema.json) | DADS 準拠 Jira 風 7 ビュー Read-Only 進捗ダッシュボード（`WorkflowState` 厳格束縛）。`items[].execution_mode`・`items[].autonomy_grant_active`・`items[].trail_audit_status`・拡張 `trail_audit` | [11](./specs/11-ui-design-and-status-dashboard.md) |

---

## 2. 構想・仕様・基本設計 全体依存マップ

```mermaid
flowchart TD
    C["00-concept.md (構想書 v6.0: Overdrive Mode + 先行事例統合)"]
    S9["specs/09 (先行事例比較 + NFR)"]
    S1["specs/01 (Core + overdrive 状態マシン + 多層評価)"]
    S2["specs/02 (DDD + Verified-Locked)"]
    S3["specs/03 (SQL + 変異較正)"]
    S4["specs/04 (Cloud + Azure/AWS Toolkit)"]
    S5["specs/05 (Security + 不可逆ドア)"]
    S6["specs/06 (4ホスト生成 + 10役割)"]
    S8["specs/08 (自己改善Meta + ablate)"]
    S10["specs/10 (Day2+改訂・修正)"]
    S11["specs/11 (UI設計 + DADSダッシュボード)"]
    S7["specs/07 (自己検証 + INV-01..28)"]
    SCH["schemas/ (JSON Schema 10本)"]

    D1["design/01 (基本設計I: モジュール・状態遷移・CLI)"]
    D2["design/02 (基本設計II: 4ホスト x 3OS・PS5.1/7差分)"]
    D3["design/03 (基本設計III: Cloud Toolkit + OIDC + UI + DADS)"]

    C --> S1 & S4 & S5 & S9 & S10 & S11
    S1 --> D1
    S5 --> D1
    S8 --> D1
    S10 --> D1
    S6 --> D2
    S5 --> D2
    S11 --> D2
    S4 --> D3
    S11 --> D3
    S2 --> S3 & S4 & S11
    S1 & S2 & S3 & S4 & S6 & S8 & S10 & S11 --> SCH
    D1 & D2 & D3 & SCH --> S7
```

---

## 3. 規範用語（RFC 2119 準拠）

- **`MUST` / `MUST NOT`**: 絶対要件。例外なく機械的検証（Hook・CI・Schema・テスト）で強制しなければならない。
- **`SHOULD` / `SHOULD NOT`**: 推奨要件。逸脱する場合は明示的な理由記録（ADR または期限付き Waiver）が必要。
- **`MAY`**: 任意要件。導入プロジェクトまたはアダプタ実装の判断で採否を決定できる。
