# 05. セキュリティ・物理ガード・ガバナンス 技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-05`
- **所属コンテキスト**: Safety Boundary & Governance Context（Core Domain）
- **関連スキーマ**: [workflow-ledger.schema.json](../schemas/workflow-ledger.schema.json), [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json), [improvement-proposal.schema.json](../schemas/improvement-proposal.schema.json)
- **依存**: [00-concept.md](../00-concept.md), [01-core-kernel.md](./01-core-kernel.md), [06-host-adapters-and-packaging.md](./06-host-adapters-and-packaging.md), [08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md), [design/01](../design/01-system-architecture-and-modules.md), [design/02](../design/02-host-and-os-compatibility-matrix.md), [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md)
- **v6.0 不変条件**: INV-26（不可逆境界ガード）・INV-27（Anti-Alibi 衛生）・INV-28（Attack-the-Premise ガード・`decisions.tsv` 改ざん防止）の物理強制点を本書 §2（§2.0 Pre-Flight Isolation を含む）・§5・§6 に置く

---

## 1. セキュリティ設計の第一原則

> **「プロンプトのお願いはセキュリティ境界ではない。すべての重要境界は、OS／コンテナサンドボックス・Node `--permission`（Seatbelt）・4 ホスト正規化 PreToolUse Hook・Pre-Flight 資格情報スクラビング（`forge doctor --isolation-preflight`）・Git diff Anti-Tampering・Cloud Read-Only IAM/RBAC・CI OIDC で多層物理強制する。各防壁が守る境界は §2.0 の表に限定して主張する。」**

> **v6.0 第二原則：「自律は可逆な作業にだけ与え、不可逆な副作用は物理境界で止める。」** `execution_mode: "overdrive"`（既定）は人間の `Approved` 待ちを廃止するが、本書 §2 の 4 層防御は 1 つも緩めない。`overdrive` が省略するのは **人間の判断待ち** であり、**物理ガード** ではない（§5）。

---

## 2. 多層物理防御アーキテクチャ（4 層）

### 2.0 Pre-Flight Isolation（`forge doctor --isolation-preflight` — v6.0 `MUST`）と境界別の防御責務

`execution_mode: "overdrive"` では、カーネルは `autonomy_grant` を発行する **前に** 必ず `forge doctor --isolation-preflight` を通過させる（発行点：`SPEC_EVALUATING → SPEC_APPROVED`、Tier 0 の `SCOPING → SPEC_APPROVED`、Hotfix 精算の `HOTFIX_EXPEDITED → RECONCILING`、および `BLOCKED` からの `forge unblock --reverify` による再発行 — [01](./01-core-kernel.md) §3.1・[design/02](../design/02-host-and-os-compatibility-matrix.md) §1.3）。いずれかの検査が不合格なら `autonomy_grant` を発行せず終了コード `2` で停止する。

1. **ホスト Hook 登録＆ハッシュ信頼検証**: 起動元ホストの PreToolUse Hook が実際に登録・有効であること（Codex は `.codex/config.toml` の `[features].hooks`・`[hooks.state]` の `trusted_hash` 一致＋`"onFailure": "block"`、Claude / Copilot / Antigravity は生成設定の存在と `forge manifest sync --check` によるバイト一致、`.forge/hooks/entry.mjs` を含む Hook ファイルのハッシュ一致）を検証する。Hook 無効・未信頼・改変は **`HOOK_BYPASS_DETECTED`**（exit `2`）。
2. **ライブ書込資格情報のスクラビング検査**: プロセス環境変数と `.env*` を走査し、稼働（本番・共有）DB やクラウドへの書込可能な接続文字列・資格情報（`DATABASE_URL`・`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`・`AZURE_CLIENT_SECRET`・非 `forge-ro` プロファイル等）を検出したら **`UNISOLATED_LIVE_CREDENTIALS`**（exit `2`）で停止する（値は出力せず、変数名とファイル相対パスのみ報告 — §3）。
3. **ネイティブカーネルサンドボックスのない OS**（WSL2 / DevContainer 外の Windows ネイティブ等）では、**`--internal` ネットワークの隔離コンテナ／DevContainer 内での実行**、または **検査 1 の検証済み PreToolUse Hook＋検査 2 のライブ書込資格情報ゼロ** のいずれかを満たす場合のみ開始する（満たさなければ `HOOK_BYPASS_DETECTED` または `UNISOLATED_LIVE_CREDENTIALS`）。

**境界別の防御責務（過大主張の禁止 — `MUST`）**: 下表のとおり、CI・Branch Protection・Cloud IAM は **リポジトリ・マージ・クラウド apply** の境界を守るが、PreToolUse Hook がスキップされた場合の **ローカルのライブ DB 接続や子プロセスの外部送信（Egress）を止められない**。ローカル側は Pre-Flight の資格情報スクラビング＋コンテナ／OS サンドボックス＋PreToolUse Hook の組合せでのみ保護されるとみなす。

| 保護対象境界 | 主防壁 | Hook スキップ時に残る防壁 |
|---|---|---|
| リポジトリ内容・テスト・制御面（マージ前） | Layer 1 Hook ＋ Layer 2 CI `git diff` Anti-Tampering ＋ `CODEOWNERS` | Layer 2 CI・Branch Protection（マージを阻止） |
| 共有・既定ブランチのマージ／強制プッシュ | GitHub Branch Protection ＋ Layer 1 Hook | Branch Protection |
| 本番 Cloud `apply`・クラウド資源変更 | Cloud Read-Only IAM/RBAC ＋ CI OIDC 4 段階ジョブ分離（Job 3 `apply` の `<env>-apply` Required Reviewers） | Cloud IAM・CI OIDC（ローカルに書込資格情報がないことは Pre-Flight 検査 2 で保証） |
| ローカルからの稼働 DB 接続・書込 | Pre-Flight 検査 2（資格情報ゼロ）＋ Docker `--internal`／DevContainer／OS サンドボックス ＋ Layer 1 Hook | Pre-Flight 資格情報スクラビング＋コンテナ／OS サンドボックス（CI・IAM はこの経路を止めない） |
| 子プロセスの外部送信（Egress） | `--internal` ネットワーク／OS サンドボックス ＋ `SAFE_TOOL_ENV_ALLOWLIST` ＋ Layer 1 Hook ＋ Layer 4 `egress_consent` | コンテナ／OS サンドボックス（CI・IAM はこの経路を止めない） |

### Layer 1: PreToolUse 直接起動 Hook（4 ホスト ACL × 3 OS / PS 5.1 & 7 対応）＋ Node `--permission`（Seatbelt — `MUST`）
- 全対応ホストに専用エントリ直接起動 Hook（`packages/forge-core/src/hooks/pre-tool.ts --host <id>`）を配置し、起動時間 **`p95 < 200ms`**・外部依存ゼロ・**Fail-Closed（`HOOK_FAIL_CLOSED`）** で動作させる（Copilot の Hook Timeout は仕様上常時 Fail-Open のため、`timeoutSec: 10` と `< 200ms` 実行がセキュリティ要件となる）。
- **4 ホスト固有プロトコル厳守（[design/01](../design/01-system-architecture-and-modules.md) §3・[design/02](../design/02-host-and-os-compatibility-matrix.md) §1）**:
  - **Antigravity (`--host antigravity`)**: 非ゼロ終了はエラー無視され Fail-Open するため、必ず `exit 0` ＋ stdout `{"decision":"deny","reason":"..."}` を返す。
  - **OpenAI Codex (`--host codex`)**: `.codex/hooks.json` に `"onFailure": "block"` と `commandWindows` を付与し、例外時も必ず `exit 2` で終了し、`apply_patch` の `tool_input.command` 内の変更対象パスを全件検査する。
  - **GitHub Copilot (`--host copilot`)**: `toolArgs` の `string | object` 両対応、`write_bash`/`write_powershell`/`apply_patch` 検査、拒否時 `permissionDecisionReason` 必須出力を行う。
  - **Claude Code (`--host claude`)**: シェル非経由 `command`+`args` 形式、`"onFailure": "block"`、Windows の既定 `PowerShell` ツールを捕捉する `"matcher": "Bash|PowerShell"`、および `\` パス正規化を行う。
- Node `--permission`（`>= 24.22.3` / `>= 26.13.1` パッチ必須、`.forge/hook.node.json` / `.forge/readonly.node.json`）および `--disallow-code-generation-from-strings` を補助安全ベルト（Seatbelt）として併用し、OS / Cloud IAM / CI 境界を主防壁とする。

| カテゴリ | 物理遮断対象（POSIX / `cmd.exe` / Windows PowerShell 5.1 & 7 共通） | 正規経路 |
|---|---|---|
| **制御面＆承認・監査台帳の保護** | `.claude/`, `.codex/`, `.github/hooks/`, `.github/copilot-instructions.md`, `.agents/`, `.forge/`（`factory-metrics.jsonl`・`drift-events.jsonl`・`approved-test-retirements.json`・`rejected-decisions.yaml` 含む）、`AGENTS.md`、`domain/domain.yaml`、`changes/CHG-*/state.json`、**`changes/**/.epochs/**`（`state.json` へ投影される書込先行エポックジャーナル — `epoch-<N>.json`・一時ファイル `.staging/tmp-*` の作成・変更・削除・リネーム・ハードリンク・シンボリックリンクすべて。高トークンの偽造エポックで `consecutive_same_gate_failures` 等を巻き戻す攻撃を遮断）**、**`changes/**/state.lock/**`・`.forge/locks/**`（変更単位ロック・`owner.json` リース — 偽装リース・ロック退避の偽造を遮断）**、`changes/CHG-*/change.yaml`（Hotfix 精算負債・`execution_mode` 含む）、**`changes/CHG-*/decisions.tsv`（追記専用 — 既存行の変更・削除・並べ替え・切り詰めを含む）**、`docs/workflow-improvements/WFI-*.yaml` への直接ファイル編集・パッチ・PowerShell `Set-Content`/`Remove-Item` 等、および `state.json` の `approval` / `autonomy_grant` / `exit_predicate` / `consecutive_same_gate_failures` / `premise_checks` へのエージェント書込 | 承認欄以外は `forge` CLI 経由の検証付き更新（`decisions.tsv` は `forge` の原子追記のみ。`.epochs/`・ロックは信頼済み `forge` CLI プロセスの `writeStateAtomic()`／`ledger/lock.ts` のみが書込み、`readState()` は連鎖検証を通過したエポックのみ投影 — [design/01](../design/01-system-architecture-and-modules.md) §4.4）、承認欄・制御面・`execution_mode` は人間 PR（`CODEOWNERS`）または暗号署名タグのみ |
| **クラウド書込の遮断** | ローカルからの `az deployment create/delete`, PowerShell `New-Az*Deployment`/`Remove-Az*`, `cdk deploy/destroy`, `aws cloudformation create-stack/execute-change-set`, `terraform apply/destroy`（バッククォート難読化・`-EncodedCommand` 含む）、および **4 ホスト正規化後のクラウド MCP 呼出**（Claude `mcp__*`, Codex `mcp__*`, Copilot `<server>-<tool>`, Antigravity `call_mcp_tool`）における Read-Only Allowlist 外操作・`aws___run_script` | Cloud Read-Only IAM/RBAC（AWS `aws:ViaAWSMCPService` Deny + `forge-ro` / Azure `Reader`）＋ CI OIDC 4 段階ジョブ（Job 1a `synth` / Job 1b `attest` / Job 2 `preview` Prepare-Only / Job 3 `apply` — Plane 3）のみ |
| **本番・共有 DB の遮断** | 隔離コンテナ以外のホストへの `psql`, `sqlcmd`, `mysql`, PowerShell `Invoke-Sqlcmd`, `flyway migrate`, `prisma migrate deploy` および本番接続環境変数（`$DATABASE_URL`, `$env:DATABASE_URL` 等）の参照・出力 | ローカルは Docker `--internal` 隔離コンテナのみ（`overdrive` 開始前に §2.0 Pre-Flight 検査 2 でライブ書込資格情報ゼロを確認）；本番は運用引き継ぎ＋CI |
| **パス境界・symlink 遮断** | ワークスペース外書込、`..` トラバーサル、許可ルート外を指す symlink、`\\?\` 正規化後境界外、`/tmp` や環境変数からの未信頼コード読込 | `fs.realpathSync.native` 正規化後の許可ルート内通常ファイルのみ |
| **Evaluator 権限分離** | Evaluator / WFI Auditor サブエージェントによるプロダクトコード・仕様・テスト・レジャーへの書込 | ホストネイティブ権限（Codex `gate-evaluator-a/b` は `codex exec --sandbox read-only -c 'approval_policy="never"'` 分離起動、Copilot は `read-only` 役割 `tools: ['read', 'search']`／`read-and-verify` 役割 `tools: ['read', 'search', 'execute']`）＋ PreToolUse Hook ＋ 実行前後 `computeWorktreeStateDigest(cwd)`（`HEAD`＋`.git/index`＋全変更・未追跡ファイル内容＋`.forge/` ツリーの SHA-256 — 正準定義は [design/02](../design/02-host-and-os-compatibility-matrix.md) §2.2）完全一致検証 |
| **Hotfix 精算期限超過ブロック** | 72 時間期限超過した未精算 Hotfix が `changes/CHG-*/change.yaml` に 1 件でも残存する間の、**すべての非 Hotfix 変更（`feature` / `spec-amendment` / `bugfix` / `refactor` / `deprecation`）の出荷** | 当該 Hotfix の `forge reconcile` PR 完了、または別件緊急 `hotfix` のみ許可 |

### Layer 2: `git diff` Anti-Tampering ＋ 安全テスト改廃保護（`MUST`）
- `forge verify` および PR CI は `git diff --name-status <base_sha>` を検査し、承認済みテストの無断削除・`test.skip` / `.only` 混入・アサーション骨抜き・仕様の未宣言変更（`UNDECLARED_DRIFT`）を検知した場合、`BLOCKED`（Anti-Tampering）で即停止する（マルチリポジトリ Cloud セッション等でローカル Hook が走らなかった場合でも、**リポジトリ内容とマージ** の境界を守る防壁となる。ただし Layer 2 はマージ前の差分検査であり、ローカルのライブ DB 接続や子プロセスの外部送信は止めない — それらは §2.0 Pre-Flight＋コンテナ／OS サンドボックス＋Layer 1 Hook の責務）。
- 正当なテスト廃止・統合は `CODEOWNERS` 保護下の `.forge/approved-test-retirements.json`（`git_blob_sha`＋理由＋負例パリティ証明必須）でのみ許可する（[08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md)）。
- **v6.0 追加検査（`overdrive` / `governed` 共通）**:
  - **`decisions.tsv` 追記専用検査**: Committed な `changes/CHG-*/decisions.tsv` は、`<base_sha>` 時点の内容が新内容のバイト完全一致プレフィックスであることを検証し、違反は `CONTROL_PLANE_TAMPERING`（`BLOCKED`）。追加行の全セルについて数式中和（`=`, `+`, `-`, `@`, `"` 先頭への `'` 付与）済みであることも検査する。
  - **Anti-Alibi 差分検査**: 追加行に未承認の `@ts-ignore` / `@ts-expect-error` / `eslint-disable*` / 言い訳コメント／コメントアウト死骸が含まれれば `blocking: true`（§6）。
  - **ベンチ・判定器の凍結**: `forge measure` の凍結ベンチと `exit_predicate.check_commands[]` が参照する判定スクリプトの変更は、対象変更の宣言スコープ外なら Anti-Tampering（`BLOCKED`）。

### Layer 3: 非信頼データ隔離・2 層 SAST・Slopsquatting 防御（`MUST`）
- **責務範囲（過大主張の禁止）**: Layer 3 は子プロセスへの資格情報継承と非信頼入力・依存パッケージを制御する層であり、Cloud IAM・CI と同様に単独ではローカルのライブ DB 接続や Egress を物理遮断しない。ライブ書込資格情報そのものの不在は §2.0 Pre-Flight 検査 2 で、ネットワーク到達性はコンテナ `--internal`／OS サンドボックスで担保する。
- **データと命令の分離**: 既存ソース・コメント・Issue・PR 本文・SQL コメント・DB メタデータ・IaC 出力はすべて非信頼データとし、実行権限や承認根拠にしない。
- **無シェル起動＆Allowlist 環境変数（`SAFE_TOOL_ENV_ALLOWLIST`）での隔離実行**: SQLFluff・dbt・`.sqlproj`・`npm scripts`・`cdk synth`・Visual Dev Server 起動時は、`execFile(..., { shell: false })` を徹底し、`PATH` / `LANG` / `LC_ALL` / `TMPDIR`（Win32 は `PATH` / `SystemRoot` / `SystemDrive` / `COMSPEC` / `PATHEXT` / `TEMP` / `TMP`）と空サンドボックス `HOME` / `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` のみ継承して、Cloud トークン・`~/.ssh`・`~/.docker/config.json`・`AZURE_CONFIG_DIR`・`AWS_SHARED_CREDENTIALS_FILE` の継承を完全遮断する。設定ファイル内の任意 `command` キー注入を禁止する。
- **2 層 SAST ＆ Slopsquatting 防御**: PR 時は Gitleaks + Semgrep（diff-only）＋新規追加公開パッケージの **公開経過 14 日以上または署名済み Provenance / Trusted Publisher 確認**（`workspace:*` および許可済みプライベートレジストリは明示除外、14 日未満の新規公開パッケージは Tier 2 人間確認へ自動昇格）、夜間 CI で CodeQL を実行する。

### Layer 4: 外部送信同意（Egress Consent — `MUST`）
- ローカル外サービス（外部デザインツール、外部 API、テレメトリ外部エンドポイント等）へリポジトリ由来の情報を送信する機能は、必ずプロジェクト設定の `egress_consent`（`per-feature` [既定] / `standing` / `off`）を検証し、`off` または未同意時は送信せずローカルフォールバックする。

---

## 3. 証跡の完全性とシークレット遮断（`MUST`）

- **排他・原子的出力**: すべての証跡レシートはラン固有証跡ディレクトリへ `O_CREAT | O_EXCL` 相当で排他新規作成し、既存証跡を上書きしない。
- **必須シークレットスキャナ**: 出力バイト列の書込前に決定論的シークレットスキャナを通過させ、AWS/Azure/GitHub 認証情報・JWT・PEM 秘密鍵・DB パスワード付き接続文字列・高エントロピー秘密パターンを検知した場合は書込を中止して固定コード `SECRET_DETECTED` で失敗させる。
- **安全な固定診断コード**: エラーメッセージには入力生バイト・環境変数値・接続文字列・SQL 実データリテラルを一切含めない。

---

## 4. コンテキスト衛生の機械強制

`AGENTS.md` の肥大化・ルール抑制・重複注入（Context Clash）を構造的に防ぐため、`forge doctor` および CI で以下を強制する（`MUST`）：
- ルート `AGENTS.md` は **100 行以内**（地図とコマンド索引のみ；Copilot 向け `.github/copilot-instructions.md` は重複注入を防ぐため `AGENTS.md` と 1 バイト完全一致コピーのみ許可）。
- 各 `SKILL.md` は **80 行以内**（詳細リファレンスはオンデマンド読込へ分離）。
- リポジトリ内のアクティブ領域に **`CLAUDE.md`・`GEMINI.md` の配置および `AGENTS.md` の symlink を機械禁止** する。さらに `forge doctor` は **Claude Code で実際に `AGENTS.md` を抑制する `cwd`・親階層の `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md`**（`RULE_SHADOW_DETECTED`；※`~/.claude/CLAUDE.md` は `AGENTS.md` を抑制しないため誤警告しない）および **Copilot / Antigravity で加算重複を起こす上位 `GEMINI.md`** を正確に検知・警告する。
- 失敗からの複利学習（①決定論ルール → ②glob 条件付 Pitfall → ③3 回反復時のみスキル）の運用手順は [08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md) に従う。
- **AI Prose Write-Ban（v6.0 — `MUST`）**: `AGENTS.md`・`SKILL.md`・`pitfalls/`・`.github/copilot-instructions.md` へのエージェントによる散文追記は、`execution_mode` を問わず PreToolUse Hook（制御面保護）と CI `git diff` で拒否する。散文の追加・変更は人間 PR＋`forge ablate` スコアカード（`ablation_scorecard_ref`）でのみ受理する（[08](./08-meta-harness-and-self-improvement.md) §3・§7）。

---

## 5. Reversible Autonomy（可逆な自律）vs Physically Irreversible One-Way Doors（物理不可逆境界）（v6.0 — INV-26 `MUST`）

### 5.1 可逆な作業：`overdrive` では人間を待たない

以下はすべて「失敗しても Git／使い捨て環境の範囲で完全に戻せる」ため、`overdrive` では人間の `Approved` なしで自走する（`governed` では従来どおり承認ゲートを通す）。ただし自走の前提となる `autonomy_grant` は §2.0 の **Pre-Flight Isolation（`forge doctor --isolation-preflight`）通過後にのみ発行** され、`BLOCKED` 進入後は `forge unblock --reverify`（Pre-Flight を再実行）による新しい `autonomy_grant` なしに再開しない。

- ブランチ・Worktree の作成と破棄、コード・テスト・`domain/domain.yaml`（`forge domain lock --overdrive` 経由）・Living Spec 案の編集
- `forge sql verify`（Docker `--internal` 隔離コンテナ）、`forge cloud validate`（ローカル synth・PSRule・`cdk-nag`・OPA）、Read-Only IAM/RBAC での照合
- PR の作成・更新、自 PR ブランチの `--force-with-lease` 更新、フィーチャースタックへのマージ、`autopilot-full` でのブランチ保護規則＋検証群 PASS 条件付き自動マージ
- `forge compare` / `forge measure` / `forge prove-findings` の使い捨て Worktree 内の任意実験

### 5.2 物理不可逆境界：`overdrive` でも常時停止（Hard Physical Guard）

| One-Way Door | 物理強制点（プロンプトではなく機構で止める） | 停止コード | 正規経路 |
|---|---|---|---|
| **① 本番 Cloud `apply`**（`Delete` / `Replace` を含む資源破壊を含む） | ローカル書込 CLI・MCP を PreToolUse Hook で拒否、Read-Only IAM/RBAC、CI OIDC `<env>-apply` Required Reviewers＋`sub` 固定 | `IRREVERSIBLE_BOUNDARY_PAUSE`（`2`） | CI 4 段階ジョブ（Job 1a `synth` / Job 1b `attest` / Job 2 `preview` Prepare-Only）を経た Job 3 `apply`（[design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §1.2・§1.3・[04](./04-pack-cloud.md) §6）。事前認可済み `dev` でも `Delete` / `Replace` は停止 |
| **② 非サンドボックス DB 接続・書込** | §2.0 Pre-Flight 検査 2 によるライブ書込資格情報ゼロの事前確認（`UNISOLATED_LIVE_CREDENTIALS`）＋ Docker `--internal`／DevContainer／OS サンドボックス ＋ 隔離コンテナ外ホストへの `psql` / `sqlcmd` / `Invoke-Sqlcmd` / `flyway migrate` / `prisma migrate deploy` と本番接続環境変数参照を Hook で拒否（CI・Cloud IAM はこの経路を止めない） | `IRREVERSIBLE_BOUNDARY_PAUSE`（`2`） | `pack-sql` 運用引き継ぎ（`forge sql handoff`）＋CI |
| **③ 共有・既定ブランチへの強制プッシュ** | Hook が `git push` の `--force` / `-f` / `+<refspec>` を既定・保護ブランチ宛てで拒否（`--force-with-lease` も自 PR ブランチ以外は拒否）＋ GitHub Branch Protection | `IRREVERSIBLE_BOUNDARY_PAUSE`（`2`） | 自 PR ブランチのみ `--force-with-lease` |
| **④ 同意のない外部送信（Egress）** | Layer 4 `egress_consent` 検証（未同意時はローカルフォールバック）＋ 子プロセスは `--internal` ネットワーク／OS サンドボックス＋`SAFE_TOOL_ENV_ALLOWLIST` 下で実行（§2.0。CI・Cloud IAM はこの経路を止めない） | `IRREVERSIBLE_BOUNDARY_PAUSE`（`2`） | `egress_consent` の人間設定 |
| **⑤ シークレット漏えい** | §3 必須シークレットスキャナ（証跡・`decisions.tsv`・`run_proof.observed_excerpt`・PR 本文の書込前） | `SECRET_DETECTED`（`1`） | 書込中止・固定診断コードのみ出力 |
| **⑥ テスト改ざん** | Layer 2 `git diff` Anti-Tampering・`.forge/approved-test-retirements.json` | `BLOCKED`（`2`） | 人間 PR による承認済みテスト改廃 |
| **⑦ 制御面改ざん** | `.forge/`・Hook 設定（`.claude/`・`.codex/`・`.github/hooks/`・`.agents/`）・`AGENTS.md`・`decisions.tsv` 履歴・`approval` / `autonomy_grant` / `execution_mode` の書換を Hook＋CI で拒否 | `CONTROL_PLANE_TAMPERING`（`2`） | 人間 PR（`CODEOWNERS`）・`forge` CLI 原子追記 |

- **自律付与の上限**: `autonomy_grant.irreversible_boundary` は `"pause-at-apply"` の定数のみ許可し、One-Way Door を越える自律を表現するフィールドを持たない。`overdrive` が One-Way Door に到達したら、preview 差分・`preview_sha256`・ChangeSet ARN 等の引き継ぎ情報を `decisions.tsv` に追記して停止する。
- **偽装禁止**: 両モードで、エージェントが `approval` を生成・複製すること、`autonomy_grant` を人間承認として表示すること、Hook／CI の拒否を回避する別経路（`cdk deploy` 再合成、`-EncodedCommand` 難読化、Hook 対象外ホストへの迂回）を選ぶことを禁止する（INV-01・INV-26）。

### 5.3 Attack-the-Premise ガードのガバナンス（INV-28）

`consecutive_same_gate_failures >= 2` での `PREMISE_ATTACK_REQUIRED` 遮断（[01](./01-core-kernel.md) §3.3）はカーネルの遷移ガードで強制し、`consecutive_same_gate_failures` / `premise_checks[]` へのエージェント直接書込は §2 Layer 1 で拒否する。`premise_checks[].probe_command` は `SAFE_TOOL_ENV_ALLOWLIST` 下で実行され、One-Way Door に該当するプローブ（本番 DB 照会・実クラウド書込）は §5.2 で停止する。

---

## 6. Anti-Alibi コードガバナンス（v6.0 — INV-27 `MUST`）

エージェントは失敗を「言い訳コメント」や抑制ディレクティブで隠し、根本原因を直さずにゲートを通そうとする。これを決定論＋推論の 2 層で遮断する。

| 対象 | 検出（決定論: `@ast-grep/napi` 規則 / 推論: `comment-auditor`） | 診断コード | 許可経路 |
|---|---|---|---|
| 型検査抑制 | `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`、`as any` / `as unknown as` 二重キャスト | `ALIBI_SUPPRESSION` | 理由・期限・追跡 ID 付きで `CODEOWNERS` 保護の抑制許可リストに人間 PR 登録したもののみ |
| Lint 抑制 | `eslint-disable` / `eslint-disable-next-line` / `eslint-disable-line`、`biome-ignore`、`# noqa`、`# type: ignore` | `ALIBI_SUPPRESSION` | 同上 |
| 言い訳コメント | 「一時的に」「とりあえず」「テストが通らないため」「workaround」「hack」等で既知の欠陥を放置する記述、コード挙動と矛盾するコメント | `ALIBI_COMMENT` | 根本修正。真に外部要因なら追跡 ID 付き Issue リンクのみ |
| コメントアウト死骸 | 構文的にコードとして解釈できるコメント塊 | `COMMENTED_OUT_CODE` | 削除（履歴は Git が保持） |

- **自己教示エラー**: 決定論規則の `remediation` には置換先（正しい型・API・規則）を必ず記載し、エージェントが同じ抑制を再試行しないようにする。
- **対象範囲**: 変更差分の追加行のみを `blocking: true` とし、既存コードの既存抑制は `severity: "warning"` で報告して変更範囲外の修正を強制しない。
- **抑制許可リスト自体の保護**: 抑制許可リストは制御面（§5.2 ⑦）としてエージェント書込を拒否する。
