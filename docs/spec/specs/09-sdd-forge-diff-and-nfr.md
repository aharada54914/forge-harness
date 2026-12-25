# 09. `sdd-forge v2.3.0` / `pstack` / DIY Harness vs `Forge Harness v6.0` 完全比較・批判的考察＆非機能要件（NFR）仕様書

- **文書ID**: `FORGE-SPEC-09`
- **目的**: ① 前身の内部リファレンス実装 `sdd-forge v2.3.0`、② 上流 `cursor/plugins/pstack`（Lauren Tan `@poteto`；Cursor 向け原典）と、その移植版 `michael-denyer/pstack-claude`（`open-pstack`；Claude Code ほか多ホスト向けポート）、③ 組織別の純粋 DIY 最小ハーネス（Finatext / Nowcast CTO 記事「コーディングエージェントのハーネスは自作せよ（このように）」）と、④ `Forge Harness v6.0` を、自律性・プロンプト肥大 vs 決定論強制・検証の厳密さ・エンタープライズ Domain / SQL / Cloud 安全性・移植性の軸で批判的に比較し、採用・進化・委譲・廃止の判断根拠と ISO/IEC 25010 準拠の非機能要件（NFR）を一望可能にする。
- **依存**: [00-concept.md](../00-concept.md) および `specs/01`〜`11`, `design/01`〜`03`

> [!NOTE]
> 本文中の比較表内における `ADR-0046` / `ADR-0054` / `ADR-0055` / `ADR-0056` の表記は、比較元である旧 `sdd-forge v2.3.0` リポジトリ内の歴史的設計記録を指す（`Forge Harness v6.0` 側の正式仕様はすべて本パッケージ内の `specs/`・`design/`・`schemas/` に単体完結で定義されている）。`@poteto` および `pstack` の `/poteto-mode` は外部先行事例の固有名詞としてのみ引用しており、`Forge Harness v6.0` 側の対応機能は **`Overdrive Mode`（`forge overdrive`、`execution_mode: "overdrive"`）** である。`pstack` 系・Finatext 記事に関する記述は、§0.0 の参照源を 2026-12-05 時点で取得した内容に基づく。**確認済みの成果物事実**（§0.0.2）と **Forge 側の設計判断・評価**（§0.1 以降の「構造的限界」「判断理由」等）を区別して読むこと。後者は Forge の設計根拠であり、各プロジェクトの将来版を拘束・断定するものではない。

---

## 0.0 参照源と確認済み事実

### 0.0.1 参照源（5 件）

| # | 参照源 | URL | 種別 |
|---|---|---|---|
| S1 | `cursor/plugins` リポジトリの `pstack`（Lauren Tan `@poteto`、Cursor 向け上流原典） | <https://github.com/cursor/plugins/tree/main/pstack> | OSS リポジトリ |
| S2 | `michael-denyer/pstack-claude`（`open-pstack`、上流 `pstack` の多ホスト移植版） | <https://github.com/michael-denyer/pstack-claude> | OSS リポジトリ |
| S3 | AI Engineer 講演 "All Code Is Slop (Except Mine)"（Lauren Tan） | <https://www.youtube.com/watch?v=O_zcc6Xl12g> | 講演動画 |
| S4 | `sc30gsw` Zenn Book "Cursor pstack: build the environment behind 2,500 agent PRs a month" | <https://zenn.dev/sc30gsw/books/7ff701b9811d04> | 技術書（Web） |
| S5 | Finatext / Nowcast CTO 隅田氏「コーディングエージェントのハーネスは自作せよ（このように）」 | <https://zenn.dev/finatext/articles/5f8e8dc8a4bc41> | 技術記事 |

### 0.0.2 確認済みの成果物事実（Confirmed Artifact Facts）

| 事実 | 出典 |
|---|---|
| 上流 `pstack` は Markdown 中心の構成で、`pstack/` 配下の Markdown は 80 超（取得時点で約 160 ファイル。うち `skills/` 配下 134、`SKILL.md` 63）。入口は `/poteto-mode` とそのプレイブック群 | S1 |
| 上流 `pstack` の Claude Code 対応は、Cursor のツール名・機能名を **アダプタ文書（`docs/harness/claude-code.md`）で対応付け、実行時にエージェントがプロンプト上で解釈する** 方式（ランタイムのプロンプト内ツール名翻訳）。Claude Code 用には生成コピー（`harness/pstack/`）を CI で鮮度検査する | S1 |
| `pstack-claude` は Cursor → Claude Code 変換を **インストール前の同期・生成時に適用**する（`tools/sync.mjs` ＋置換表 `tools/substitutions.json`、独自フォークは `tools/forks.json` に宣言、未宣言フォークは同期失敗；生成器 `tools/generate.mjs --check` が CI で陳腐コピーを拒否）＝コンパイル時（事前インストール）翻訳。ランタイム構成は `bun`（`bun.lock`・`bunfig.toml`）を含む | S2 |
| 上流 `pstack` / `pstack-claude` のいずれにも、**JSON Schema で検証される状態レジャー、SQL の Testcontainers 隔離検証パック、Cloud IAM / CI OIDC 境界パックは存在しない** | S1, S2 |
| 月 2,500 エージェント PR 運用の前提は「目標ではなく整った環境」「エージェントではなく成果物を信じる」「検証を反復可能な仕組みにする」 | S4 |
| 講演の主題は Lauren Tan による "All Code Is Slop (Except Mine)"（AI Engineer） | S3 |
| リポジトリ非依存の最小ハーネスを組織ごとに自作し、ドメイン固有性に適合させる方針 | S5 |

上表以外の「限界」「破綻」「超越点」等の記述は、上記事実を前提にした **Forge の設計判断（Design Rationale）** である。

---

## 0. 4 系統の批判的比較マトリクス

### 0.1 比較対象の位置づけ

| 系統 | 中核思想 | 強み | 構造的限界 |
|---|---|---|---|
| **① Legacy SDD（`sdd-forge v2.3.0`）** | 仕様先行・多段人間承認・プラグイン分割 | P1〜P6 / G1〜G5 独立評価、WFI 2 サイクル監査、SQL / Cloud 安全不変条件 | 人間 `Approved` 待ちが各段で発生、8 プラグイン × 4 言語 × 12,512 ファイルの保守負債 |
| **② `pstack` / `pstack-claude`** | 「人間を待たせない」自走・検証に予算の 70%・成果物を信じエージェントを信じない | `/poteto-mode`、`interrogate`、`Statechart`、`Comment Sicko`、植込み変異（`.mutations` / `#567`）、`Patch-ID` 再スタック、`decisions.tsv` | 約 80 の Markdown スキル／プレイブック（自らの `/no-prose` 理想に反しコンパクション時に指示が漂流）、決定論的状態レジャー・JSON Schema 契約・SQL サンドボックス・Cloud IAM/OIDC 境界がゼロ、「計画を信じない」方針が多コンテキスト DDD・`expand-contract`・Brownfield IaC で破綻、`bun` / `perl` / POSIX symlink 依存 |
| **③ 純粋 DIY 最小ハーネス（Finatext 記事）** | リポジトリ非依存の最小カーネル＋組織固有パック、Bitter Lesson、理解負債ゼロ | ハーネスが設計者の頭に収まる、データエンジニアリング等ドメイン固有性への適合 | 検証済みカーネルなしで各組織がマルチホスト・Windows・MCP fail-open のセキュリティ欠陥を個別に再発させる |
| **④ `Forge Harness v6.0`** | ②の自走ワークフローを決定論的状態マシン・カーネル（< 500 ファイル・5 スキル）に封入し、①の安全保証と③の最小性を両立 | 下表参照 | 不可逆一方通行ドア（本番 `apply`・本番 DB 等）では意図的に停止する |

### 0.2 軸別比較

| 比較軸 | ① `sdd-forge v2.3.0` | ② `pstack` / `pstack-claude` | ③ 純粋 DIY | ④ `Forge Harness v6.0` |
|---|---|---|---|---|
| **自律性（人間待ち）** | Spec・Domain・Gate・Cloud 各段で人間 `Approved` 必須 → 夜間無人実行不可 | `/poteto-mode` で可逆作業は人間を待たない。停止条件は規約文書依存で機械強制なし | 組織次第（通常は都度承認） | **`execution_mode: "overdrive"` 既定**：`autonomy_grant` 記録で `SPEC_APPROVED` 以降を無停止遷移、`ExitPredicate` 必須（所要時間述語は `INVALID_DURATION_PREDICATE`）、`forge compare` で実証可能な `OQ-*` を自己解決、`domain.yaml` は `Verified-Locked`。不可逆 5 類型のみ Hook ＋ CI Environment で物理停止。`governed` で従来の人間承認も選択可 |
| **プロンプト肥大 vs 決定論強制** | 8 プラグイン・多数スキル、`AGENTS.md` 一時 346 行 | 80 超の Markdown スキル／プレイブックを LLM が都度解釈（事実 S1）。ホスト間翻訳は、上流 `pstack` が実行時のプロンプト内ツール名翻訳（アダプタ文書）、`pstack-claude` がインストール前のコンパイル時翻訳（`tools/sync.mjs`・`tools/substitutions.json`・`tools/forks.json`） | 小さいが根拠なく増減 | **5 スキル＋ < 500 TS ファイル**、`AGENTS.md <= 100 行` / `SKILL.md <= 80 行`、AI Prose Write-Ban、**`forge ablate` 3 アーム盲検で無寄与プロンプトを定期削除**、ホスト翻訳は `forge manifest sync --check` でコンパイル時 0 バイト差分 |
| **検証の厳密さ** | 独立評価 P1〜P6 / G1〜G5、TLA+ 自己検証。ゲート感度は未証明 | `interrogate` の多モデル攻撃、`Statechart`、`.mutations`。いずれもスキル文書規約で、レジャー・スキーマ束縛なし | 組織次第 | **Run-Proven `forge prove-findings`**（`run_proof` なし指摘は `DROPPED_UNPROVEN`）＋ **`forge domain model-check --mutations`**（TLA+ / Lean 4、`sorry`・独自 `axiom` 非隠蔽）＋ SQL / Cloud / UI の植込み変異較正（Gate Mutation Catch Rate = 100%）＋ **`comment-auditor` Anti-Alibi**（`@ast-grep/napi` で言い訳コメント・未承認 `@ts-ignore` / `eslint-disable` 遮断）＋ `PREMISE_ATTACK_REQUIRED` 2 連敗ガード |
| **Enterprise Domain / SQL / Cloud 安全性** | DDD 7 ステージ Markdown 正本、SQL はポリシー文書中心、Cloud は 18 項目手入力 | 対象外（「最良の仕様はコード」） | 組織が個別実装 | `domain.yaml` 単一正本＋データ分類伝搬、Testcontainers `--internal` 7 段階検証＋Flyway JSON 構造化判定＋`UNKNOWN` 観測、Cloud Read-Only IAM 3 重防御＋`ALLOWED_CLOUD_TRANSITIONS`＋同一 ChangeSet `execute-change-set`＋CI OIDC ジョブ分離（Job 1a `synth` 無 OIDC／Job 1b `attest`／Job 2 Prepare-Only `preview`／Job 3 `apply`） |
| **4 ホスト × 3 OS 移植性** | Node + Python + Bash + PowerShell 混在、Cloud CLI は WSL 必須 | `bun` + `perl` + POSIX symlink 依存、Windows ネイティブ非保証 | 組織次第（多くは単一ホスト） | **Node `24.22.3+`（推奨 `26.13.1+`）TS 7.0 単一ランタイム**、Claude Code / Codex / Antigravity / Copilot の 4 ホスト正規化 Hook、macOS / Linux / Windows PowerShell 5.1 & 7 両対応、`.agents/skills/` 経由で Cursor 等の Agent Skills ホストとも相互運用 |
| **監査可能性** | `factory-metrics.jsonl` + OTel GenAI | `decisions.tsv`・`/ketchup` 朝ブリーフ（同一モデル系統の自己申告） | 組織次第 | `changes/CHG-NNN/decisions.tsv`（原子追記・数式中和）を **異系統モデルが生トランスクリプト・Git コミットと突合**（`trail_audit.attention_flags[]`）、`forge trail-audit` で DADS ダッシュボード View 6 に表示 |

### 0.3 批判的考察（採用・昇華・棄却）

1. **`pstack` / AI Engineer 講演 / 月 2,500 エージェント PR 実践から採用・昇華したもの**: 可逆作業で人間を待たない自走（→ **`Overdrive Mode`（`forge overdrive`）** と `autonomy_grant`）、期間ではなく反証可能な終了述語（→ `exit_predicate`）、実証可能な分岐の試作決着（→ `forge compare`）、信頼の逆ピラミッド（有機的コードベース → 自己教示型型・Lint → ランタイム Feature Map ＆形式検証 → 最小限の散文）、Anti-Alibi 衛生（→ `comment-auditor`）、実行証明付き敵対レビュー（→ `forge prove-findings`）、科学的ループ（→ `forge measure`・`forge diagnose --attack-premise`・`decisions.tsv`・`forge trail-audit`）。
2. **`pstack` を越える点**: 上記ワークフローを Markdown の善意ではなく、`state.json` 遷移表・JSON Schema 条件付き必須・4 ホスト PreToolUse Hook で機械強制する。スキルは 5 個に固定し、追加の散文は `forge ablate` で寄与を証明できなければ削除する。
3. **`pstack-claude` から採用・昇華したもの**: 上流 `pstack` の実行時プロンプト内ツール名翻訳ではなく、`pstack-claude` が `tools/forks.json` で宣言したフォークと置換表を使ってインストール前に適用するコンパイル時マルチホスト翻訳（→ `forge manifest sync --check` で 0 バイト差分を CI 強制）、植込み変異ゲート較正（→ 全ゲート共通 `GateCalibration`）、`{ head_sha, base_sha, patch_id }` 追跡による再スタック無限ループ防止・副作用欠落によるサブエージェント停止検知（`stuck_after_ms`）・孤児 Worktree プロセス掃除・原子的な数式中和 TSV 追記。`bun` / `perl` / POSIX symlink 依存は Node TS ネイティブ実装へ置換する。
4. **Finatext 記事から採用・昇華したもの**: リポジトリ非依存カーネル＋組織固有パック（`pack-ddd` / `pack-sql` / `pack-cloud` / UI・DADS）の分離、Bitter Lesson と理解負債ゼロ（AI Prose Write-Ban）、定期的な盲検アブレーション。**棄却するもの**: 検証済みカーネルなしの完全自作。Forge は形式検証済み最小カーネル＋差し替え可能パック＋組込み `forge ablate` を提供し、各組織がセキュリティ欠陥を再発明しないようにする。
5. **`sdd-forge v2.3.0` から維持するもの**: P1〜P6 / G1〜G5 独立評価、WFI 2 サイクル監査、SQL / Cloud の安全不変条件。**棄却するもの**: 可逆作業に対する多段人間承認（`governed` モードとして任意選択に格下げ）。

---

## 1. `sdd-forge v2.3.0` との全機能・仕様の 1 対 1 比較マトリクス（採否と設計理由）

区分定義：
- **継承・進化**: `sdd-forge` の本質的価値を維持しつつ、フロンティアモデル時代の単一ランタイム／DDD 構造へ洗練。
- **新規導入**: 旧実装になかった決定論的検証・自動化をゼロベースで導入。
- **ホスト／モデルへ委譲**: フロンティアモデルおよびホスト標準機能の進化により、自前実装をやめ薄い契約のみ残す。
- **意図的廃止**: 過剰抽象化・多言語負債・コンテキスト汚染の要因と判断し削ぎ落とす。

### 1.1 コアワークフロー・評価ループ系

| 機能領域 | 旧 `sdd-forge v2.3.0` の実装 | `Forge Harness v6.0` の仕様 | 区分 | 判断理由 |
|---|---|---|---|---|
| **実行モード・承認モデル** | 仕様・ドメイン・ゲート各段で人間 `Approved` 必須 | **`execution_mode: "overdrive"`（既定）/ `"governed"`**。`overdrive` は `forge overdrive "<goal>" [--playbook <name>] [--loop <interval>]` で `exit_predicate` 必須・`autonomy_grant` 記録により無停止遷移、不可逆 5 類型のみ物理停止。`governed` は従来の人間承認（`github-pr-review` / `signed-tag` / `github-environment`） | **新規導入（中核）** | 可逆作業の人間待ちがスループットの主要ボトルネック。安全は承認の回数ではなく不可逆境界の物理強制と証拠の再計算可能性で担保する。 |
| **仕様化・着手** | `sdd-bootstrap`（`bootstrap`, `sdd-core-spec`, `sdd-adopt`, `investigate-codebase`, `research-sources`） | `forge init`＋`forge plan`（Risk-Adaptive Tier 0〜2 自動判定）＋探索はモデル標準能力＋`forge-workflow` スキル＋実証可能な `OQ-*` は `forge compare "<question-or-design>" [--candidates <2..3>]` で試作決着 | **継承・進化 ＋ 一部委譲** | フロンティアモデルはコード探索・一次ソース調査をネイティブにこなすため個別ラッパースキル群を統合し、仕様境界とリスク自動昇格に集中。人間への質問は純粋なプロダクト方針に限定。 |
| **着工前仕様レビュー** | `sdd-review-loop:spec-check`（統一 6 観点 `P1〜P6`・`single`/`dual-parallel`・`Review-Inputs-SHA256`） | `forge eval --phase spec`（**P1〜P6 Perspective Parity・鮮度ハッシュ・Tier 2 並列独立 2 体**をコア標準内蔵） | **継承・進化** | 着工前の仕様欠陥とレビュー中改ざん検知は最大 ROI のゲートのため完全継承し、別プラグイン分割を解消。 |
| **実装後独立評価ゲート** | `sdd-quality-loop:sdd-gate`（`run-sdd-gate.mjs` + 統一 5 観点 `G1〜G5`・`coverage.complete`・Tier 別 1/2 体） | `forge verify`（決定論センサー）＋ `forge eval --phase gate`（**G1〜G5 Perspective Parity・完全コンテキスト分離・Codex `codex exec --sandbox read-only -c 'approval_policy="never"'` 分離・実行前後の `computeWorktreeStateDigest` 一致強制**） | **継承・進化** | 自己採点防止の中核。会話履歴非共有とファイル無変更をプロンプト依存から OS/Hook/Git 物理強制へ格上げ。 |
| **敵対的レビュー** | なし（評価者の主観判定のみ） | **`forge prove-findings [--scope <diff\|files>]`**：異系統モデルの `adversary-breaker` が使い捨て Worktree で再現実行し、`run_proof` なし指摘を `DROPPED_UNPROVEN` で破棄 | **新規導入** | 実行で裏付けられない指摘はノイズとして修正ループを空転させるため、証拠付き指摘だけを残す。 |
| **チケット駆動最小修復** | `sdd-quality-loop:fix-by-review-ticket`（スコープ限定修復→単一タスク再検証） | `forge eval` 差し戻しループ＋`forge verify --ticket <id>`（構造化診断＋最小スコープ修復）＋同一ゲート 2 連敗で `PREMISE_ATTACK_REQUIRED` | **継承・進化** | 独立スキル起動の儀式を廃し、`EVALUATING → IMPLEMENTING` の標準遷移＋スコープ検証に統合。同じ前提での空転を機械的に止める。 |
| **視覚検証ループ** | `sdd-implementation:visual-verify-loop`（Playwright / Preview 最大 5 回・非ブロッキング） | `forge eval --phase visual`（Web UI スコープ時自動起動・最大 5 回・非ブロッキング証跡保存；デスクトップ UI は外部検証コマンド委譲） | **継承・進化** | 実画面検証は Web UI 品質に不可欠なため Evaluator の標準能力として統合。 |
| **UI 設計＆視覚検証** | `design-sync-loop`（Egress Consent）＋ `visual-verify-loop`（Playwright/WPF 最大 5 回） | **[11-ui-design-and-status-dashboard.md](./11-ui-design-and-status-dashboard.md) へ完全統合**: DDD → `design-system/`（W3C DTCG + 公式 DADS プリセット）→ 4 状態 HTML モック（`egress_consent` 制御付き任意外部連携・不在時は自動ローカルフォールバック）→ Living UI Spec → Visual Verify ＋ Runtime Feature Map（`verify-<app>`）＋ステートフル UI 性質ベースファジング → 独立 Gate G5 | **継承・統合強化** | UI 案件での設計〜実装〜視覚・a11y 検証の接続を明確化しつつ、非 UI 案件にはノイズを出さない自動トリガー設計。 |
| **Jira 風 DADS 進捗ダッシュボード** | `sdd-ship:status`（7 ビュー・Sites/Artifacts 配信・Python `dashboard-runtime.py` + `publish-dashboard.py`） | **`specs/11`＋`design/03` で正式継承・Node 単一ランタイム化**: 公式 `@digital-go-jp/design-tokens@2.1.0` 準拠 Jira 風 7 ビュー・厳格 CSP（`connect-src 'self'`）・`execution_mode` バッジ・View 6 `trail_audit`・親ホスト別安全配信（ChatGPT Sites / Claude Artifacts・MCP Apps / Antigravity / GitHub Step Summary・GHEC Private Pages） | **継承・進化** | Python デーモン依存と Atlassian 色混入を除去し、4 ホスト×3 OS で完全統一。無人実行の朝監査を同じ画面で確認可能に。 |
| **公式クラウドツールキット共存** | 旧 ADR-0046（共存方針・MCP 経由書込の Hook 制御境界を課題提起） | **`specs/04`＋`design/03` で解決**: 公式ツールは任意とし、依存しない。使う場合は `microsoft/azure-skills`＋`@azure/mcp --read-only`、および `aws/agent-toolkit-for-aws`（Managed MCP vs OSS MCP 2 モード分離）を活用し、**Cloud Read-Only IAM/RBAC（`aws:ViaAWSMCPService` Deny + `forge-ro`）＋4 ホスト正規化 Hook＋CI OIDC ジョブ分離（Job 1a / 1b / 2 / 3）** で多層防御 | **課題解決・大幅強化** | ベンダー公式のクラウド知識を最大限に活かしつつ、ローカルからの無断プロビジョニングを物理的に遮断する。 |
| **バグ 5 フェーズ診断** | `sdd-implementation:diagnose`（赤再現ループ先行・最小化・反証仮説・1 変数検証） | `forge diagnose <symptom> [--attack-premise]`（赤再現コマンド確定を前提とする軽量診断規律＋共有前提の反証プローブ記録 `premise_checks`） | **継承・進化** | 「推測で直さない・赤テストを先に作る」規律はモデル世代を問わず有効なため継承し、前提攻撃を追加。 |
| **差分リビルド検証** | `/sdd-ship:ship --mode rebuild`（Differential + NFR 予算、旧 ADR-0054） | `forge ship --mode rebuild`（Characterization Test＋Differential＋NFR 予算検証）＋性能最適化は `forge measure --metric "<cmd>" --target "<predicate>" [--min-runs <N>]`（1 変更 1 反復・中央値判定・非改善は即時 revert） | **継承・進化** | 既存機能の破壊的リライト・性能最適化時の安全網として Day 2+ 改善フローへ統合。 |
| **Day 2+ 仕様改訂・バグ修正・Hotfix** | `specs/<feature>/` 単位で蓄積（Living System Spec 統合・Break-Glass Hotfix・4 層継続ドリフト監視は未整備） | **`specs/10` として全面設計**: Living System Spec（コア 4 層＋`design-system/`）vs Change Delta 二層モデル、Blast-Radius 全層波及、**4 層欠陥トリアージ（Code/Spec/Domain/Infra-Config）**、Break-Glass Hotfix＋72h 精算負債、4 層継続ドリフト監視、安全廃止、`Patch-ID` スマート再スタック | **新規導入（中核）** | 開発の 80〜90% を占める稼働後フェーズでの仕様陳腐化・野良ホットフィックス・サイレント波及破壊を構造的に防ぐため。 |
| **マルチモデル割当** | `sdd-implementation:model-selection`（`session-models.py` / `model-policy.v1.json` / `.sh`+`.ps1`） | 薄い役割別ポリシー宣言のみ残し、モデル探索・切替・セッション管理は **ホスト標準機能へ委譲**（`adversary-breaker` と `decisions.tsv` 監査は異系統モデルを優先する宣言のみ） | **ホストへ委譲** | Claude Code / Codex / Copilot / Antigravity 自体がサブエージェント単位のモデル指定を標準装備しており、自前保守は Bitter Lesson に反するため。 |

### 1.2 自己改善メタハーネス系

| 機能領域 | 旧 `sdd-forge v2.3.0` の実装 | `Forge Harness v6.0` の仕様 | 区分 | 判断理由 |
|---|---|---|---|---|
| **工場計測・OTel** | `factory-metrics.mjs`（`node:sqlite` p95・原因工程遡及）＋ OTel GenAI（旧 ADR-0054/0055） | `.forge/factory-metrics.jsonl` + OTel GenAI（`semantic-conventions-genai` 版固定・本文非収集・Mechanical vs Final Verdict 厳格区別） | **継承・進化** | 事実に基づく改善の土台として `specs/08` の中核に昇格。 |
| **意思決定証跡** | なし（セッションログ依存） | `changes/CHG-NNN/decisions.tsv`（`ts`, `run_id`, `phase`, `decision`, `why`, `evidence`, `result`；原子追記・数式中和）＋異系統モデル監査 `trail_audit`＋`forge trail-audit [--since-last]` | **新規導入** | 無人実行の結果を翌朝に検証可能にし、同一モデルの自己申告を信じない。 |
| **振り返り（Retro）** | `workflow-retrospective`（2 回再発ルール・0 件正常・Applied 効果検証・`rejected-decisions.md`） | `forge retro`（5 原則すべて継承し、`specs/08` で正式仕様化） | **継承・進化** | 単発ノイズでのルール肥大化と再提案ループを防ぐ優れた設計のため完全継承。 |
| **WFI 2 サイクル独立監査** | `wfi-audit-cycle`（`auditor-a`/`b` 独立・生出力非共有・`Attempt >= 3` 収束ガード・内容ハッシュガード） | `forge wfi audit`＋`improvement-proposal.schema.json`（`category`↔`promotion_tier` 束縛・Cycle 1 `PASS` 強制を JSON Schema 化；`approval.mechanism: "overdrive-deterministic-gate"` は `tier-1-deterministic` かつ `mutation_proof_sha256` 保持時のみ） | **継承・進化** | ハーネス自身の自己改修が暴走しない安全装置を Markdown ヘッダ管理から厳格スキーマ正本へ刷新。散文系の改善は常に人間 PR。 |
| **プロンプト寄与検証** | なし（追加のみで削除基準なし） | **`forge ablate [--target <skill-or-doc>]`**（Full / Domain-only / Minimal 3 アーム盲検・トランスクリプトのファイル参照監査） | **新規導入** | 指示は増える一方で、効かない散文がコンテキストを占有し続けるため、寄与の証明を存続条件にする。 |
| **ピットフォール複利循環** | `harvest-pitfalls.mjs` / `inject-pitfalls.mjs` / `compound-pitfalls.mjs`（旧 ADR-0056） | `specs/05` & `specs/08` の 3 段階昇格パイプライン（①決定論ルール → ②glob 条件付 Pitfall → ③3 回反復時のみスキル） | **継承・進化** | `AGENTS.md` 肥大化を防ぐ最重要機構。第 1 優先を「決定論ルール化」として強化。 |
| **TIA・安全テスト改廃** | `check-ecosystem-impact.mjs` + `approved-test-retirements.json` + 負例パリティ（旧 ADR-0054/0056） | `forge impact --check` + `CODEOWNERS` 保護 `approved-test-retirements.json` + Mutation/負例パリティ（植込み変異の削除も TIA 対象） | **継承・進化** | ゴーストテスト蓄積防止とテスト改ざん防止を両立するため完全継承。 |
| **プロジェクトスキル自動保守** | `create-project-skill` / `maintain-project-skill`（独立 2 スキル） | `forge retro` の第 3 優先（3 回反復時のみ）へ統合し独立スキルを廃止。例外は対象アプリ用ランタイム検証スキル `verify-<app>`（Feature Map）のオンデマンド生成のみ | **意図的簡素化** | スキル乱立はコンテキスト汚染の主因。まず決定論ルールと Pitfall で解決する原則を徹底。 |

### 1.3 DDD・SQL・Azure / AWS・基盤系

| 機能領域 | 旧 `sdd-forge v2.3.0` の実装 | `Forge Harness v6.0` の仕様 | 区分 | 判断理由 |
|---|---|---|---|---|
| **DDD モデリング** | `sdd-domain`（固定 7 ステージ Markdown 正本 → `domain-contract.json` 射影・`domain-review-loop`・Concept Test・DDD 3 ティア） | `pack-ddd`（**`domain.yaml` 正本 → Markdown/Mermaid 自動生成**・戦略的 DDD 3 ティア `Lite/Standard/Full`・適応型対話・戦略/戦術 2 視点並列 Review・データ分類自動伝搬・`overdrive` モード `Verified-Locked` 自律ロック・Concept Test 反例の `forge compare` 実証決着） | **継承・進化** | 7 ファイル手編集＋射影はドリフトの温床。正本逆転とデータ分類（PII/Tenant）の下流自動伝搬により SQL/Cloud と有機的に結合。 |
| **SQL 開発・検証** | `sdd-implementation:sql-develop`（ポリシー文書＋契約テンプレート・静的センサー中心） | `pack-sql`（全安全不変条件を継承 ＋ **Testcontainers `--internal` 隔離実機検証**・Fresh vs Upgrade 独立比較・Flyway JSON `validate` exit 0 対策・`UNKNOWN` 観測・秘密スクラブ・**植込み変異ゲート較正（全移行で権限・制約、`tenant_scoped: true` 時は RLS、PII 分類列存在時は PII／列権限）**） | **継承・大幅強化（実機化）** | ポリシー文書だけではロック・非トランザクション DDL・履歴 vs 実スキーマ drift を機械検知できないため隔離コンテナ実機検証を標準化。 |
| **Azure / AWS Cloud** | `sdd-azure-cloud` / `sdd-aws-cloud`（18 項目手動 `cloud-run-request/v1`・POSIX Python CLI・`runtime/` ベンダリング） | `pack-cloud`（**最小 5 項目 `infra/**/cloud-intent.yaml`**＋証跡自動導出・3 重防御 Read-Only Lazy MCP・Azure Bicep/AVM + AWS CDK 共通 `CloudAdapter`・CI OIDC ジョブ分離（Job 1a `synth` / Job 1b `attest` / Job 2 `preview` / Job 3 `apply`）限定 `apply`・`overdrive` モードは Job 2 `preview` まで自走し Job 3 `apply` で停止） | **継承・大幅簡素化** | Fail-Closed 状態遷移・3 条件 Apply ガード・`UNKNOWN`・SQL 分離を維持しつつ、18 項目手入力と POSIX/ベンダリング負債を一掃。 |
| **ランタイム＆配布** | Node + Python + Bash + PowerShell スクリプト混在（旧 ADR-0055 で漸進移行中）・8 プラグイン × 4 ホスト・12,512 ファイル | **初日から Node `24.22.3+`（推奨 `26.13.1+`）TS 7.0 単一ランタイム**＋ローカル OS/Arch/Node 版別 Compile Cache＋1 正本から 4 ホスト自動生成（500 ファイル以下・5 スキル・10 役割） | **刷新・廃止** | 4 言語パリティ保守・WSL 強制・`.ps1` 実行ポリシー問題・手動マニフェスト同期をゼロベースで解消。 |
| **ローカル MCP サーバー** | `sdd-forge-mcp` / `ci-mcp` / `local-env-mcp`（3 バンドル、既定 OFF） | ローカル処理はすべて単一 `forge` CLI へ統合。MCP は **読取専用 Lazy Load（Azure / AWS カタログ）のみ** | **意図的廃止（ローカル）＋限定活用** | ローカルファイル／ゲート検査に MCP を使うとスキーマ分のトークン消費とバンドル保守が発生する。CLI + `--json` の方が高速・低トークン。 |
| **形式検証＆AST Lint** | TLA+ 自己検証＋`run-formal-gate.mjs`＋`@ast-grep`＋`sdd-soft-guard.mjs`（旧 ADR-0054） | コア標準内蔵（Workflow/Cloud/Ledger/WFI 高リスク状態マシンの Forge CI TLA+＋**`forge domain model-check` 平易化 Mermaid ＋ `.mutations` 感度証明（TLA+ / Lean 4）**＋自己修復 `@ast-grep/napi`＋`comment-auditor` Anti-Alibi＋4 ホスト物理 Hook） | **継承・進化** | 決定論的品質保証の柱として初日から統合設計。検査器自体の感度を証明する。 |

---

## 2. 非機能要件（NFR）仕様＆対比表（ISO/IEC 25010 準拠）

| NFR 軸 | 指標項目 | 旧 `sdd-forge v2.3.0`（課題） | `Forge Harness v6.0`（必須目標 `MUST`） | 検証方法 |
|---|---|---|---|---|
| **1. 性能・レイテンシ効率** | PreToolUse Hook 応答時間 | 冷起動が課題→旧 ADR-0055 で Compile Cache 試作 | **p95 `< 200ms`**（ローカル OS/Arch/Node 版別 Compile Cache＋直接起動＋外部依存 0） | Hook ベンチマーク Fitness CI |
| | ローカル決定論ゲート純増時間 | 既存テスト群含め重くなりやすい | 差分ゲート（TS 7.0 型＋`@ast-grep/napi`＋契約）**`<= 15s`**、AST Lint 100 ファイル **`<= 3s`** | CI 時間バジェット計測 |
| **2. コンテキスト効率性（AI 固有 NFR）** | 常時ロード指示サイズ | ルート `AGENTS.md` が一時 346 行まで肥大 | **`AGENTS.md <= 100 行`**（バイト一致 `copilot-instructions.md`）、各 **`SKILL.md <= 80 行`**、ルール抑制/重複混在 0 件、AI Prose Write-Ban、`forge ablate` で無寄与指示を定期削除 | `forge doctor` / CI 機械強制 / `forge ablate` Nightly |
| | ツール定義トークン消費 | 3 ローカル MCP＋多数スクリプト | ローカルは単一 `forge` CLI（追加スキーマ消費 ≈ 0）、クラウド MCP は Lazy Read-Only のみ | マニフェスト静的監査 |
| **3. セキュリティ** | 承認・本番隔離の強制方式 | Hook＋プロンプト併用（ホスト間プロトコル差・端末抜け道あり） | **多層物理強制**（4 ホスト正規化 PreToolUse Hook + Node `--permission` Seatbelt + 資格情報非保持 + Cloud IAM Read-Only / Prepare-Only + CI OIDC ジョブ分離（Job 1a / 1b / 2 / 3）+ `forge doctor --isolation-preflight` + CODEOWNERS）。`overdrive` モードでも不可逆 5 類型は同一強度で停止 | 敵対的攻撃テストスイート（L3） |
| | 秘密・リテラル漏洩防止 | 一部検証器のみ実装 | **全証跡出力・診断・SQL プラン・Step Summary・`decisions.tsv` 出力前にシークレットスキャナ通過必須** | 秘密混入フィクスチャ拒否テスト |
| | サプライチェーン・SAST | PR Gitleaks/Semgrep + 夜間 CodeQL + Slopsquatting | 継承必須（`execFile` `shell: false`・`SAFE_TOOL_ENV_ALLOWLIST`・公開経過 14 日／Provenance 検証） | CI Security Gate（INV-25） |
| **4. 信頼性・回復性** | 状態遷移整合性 | 事後的に 10 個の暗黙状態マシンを発見・修正 | **7 集約・変更単位独立レジャー・明示的遷移表（再計画復帰含む）＋Forge CI TLA+ モデル検査通過＋`.mutations` 全検出** | TLA+ TLC + 全ペア網羅テスト + `forge domain model-check --mutations` |
| | 外部副作用障害時の安全性 | SQL/Cloud それぞれ `UNKNOWN` 導入済み | ワークフロー・SQL・Cloud すべてで **`UNKNOWN`（exit 3）＋観測前リトライ物理禁止** | タイムアウト模擬統合テスト |
| | 証跡の耐障害性 | 原子的置換を部分導入 | レジャーは一時ファイル `fsync` + `rename`（Win32 リトライ付）、証跡は排他新規作成（上書き禁止）、`decisions.tsv` は原子追記＋数式中和 | 並列競合・障害注入テスト |
| **5. 保守性** | コードベース規模・言語数 | 12,512 ファイル / 4 言語（TS/Py/Sh/PS1）/ 8 プラグイン | **≤ 500 ファイル / 1 言語（Node TS） / 1 コア＋3 パック / 5 スキル / 10 役割** | リポジトリ統計 CI |
| | ホスト定義同期性 | 32+ マニフェスト→旧 ADR-0056 で同期スクリプト化 | **1 正本（`forge.manifest.json` + `agents/*.agent.yaml`）→ 4 ホスト 0 バイト差分** | `forge manifest sync --check` |
| **6. 移植性** | OS ＆ シェル互換性 | Cloud CLI が POSIX 必須（Windows は WSL 必須） | **macOS / Linux / Windows ネイティブ（Windows PowerShell 5.1 & PowerShell 7 両対応）で共通 CLI・終了コード・スキーマ契約を保証**（`bun` / `perl` / POSIX symlink 依存ゼロ） | 3 OS（Win は PS 5.1 & PS 7）マトリクス CI |
| **7. 観測性・監査可能性** | テレメトリと証跡追跡 | `factory-metrics.jsonl` + OTel GenAI | [workflow-ledger.schema.json](../schemas/workflow-ledger.schema.json) と一致：**全 `history[]` 遷移に `git_sha` 必須**、**ゲート評価を伴う遷移（遷移先 `SPEC_APPROVED` / `SELF_CHECKING` / `EVALUATING` / `READY_TO_SHIP` / `DELIVERED` / `RECONCILED`）に `evidence_sha256` 必須**（`INIT` / `SCOPING` / `IMPLEMENTING` / `HOTFIX_EXPEDITED` / `RECONCILING` / `BLOCKED` では任意）、OTel メタデータのみ出力、Mechanical vs Final Verdict 分離、`decisions.tsv` の異系統モデル突合（`trail_audit`） | スキーマ検証・監査ログ検査 |
| **8. 自己進化性（Meta NFR）** | 安全な自己改善サイクル | `workflow-retrospective` + `wfi-audit-cycle` + TIA | **2 回再発ルール＋2 サイクル独立監査（生出力非共有）＋収束ガード＋TIA 負例パリティ＋Self-Fitness ラチェット＋インシデント自動取込＋`forge ablate` 盲検削減** | WFI 監査テスト・Fitness CI |
| **9. 変更容易性・復旧性（Day 2+ NFR）** | 仕様改訂の波及追跡・障害復旧（MTTR） | 機能別フォルダ蓄積・緊急障害専用レーンなし | **Living Spec 単一正本・Blast-Radius 自動算出・Break-Glass Hotfix（ハードガード維持）＋72h 精算強制・4 層継続ドリフト監視・`Patch-ID` 再スタックによる再検証最小化** | `forge impact` / `forge drift` / Hotfix 精算テスト |
| **10. 自律性（Autonomy NFR）** | 人間待ちなしの PR 完了 | 各段の人間 `Approved` で無人実行不可 | **`Overdrive Mode` Zero-Touch PR 完了率 ≥ 80%**、`exit_predicate` 必須、不可逆一方通行ドアの自律通過 0 件 | `decisions.tsv` / `trail_audit` 集計 + L3 拒否テスト |
| **11. 検証感度（Verification NFR）** | ゲートが欠陥を検出できる証明 | ゲート感度は未計測 | **Gate Mutation Catch Rate = 100%**、**Unproven Review Noise = 0%** | `.mutations` 較正証跡 + `run_proof` / `dropped_unproven_count` 集計 |

---

## 3. 「なくて良いと判断したもの」の設計判断まとめ（Alternatives Rejected）

1. **自前マルチモデルルーター（`session-models.py` / `select-agent-model.{sh,ps1}`）**:
   - *理由*: Claude Code / Codex / Copilot / Antigravity がサブエージェント・ツール単位のモデル固定とフォールバックをネイティブ提供する現在、モデル一覧スクレイピングやセッションロックを多言語で保守するコストが価値を上回る。ハーネスは「Evaluator・`adversary-breaker`・`decisions.tsv` 監査は別コンテキスト（可能なら異系統モデル）」という宣言的ポリシーのみ持つ。
2. **ローカル処理用 MCP サーバー群（`sdd-forge-mcp` / `ci-mcp` / `local-env-mcp`）**:
   - *理由*: ローカルの仕様読込・ゲート監査は `forge` CLI（`--json`）の方が起動・トークン・保守のすべてで優位。MCP は「認証分離とリモート公式カタログ参照が必要な Azure / AWS 読取専用」だけに絞る。
3. **固定 7 ステージ Markdown 正本＋手動 JSON 射影**:
   - *理由*: 既存コードや要件が揃っている案件でも 7 ファイルを順番に編集させるのはフロンティアモデルの適応推論力を損なう。`domain.yaml` 正本＋適応型対話＋派生 Markdown 自動生成の方がドリフトゼロかつ高速。
4. **18 項目手動入力 `cloud-run-request/v1`**:
   - *理由*: Git SHA・入力ファイル SHA-256・ロックファイル・先行レシートは機械が決定論的に算出できる情報であり、モデルや人間に手詰めさせるべきではない。意図（5 項目）だけを宣言させ、証跡封筒はカーネルが自動組み立てする。
5. **独立常設スキルとしての外部デザイン同期＆スキル保守（`design-sync-loop` / `create-project-skill`）**:
   - *理由*: 外部デザインツール連携は [specs/11](./11-ui-design-and-status-dashboard.md) の `egress_consent` 付き任意連携（ツール不在時は自動ローカル HTML モックフォールバック）へ統合。プロジェクトスキル生成は「まず決定論ルール、次に Pitfall、3 回反復時のみスキル」という `forge retro` の第 3 優先に吸収することでスキル乱立とコンテキスト汚染を防ぐ。
6. **`pstack` 型の 36 スキル／約 80 Markdown 構成**:
   - *理由*: 指示量の増加はコンパクション時の指示漂流と理解負債を招き、効果の検証手段もない。Forge は 5 スキルに固定し、ワークフローは状態マシンと Hook に移し、残す散文は `forge ablate` で寄与を証明させる。
7. **「計画を信じない・最良の仕様はコード」方針の全面採用**:
   - *理由*: 単一リポジトリの可逆な機能開発では有効だが、多コンテキスト DDD の境界、SQL `expand-contract` の段階順序、Brownfield IaC の `Delete` / `Replace` 判定は、コードを書く前に機械可読な正本（`domain.yaml` / `sql-contract.yaml` / `cloud-intent.yaml`）がないと検証できない。Forge は Living System Spec を維持したうえで、可逆部分のみ `overdrive` で自走させる。
8. **`bun` / `perl` / POSIX symlink 前提のシェルスクリプト群**:
   - *理由*: Windows PowerShell 5.1 & 7 でのネイティブ動作と 4 ホスト ACL Hook の一貫性を保証できない。Node TS 単一ランタイムとスキーマ検証済みレシートで置換する。
9. **検証済みカーネルなしの組織別完全自作**:
   - *理由*: 各組織がマルチホスト Hook の fail-open、Windows のエンコーディング破損、MCP 書込境界といった同種のセキュリティ欠陥を個別に再発させる。Forge は最小カーネルを共通化し、組織固有性はパックと `forge ablate` 済みの最小指示で吸収する。
