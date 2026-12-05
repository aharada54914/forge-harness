# 06. 4 ホストアダプタ自動生成・パッケージング技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-06`
- **所属コンテキスト**: Host Adapter Context（Generic Subdomain / ACL）
- **関連スキーマ**: [forge-manifest.schema.json](../schemas/forge-manifest.schema.json)
- **依存**: [01-core-kernel.md](./01-core-kernel.md), [05-security-and-governance.md](./05-security-and-governance.md), [11-ui-design-and-status-dashboard.md](./11-ui-design-and-status-dashboard.md), [02-host-and-os-compatibility-matrix.md](../design/02-host-and-os-compatibility-matrix.md), [08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md)
- **v6.0 要点**: 10 役割サブエージェント SSOT・コンパイル時ツール名／パス刻印（ランタイム翻訳税ゼロ）・最小 5 スキル＋オンデマンド `verify-<app>`・異系統モデル役割写像（INV-27）

---

## 1. 単一正本（SSOT）からの 4 ホスト＆エージェント定義自動生成

マルチホスト保守の多重ドリフトを根絶するため、プラグイン・スキル・Hook・MCP 構成は **`forge.manifest.json`**（[forge-manifest.schema.json](../schemas/forge-manifest.schema.json)）、役割別サブエージェント定義は **`agents/<role>.agent.yaml`** を唯一の正本とし、`forge manifest sync` が 4 ホストすべての成果物（パッケージ配布用プラグインマニフェスト＋リポジトリ直結ゼロインストール構成）を決定論的に生成する（`MUST`）。

```mermaid
flowchart LR
    M["forge.manifest.json (SSOT)"]
    A["agents/*.agent.yaml (10役割・6ブロックSSOT)"]
    SYNC["forge manifest sync (コンパイル時ツール名・パス刻印)"]
    H1["Claude Code (.claude-plugin/plugin.json + .claude/settings.json + .claude/agents/*.md + .claude/skills/)"]
    H2["OpenAI Codex (plugin.json + .codex-plugin/ + .codex/hooks.json + .codex/agents/*.toml + .agents/skills/)"]
    H3["Google Antigravity (.antigravity-plugin/plugin.json + .agents/hooks.json + .agents/agents/*.md + .agents/skills/ + .agents/mcp_config.json)"]
    H4["GitHub Copilot (plugin.json + com.github.copilot/ + .github/hooks/forge-hooks.json + .github/agents/*.agent.md + copilot-instructions.md)"]

    M --> SYNC
    A --> SYNC
    SYNC --> H1
    SYNC --> H2
    SYNC --> H3
    SYNC --> H4
```

### 1.1 2026年11月実仕様に基づくホスト別生成レイアウト規則（`MUST`）
1. **リポジトリ直結スキルの共有（`.agents/skills/`）**: OpenAI Codex・GitHub Copilot・Google Antigravity の 3 ホストはリポジトリ内の **`.agents/skills/<name>/SKILL.md`** を共通ネイティブ探索するため（VS Code 重複表示回避のため `.github/skills/` との二重出力を行わない）、リポジトリ出力時は `.agents/skills/*/SKILL.md` と Claude 用の `.claude/skills/*/SKILL.md` の 2 系統に集約する。
2. **Agent Plugins 1.0 対応＆コンポーネント配置**:
   - **Codex & Copilot プラグイン配布物**: ルート `plugin.json`（`https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`、`extensions.com.openai` および `com.github.copilot/`）を正とし、互換用 `.codex-plugin/plugin.json` / `.plugin/plugin.json` を併設する（Codex リポジトリ内プラグイン有効化時は `.agents/plugins/marketplace.json` を生成）。
   - **Antigravity プラグイン配布物**: マルチプロバイダ共存用の `.antigravity-plugin/plugin.json` を出力しつつ、`skills/`, `agents/`, `rules/`, `hooks.json`, `mcp_config.json` は必ず **プラグインルート直下** に配置する（`.antigravity-plugin/` 内部へ入れてはならない）。
   - **Claude プラグイン配布物**: `.claude-plugin/plugin.json` を出力し、`skills/`, `agents/`, `hooks/hooks.json`, `.mcp.json` はプラグインルート直下に配置する（プラグイン内 `agents/*.md` では `hooks`/`permissionMode` が無視されるため、リポジトリ `.claude/agents/*.md` 生成で完全な `tools`/`disallowedTools` を強制する）。
3. **4 ホスト Hook ランチャー（Windows PowerShell 5.1 & 7 両対応）**:
   - **Claude**: シェル非経由 `"command": "node", "args": [...]` + `"onFailure": "block"` + `"matcher": "Bash|PowerShell|..."`。
   - **Codex**: `.codex/hooks.json` に POSIX `command` と Windows `commandWindows`（PS 5.1/7 共通の正準ランチャー形）の両方を出力し、`"onFailure": "block"` を付与。
   - **Copilot**: `.github/hooks/forge-hooks.json`（`"version": 1`, `"timeoutSec": 10`）に `bash` と PS 5.1/7 共通 `powershell`（正準ランチャー形・パイプライン `|` や `&&` 不使用）を出力。
   - **Windows PowerShell 5.1 & 7 正準ランチャー形（`MUST`）**: PowerShell 文字列で起動する箇所（Codex `commandWindows`・Copilot `powershell`）は **`& node ".forge/hooks/entry.mjs"; exit $LASTEXITCODE`** のみを使用する（Node 版別フラグと `'--host' '<id>'` は `forge manifest sync` が単一引用符リテラルとして刻印。例: `& node '--config-file=.forge/hook.node.json' '--disallow-code-generation-from-strings' ".forge/hooks/entry.mjs" '--host' 'copilot'; exit $LASTEXITCODE`）。**`; exit $LASTEXITCODE` は省略不可**: Windows PowerShell 5.1 の `powershell.exe -Command` は最後のネイティブコマンドの終了コードを明示 `exit` しないとスクリプトブロックの成否（`$?`）だけを返し、Hook の拒否 `exit 2` が `1` に潰れる（`exit 1` を Fail-Open とするホストでは拒否の素通りに直結）。`.forge/hooks/entry.mjs` は `forge manifest sync` が生成する外部依存ゼロ・ハッシュ信頼対象の ESM ランチャーで、`forge doctor --isolation-preflight` がハッシュ一致を検証する（詳細は [design/02](../design/02-host-and-os-compatibility-matrix.md) §1.3・§2.1）。
   - **Antigravity**: `.agents/hooks.json` に名前付きグループ構造（`{"forge-guard": {"enabled": true, "PreToolUse": [...]}}`）で `node ... --host antigravity`（常時 `exit 0` + JSON 応答）を出力。

### 1.2 6 ブロック構造エージェント定義 SSOT（`agents/<role>.agent.yaml` — 全 10 役割）
すべての独立サブエージェント役割（`spec-reviewer-a/b`, `gate-evaluator-a/b`, `domain-reviewer-a/b`, `wfi-auditor-a/b`, **`adversary-breaker`**, **`comment-sicko`**）を 6 ブロック正本で記述し（`forge-manifest.schema.json#agents[]` の `role` / `source` / `access` / `isolatedContext: true` と 1 対 1）、ホスト固有ツール名は **`{{READ_TOOLS}}` / `{{SEARCH_TOOLS}}` / `{{VERIFY_TOOLS}}`** プレースホルダで抽象化する（Copilot 等で未定義 `{{...}}` 警告が出ないよう `forge manifest sync` 時に各ホストの実ツール名配列へ展開する）：
1. `role_and_non_goals`: 責務と明確な非目標
2. `boundary_and_security`: `access: "read-only"`（読取・検索のみ）または `"read-and-verify"`（`gate-evaluator-a/b` と `adversary-breaker` のみ：隔離検証実行可・ファイル編集全面禁止；`adversary-breaker` の再現実行は使い捨て Worktree 内に限定；Codex は `.codex/agents/*.toml` が親の `sandbox_mode` を上書きできないため `codex exec --sandbox read-only -c 'approval_policy="never"'` 子プロセスとして分離実行し、存在しない `--ask-for-approval never` フラグは使わない；全ホスト共通で実行前後の `computeWorktreeStateDigest(cwd)`（[design/02](../design/02-host-and-os-compatibility-matrix.md) §2.2）完全一致を検証し、不一致は `BLOCKED`）
3. `inputs`: 受け取る厳密な入力バンドル（生出力非共有の明示含む）
4. `process`: 検証手順・観点表（`P1〜P6` / `G1〜G5` 等）
5. `verification_criteria`: 合否・`N/A` 記載基準
6. `output_and_failure_contract`: 返却 JSON スキーマと異常時停止規約

| 役割 | `access` | v6.0 追加責務 | 推奨モデル系統（実装者と別系統を優先） |
|---|---|---|---|
| `spec-reviewer-a` / `spec-reviewer-b` | `read-only` | P1〜P6（`overdrive` では PASS が `autonomy_grant` の前提） | A/B で別系統（例: Claude Opus 5.5 ＋ OpenAI Codex Sol） |
| `gate-evaluator-a` / `gate-evaluator-b` | `read-and-verify` | G1〜G5（未較正ゲートを根拠に使わない） | A/B で別系統 |
| `domain-reviewer-a` / `domain-reviewer-b` | `read-only` | 戦略／戦術レビュー（`forge domain lock --overdrive` の前提） | A/B で別系統 |
| `wfi-auditor-a` / `wfi-auditor-b` | `read-only` | WFI 2 サイクル監査、`b` は `decisions.tsv` の `trail_audit` も担当 | 実装者と別系統（例: Gemini） |
| **`adversary-breaker`** | `read-and-verify` | `forge interrogate` の破壊再現と `run_proof` 生成、`trail_audit` 代替担当 | 実装者と別系統必須（例: Claude 実装 → Codex Sol / Gemini） |
| **`comment-sicko`** | `read-only` | Anti-Alibi：言い訳コメント・コメントアウト死骸・未承認抑制の推論検出 | 任意（決定論 `@ast-grep` 規則が一次防御） |

- **ホスト別ツール権限の展開（`MUST`）**: `access` に応じて `forge manifest sync` が各ホストの実ツール集合へ展開する。GitHub Copilot `.github/agents/*.agent.md` では、`read-only` 役割（`spec-reviewer-a/b`, `domain-reviewer-a/b`, `wfi-auditor-a/b`, `comment-sicko`）は **`tools: ['read', 'search']`**、`read-and-verify` 役割（`gate-evaluator-a/b`, `adversary-breaker`）は **`tools: ['read', 'search', 'execute']`** とする。`execute` は隔離 Worktree 内の検証実行（`forge verify`・テストスイート・`adversary-breaker` の再現コマンド）に限定し、PreToolUse Hook がプロダクトコード・仕様・テスト・レジャーへの書込を拒否したうえで、実行後に `computeWorktreeStateDigest(cwd)` が実行前と一致することを検証する（不一致は `BLOCKED`）。Claude は `.claude/agents/*.md` の `tools` / `disallowedTools`、Antigravity は `.agents/agents/*.md` の明示 `tools`＋`commandExecutionPolicy`、Codex は上記 `codex exec --sandbox read-only -c 'approval_policy="never"'` で同等の境界を刻印する（[design/02](../design/02-host-and-os-compatibility-matrix.md) §1.2）。
- **異系統モデル写像**: Forge は独自モデルルーターを持たず、各ホストのモデル選択機能（Claude Code: Claude Opus 5.5 / Fable 5.2、OpenAI Codex: Codex Sol、Antigravity: Gemini、Copilot: 選択可能モデル）へ委譲する。`forge interrogate` と `trail_audit` は実装者と別系統を割り当て、同系統しか使えない場合は `attention_flags[]` に `SAME_FAMILY_AUDIT` を残す（偽 PASS 禁止）。ホスト間の起動手段は [design/02](../design/02-host-and-os-compatibility-matrix.md) §1.2。

### 1.3 ドリフトゼロ・コンパイル時刻印＆生成物保護（`MUST`）
- 生成物には `.gitattributes` で `linguist-generated=true` を付与する。
- CI で `forge manifest sync --check` を実行し、正本と 4 ホスト生成物に 1 バイトでも差分があれば `FAIL` とする。
- **ランタイム翻訳税ゼロ（v6.0）**: ホスト固有のツール名（`{{READ_TOOLS}}` / `{{SEARCH_TOOLS}}` / `{{VERIFY_TOOLS}}` の展開値）・MCP 命名・Hook `matcher`・Node 版別起動フラグ・`<pkgRoot>` 解決済みパスはすべて `forge manifest sync` 時に各ホスト成果物へ具体値で刻印する。LLM に「他ホストのツール名を読み替えよ」と指示する文言を生成物・スキル本文に含めてはならない。未展開 `{{...}}` の残存、および共有 `.agents/skills/` 本文へのホスト固有ツール名混入（`HOST_TOOL_NAME_LEAK`）は `--check` で `FAIL`（詳細規則は [design/02](../design/02-host-and-os-compatibility-matrix.md) §1.1）。

---

## 2. Progressive Disclosure（段階的開示）＆ `AGENTS.md` 一本化規約

1. **Tier A（常時ロード）**: ルート `AGENTS.md` は **100 行以内** の地図・コマンド索引のみ（Copilot 向け `.github/copilot-instructions.md` は `AGENTS.md` のバイト完全一致コピーとして生成し、重複注入をゼロにする）。`CLAUDE.md` / `GEMINI.md` の混在および symlink 配置は `forge doctor` と CI で機械禁止する。
2. **Tier B（トリガー時ロード）**: 各 `skills/<name>/SKILL.md` は **80 行以内**（フロントマターはポータブル標準キー `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools` に準拠）。思考手順と呼び出す `forge` CLI コマンドのみを書く。
3. **Tier C（オンデマンド参照）**: `skills/<name>/references/*.md`（PostgreSQL / T-SQL / MySQL 差分、Azure AVM、AWS CDK `cdk-nag` 例外等）は該当技術使用時のみ読み込む。

### 最小 5 スキル構成（UI 設計・DADS ダッシュボード・公式クラウドツールキットを統合）
| スキル名 | パック | 役割 |
|---|---|---|
| `forge-workflow` | `forge-core` | Day 1 計画・UI 設計統合・実装・評価・出荷、Day 2+ の変更（`forge change`）・診断・Hotfix・精算・振り返り、**`forge overdrive` 自走ルーター・`forge arena`・`forge interrogate`・`forge hillclimb`・`forge ketchup`**、および **DADS 準拠 Jira 風進捗ダッシュボード（`forge status --dashboard`）** の単一入口 |
| `forge-domain` | `pack-ddd` | 戦略的 DDD 3 ティア・適応型モデリング・Domain Review・Concept Test・`forge domain lock --overdrive` による `Verified-Locked` 自律ロック・`forge statechart` による TLA+ / Lean 4 可視化 |
| `forge-sql` | `pack-sql` | SQL 契約・物理設計・隔離コンテナ（Testcontainers `--internal`）実機検証・Planted-Mutation による SQL 検証感度証明・Expand-Contract・Data Patch・運用引き継ぎ |
| `forge-cloud-azure` | `pack-cloud` | **Azure Skills / `@azure/mcp --read-only` 共存**＋Bicep/AVM ローカル検証＋CI OIDC 連携 |
| `forge-cloud-aws` | `pack-cloud` | **`aws/agent-toolkit-for-aws` / AWS Read-Only MCP 共存**＋AWS CDK ローカル検証＋CI OIDC 連携 |

- **スキル数は 5 で固定（v6.0 — `MUST`）**: `forge overdrive` / `arena` / `interrogate` / `hillclimb` / `ablate` / `statechart` / `ketchup` は既存 5 スキルの `forge` CLI 呼出として収容し、新規スキルを増やさない（数十のスキル・プレイブック散文に依存する設計を採らない）。新スキルの追加は [08](./08-meta-harness-and-self-improvement.md) の `tier-3-project-skill` 手続き（人間 PR＋`forge ablate` スコアカード）でのみ行う。

### 2.1 オンデマンド・プロジェクトローカル検証スキル `verify-<app>`（Feature Map）

導入先アプリの実行時検証（Runtime 層）のため、`forge-workflow` は対象アプリごとに 1 つだけ **`verify-<app>`** スキルをオンデマンド生成する。配置は `.agents/skills/verify-<app>/SKILL.md`（Codex / Copilot / Antigravity 共有）と `.claude/skills/verify-<app>/SKILL.md`（バイト一致コピー）で、ハーネス同梱の 5 スキルには数えない。

- **`features/` Feature Map**: `.agents/skills/verify-<app>/features/<feature>.md`（Tier C オンデマンド参照）に機能単位で次の 5 項目を記述する：
  1. **Launch**: 起動コマンド（`127.0.0.1` バインド・`SAFE_TOOL_ENV_ALLOWLIST`・`shell: false`）
  2. **Doctor**: 前提確認コマンド（ポート・Docker・シードデータ）
  3. **Drive**: 操作手順を実行するドライバ CLI（Playwright 等）
  4. **Evidence**: 保存する証跡（スクリーンショット・ログ・`run_proof` 形式の再現コマンド）の出力先 `reports/visual-evidence/<change-id>/`
  5. **Cleanup**: `killProcessTree` による孫プロセス停止と一時データ削除（Win32 `windowsHide: true`）
- **`.mutations` 感度証明（[11](./11-ui-design-and-status-dashboard.md) §A.5 と同一レイアウト）**: 各 `features/<feature>.md` に対し、同じディレクトリへ **`features/<feature>.mutations`**（1 行 1 ミュータントの JSON Lines：`{ "id", "kind": "remove-element" | "neutralize-handler" | "break-aria" | "source-patch", "target", "expected_failing_scenario" }`）を置く。DOM 系ミュータントはテスト用ブラウザコンテキスト内にのみ注入し、`source-patch` は使い捨て Worktree 内でのみ適用する。`expected_failing_scenario` が赤にならないシナリオは `UNCALIBRATED_GATE`（`blocking: true`）として G1 の根拠から除外する（[01](./01-core-kernel.md) §5.3）。

  ```text
  .agents/skills/verify-<app>/
  ├── SKILL.md                    # 80 行以内・ホスト中立
  └── features/
      ├── <feature>.md            # Launch / Doctor / Drive / Evidence / Cleanup
      └── <feature>.mutations     # 植込みミュータント（JSON Lines）
  .claude/skills/verify-<app>/     # 上記のバイト一致コピー（forge manifest sync --check で差分ゼロ検査）
  ```
- **制約**: `SKILL.md` は 80 行以内・ホスト中立（`forge` CLI と Feature Map の参照のみ）。生成・更新は `forge` CLI 経由で行い、エージェントによる散文追記は AI Prose Write-Ban（[05](./05-security-and-governance.md) §4）の対象とする。

---

## 3. MCP 登録ポリシー（Lazy Load & Read-Only 限定）

- **ローカル検証・ファイル操作・状態管理**: MCP を作らず単一 `forge` CLI で直接実行する（トークン消費ゼロ・バンドル保守ゼロ）。
- **クラウド公式カタログ＆実環境照合**: **Azure Read-Only MCP**（`@azure/mcp --read-only`）および **AWS Read-Only MCP**（Managed `mcp-proxy-for-aws-cli --read-only` または OSS `READ_OPERATIONS_ONLY=true` / `--readonly`）のみ `access: "read-only"`, `loadMode: "lazy"` で正本宣言し、`forge manifest sync` 時は各ホストの有効な MCP スキーマ（`.mcp.json` / `config.toml` / `.agents/mcp_config.json`；旧 `.vscode/mcp.json` は非推奨のため不使用）へ変換出力する。書込可能クラウド MCP や本番 DB MCP の登録は `forge doctor` が `BLOCKED` 検知する（`MUST`）。
- **自走時も同一**: `Overdrive Mode` の無人実行（`/loop`・`claude -p`・`codex exec`・Cloud Coding Agent・`schedule`）でも MCP 登録内容は変わらず、Read-Only 以外のクラウド／DB MCP を一時追加する経路を持たない。

---

## 4. 配布・ローカル環境別 Compile Cache・バージョン整合

- **単一パッケージ配布**: 単一の npm パッケージとして配布し、プラグインごとの `runtime/` 手動コピー・ベンダリングを完全廃止する。
- **ローカル OS/Arch/Node 版別 Compile Cache**: V8 コードキャッシュは OS・CPU・Node マイナー版を跨げないため、`postinstall` / `forge init` / `forge doctor --rebuild-cache` で `${platform}-${arch}-${nodeVersion}` キー配下へローカルウォームアップを行う。
- **Pre-Flight Isolation（`forge doctor --isolation-preflight`）**: `forge overdrive` の `autonomy_grant` 発行前（および `forge unblock --reverify` での再発行前）に、ホスト Hook 登録＆ハッシュ信頼（`.codex/config.toml` の `trusted_hash`＋`"onFailure": "block"`、生成 Hook ファイル・`.forge/hooks/entry.mjs` のバイト一致 — 不合格は `HOOK_BYPASS_DETECTED`）とライブ書込資格情報ゼロ（`UNISOLATED_LIVE_CREDENTIALS`、exit `2`）を検査する（正本は [05](./05-security-and-governance.md) §2.0・[design/02](../design/02-host-and-os-compatibility-matrix.md) §1.3）。
- **整合診断（`forge doctor [--cloud] [--rebuild-cache] [--isolation-preflight]`）**: CLI 版・`forge.manifest.json` 版・4 ホスト生成版・Compile Cache 有効性・Node 版（`>= 24.22.3`、推奨 `>= 26.13.1`）・Windows シェル環境（`powershell.exe` 5.1 / `pwsh.exe` 7+）・ルール抑制/重複（`cwd`・親階層の `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md` および `GEMINI.md`）・**Codex `[features].hooks` 有効性＆`[hooks.state]` ハッシュ信頼状態**・Docker 疎通・Cloud Read-Only 実権限を一括診断する。
