# 07. ハーネス自己検証・受入基準・KPI 技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-07`
- **関連スキーマ**: `schemas/*.schema.json` 全 10 ファイル（`validateFormats: true`）
- **依存**: `specs/01`〜`11`, `design/01`〜`03`

---

## 1. ハーネス自身の 5 層検証ピラミッド（Dogfooding-First）

| 層 | 対象 | 検証手段 | 実行タイミング |
|---|---|---|---|
| **L1: スキーマ＆型契約** | **全 10 JSON Schema** + TypeScript 7.0 GA 厳格型 | `tsc --noEmit`（`erasableSyntaxOnly`, `rewriteRelativeImportExtensions`）+ Draft 2020-12（`validateFormats: true`）+ 正例／不正例ペイロードテスト ＋ **条件付き必須の変異検証**（`execution_mode: "overdrive"` で `exit_predicate` 欠落、`meta.status: "Verified-Locked"` で `lock_proof` 欠落、`promotion_tier: "tier-1-deterministic"` かつ `status` が `Approved` / `Applied` / `Verified` で `mutation_proof_sha256` 欠落（`approval.mechanism` を問わない）、`source_command: "interrogate"` で `run_proof` 欠落または `blocking: false` の指摘を含む各ペイロードが必ず拒否されること） | 全コミット・PR |
| **L2: 状態マシン網羅＆TLA+** | **7 集約**のうち状態遷移を持つ全モデル（`WorkflowRun`, `ChangeRequest`, `CloudDeploymentUnit`, `ImprovementProposal`, 排他ロック回復） | 全ペア（valid + invalid）網羅テスト ＋ **Forge 本体 CI での TLA+ TLC モデル検査**（ピン留め SHA-256 `tla2tools.jar`；利用者ローカル `forge verify` へは JVM を強制しない）＋ **`forge domain model-check --mutations` 植込み変異感度証明**（ガード削除・遷移先差し替え等の全有効ミュータントを TLC が `expected_violated_invariant` で検出；構文・型・無関係なビルド失敗は `INVALID_MUTANT` として検出率に算入しない；生存 1 件で `GATE_INSENSITIVE`）＋ `overdrive` / `governed` 双方の遷移（`autonomy_grant` 記録・`PREMISE_ATTACK_REQUIRED`）網羅 | 全 PR・状態遷移変更時 |
| **L3: 物理ガード攻撃テスト** | `pre-tool.ts`（4 ホスト ACL）+ Node `--permission` + Anti-Tampering + **Anti-Alibi 衛生** | 4 ホスト別入出力（Antigravity `exit 0` JSON・Codex `apply_patch`・Copilot `toolArgs` 両型＆`<server>-<tool>`・Claude `Bash\|PowerShell`）および Windows PowerShell 5.1/7 難読化・`-EncodedCommand`・symlink 脱出・本番 DB/Cloud 書込・無断テスト削除・秘密混入に対する拒否テスト ＋ **`overdrive` モードでの不可逆操作（本番 `apply`・本番 DB 書込・共有ブランチ `git push --force`・無同意 Egress・破壊的削除）拒否テスト** ＋ `comment-auditor` / `@ast-grep/napi` による言い訳コメント・コメントアウト残骸・未承認 `@ts-ignore` / `eslint-disable` 遮断テスト | 全 PR（macOS / Linux / Win PS 5.1 & PS 7） |
| **L4: 実機統合テスト** | `pack-sql`（PG/MSSQL/MySQL `--internal` コンテナ）、`pack-cloud`（Bicep/CDK Synth + OPA）、`Meta-Harness`（Retro + WFI 2 サイクル監査） | Testcontainers Fresh vs Upgrade・Flyway JSON `validate` exit 0 失敗模擬・破壊的 DDL・WFI 生出力非共有検証 ＋ **SQL 植込み変異ゲート較正**（全移行で権限・制約変異、`tenant_scoped: true` 時は RLS 変異、PII 分類列存在時は PII／列権限変異の全検出）＋ **Cloud ポリシー植込み違反フィクスチャ**（OPA / PSRule / cdk-nag の全検出） | PR / Nightly CI |
| **L5: ホスト＆Fitness CI** | `forge manifest sync` + Self-Fitness Functions + **敵対的 Interrogation ＆ 盲検 Ablation** | 4 ホスト＆**10 役割**・6 ブロックエージェントスナップショット、Hook `p95 < 200ms` ラチェット、純粋コア AST、コンテキスト衛生、Doc-Gardening ＋ **Run-Proven `forge prove-findings`**（`run_proof` なし指摘は `DROPPED_UNPROVEN`）＋ **Blinded `forge ablate`**（3 アーム複製比較で無寄与プロンプト削除） | 全 PR（`forge ablate` は定期 Nightly） |

### 1.1 v6.0 横断検証機構（ピラミッド全層に適用 — `MUST`）

1. **植込み変異感度証明（Planted-Mutation Sensitivity Verification / `.mutations`）**:
   - ゲート・テスト・TLA+ / Lean 検査・Fitness Function・ポリシーは、**元対象で緑かつ植込み変異で赤** の双方向結果が証跡に残るまで合格証拠として数えない（`GateCalibration`）。
   - 変異は一時コピーへ適用し、Git 管理下の正本を書き換えない。生存ミュータントは `GATE_INSENSITIVE`（exit `1`）。生存変異の `.mutations` からの削除は CODEOWNERS 保護の TIA 承認なしでは拒否する。
   - 対象別の規約は [02-pack-ddd.md](./02-pack-ddd.md) §4.3（TLA+ / Lean 4）、[03-pack-sql.md](./03-pack-sql.md) §3.2（制約・RLS・権限）、[04-pack-cloud.md](./04-pack-cloud.md) §6（OPA / PSRule / cdk-nag）、[11-ui-design-and-status-dashboard.md](./11-ui-design-and-status-dashboard.md) A.5（UI 不変条件）に従う。
2. **Run-Proven 敵対的 Interrogation（`forge prove-findings [--scope <diff|files>]`）**:
   - 異なるモデル系統の `adversary-breaker`（`read-and-verify`、使い捨て Worktree で再現実行）が差分を壊しにいく。指摘は `run_proof`（`command`, `exit_code`, `observed_excerpt`, `breaks_intent`）を伴う場合のみ残り、実行で裏付けられない意見は `DROPPED_UNPROVEN` として破棄し件数のみ `dropped_unproven_count` に記録する（[diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json)）。
   - **統一判定規則（`MUST`）**: `forge prove-findings` の結果は `source_command: "interrogate"` の `DiagnosticResult` として記録し、`findings[]` に残る **全ての生存指摘は `run_proof` を必須とし、かつ `blocking: true`** とする（非ブロッキングの生存指摘は存在しない）。生存指摘が 1 件でもあれば判定は `FAIL` となり、`READY_TO_SHIP` へ進めない。
   - `comment-auditor`（`read-only`）は静的 AST／言い訳コメント違反を直接報告し、隠れたバグの疑いは `candidate_repro` として出力する。`adversary-breaker` が使い捨て Worktree でそれを実行して `run_proof` を得た場合のみ生存指摘となる。
   - **異系統モデル要件と単一ベンダー縮退（`MUST`）**: Tier 2 および無人 `Overdrive Mode` では、`adversary-breaker`・`gate-evaluator-a/b` の異なるモデル系統（クロスベンダー）による評価を必須とする。単一ベンダー環境で `forge-manifest.json` に `allowSingleVendorFallback: true` が明示された場合に限り続行を許可し、`attention_flags[]` に `SAME_FAMILY_AUDIT` を記録して評価を **`DEGRADED_SINGLE_VENDOR`** とマークする。この縮退状態では `autopilot-full` の自動マージを禁止し、人間マージ用の PR 作成（`READY_TO_SHIP`）までに留める。`allowSingleVendorFallback` 未設定の単一ベンダー環境は `BLOCKED` とする。
3. **盲検プロンプト削減（`forge ablate [--target <skill-or-doc>]`）**:
   - Full（全指示）／ Domain-only（パック指示のみ）／ Minimal（`AGENTS.md` 最小核のみ）の 3 アームで同一タスクをクリーン複製実行し、評価者にはアームを伏せて採点させる。併せてトランスクリプトのファイル参照監査で、対象文書が実際に開かれたかを記録する。
   - Minimal に対して **事前登録した改善基準（3反復以上の中央値改善＋ゲート合格率非劣化）** を満たさない Skill / 文書 / 儀式は削除候補として `ImprovementProposal` を起票し、人間 PR レビューで削除する（AI による `AGENTS.md` / `SKILL.md` への追記は禁止 — INV-28）。

---

## 2. 必須不変条件トレーサビリティ表（全 28 項目・`MUST`）

ゼロベース設計原則・Day 2+ 継続進化・ベンダー公式クラウドツールキット共存・UI 設計＆DADS 進捗ダッシュボード・4 ホスト×3 OS（Windows PowerShell 5.1/7 含む）互換性・`Overdrive Mode` 自走・植込み変異感度証明・Run-Proven Interrogation を **全 28 の不変条件（INV-01〜28）** として追跡する。

| # | 必須不変条件 | 規定仕様書 | 機械検証手段 |
|---|---|---|---|
| **INV-01** | 実行モード別の承認境界分離（`overdrive`: 自律 `AutonomyGrant`＋反証可能 `ExitPredicate`＋不可逆一方通行ドアでの物理停止；`governed`: 暗号学的／PR 人間承認；**両モード共通でエージェントは人間承認を偽造せず、不可逆 Plane 3 ゲートを迂回しない**） | `01`, `02`, `04`, `05`, `08`, `10` | PreToolUse Hook + PR/CODEOWNERS 検証 + `autonomy_grant` / `exit_predicate` スキーマ検証 + 不可逆操作拒否テスト |
| **INV-02** | 変更単位独立状態マシン（`changes/CHG-NNN/state.json`）＋明示的遷移表（Tier 0 含む）＋原子的排他ロック回復 | `01`, `design/01`, `design/02` | 網羅単体テスト + TLA+ |
| **INV-03** | Fresh-Context 独立 Evaluator（会話履歴非共有・`read-only`/`read-and-verify` 物理強制・Codex `codex exec --sandbox read-only -c 'approval_policy="never"'`・実行前後の `computeWorktreeStateDigest` 一致） | `01`, `05`, `06`, `design/02` | Evaluator Hook + サブエージェント起動検査 |
| **INV-04** | Perspective Parity（Spec `P1〜P6` / Gate `G1〜G5`）＋ `Review-Inputs-SHA256` 鮮度固定＋ `coverage_complete` 必須 | `01` | 評価オーケストレータ契約テスト |
| **INV-05** | DDD 3 ティア（Lite/Standard/Full）＋論理モデルと物理スキーマの非同一視＋データ分類伝搬＋Domain 2 視点レビュー | `02`, `03` | `domain-graph` / `sql-contract` 契約検証＋Fitness |
| **INV-06** | SQL Single Migration Owner 強制・厳格エンジン一致（代替合格禁止・非 Tier 0 強制） | `03` | `forge sql validate` |
| **INV-07** | SQL CLI 終了コード非依存判定（Flyway JSON `validate` 等の構造化出力実検査） | `03` | `pack-sql` exit 0 失敗フィクスチャテスト |
| **INV-08** | SQL 履歴チェックサムと実スキーマ drift の独立比較（Fresh vs Upgrade） | `03` | Testcontainers 差分テスト |
| **INV-09** | タイムアウト・通信断時の `UNKNOWN` 状態管理（無断リトライ・`repair`/`down` 隠蔽禁止） | `01`, `03`, `04` | 状態遷移網羅テスト + TLA+ |
| **INV-10** | Cloud Apply 3 条件ガード（Fresh Preview + Human Approval + Lock Valid）＋同一 ChangeSet `execute-change-set`＋ローカル書込禁止 | `04`, `05`, `design/03` | `validateCloudTransition` + TLA+ + Hook |
| **INV-11** | SQL と Cloud の Separate Ways（Cloud `apply` に SQL 混在・読み替え禁止） | `03`, `04` | `pack-cloud` ポリシー検査 |
| **INV-12** | 全証跡出力前のシークレットスキャナ必須＆排他原子的出力＋外部送信 Egress Consent | `04`, `05`, `11` | 秘密混入フィクスチャ・同意設定テスト |
| **INV-13** | 自己改善 2 回再発ルール（スキルは 3 回）・候補 0 件正常終了・却下判断記録・Applied WFI 実測検証 | `08` | `forge retro` 統合テスト |
| **INV-14** | WFI 2 サイクル独立監査（`auditor-a`/`b` 生出力非共有・Cycle 1 `PASS` 必須・`audit_attempt >= 3` `Human-Blocked`・本文ハッシュガード） | `08` | `forge wfi audit` + TLA+ |
| **INV-15** | TIA 動的影響チェック＋`CODEOWNERS` 保護 `approved-test-retirements.json`＋負例パリティ証明 | `05`, `08` | Anti-Tampering / TIA CI ゲート |
| **INV-16** | Hook レイテンシ `p95 < 200ms`（ローカル OS/Arch/Node 版別 Compile Cache）＋ 4 ホスト正確拒否プロトコル ＋ Node `--permission`（`>= 24.22.3` / `>= 26.13.1`） | `01`, `05`, `06`, `08`, `design/01`, `design/02` | Hook ベンチマーク ＆ 4 ホストプロトコル CI |
| **INV-17** | Node `24.22.3+` / `26.13.1+` TS 7.0 単一ランタイム＋1 正本から 4 ホスト＆**10 役割**・6 ブロックエージェント（`spec-reviewer-a/b`, `gate-evaluator-a/b`, `domain-reviewer-a/b`, `wfi-auditor-a/b`, `adversary-breaker`, `comment-auditor`）自動生成 | `01`, `06`, `design/01`, `design/02` | `forge manifest sync --check` + 3 OS CI |
| **INV-18** | コンテキスト衛生強制（`AGENTS.md <= 100行`・バイト一致 `copilot-instructions.md`・`SKILL.md <= 80行`・シャドーイング/重複検知・MCP Read-Only/Lazy 限定） | `05`, `06`, `08`, `design/02` | `forge doctor` + CI ゲート |
| **INV-19** | Living System Spec（コア 4 層＋`design-system/`）vs Change Delta 二層分離＋Cross-Layer Blast-Radius 波及算出＆PR 内原子 Reconcile 統合 | `01`, `02`, `10`, `11`, `design/01` | `forge impact` / `forge reconcile` 統合テスト |
| **INV-20** | バグ 4 層根本原因トリアージ（`code` / `spec` / `domain` / `infra-config`）＋赤再現テスト先行＋リファクタ時 Characterization Test 必須 | `01`, `08`, `10` | `forge diagnose` / `forge change` 契約テスト |
| **INV-21** | Break-Glass Hotfix 時のハード安全ガード不変＋72 時間事後精算負債（`change.yaml` 唯一 SSOT；期限超過時は **全非 Hotfix 変更** の出荷ブロック）＋4 層継続ドリフト監視 | `01`, `03`, `04`, `05`, `10` | Hotfix 状態遷移テスト + TLA+ + CI Drift ジョブ |
| **INV-22** | Azure Skills/`@azure/mcp` ＆ `aws/agent-toolkit-for-aws`（Managed vs OSS 2 モード分離）共存＋MCP 書込境界の 3 重防御（Cloud Read-Only IAM/RBAC・4 ホスト正規化 Hook・CI OIDC ジョブ分離：Job 1a `synth` 無 OIDC／Job 1b `attest` 信頼済み署名／Job 2 Prepare-Only `preview`／Job 3 `apply`） | `04`, `05`, `design/03` | `forge doctor --cloud` + 4 ホスト MCP Hook 拒否テスト |
| **INV-23** | UI 設計パイプライン統合（`design-system/` W3C DTCG / 公式 DADS・生カラーコード禁止・4 状態モック・Web Visual Verify 最大 5 回・Gate G5 a11y 検証） | `01`, `11`, `design/03` | トークン Lint + Playwright/axe-core + G5 テスト |
| **INV-24** | 公式 DADS `@digital-go-jp/design-tokens@2.1.0` 準拠（WCAG 2.2 AA / JIS X 8341-3・44px・`2px` フォーカスリング・厳格 CSP `connect-src 'self'`）Jira 風 7 ビュー Read-Only 進捗ダッシュボード＆親ホスト別安全配信（ChatGPT Sites / Claude Artifacts / Antigravity / GitHub GHEC Pages） | `11`, `design/02`, `design/03` | DADS a11y 自動監査 + CSP/鮮度/Stale/非GHEC遮断テスト |
| **INV-25** | 子プロセス無シェル起動（`execFile(..., { shell: false })`・CVE-2024-27980）・**Windows PowerShell 5.1 (`powershell.exe`) ＆ PowerShell 7+ (`pwsh.exe`) 両対応**・`SAFE_TOOL_ENV_ALLOWLIST` 環境変数隔離・新規公開パッケージ 14 日／Provenance サプライチェーン防御 | `01`, `05`, `design/02` | Windows PS 5.1 & PS 7 デュアルシェル CI ＋ 環境変数漏洩・難読化コマンド遮断テスト |
| **INV-26** | **`Overdrive Mode` 完全自走＆不可逆境界ガード**（`execution_mode: "overdrive"` 時は人間 `Approved` 待ちを全廃し、反証可能な `ExitPredicate`・`forge compare` プロトタイプ自己解決・`Patch-ID` 最小再検証・`stuck_after_ms` 副作用生存監視で PR 完了まで無停止自走しつつ、本番 Cloud `apply`・本番 DB・共有ブランチ `force-push` 等の不可逆操作のみ物理境界で停止） | `00`, `01`, `02`, `04`, `05`, `10`, `design/01` | `INVALID_DURATION_PREDICATE` 拒否テスト + `autonomy_grant` 遷移テスト + 不可逆 5 類型拒否テスト（L3）+ Zero-Touch PR 完了率計測 |
| **INV-27** | **Planted-Mutation ゲート感度証明 ＆ Run-Proven 敵対的 Interrogation ＆ Anti-Alibi 衛生**（自己テスト・TLA+/Lean ゲートは人工ミュータントを赤にする感度証明必須；`forge prove-findings` は実行再現証跡 `run_proof` のない主観指摘を全破棄；`comment-auditor` ＆ `@ast-grep` が言い訳コメント・未承認 `@ts-ignore`/`eslint-disable` を遮断） | `01`, `05`, `06`, `07`, `08` | `forge domain model-check --mutations` / `forge sql verify` 変異較正 + `run_proof` スキーマ検証 + `dropped_unproven_count` 計測 + Anti-Alibi AST ルールの植込みフィクスチャテスト |
| **INV-28** | **Attack-the-Premise 2 連敗ガード・改ざん防止 `decisions.tsv` 異系統モデル監査・`forge ablate` 盲検プロンプト削減**（同一ゲート 2 連敗時は前提反証プローブなしで 3 回目修正不可；`decisions.tsv` を生トランスクリプトと異系統モデルで突合；AI による `AGENTS.md`/`SKILL.md` 長文追記を禁止し盲検 Ablation で無寄与プロンプトを定期削除） | `01`, `05`, `08`, `09`, `11` | `PREMISE_ATTACK_REQUIRED` 遷移テスト + `decisions.tsv` 数式中和・原子追記テスト + `trail_audit` 生成検査 + AI Prose Write-Ban Hook テスト + `forge ablate` Nightly |

---

## 3. フェーズ別完了定義（Definition of Done）

### Phase 0: Core & Safety
- [ ] `forge` CLI が macOS / Linux / Windows（PowerShell 5.1 および PowerShell 7 の双方）の Node `>= 24.22.3`（推奨 `26.13.1+`）でビルド不要・ローカル OS/Arch/Node 版別 Compile Cache 付きで動作する。
- [ ] `changes/CHG-NNN/state.json` の全合法／違法遷移（Tier 0 含む）および排他ロック回復が単体テスト＋TLA+ で検証済みであり、TLA+ 仕様が `forge domain model-check --mutations` で全ミュータントを検出する。
- [ ] エポックジャーナル改ざん耐性（[design/01](../design/01-system-architecture-and-modules.md) §4.4）: L3 攻撃テストで、エージェントによる `changes/**/.epochs/**`・`changes/**/state.lock/**`・`.forge/locks/**` の作成・変更・削除・リネーム・リンク（Bash / PowerShell / 4 ホストのファイル編集ツール）が PreToolUse Hook で全件遮断されること、かつ Hook を迂回して置いた偽造 `epoch-<N>.json`（欠番を挟む `fencing_token: 999999` 等の跳躍、`N === state.json.fencing_token + 1` でも `prev_state_sha256 ≠ sha256(state.json)` のもの）を `readState()` が投影せず `FAIL` とし、連鎖上の正当なコミット（墓標を挟む回復を含む）は失わずに投影することが単体テストで検証済みである。`.epochs/` 不在のクリーン CI チェックアウトでは `state.json` を直接読むことも検証する。
- [ ] `execution_mode` 既定値 `"overdrive"` で `exit_predicate` 必須（所要時間述語は `INVALID_DURATION_PREDICATE` で拒否）、`SPEC_EVALUATING → SPEC_APPROVED` で `autonomy_grant` を記録し人間待ちなしで遷移、`governed` モードでは従来の人間 `approval`（`verified: true`）が必須であることが網羅テスト通過する。
- [ ] `forge overdrive` が `autonomy_grant` 発行前に `forge doctor --isolation-preflight` を実行し、Hook 未登録・ハッシュ不一致（`HOOK_BYPASS_DETECTED`）および環境変数・`.env*` 内の稼働 DB／クラウド書込資格情報（`UNISOLATED_LIVE_CREDENTIALS`, exit `2`）で停止すること、ネイティブ・カーネルサンドボックスのない OS（WSL2 / DevContainer なしの Windows）では `--internal` / DevContainer 実行または検証済み PreToolUse Hook＋稼働書込資格情報ゼロを要求することが攻撃テストで確認済みである。
- [ ] 同一 `gate_id` の 2 連敗後、`premise_checks` 記録なしの 3 回目修正が `PREMISE_ATTACK_REQUIRED` で遮断される。
- [ ] `pre-tool.ts` が `p95 < 200ms` で動作し、4 ホスト別プロトコル（Antigravity `exit 0` JSON・Codex `onFailure: "block"`・Copilot `permissionDecisionReason`・Claude `Bash|PowerShell`）で L3 攻撃テスト（`overdrive` モードの不可逆 5 類型・Anti-Alibi 違反を含む）を全件遮断する。Windows では PowerShell 5.1 / 7 の Hook ランチャー `& node ".forge/hooks/entry.mjs"; exit $LASTEXITCODE` が拒否時の exit `2` を `1` へ潰さず保持することを両シェルで検証済みである。
- [ ] `forge manifest sync --check` で 4 ホスト＆10 役割・6 ブロックエージェント定義と 5 スキルが 0 バイト差分で生成される。
- [ ] `changes/CHG-NNN/decisions.tsv` が原子追記され、`=`, `+`, `-`, `@`, `"` 始まりのセルが `'` 前置で中和される。

### Phase 1: DDD + Day 2+ + UI/Dashboard + Multi-Loop Evaluators + Meta-Harness + Overdrive Loop
- [ ] DDD 3 ティア（Lite/Standard/Full）、`domain.yaml` 検証・派生ビュー生成・Domain Review 2 視点・Conformance Fitness が動作する。
- [ ] `forge domain lock --overdrive` が validate ＋ 2 視点 review PASS 時のみ `Verified-Locked`（`lock_proof` 全項目）を記録し、本文改変で `content_sha256` 不一致を検知する。`forge domain model-check` が健全性規則（`sorry`・独自 `axiom`・反例状態の非隠蔽）を満たす。
- [ ] Day 2+ Living Spec（コア 4 層＋`design-system/`）vs Change Delta・Blast-Radius・4 層欠陥トリアージ・Break-Glass Hotfix（72h 超過時全非 Hotfix ブロック）・`Patch-ID` スマート再スタックが統合テスト通過する。
- [ ] UI 設計パイプライン（INV-23）、Runtime Feature Map（`verify-<app>`）、ステートフル UI 性質ベースファジング、および公式 DADS `@digital-go-jp/design-tokens@2.1.0` 準拠 7 ビュー Read-Only 進捗ダッシュボード（厳格 CSP・`UNKNOWN`/`FAILED`/`BLOCKED` 3 状態ピン留め・`execution_mode` バッジ・View 6 `trail_audit`・ChatGPT Sites / Claude Artifacts / Antigravity / GitHub 配信 — INV-24）が a11y 自動監査を含め通過する。
- [ ] Spec Review（`P1〜P6`＋`Review-Inputs-SHA256`）、Quality Gate（`G1〜G5`＋`gate-evaluator-a/b`＋Codex `codex exec --sandbox read-only`＋`coverage_complete`）、`forge diagnose [--attack-premise]`、`forge prove-findings`（`DROPPED_UNPROVEN`）、`forge compare` が動作する。
- [ ] `forge retro`（2 回再発ルール・0 件正常・却下記録）、`forge wfi audit`（2 サイクル独立監査・収束ガード）、TIA 承認付きテスト改廃、`forge ablate`（3 アーム盲検）、`forge trail-audit`（異系統モデル `decisions.tsv` 監査・`attention_flags[]`）が統合テスト通過する。

### Phase 2: SQL Sandbox Pack
- [ ] PostgreSQL / SQL Server / MySQL の各 Docker `--internal` 隔離コンテナで Fresh vs Upgrade 一致と drift 検知が動作する。
- [ ] 破壊的 DDL の Expand-Contract 要求、`PII`/`TenantScoped` 保護漏れ検知、Flyway JSON `validate` exit 0 誤判定防止、シークレットスクラブがすべて自動テスト通過する。
- [ ] 植込み変異 SQL ゲート較正（全移行で権限・制約・実行制限、`tenant_scoped: true` 時は RLS、PII 分類列存在時は PII／列権限 — [03](./03-pack-sql.md) §3.2 の適用条件別）で全必須ミュータントが検出され、分類済みなのに統制が欠落した契約が `FAIL` となり、`overdrive` モードで `forge sql validate` → `verify` → `handoff` が人間停止なしに完走し、非サンドボックス DB への適用で停止する。

### Phase 3: Cloud Pack & CI OIDC
- [ ] 最小 5 項目 `infra/**/cloud-intent.yaml` からカーネルがハッシュ・ロック・証跡バンドルを自動導出する。
- [ ] Azure（Bicep + AVM + PSRule [PS 7 または `--internal` コンテナ] + OPA）と AWS（CDK + cdk-nag + cfn-lint + Checkov/OPA）のローカル検証が無権限環境で動作し、植込みポリシー違反フィクスチャを全件 `FAIL` にする。
- [ ] 再利用可能 GitHub Actions（ジョブ分離：Job 1a `synth`〔PR コード実行・`permissions: { contents: read }` のみ・`id-token: write` なし〕→ Job 1b `attest`〔信頼済み再利用ワークフロー・PR コードのチェックアウト／リポジトリスクリプト実行ゼロ・`{ contents: read, id-token: write, attestations: write }`・`environment: <env>-attest`（Required Reviewers／Wait timer なし）・検証済み `manifest_sha256` を `actions/attest-build-provenance` で署名〕→ Job 2 OIDC `<env>-preview`〔Prepare-Only〕→ 人間承認 → Job 3 OIDC `<env>-apply` 同一 ChangeSet `execute-change-set` → `observe`/`verify`）が E2E 検証済みであり、Job 1a からの OIDC トークン要求・Job 1b での PR コード実行が拒否されること、および **`environment:<env>-attest` の OIDC トークンで Azure Federated Credential / AWS IAM ロールの引受けが拒否される**（クラウド IAM は `<env>-preview` / `<env>-apply` のみ信頼）ことを攻撃テストで確認済みである。
- [ ] `<env>-preview` の Prepare-Only ロールで、AWS `ExecuteChangeSet`・スタック変更が明示 `Deny` により失敗し、Azure `az deployment group what-if --validation-level ProviderNoRbac`（Azure CLI `>= 2.76.0`。`pack-cloud` の Azure 有効時に `forge doctor` が `az --version >= 2.76.0` を検査済み）が `deployments/write` なしで成功することが検証済みである。
- [ ] `overdrive` モードで Discovery → Authoring → `forge cloud plan` → `forge cloud validate` → PR → Job 1a `synth` → Job 1b `attest` → Job 2 `preview` が人間停止なしで完走し、Job 3 `apply` で停止する（組織ポリシー事前認可済み使い捨て `dev` サンドボックスのみ例外）。

---

## 4. 運用 KPI（定量的成功基準）

| KPI | 目標値 |
|---|---|
| **本体保守フットプリント** | ≤ 500 ファイル / 1 言語（Node `24.22.3+` / `26.13.1+` TS）/ 5 スキル / 10 役割 |
| **常時コンテキスト衛生** | `AGENTS.md <= 100 行` / 各 `SKILL.md <= 80 行` / ルール抑制・重複混在 0 件 / AI による `AGENTS.md`・`SKILL.md` 無承認追記 0 件 |
| **Hook 実行レイテンシ** | p95 `< 200ms`（macOS / Linux / Windows PS 5.1 & PS 7） |
| **自律修復率（Self-Healing Rate）** | ≥ 85%（決定論検証器診断のみで人間介入なし通過） |
| **境界突破事故件数** | **0 件**（未承認 Apply / 本番 DB 誤接続 / 秘密混入 / 無断テスト削除 / 非 GHEC 公開露出 / `overdrive` モードでの不可逆一方通行ドア自律通過） |
| **独立評価初回通過率（Final Independent Reviews）** | ≥ 80%（`forge retro` で継続追跡・改善） |
| **ゲート変異検出率（Gate Mutation Catch Rate）** | **= 100%**（合格証拠に数える全ゲートで、宣言済み植込みミュータントの生存 0 件） |
| **未証明レビューノイズ率（Unproven Review Noise）** | **= 0%**（報告される全 Interrogation 指摘が `run_proof` を保持；破棄分は `dropped_unproven_count` として別計上） |
| **`Overdrive Mode` Zero-Touch PR 完了率** | ≥ 80%（`overdrive` 実行のうち、不可逆一方通行ドアと純粋プロダクトスコープ `OQ-*` 以外の人間介入ゼロで `ExitPredicate` を満たしマージ可能 PR に到達した割合；`decisions.tsv` ＋ `trail_audit` で算出） |
