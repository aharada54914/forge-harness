# 00. 構想書：次世代フロンティアモデル向け開発ハーネス「Forge Harness」(v6.0 — Overdrive Autonomous Verification Factory)

- **文書ID**: `FORGE-CONCEPT-001`
- **ステータス**: v6.0（2026年12月・先行事例 3 系統〔参照源 S1〜S5 — §2.0〕の批判的統合＋全26文書横断再監査済み・実装着工ベースライン）
- **一行定義**: **可逆な作業は人間を一度も待たずに自走し、検証は「実行で証明された証拠」だけを信じ、物理的に不可逆な一方通行ドアでのみ止まる** 決定論カーネル駆動の自律検証ファクトリー。
- **対象スコープ**: DDD → UI 設計 → SQL → Azure（`microsoft/azure-skills` + `@azure/mcp --read-only`）/ AWS（`aws/agent-toolkit-for-aws` + `aws:ViaAWSMCPService` / `aws:CalledViaAWSMCP` + Read-Only IAM）→ ソフトウェアの **構築（Day 1）＋ 継続進化・仕様改訂・バグ修正（Day 2+）** ＋ 多層独立評価 ＋ Run-Proven 敵対的検証 ＋ DADS 進捗ダッシュボード ＋ 自己改善メタハーネス
- **実行モード**: `execution_mode: "overdrive"`（既定・自律完走）／ `"governed"`（オプトイン・人間承認ゲート）
- **想定ランタイム**: Node.js `>= 24.22.3`（Krypton Maintenance LTS）／推奨 `>= 26.13.1`（Lithium Active LTS・`CVE-2026-58043` / `106071` / `106073` / `123829` パッチ済み）＋ TypeScript 7.0 GA（Go ネイティブコンパイラ `tsc`・`erasableSyntaxOnly`・ローカル OS/Arch/Node 版別 Compile Cache）
- **対応 OS ＆ シェル**: macOS（Apple Silicon & Intel）・Linux（x64 & ARM64）・**Windows 10/11 ネイティブ（Windows PowerShell 5.1 `powershell.exe` ＆ PowerShell 7+ `pwsh.exe` 両対応 ＋ WSL2）**
- **想定フロンティアモデル特性（2026年12月）**: Claude Opus 5.5 / Fable 5.2（1M コンテキスト・128K 出力・常時 Adaptive Thinking・`$0.20/MTok` プロンプトキャッシュ）、OpenAI Codex（GPT-6.2 Astra / Sol 1M コンテキスト）、Google Gemini フロンティアモデル — **実装者と監査者は異系統モデルに分ける**
- **対応ホスト**: Claude Code / OpenAI Codex / Google Antigravity (`agy`) / GitHub Copilot（1 正本から 4 ホスト自動生成）。`.agents/skills/` と Agent Plugins 1.0 により Cursor 等の Agent Skills 互換ホストとも相互運用
- **対象クラウド IaC**: Azure（Bicep + AVM ＋ Azure Skills/MCP）/ AWS（AWS CDK TS ＋ `aws/agent-toolkit-for-aws`）

---

## 1. エグゼクティブサマリー

$$\text{Agent} = \text{Model} + \text{Harness}$$

フロンティアモデル世代では、エージェントは数時間〜一晩の無人実行で数十本の PR を生む。ここで品質を決めるのは「モデルが賢いか」ではなく、**(1) 人間の承認待ちで止まらないか、(2) エージェントの自己申告ではなく実行証拠で合否を決めているか、(3) 不可逆な操作だけは物理的に止まるか** の 3 点である。

一方でソフトウェアの実態は **「10〜20% が新規構築（Day 1）、80〜90% が改善・仕様改訂・バグ修正・障害対応・廃止（Day 2+）」** であり、状態台帳・データ契約・クラウド境界を持たない軽量ハーネスは、最初のリリース直後から崩れる。

Forge Harness v6.0 は、先行事例 `cursor/plugins/pstack`（Lauren Tan / `@poteto` — [S1]）とその講演 [S3]・運用解説書 [S4]、多ホスト移植版 `michael-denyer/pstack-claude` [S2]、Finatext の「ハーネスは自作せよ」[S5] の **最良の実践を決定論カーネルの内側へ取り込み**、次の 4 本柱で一貫統治する（参照源 S1〜S5 の URL は §2.0）。なお `@poteto` および `pstack` の `/poteto-mode` は外部先行事例の固有名詞としてのみ引用し、Forge Harness 自身はこれを **`Overdrive Mode`（`forge overdrive`）** として実装する（Forge 独自のコマンド・フィールド・ファイル名に `poteto` は一切用いない）。

1. **`Overdrive Mode`（既定）**: `forge doctor --isolation-preflight`（Hook 登録＆ハッシュ信頼・ライブ書込資格情報ゼロの事前隔離検査）を通過してから `autonomy_grant` を発行し、反証可能な `Exit Predicate` を先に固定して、`SCOPING` から Merge-Ready PR（`READY_TO_SHIP`）までを人間 `Approved` 待ちゼロで自走する。`DELIVERED` はターゲットブランチ上でマージコミット SHA を観測した時点でのみ記録する。分岐は質問ではなく `forge compare` の使い捨て試作で決着させる。
2. **Trust the Artifact, Not the Agent**: ゲートは植込み変異（Planted Mutation）で感度を証明したものだけを数え、敵対的指摘は実行再現 `run_proof` を持つものだけを残す。トークン予算の約 70% を検証に充てる。
3. **不可逆一方通行ドアの物理停止**: 本番 Cloud `apply`・非サンドボックス DB 書込・共有ブランチ `force-push`・未同意 Egress・破壊的削除だけは、`overdrive` でも Plane 3 の物理境界で停止する。
4. **Living System Spec × Change Delta × 状態レジャー**: DDD / SQL / Cloud / UI の契約を JSON Schema（10 本）で機械検証し、Day 2+ の全変更を `changes/CHG-NNN/` 単位で原子統合する。

> 旧 `sdd-forge` との 1 対 1 採否比較・NFR は [09-sdd-forge-diff-and-nfr.md](./specs/09-sdd-forge-diff-and-nfr.md)、Day 2+ 継続進化は [10-day2-evolution-amendment-and-bugfix.md](./specs/10-day2-evolution-amendment-and-bugfix.md)、UI 設計＆DADS 進捗ダッシュボードは [11-ui-design-and-status-dashboard.md](./specs/11-ui-design-and-status-dashboard.md)、実装アーキテクチャは基本設計書（[design/01](./design/01-system-architecture-and-modules.md)・[design/02](./design/02-host-and-os-compatibility-matrix.md)・[design/03](./design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md)）を参照。

---

## 2. 先行事例の批判的統合（Critical Synthesis of Prior Art）

### 2.0 参照源（5 件 — 個別引用）

| # | 参照源 | URL | 種別 |
|---|---|---|---|
| S1 | `cursor/plugins` リポジトリの `pstack`（Lauren Tan `@poteto`、Cursor 向け上流原典） | <https://github.com/cursor/plugins/tree/main/pstack> | OSS リポジトリ |
| S2 | `michael-denyer/pstack-claude`（`open-pstack`、上流 `pstack` の多ホスト移植版） | <https://github.com/michael-denyer/pstack-claude> | OSS リポジトリ |
| S3 | AI Engineer 講演 "All Code Is Slop (Except Mine)"（Lauren Tan） | <https://www.youtube.com/watch?v=O_zcc6Xl12g> | 講演動画 |
| S4 | `sc30gsw` Zenn Book "Cursor pstack: build the environment behind 2,500 agent PRs a month" | <https://zenn.dev/sc30gsw/books/7ff701b9811d04> | 技術書（Web） |
| S5 | Finatext / Nowcast CTO 隅田氏「コーディングエージェントのハーネスは自作せよ（このように）」 | <https://zenn.dev/finatext/articles/5f8e8dc8a4bc41> | 技術記事 |

> 確認済みの成果物事実（ファイル数・翻訳方式・ランタイム依存）と出典の対応は [specs/09 §0.0](./specs/09-sdd-forge-diff-and-nfr.md) を正本とする。**ホスト間翻訳方式の区別（`MUST`）**: 上流 `pstack` [S1] は Cursor のツール名・機能名をアダプタ文書（`docs/harness/claude-code.md`）で対応付け、**実行時にエージェントがプロンプト上で翻訳する（ランタイム翻訳）**。`pstack-claude` [S2] は `tools/sync.mjs`＋置換表 `tools/substitutions.json` を **インストール前の同期・生成時に適用し（コンパイル時翻訳）**、独自フォークを `tools/forks.json` に宣言（未宣言フォークは同期失敗）、`tools/generate.mjs --check` で陳腐コピーを CI 拒否する。Forge は後者の方式を `forge manifest sync --check` として採用する。

### 2.1 採用したもの・超えたもの

| 先行事例 | Forge v6.0 が採用・昇華したもの | 先行事例の限界と Forge v6.0 の超越点 |
|---|---|---|
| **`cursor/plugins/pstack`（Lauren Tan `@poteto` — [S1]）＋講演 "All Code Is Slop (Except Mine)"（[S3]）＋ `sc30gsw` Zenn 本（月 2,500 エージェント PR 運用 — [S4]）** | ① `/poteto-mode` の自律完走 → **`Overdrive Mode`（`forge overdrive`）**（可逆作業で人間を待たない・期間ではなく反証可能な `ExitPredicate`・`OQ-*` は `forge compare` の試作で決着・`/loop` 夜間実行互換）。② **Inverse Pyramid of Trust**（有機的コードベース＋ディレクトリ境界 → 型＆自己教示 Lint → 実行時 Feature Map＋形式検証 → 最小限の散文）。③ **Anti-Alibi Hygiene**（`comment-auditor` が言い訳コメント・コメントアウト死骸・未承認 `@ts-ignore` / `eslint-disable` を遮断）。④ **Run-Proven Interrogation**（異系統モデルが diff を壊しに行き、実行で再現できた所見だけを残す）。⑤ 科学的ループ（`Hillclimb`・`Attack the Premise`・`decisions.tsv`・`/ketchup` 朝報） | 80 超の Markdown スキル／プレイブック群に依存し [S1]、自らの `/no-prose` 理想に反してコンテキスト圧縮時にドリフトする。ホスト間対応はアダプタ文書を介した **実行時のプロンプト内ツール名翻訳** で、誤翻訳・存在しないツール呼出・トークン浪費の余地を残す。**決定論的状態レジャー・JSON Schema 契約・SQL サンドボックス検証・Cloud IAM/OIDC の TOCTOU 境界がいずれも存在しない**。「計画を信じない、最良の仕様はコード」という立場は、複数コンテキストの DDD・状態を持つ SQL `expand-contract`・Brownfield IaC で破綻する。→ Forge は同じワークフローを **5 スキル・500 ファイル未満の状態機械カーネル** の内側に符号化し、Living System Spec と SQL / Cloud 物理安全を保持したまま自走させる |
| **`michael-denyer/pstack-claude`（`open-pstack` — [S2]）** | ① **コンパイル時マルチホスト翻訳**（[S2] の `tools/sync.mjs`＋`tools/substitutions.json`＋`tools/forks.json` 宣言フォーク方式 → Forge は `forge manifest sync --check` でゼロバイトドリフトを CI 強制。上流 `pstack` [S1] のような実行時のプロンプト内ツール名翻訳を LLM にさせない）。② **Planted-Mutation Gate Calibration**（`.mutations`：植込み欠陥で赤化を証明したゲートだけを数える）。③ **Patch-ID ＆ Merge-Tree Restack 規律**（`{ head_sha, base_sha, merge_tree_sha?, patch_id }` の 3 ケース判定 — Case 1 非交差 Blast-Radius＋`git merge-tree --write-tree` クリーンなら軽量スモークで受領証再利用／Case 2 `patch_id` 不変なら新 `merge_tree_sha` で決定論ビルド＋影響層テストのみ／Case 3 `patch_id` 変化・競合解決・契約重複なら `SELF_CHECKING` で全再検証 — で CI 無限リベースを防止）＋副作用生存監視（`stuck_after_ms`）＋孤児 Worktree プロセス掃除＋数式無害化した原子的 `decisions.tsv` 追記 | `bun` ＋ `perl` ＋ POSIX シンボリックリンク依存で Windows ネイティブに乗らず、検証がアドホックなシェルスクリプトに留まる。→ Forge は **100% Node TS ネイティブ**（macOS / Linux / Windows PowerShell 5.1 & 7）で、スキーマ検証済みレシートと 4 ホスト ACL Hook に置き換える |
| **Finatext / Nowcast CTO 隅田氏「コーディングエージェントのハーネスは自作せよ（このように）」（[S5]）** | ① **リポジトリ非依存の最小カーネル** と **ドメイン／組織固有パック**（`pack-ddd`・`pack-sql`・`pack-cloud`・UI/DADS）の分離。② Bitter Lesson と **理解負債（Understanding Debt）ゼロ**：AI による `AGENTS.md` / `SKILL.md` への散文自動追記を禁止（**AI Prose Write-Ban**）し、設計者の頭に収まる規模を保つ。③ 既存ルール・スキルが今も効いているかを定期的に測り、効かないものを削る → **`forge ablate`（Blinded Prose Ablation）** | 組織ごとのゼロからの自作は、形式検証された核を持たないため、マルチホスト・Windows・MCP の fail-open 脆弱性を各チームが再発させる。→ Forge は **形式検証済み最小カーネル＋差し替え可能なドメインパック＋組込み `forge ablate` 剪定** を提供する |
| **従来型 SDD（前版 Forge を含む）** | 仕様先行・多層独立評価・状態レジャー・JSON Schema 契約・Living System Spec | 可逆な作業にまで人間 `Approved` を要求し、夜間・並列実行が承認待ちで停止する。→ v6.0 は `Approved` を **`autonomy_grant`（`overdrive`）** と **人間承認（`governed`）** に分岐させ、人間の停止点を不可逆ドアのみに縮める |

### 2.2 位置付け（定量比較）

| 観点 | `pstack` | `pstack-claude` | 組織 DIY | 従来型 SDD | **Forge v6.0** |
|---|---|---|---|---|---|
| 状態レジャー | なし | なし | 任意 | あり | **`changes/CHG-NNN/state.json`（Schema 強制）** |
| データ契約（JSON Schema） | なし | なし | 任意 | 一部 | **10 本・`additionalProperties: false`** |
| DDD / SQL / Cloud 物理安全 | なし | なし | 個別実装 | 文書規約 | **`pack-ddd` / `pack-sql`（`--internal`）/ `pack-cloud`（CI OIDC 4 段階：`synth` / `attest` / `preview` Prepare-Only / `apply`）** |
| ホスト間翻訳 | 実行時（ランタイム）翻訳：アダプタ文書を読んだエージェントがプロンプト上でツール名を読み替え | コンパイル時翻訳：`tools/sync.mjs`＋`tools/substitutions.json`＋`tools/forks.json` 宣言フォーク | 任意 | 手動 | **コンパイル時刻印（`forge manifest sync --check`・未展開 `{{...}}` / `HOST_TOOL_NAME_LEAK` で CI FAIL）** |
| 可逆作業での人間停止 | ゼロ | ゼロ | 任意 | 毎フェーズ | **ゼロ（`overdrive`）／任意（`governed`）** |
| 不可逆操作の停止 | 規約頼み | 規約頼み | 任意 | 人間承認 | **Plane 3 物理境界（両モード共通）** |
| ゲート感度証明 | なし | `.mutations` | なし | なし | **全ゲートで Planted-Mutation 必須** |
| 散文量 | 約 80 ファイル | 中 | 小 | 大 | **5 スキル × 80 行以内＋`forge ablate`** |
| Windows PowerShell 5.1 / 7 | — | 非対応 | 任意 | 一部 | **両対応（6 原則）** |

---

## 3. 7 つの設計原則（v6.0）

1. **引き算のハーネス（Agent Bitter Lesson × 最小カーネル）**: モデルの推論で解ける手順・探索・モデルルーターは削り、決定論的境界（型・スキーマ・AST・OPA・コンテナ実機・TLA+ / Lean 4・Hook）へ集中する。スキルは 5 本に固定し、`forge ablate` で寄与しない散文を定期削除する。
2. **Context Engineering（Reduce / Offload / Isolate）＋ AI Prose Write-Ban**: `AGENTS.md` は 100 行以内の地図、`SKILL.md` は 80 行以内の Progressive Disclosure。記憶は Git・変更単位レジャー（`state.json`）・追記専用 `decisions.tsv` に置き、AI による `AGENTS.md` / `SKILL.md` への長文追記は禁止する。
3. **Inverse Pyramid of Trust（決定論層と推論層の厳格分離）**: 信頼は「コードベースの構造（ディレクトリ境界・脚を撃つ API の排除）→ 型と自己教示 Lint（エラーが代替 API を名指す）→ 実行時検証（Feature Map＋driver CLI）と形式検証（`forge domain model-check`）→ 最小限の散文」の順に置く。合否・状態遷移・ハッシュ・権限遮断・Blast-Radius は 100% 決定論コードで行う。
4. **Trust the Artifact, Not the Agent**: 自己採点を禁止し、ドメイン・仕様（P1〜P6）・実装（G1〜G5 + Visual）・改善案（WFI 2 サイクル）を Fresh-Context で独立評価する。ゲートは **Planted-Mutation Calibration** で感度を証明したものだけを数え、敵対的指摘は **`run_proof`** を持つものだけを残す。
5. **Never Block on the Human, Physically Stop at One-Way Doors**: `overdrive` では可逆作業（ブランチ・Worktree・コード・テスト・`domain.yaml`・`--internal` SQL 検証・ローカル synth/OPA・PR 作成更新・自 PR ブランチの `--force-with-lease`）を無停止で進め、**5 つの不可逆ドア**（本番 Cloud `apply`・非サンドボックス DB 書込・共有ブランチ `force-push`・未同意 Egress・破壊的削除）だけを 4 ホスト ACL Hook・Node `--permission`・GitHub Environment / OIDC で物理遮断する。Hook がスキップされ得る経路に備え、`autonomy_grant` は `forge doctor --isolation-preflight`（Hook 登録＆ハッシュ信頼・ライブ書込資格情報ゼロ）通過後にのみ発行する。
6. **Living System Spec × Change Delta（Day 2+ ファースト）**: 変更はすべて `changes/CHG-NNN/` として起票・検証し、出荷時に Living System Spec へ原子統合する。`patch_identity` で再検証を最小化し、緊急ホットフィックスも「ハードガード不変＋72 時間事後精算義務」でハーネス内に包摂する。
7. **科学的自己進化（Attack the Premise × 2 回再発ルール）**: 同一ゲート 2 連敗で前提反証プローブを強制し（`PREMISE_ATTACK_REQUIRED`）、最適化は `forge measure` の 1 変更 1 計測で行う。失敗はテレメトリから **2 回再発ルール** で抽出し、`決定論ルール/テスト → Pitfall カタログ →（3 回反復＋盲検 Ablation 時のみ）スキル` の順で昇格させる。`decisions.tsv` は異系統モデルが生トランスクリプトと突合する。

---

## 4. 実行モード：`overdrive`（既定）と `governed`（オプトイン）

| 観点 | `overdrive`（既定・自律完走） | `governed`（オプトイン・人間承認） |
|---|---|---|
| 起動 | `forge overdrive "<goal>" [--playbook auto\|feature\|bugfix\|refactor\|hillclimb\|autopilot-stack\|autopilot-full\|figure-it-out] [--loop <interval>]` | `forge plan` / `forge change`（`execution_mode: "governed"`） |
| 完了条件 | `exit_predicate`（`summary`・`check_commands[]`・任意 `metric_target`）を最初に記録。壁時計のみの述語は `INVALID_DURATION_PREDICATE` | 仕様の受入条件＋人間承認 |
| `SCOPING` の未決事項 | 実験で決着できる `OQ-*` は `forge compare`（2〜3 案の使い捨て Worktree 試作）で解消。製品方針の真の曖昧さのみ停止 | `OQ-*` を人間に質問 |
| Pre-Flight 隔離検査 | `autonomy_grant` 発行前に `forge doctor --isolation-preflight` 必須：① ホスト Hook 登録＆ハッシュ信頼（不合格は `HOOK_BYPASS_DETECTED`）② 環境変数・`.env*` のライブ書込 DB／クラウド資格情報ゼロ（検出時 `UNISOLATED_LIVE_CREDENTIALS`、exit `2`）③ ネイティブカーネルサンドボックスのない OS（WSL2 / DevContainer 外の Windows）では `--internal`／DevContainer 実行、または検証済み PreToolUse Hook＋ライブ書込資格情報ゼロ（[design/02](./design/02-host-and-os-compatibility-matrix.md) §1.3） | 任意（`forge doctor` で同検査を実行可能） |
| `SPEC_APPROVED` 以降の権限 | P1〜P6 PASS＋Pre-Flight 隔離検査 PASS でカーネルが `autonomy_grant`（`mode: "overdrive"`・`granted_by_invocation: true`・`irreversible_boundary: "pause-at-apply"`・任意 `head_sha`・`granted_at`）を記録し即遷移（Tier 0 は `SCOPING → SPEC_APPROVED`、Hotfix 精算は `HOTFIX_EXPEDITED → RECONCILING` で発行）。`BLOCKED` 進入で既存 grant は再利用不可となり、復帰は `forge unblock --reverify`（`exit_predicate`・`head_sha`・Pre-Flight 隔離検査を再検証）による **新しい `autonomy_grant`** 発行時のみ | `approval`（`github-pr-review` / `signed-tag` / `github-environment`・`verified: true`）必須（Tier 1/2 は `SPEC_APPROVED` 以降、Tier 0 は `DELIVERED` / `RECONCILING` / `RECONCILED` のみ） |
| ドメインモデル確定 | `forge domain lock --overdrive` → `Verified-Locked`＋`lock_proof`（validator・2 視点 verdict・本文の SHA-256） | `forge domain lock` → `Locked`＋人間 `approval` |
| 到達点 | Merge-Ready PR（PR 作成・更新で `READY_TO_SHIP`）。`autopilot-full` のみブランチ保護＋検証群 PASS 時に Auto-Merge Queue へ。**`READY_TO_SHIP → DELIVERED` はターゲットブランチ上でマージコミット SHA を観測した時点でのみ**（自動マージまたは人間マージ） | 人間レビュー済み PR（`DELIVERED` は同じくマージコミット SHA 観測時のみ） |
| 不可逆ドア | **停止**（`IRREVERSIBLE_BOUNDARY_PAUSE`） | **停止**（同左） |
| 事後監査 | `decisions.tsv` を異系統モデルが監査し `trail_audit.attention_flags[]` を DADS ダッシュボードへ。`forge trail-audit` で朝報 | 同左（任意） |

> **両モード共通の絶対規則**: エージェントは人間承認を偽装できず、`autonomy_grant` は Plane 3 の不可逆操作を一切認可しない。

---

## 5. Day 1 構築 → Day 2+ 継続進化の連続ライフサイクル

```mermaid
flowchart TD
    D1["Day 1: 初期構築 (DDD -> UI -> SQL -> Cloud -> App)"]
    LIVE["OPERATING: Living System Spec (コア4層 + UI Design System)"]
    DRIFT["4層継続ドリフト監視 (Spec / Domain / SQL / Cloud)"]
    CHG["Change Delta 起票 + ExitPredicate 固定 (feature / spec-amendment / bugfix / hotfix / refactor / deprecation)"]
    ARENA["forge compare (OQ-* を試作で決着)"]
    BR["Blast-Radius 算出 + 4層欠陥トリアージ"]
    VER["隔離検証 + 多層独立評価 + Planted-Mutation 較正 + forge prove-findings"]
    PREM["Attack the Premise (premise_checks)"]
    PR["Merge-Ready PR (READY_TO_SHIP) / Auto-Merge Queue (overdrive: 人間停止ゼロ / DELIVERED はマージSHA観測時のみ)"]
    DOOR["不可逆ドア: 本番 apply / 本番 DB / 共有 force-push (両モードで停止)"]
    REC["Reconcile: Living System Spec へ原子統合"]
    META["Meta-Harness (Retro + WFI 2サイクル監査 + forge ablate)"]

    D1 --> LIVE
    LIVE --> DRIFT
    DRIFT -->|"乖離・障害・改善要求"| CHG
    LIVE -->|"新機能・仕様改訂・リファクタ"| CHG
    CHG --> ARENA --> BR --> VER
    VER -->|"同一ゲート2連敗"| PREM
    PREM --> VER
    VER --> PR --> DOOR --> REC --> LIVE
    VER -.->|"Telemetry / decisions.tsv"| META
    META -.->|"決定論ルール・Fitness 強化 / 無寄与散文の削除"| VER
```

---

## 6. ハーネス自身の戦略的 DDD 設計（Strategic Design）

### 6.1 サブドメイン分類

| 分類 | Bounded Context | 設計方針 |
|---|---|---|
| **Core Domain（競争優位・安全性の核）** | **1. Verification & Multi-Loop Evaluation**（Planted-Mutation 較正・Run-Proven Interrogation 含む）<br>**2. Safety Boundary & Governance**（不可逆ドア境界・`autonomy_grant` 検証）<br>**3. Self-Improvement (Meta-Harness)**（`forge ablate`・`decisions.tsv` 監査） | 最優先で内製し、TLA+ / Lean 4 自己検証・敵対的テスト・Self-Fitness Functions で極限まで堅牢化する |
| **Supporting Subdomains（専門ドメイン＆進化オーケストレーション）** | **4. Workflow & System Evolution Context**（`forge overdrive` ルーター・Day 1 ＋ Day 2+ Change/Hotfix/Reconcile・`forge compare` / `forge measure`）<br>**5. Domain Modeling (`pack-ddd`)**<br>**6. Data Evolution (`pack-sql`)**<br>**7. Cloud Delivery (`pack-cloud`)** | 単一 CLI 上の疎結合パックとして実装し、Published Language と ACL で連携。SQL と Cloud は Separate Ways で非結合を維持する |
| **Generic Subdomains（外部・ホスト委譲）** | **8. Host Adapter Context（4 ホスト × 3 OS）**<br>**9. Host LLM / Docker / GitHub Actions OIDC** | 1 正本からの薄いアダプタ生成のみ保持し、モデル実行・コンテナ・OIDC 実行環境は外部標準へ委譲する |

### 6.2 ハーネス自身の Context Map

```mermaid
flowchart TD
    subgraph CORE["Core Domain (核)"]
        EV["Verification & Evaluation Context (Mutation Calibration / Interrogate)"]
        GOV["Safety Boundary & Governance Context (One-Way Door / AutonomyGrant)"]
        META["Self-Improvement Meta-Harness Context (Retro / WFI / Ablate)"]
    end

    subgraph SUP["Supporting Subdomains"]
        WF["Workflow & System Evolution Context (overdrive Router / Day1 + Day2+)"]
        DDD["Domain Modeling Context (pack-ddd)"]
        SQL["Data Evolution Context (pack-sql)"]
        CLD["Cloud Delivery Context (pack-cloud)"]
    end

    subgraph GEN["Generic Subdomains"]
        HOST["Host Adapter Context (4 Hosts x 3 OS)"]
        EXT["Host LLM / Docker / GitHub Actions OIDC"]
    end

    DDD -->|"Published Language: domain-graph/v1"| SQL
    DDD -->|"Published Language: domain-graph/v1"| CLD
    DDD -->|"Published Language: domain-graph/v1"| WF
    SQL -.->|"Separate Ways: DB内部とCloud基盤は非結合"| CLD
    WF -->|"OHS: forge CLI / Ledger / Change Delta / ExitPredicate"| EV
    WF -->|"Blast-Radius & Reconcile"| DDD
    WF -->|"Blast-Radius & Reconcile"| SQL
    WF -->|"Blast-Radius & Reconcile"| CLD
    GOV -->|"Conformist: PreToolUse Hook / Hotfix Guard / Secret Scan / AutonomyGrant 検証"| WF
    GOV -->|"Conformist: Apply 3-Guard & OIDC (両モードで不可逆停止)"| CLD
    GOV -->|"Conformist: Sandbox & No-Prod-Conn"| SQL
    WF -->|"Read-Only Telemetry / decisions.tsv"| META
    EV -->|"Verdict / run_proof / Calibration Events"| META
    META -->|"Approved WFI -> Rule/Fitness 昇格"| GOV
    META -->|"Approved WFI -> Sensor 昇格"| EV
    WF -->|"ACL: forge.manifest.json"| HOST
    HOST --> EXT
```

### 6.3 ハーネス自身のユビキタス言語（Ubiquitous Language）

| 正典用語（Canonical） | 日本語 | 厳密定義 | 禁止同義語（混同禁止） |
|---|---|---|---|
| **Overdrive Mode** | 自律完走モード | `execution_mode: "overdrive"`。`forge doctor --isolation-preflight` 通過・`ExitPredicate` 固定後、可逆作業を人間 `Approved` 待ちゼロで Merge-Ready PR（`READY_TO_SHIP`）まで進め、不可逆ドアでのみ停止する既定モード | YOLO Mode, Auto-Approve |
| **Exit Predicate** | 完了述語 | `exit_predicate`（`summary`・`check_commands[]`・任意 `metric_target`）。全コマンド exit `0` で真になる反証可能な完了条件。壁時計時間は不可 | Time Box, "4 時間回す" |
| **Autonomy Grant** | 自律権限付与 | P1〜P6 PASS かつ `forge doctor --isolation-preflight` PASS 時にカーネルが記録する `autonomy_grant`（`irreversible_boundary: "pause-at-apply"`）。`overdrive` で人間 `approval` を置き換えるが、不可逆操作は認可しない。`BLOCKED` 後は `forge unblock --reverify` で再発行されたものだけが有効 | Self-Approval, Fake Approval |
| **Irreversible One-Way Door** | 不可逆一方通行ドア | 本番 Cloud `apply`・非サンドボックス DB 書込・共有ブランチ `force-push`・未同意 Egress・破壊的削除の 5 種。両モードで Plane 3 物理境界が停止させる | Risky Step |
| **Planted-Mutation Calibration** | 植込み変異較正 | ゲート・テスト・TLA+ / Lean 検査が人工欠陥（`.mutations`）を赤にすることを証明する手続き。1 件でも変異が生存すれば `GATE_INSENSITIVE` で合格証拠に数えない | Coverage %, Green Build |
| **Run-Proven Interrogation** | 実行証明型尋問 | `forge prove-findings` で異系統モデルが diff の破壊を試み、`run_proof`（`command`・`exit_code`・`observed_excerpt`・`breaks_intent`）を持つ所見のみ残す。無証拠の所見は `DROPPED_UNPROVEN` として計数・破棄 | Opinion Review, LGTM |
| **Attack the Premise** | 前提攻撃 | 同一 `gate_id` で `consecutive_same_gate_failures >= 2` のとき、3 回目の修正前に `forge diagnose --attack-premise` で共有前提を反証するプローブを実行し `premise_checks[]` に記録する規律 | Retry, One More Fix |
| **Anti-Alibi Hygiene** | 言い訳排除衛生 | `comment-auditor` と `@ast-grep` が、回避策の言い訳コメント・コメントアウト死骸・未承認 `@ts-ignore` / `eslint-disable` を遮断し、根本原因の修正を強制すること | TODO Later, Known Issue |
| **Blinded Prose Ablation** | 盲検散文アブレーション | `forge ablate` が Full / Domain-only / Minimal の 3 アームを盲検反復実行し、トランスクリプトのファイル参照監査と合わせて、寄与しないルール・スキル・文書を削除候補にする手続き | Prompt Tuning |
| **Decision Trail** | 判断証跡 | `changes/CHG-NNN/decisions.tsv`（`ts`・`run_id`・`phase`・`decision`・`why`・`evidence`・`result`）。追記専用・原子書込・`=`/`+`/`-`/`@`/`"` 始まりセルは `'` で無害化 | Chat Log |
| **Living System Spec** | 稼働システム現在正本 | 本番稼働中の真実を表す現在正本（コア 4 層：`domain/domain.yaml`・`system/specs/`・`db/sql-contract.yaml`・`infra/**/cloud-intent.yaml` ＋ UI スコープ時の `design-system/` 計 5 層） | Old Spec, Feature Folder |
| **Change Delta** | 変更差分集約 | Day 2+ の 1 変更単位（`changes/CHG-NNN/`）。完了時に Living System Spec へ統合される | Ad-hoc Patch, Ticket Note |
| **Blast Radius** | 影響波及範囲 | 変更起点から静的依存グラフで算出された下流 `STALE` 対象一覧（DDD/UI/SQL/Cloud/App/Tests） | Guess, Impact Memo |
| **4-Layer Defect Classification** | 4 層欠陥分類 | バグ原因が `code-defect`・`spec-defect`・`domain-defect`・`infra-config-defect` のどの層にあるかの明示分類 | Just a Bug |
| **Characterization Test** | 現行挙動固定テスト | リファクタリングや改訂前に既存の稼働挙動をスナップショット固定するテスト | Mock Test |
| **Break-Glass Hotfix** | 緊急ホットフィックス | 本番障害用の迅速レーン。ハード安全ガードは維持し、72 時間以内の **Reconciliation Debt（事後精算負債）** を強制発行する | Bypass, Quick Hack |
| **Mechanical Check** | 機械検証 | 決定論スクリプトの合否。感度未証明のものは完了（`Done`）の根拠にしない | Final Review |
| **Independent Evaluation** | 独立評価 | 実装会話履歴を持たない Fresh-Context 評価者による観点別最終判定 | Self-Review |
| **Unknown Outcome** | 結果未確定 | タイムアウトや通信断により外部副作用の成否が不明な状態（観測前リトライ禁止） | Failed, Flaky |
| **WFI (Workflow Improvement)** | ワークフロー改善提案 | 2 回再発根拠（スキルは 3 回）＋2 サイクル独立監査（PASS の `cycle2_audit` 受領証）を経るハーネス改修案。`tier-1-deterministic` は承認経路を問わず `mutation_proof_sha256` 必須で、その場合のみ `overdrive-deterministic-gate` で自動承認可、それ以外は人間 PR 必須 | Prompt Tweak |

---

## 7. ハーネス自身の戦術的 DDD 設計（7 集約ルート）

| 集約ルート | 所属コンテキスト | 永続化正本 | 絶対に破ってはならない不変条件（Invariants） |
|---|---|---|---|
| **`WorkflowRun`** | Workflow & Evolution | `changes/CHG-NNN/state.json` | 変更単位に独立（並列 PR 競合ゼロ）；`execution_mode` 必須；`overdrive` は `exit_predicate` 必須かつ `SPEC_APPROVED` 以降は `autonomy_grant` 必須、`governed` は Tier 1/2 の `SPEC_APPROVED` 以降と全 Tier の `DELIVERED`/`RECONCILING`/`RECONCILED` で `approval.verified === true` 必須；`autonomy_grant` 発行前に `forge doctor --isolation-preflight` 必須、`BLOCKED` からの復帰は `forge unblock --reverify` による新 `autonomy_grant` のみ；`READY_TO_SHIP → DELIVERED` はマージコミット SHA 観測時のみ；`consecutive_same_gate_failures >= 2` で前提反証なき 3 回目修正禁止；遷移は `ALLOWED_WORKFLOW_TRANSITIONS` に限定；未精算 Hotfix 期限超過中は全非 Hotfix 出荷禁止 |
| **`ChangeRequest`** | Workflow & Evolution | `changes/CHG-NNN/change.yaml` | `execution_mode` 必須；Living System Spec の `baseline_sha256` と `blast_radius` を必ず紐付け；`bugfix`/`hotfix` は 4 層 `defect_layer` 必須；`hotfix` 72h 精算負債の唯一 SSOT；無人判断は `decision_trail_path`（`decisions.tsv`）へ追記 |
| **`DomainGraph`** | Domain Modeling | `domain/domain.yaml` | 全参照 ID 実在・孤立状態ゼロ；`Verified-Locked` は `lock_proof`（validator・2 視点 verdict・本文の SHA-256）必須で人間承認不要；`Locked` は人間承認ハッシュ一致；直接編集禁止；更新時は下流契約へ `STALE` 自動伝搬 |
| **`SqlEvolutionUnit`** | Data Evolution | `db/sql-contract.yaml` | 単一 Migration Owner；厳格エンジン一致；`--internal` サンドボックス検証は両モードで自走、非サンドボックス DB 書込は不可逆ドア；破壊的 DDL は Hotfix でも `expand-contract` 必須；`mutation_check_ref` の変異生存で `GATE_INSENSITIVE`；`UNKNOWN` 時は観測完了まで再実行禁止 |
| **`CloudDeploymentUnit`** | Cloud Delivery | `infra/**/cloud-intent.yaml` + CI Receipt | ローカル書込禁止；`APPLY_AUTHORIZED`/`EXECUTING` は Fresh Preview + Environment 承認（`approval_ref`）+ Lock Valid の 3 条件必須で、**`autonomy_grant` はこれを満たさない**；Brownfield 破壊的置換は明示承認必須 |
| **`EvaluationSession`** | Verification & Evaluation | ラン固有証跡ディレクトリ | 実装セッションと会話履歴ゼロ共有（異系統モデル優先）；Read-Only / Read-and-Verify 物理境界＋実行前後 `computeWorktreeStateDigest(cwd)`（`HEAD`＋`.git/index`＋全変更・未追跡ファイル内容＋`.forge/` ツリーの SHA-256 — 正準定義は [design/02](./design/02-host-and-os-compatibility-matrix.md) §2.2）完全一致；`Review-Inputs-SHA256` 前後一致；`coverage_complete === false` で完了不可；敵対的所見は `run_proof` 必須・無証拠は `dropped_unproven_count` に計数のみ；`gate_calibration_verified` 未達のゲートは合格証拠にしない |
| **`ImprovementProposal`** | Self-Improvement | `docs/workflow-improvements/WFI-NNN.yaml` | 2 回以上の実測再発根拠必須（スキルは 3 回）；Cycle 1/2 監査者は生出力非共有；`audit_attempt` は 1 始まり（`1..3`、`0` は `Not-Started` のみ）で、試行 3 の `NEEDS_REVISION` または任意試行の `BLOCKED` で `Human-Blocked`；`Approved` 以降は PASS の `cycle2_audit` 必須；`tier-1-deterministic` は `Approved` 以降 `approval.mechanism` を問わず `mutation_proof_sha256` 必須、`overdrive-deterministic-gate` は `tier-1-deterministic` のみ有効でそれ以外は `human-pr`；`tier-3-project-skill` と `tier-4-plugin-core`（`plugin-improvement`）の承認以降は `ablation_scorecard_ref` 必須 |

---

## 8. 3 プレーン物理分離アーキテクチャ

```mermaid
flowchart TD
    subgraph P1["Plane 1: Intent & Context Plane (推論・対話・無権限)"]
        MAP["AGENTS.md (100行以内・唯一の地図 / AI 長文追記禁止)"]
        SKILLS["Agent Skills (最小5スキル・各80行以内 / forge ablate で剪定)"]
        MCP["Lazy Read-Only MCP (Azure / AWS 公式カタログ参照のみ)"]
    end

    subgraph P2["Plane 2: Deterministic Kernel & Autonomous Verification Factory (ローカル決定論・隔離実行・人間停止ゼロ)"]
        CLI["forge CLI + forge overdrive Router (Node 24.22.3+/26.13.1+ TS + ローカルOS/Arch別 Compile Cache)"]
        HOOKS["PreToolUse Hooks + Node --permission (4ホストACL・p95 200ms未満)"]
        LEDGER["Per-Change Ledger (state.json: execution_mode / exit_predicate / autonomy_grant / patch_identity) + change.yaml + decisions.tsv + Living Specs"]
        ARENA["forge compare (2-3 使い捨て Worktree 試作で OQ-* 決着)"]
        WT["Isolated Git Worktree + Testcontainers (PG/MSSQL/MySQL --internal)"]
        VER["Self-Healing Verifiers (Schema/AST/SQL/IaC/TLA+・Lean/Blast-Radius/Anti-Tamper/Anti-Alibi) + Planted-Mutation Calibration"]
        EVAL["Multi-Loop Fresh-Context Evaluators (Domain/Spec/Gate/Visual/WFI) + forge prove-findings (run_proof)"]
        META2["Meta-Harness Engine (OTel/Metrics/Retro/TIA/Self-Fitness/measure/ablate/trail-audit)"]
    end

    subgraph P3["Plane 3: Irreversible Delivery & Optional Governed Plane (CI / 不可逆境界 / 任意の人間承認)"]
        MRQ["Merge-Ready PR / Auto-Merge Queue (overdrive: 人間停止ゼロ / autopilot-full はブランチ保護 + 検証群 PASS 時のみ)"]
        GOVPR["Governed PR Approval (governed のみ: CODEOWNERS / signed-tag / Incident Commander)"]
        OIDC["CI Pipeline (4段階ジョブ分離: Job 1a synth (id-tokenなし) / Job 1b attest (PRコード非実行) + OIDC 短命トークン + 定期 Live Drift + TLA+ TLC)"]
        PREV["Job 2 preview: What-If / CloudFormation ChangeSet (OIDC env-preview Prepare-Only) + OPA Policy Gate"]
        DOOR["IRREVERSIBLE_BOUNDARY_PAUSE: 本番 Cloud apply / 非サンドボックス DB 書込 / 共有ブランチ force-push / 未同意 Egress / 破壊的削除"]
        APPLY["Job 3 apply: Governed Apply (同一ChangeSet/Template) + Post-Deploy Observation"]
    end

    P1 -->|"構造化Intent / Change Delta / ExitPredicate"| CLI
    HOOKS -.->|"承認偽装・本番DB・Cloud書込・未精算超過・不可逆操作を物理遮断"| P1
    CLI --> LEDGER
    CLI --> ARENA
    CLI --> WT
    WT --> VER
    VER -->|"構造化診断JSON + 修復ヒント"| P1
    CLI -->|"決定論ゲート全通過後"| EVAL
    EVAL -->|"PASS証跡 + run_proof + autonomy_grant"| MRQ
    EVAL -->|"PASS証跡 (governed)"| GOVPR
    VER -.->|"Telemetry / decisions.tsv"| META2
    EVAL -.->|"Verdict / Calibration"| META2
    MRQ --> OIDC
    GOVPR -->|"人間承認"| OIDC
    OIDC --> PREV
    PREV --> DOOR
    DOOR -->|"Environment Protection 承認 (両モード必須)"| APPLY
```

- **Plane 2 で完結する作業**（`overdrive` では人間停止ゼロ）: 仕様起草・`forge compare` 試作・DDD `Verified-Locked`・UI モック・`forge sql verify`（`--internal`）・`forge cloud plan` のローカル synth / OPA・実装・`forge prove-findings`・PR 作成更新・自 PR ブランチの `--force-with-lease` リベース。
- **Plane 2 への入場条件**: `overdrive` の `autonomy_grant` は `forge doctor --isolation-preflight` 通過後にのみ発行する。CI・ブランチ保護・Cloud IAM はリポジトリ・マージ・クラウド apply の境界を守るが、PreToolUse Hook がスキップされた場合のローカルのライブ DB 接続や子プロセスの外部送信は止められないため、Pre-Flight の資格情報除去＋コンテナ／OS サンドボックス＋PreToolUse Hook でローカル側を守る（[specs/05](./specs/05-security-and-governance.md) §2.0）。
- **Plane 3 の役割**: `overdrive` では到達点（Merge-Ready PR / Auto-Merge Queue — `READY_TO_SHIP`、マージコミット SHA 観測で `DELIVERED`）と不可逆ドアの物理停止のみを担い、`governed` では加えて人間 PR 承認を担う。Cloud CI は Job 1a `synth`（非信頼 PR コード・`id-token` なし）→ Job 1b `attest`（PR コード非実行・Attestation 署名・承認待ちなし `<env>-attest`＝クラウド IAM 信頼対象外）→ Job 2 `preview`（`<env>-preview` **Prepare-Only**）→ Job 3 `apply`（`<env>-apply` Required Reviewers・`IRREVERSIBLE_BOUNDARY_PAUSE`）の 4 段階で分離する（[specs/04](./specs/04-pack-cloud.md) §6・[design/03](./design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §1.2）。

---

## 9. 段階的実装ロードマップ（Phase 0〜3）

| Phase | 対象コンテキスト | 主要マイルストーン |
|---|---|---|
| **Phase 0: Core & Safety** | Workflow + Governance + Host | Node `>= 24.22.3` / `26.13.1` + TS 7.0 単一 CLI、ローカル OS/Arch/Node 版別 Compile Cache、`changes/CHG-NNN/state.json`（`execution_mode`・`exit_predicate`・`autonomy_grant`）、PreToolUse 直接起動＋4 ホスト ACL・Windows PS 5.1/7 両対応（`p95 < 200ms`）・不可逆ドア遮断、4 ホスト＋**10 役割** 6 ブロックエージェント自動生成（`adversary-breaker`・`comment-auditor` 含む） |
| **Phase 1: Overdrive Factory + DDD + Day 2+ + UI/Dashboard + Evaluators + Meta** | Workflow + Domain + Evolution + UI + Evaluation + Meta | **`forge overdrive` ルーター（8 プレイブック・`--loop`）・`forge compare`・`forge prove-findings`（`run_proof`）・Planted-Mutation 較正・Attack the Premise・`decisions.tsv`＋異系統 `trail_audit`・`forge trail-audit`**、DDD 3 ティア＋`Verified-Locked`＋`forge domain model-check`、Living Spec vs Change Delta・Blast-Radius・`patch_identity`・4 層欠陥トリアージ・Break-Glass Hotfix＆72h 精算、UI 設計パイプライン＆DADS 準拠 7 ビュー進捗ダッシュボード、Spec/Gate 評価ループ、`forge diagnose --attack-premise`、`forge retro`＋WFI 2 サイクル監査＋TIA、`forge measure`・`forge ablate` |
| **Phase 2: SQL Sandbox** | Data Evolution (`pack-sql`) | PG / MSSQL / MySQL 契約、Single Owner、Testcontainers `--internal` 隔離実機検証＋`.mutations` 変異較正、Expand-Contract、Day 2+ 冪等 Data Patch、Flyway JSON `validate` exit 0 対策、`UNKNOWN` 観測、`forge sql handoff`（非サンドボックス書込は不可逆ドア） |
| **Phase 3: Cloud & CI OIDC** | Cloud Delivery (`pack-cloud`) | 共通 `CloudAdapter`、最小 5 項目 `infra/**/cloud-intent.yaml`、Azure Bicep/AVM + AWS CDK、3 重防御 Read-Only MCP、Brownfield 破壊置換検知、再利用可能 GitHub Actions（4 段階ジョブ分離：Job 1a `synth` / Job 1b `attest` / Job 2 `preview` Prepare-Only / Job 3 `apply`・同一 ChangeSet `execute-change-set`・`IRREVERSIBLE_BOUNDARY_PAUSE`・定期 Live Drift 監視） |
