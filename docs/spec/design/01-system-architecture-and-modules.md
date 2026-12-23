# 基本設計書 I：システム構成・モジュール・状態遷移・CLI アーキテクチャ (v6.0)

- **文書ID**: `FORGE-BD-01`
- **対象バージョン**: Forge Harness v6.0（前版の 2026年11月一次情報検証済みホスト／OS／ランタイム／Cloud／DADS 保証を全継承し、`Overdrive Mode` 自走・Run-Proven Interrogation・`decisions.tsv` 監査証跡を追加した本番設計ベースライン）
- **準拠仕様**: [00-concept.md](../00-concept.md), [01-core-kernel.md](../specs/01-core-kernel.md), [05-security-and-governance.md](../specs/05-security-and-governance.md), [06-host-adapters-and-packaging.md](../specs/06-host-adapters-and-packaging.md), [08-meta-harness-and-self-improvement.md](../specs/08-meta-harness-and-self-improvement.md), [10-day2-evolution-amendment-and-bugfix.md](../specs/10-day2-evolution-amendment-and-bugfix.md)
- **v6.0 不変条件**: INV-26（`Overdrive Mode` 完全自走＆不可逆境界ガード）の設計実体を本書 §2・§6 に置く

---

## 1. アーキテクチャ基本方針（Functional Core, Imperative Shell × 2026 ランタイム最適化）

1. **Node.js `>= 24.22.3`（Krypton Maintenance LTS）／推奨 `>= 26.13.1`（Lithium Active LTS）＋ TypeScript 7.0 GA（Go 製ネイティブコンパイラ `typescript@7.0.2+`）**:
   - Node Permission Model の境界バイパス脆弱性（`CVE-2026-58043`, `CVE-2026-106071`, `CVE-2026-106073`, `CVE-2026-123829`）修正および `module.enableCompileCache({ directory, portable: true })` 安定対応を満たす最小版を **`24.22.3`**、推奨版を **`26.13.1`** とする。
   - `tsconfig.json` で `"erasableSyntaxOnly": true`, `"rewriteRelativeImportExtensions": true`, `"strict": true`, `"noEmit": true`, `"verbatimModuleSyntax": true` を強制し、ビルドステップなしで `.ts` を直接実行する。
   - TypeScript 7.0 GA（`tsc`）は 8〜12 倍高速な一方、JS Programmatic API は 7.1 予定のため、AST 検査は **ネイティブ Rust 製 `@ast-grep/napi`**＋`tsc --noEmit` の組み合わせを標準採用する。
2. **Claude Opus 5.5 / GPT-6.2 Sol 等 2026 フロンティアモデル向けコンテキスト＆キャッシュ設計**:
   - 1M フラットレートコンテキスト・Adaptive Thinking・プロンプトキャッシュ 20 倍割引（Opus 5.5: `$0.20/MTok` = 5%、Fable 5.2: 2.5%）を最大限に活かすため、**静的プレフィックス（`AGENTS.md`・`forge` CLI 規約・ロック済み `domain.yaml`）をターン間で不変保持**し、動的出力は構造化 JSON 診断（`diagnostic-result.schema.json`）のみを最小トークンで返す。
3. **Functional Core, Imperative Shell**:
   - **`pure/`（純粋コア）**: `node:fs`・`node:child_process`・`process.env`・ネットワーク I/O ゼロ（AST Fitness 強制）。
   - **Imperative Shell**: 原子的永続化・排他ロック・OS 抽象ランチャー（macOS / Linux / Windows PowerShell 5.1 & 7 対応）・Worktree・Testcontainers・ループバック HTTP・CI OIDC。

---

## 2. モジュール構成・ディレクトリ設計・`.forge/` Git 管理ポリシー

```mermaid
flowchart TD
    BIN["bin/forge.ts (単一CLIエントリ)"]
    HOOKBIN["packages/forge-core/src/hooks/pre-tool.ts (直接起動・外部依存0)"]
    POSTBIN["packages/forge-core/src/hooks/post-tool.ts (任意・非ブロッキング観測専用)"]

    subgraph CORE["packages/forge-core/"]
        PURE["pure/ (状態遷移・Risk判定・BlastRadius・SecretScan・Schema検証・PS/POSIX構文解析)"]
        HADAPT["hooks/adapters/ (claude / codex / copilot / antigravity 4種ACL)"]
        LEDGER["ledger/ (changes/CHG-NNN/state.json 原子書込・Win32/POSIXロック回復)"]
        EVAL["evaluator/ (Fresh-Context起動・P1-P6 / G1-G5 / Web VisualVerify)"]
        META["meta/ (OTel/Metrics・Retro・WFI 2サイクル監査・TIA)"]
        DASH["dashboard/ (DADS 7ビューHTML + 認証付ループバック + Sites/Artifacts)"]
        HOSTGEN["hostgen/ (forge.manifest.json + 6ブロック10役割agents から 4ホスト生成・ツール名/パスをコンパイル時刻印)"]
        OVERDRIVE["overdrive/ (Playbook Router・ExitPredicate評価器・compare Worktree 比較・measure 凍結ベンチ・stuck_after_ms副作用生存監視・Patch-ID Restack追跡)"]
        INTERRO["interrogate/ (Run-Proven敵対的パネル・comment-auditor Anti-Alibi AST/エージェント検査・Planted-Mutation GateCalibration)"]
        TRAIL["trail/ (changes/CHG-NNN/decisions.tsv 原子追記・数式中和・異系統モデル監査・trail-audit)"]
    end

    subgraph PACKS["Domain Packs"]
        PDDD["packages/pack-ddd/"]
        PSQL["packages/pack-sql/"]
        PCLD["packages/pack-cloud/"]
    end

    BIN --> LEDGER & EVAL & META & DASH & HOSTGEN & OVERDRIVE & INTERRO & TRAIL & PDDD & PSQL & PCLD
    HOOKBIN --> HADAPT --> PURE
    POSTBIN -.-> HADAPT
    OVERDRIVE -->|"状態遷移は必ずledger経由"| LEDGER
    OVERDRIVE --> EVAL & INTERRO & TRAIL
    INTERRO --> EVAL
    LEDGER & EVAL & META & DASH & OVERDRIVE & INTERRO & TRAIL & PDDD & PSQL & PCLD --> PURE
    META -.->|"Read-Only購読"| TRAIL
    DASH -.->|"View 6 Read-Only"| TRAIL
    PSQL -.->|"Published Language"| PDDD
    PCLD -.->|"Published Language"| PDDD
```

- **`overdrive/`（v6.0 自走ドライバ）**: `forge overdrive` / `forge compare` / `forge measure` の実体。状態遷移の判定権は持たず、`ledger/` の `ALLOWED_WORKFLOW_TRANSITIONS` と `pure/` のガード（`ExitPredicate` 形式検査・不可逆境界判定・Attack-the-Premise 2 連敗ガード）を呼ぶだけの Imperative Shell とする。
  - **Playbook Router**: `--playbook <auto|feature|bugfix|refactor|hillclimb|autopilot-stack|autopilot-full|figure-it-out>` を `WorkflowRun` の遷移列へ写像する（`auto` は `forge change --kind` 判定と同一ロジック）。
  - **`ExitPredicate` 評価器**: `exit_predicate.check_commands[]` を `execFile(..., { shell: false })` で実行し、全件 `exit 0`（＋任意 `metric_target`）で完了判定する。壁時計時間のみの述語は `INVALID_DURATION_PREDICATE` で拒否。
  - **`compare` の Worktree 比較**: `forge worktree create` で 2〜3 本の使い捨て Worktree を作り、同一計測コマンドで比較して `OQ-*` を実測で決着する。敗者 Worktree は `killProcessTree` 後に `forge worktree clean`。
  - **`measure`**: 凍結ベンチ（ハッシュ固定・`median of N`・ノイズ幅事前計測）に対し 1 反復 1 変更。改善なしは `git reset --hard <iteration_base_sha>`（自 Worktree 内に限定）で即時破棄する。
  - **`stuck_after_ms` 役割別生存監視（Role-Aware Watchdog）**: 書込可能な実装ワーカーは **観測可能な副作用**（`computeWorktreeStateDigest(cwd)` の変化・`.forge/evidence/` 証跡ファイル追加・`decisions.tsv` 行追加）で、`read-only` / `read-and-verify` サブエージェントは JSONL / stdout ストリームのハートビート＋子検証プロセスの CPU / I/O 進捗＋ハード `timeout_ms` で判定する（Worktree 無変更を理由に読取専用レビュアーを停止しない）。`stuck_after_ms` 超過で `STUCK_NO_SIDE_EFFECT` として停止・回収する（詳細は [design/02](./02-host-and-os-compatibility-matrix.md) §2.2）。
  - **`Patch-ID` Restack 追跡**: `patch_identity: { head_sha, base_sha, merge_tree_sha?, patch_id }`（`git patch-id --stable`・`git merge-tree --write-tree`）を記録し、`origin/main` 更新時は §6.1 の統一 3 ケース Restack 表で再検証範囲を決定して CI 無限リベースを防ぐ。
- **`interrogate/`（v6.0 敵対的検証）**: `forge prove-findings` の実体。`adversary-breaker`（`read-and-verify`）が使い捨て Worktree で再現コマンドを実行し、`run_proof` を持たない所見は `DROPPED_UNPROVEN` として破棄・計数のみ。`comment-auditor`（`read-only`）＋ `@ast-grep/napi` 規則で言い訳コメント・未承認抑制を検出。`GateCalibration` は人工ミュータントを植え、ゲートが赤になることを証明できた検査のみを有効ゲートとして数える。
- **`trail/`（v6.0 決定証跡）**: `changes/CHG-NNN/decisions.tsv`（列 `ts`, `run_id`, `phase`, `decision`, `why`, `evidence`, `result`）を「一時ファイル → `fsyncSync` → 既存内容＋新行で `renameSync`」の原子追記で更新する（§4 と同一プロトコル）。`=`, `+`, `-`, `@`, `"` で始まるセルは先頭に `'` を付与して表計算／TSV インジェクションを中和し、セル内のタブ・改行は `\t` / `\n` エスケープする。既存行の書換・削除は不可（訂正は superseding 行の追記のみ）。

### 2.1 Git 管理 vs ローカル隔離ポリシー（並列 PR 競合ゼロ設計）

| パス | Git 追跡 | 責務 | 競合回避設計 |
|---|---|---|---|
| `domain/domain.yaml`, `system/specs/`, `db/sql-contract.yaml`, `infra/**/cloud-intent.yaml`, `design-system/` | **Committed** | Living System Spec（コア 4 層＋UI スコープ時 `design-system/` の計 5 層現在正本） | マージ時 `baseline_sha256` 一致検査＋不一致時 `forge impact --rebase` |
| `changes/CHG-NNN/change.yaml`, `changes/CHG-NNN/state.json`, `changes/CHG-NNN/delta-spec.md` | **Committed** | **変更単位の独立レジャー＆差分集約**（`change.yaml` が Hotfix 72h 精算負債の唯一 SSOT） | 変更 ID ごとに独立ディレクトリのため並列 PR / Worktree 競合ゼロ |
| `changes/CHG-NNN/decisions.tsv` | **既定 Git-Ignored／`autopilot-stack`・`autopilot-full`・`--loop`（Ambitious / Overnight）実行時は Committed** | v6.0 追記専用の判断証跡（`forge trail-audit`・異系統モデル `trail_audit`・Dashboard View 6 の入力） | 変更 ID 単位ファイルのため並列非競合。Committed 時は PreToolUse Hook ＋ CI `git diff` で既存行の変更・削除を `CONTROL_PLANE_TAMPERING` として拒否（追記差分のみ許可） |
| `.forge/approved-test-retirements.json`, `.forge/rejected-decisions.yaml` | **Committed (`CODEOWNERS` 保護)** | 承認済みテスト改廃・却下判断台帳 | 人間レビューのみ更新 |
| `.forge/hook.node.json`, `.forge/readonly.node.json`, `changes/CHG-NNN/state.lock`, `changes/CHG-NNN/.epochs/`, `.forge/evidence/` | **Git-Ignored** | マシン・Node 版固有の絶対パス入り `--permission` 設定・変更単位ロック・フェンシング用エポックスロット（§4.4）・ローカル証跡 | `forge init` が環境固有パスで生成；ロックも変更単位で分離し並列 Worktree 非競合 |
| `.forge/worktrees/<CHG-NNN>/<arena\|hillclimb\|interrogate>-<n>/` | **Git-Ignored** | `forge compare` 候補・`forge measure` 反復・`adversary-breaker` 再現用の使い捨て Worktree | 終了・`STUCK_NO_SIDE_EFFECT` 時は `killProcessTree` で孫プロセスまで停止してから `forge worktree clean`（Win32 ファイルロック残存による削除失敗を防止） |
| `$XDG_CACHE_HOME/forge-harness/compile-cache/<os>-<arch>-<node>/`（Win32: `%LOCALAPPDATA%\forge-harness\compile-cache\...`） | **OS ユーザー隔離** | ローカル OS/Arch/Node 版別 Compile Cache | OS・CPU・Node 版ごとにキー分離 |
| `$XDG_STATE_HOME/forge-harness/<repo-sha256-16>/`（Win32: `%LOCALAPPDATA%\forge-harness\state\<hash>\`） | **OS ユーザー隔離** | Dashboard ループバックスーパーバイザ状態・観測履歴・ChatGPT Sites ビルド作業領域 | リポジトリ単位ハッシュ隔離（複数プロジェクト衝突ゼロ） |

### 2.2 `.forge/` 制御面状態と 10 役割サブエージェント（v6.0）

`.forge/` 配下（Committed / Git-Ignored の両方）は制御面であり、`execution_mode` を問わずエージェントの直接編集を PreToolUse Hook で拒否する（`forge` CLI 経由または人間 PR のみ）。独立サブエージェントは `agents/<role>.agent.yaml` の **10 役割** に固定する（定義規約は [06](../specs/06-host-adapters-and-packaging.md) §1.2）。

| 役割 | `access` | 起動元 | 主責務 |
|---|---|---|---|
| `spec-reviewer-a` / `spec-reviewer-b` | `read-only` | `forge eval --phase spec` | P1〜P6 仕様評価（Tier 2 は 2 体並列） |
| `gate-evaluator-a` / `gate-evaluator-b` | `read-and-verify` | `forge eval --phase gate` | G1〜G5 品質ゲート（Codex は `codex exec --sandbox read-only -c 'approval_policy="never"'` 分離） |
| `domain-reviewer-a` / `domain-reviewer-b` | `read-only` | `forge domain review` | 戦略／戦術 DDD レビュー（`forge domain lock --overdrive` の前提） |
| `wfi-auditor-a` / `wfi-auditor-b` | `read-only` | `forge wfi audit`・`trail_audit` | WFI 2 サイクル監査、`b` は `decisions.tsv` 異系統監査も担当 |
| `adversary-breaker` | `read-and-verify` | `forge prove-findings`・`trail_audit` | 使い捨て Worktree での破壊再現（`run_proof` 生成）、異系統モデル優先 |
| `comment-auditor` | `read-only` | `forge prove-findings`・`forge verify` | Anti-Alibi：言い訳コメント・コメントアウト死骸・未承認 `@ts-ignore` / `@ts-expect-error` / `eslint-disable` を静的に直接検出。隠れた欠陥の疑いは `candidate_repro` として出力し、`adversary-breaker` が使い捨て Worktree で実行して `run_proof` 化する |

---

## 3. PreToolUse / PostToolUse Hook 直接起動＆4 ホスト ACL アダプタ設計

npm `bin` シム経由では `node` 起動前に `--config-file` を切り替えられず二重起動で `p95 < 200ms` 予算を超過するため、**各ホスト設定には `packages/forge-core/src/hooks/pre-tool.ts --host <id>` への直接起動コマンドを生成する**（`forge hook pre-tool` は手動検証・デバッグ用 CLI エイリアス）。

- **Node 24 vs Node 26 の起動フラグ自動分岐（`MUST`）**:
  - Node `>= 26.12.0`: `node --config-file=.forge/hook.node.json --disallow-code-generation-from-strings <pkgRoot>/packages/forge-core/src/hooks/pre-tool.ts --host <id>`（`=` 結合必須、スペース区切り非対応）。
  - Node `24.22.3`〜`25.x`: `--config-file` 未搭載のため `--experimental-config-file=.forge/hook.node.json` を出力し、Node 26 専用の `"allow-net"` / `"allow-ffi"` キーを `.forge/hook.node.json` に含めない。

```mermaid
sequenceDiagram
    participant Host as Host (Claude / Codex / Copilot / Antigravity)
    participant Node as Node 24.22.3+ / 26.13.1+ (Permission Seatbelt)
    participant Entry as pre-tool.ts -> adapters/host.ts
    participant Pure as pure/guard-policy.ts (外部依存0)

    Host->>Node: PreToolUse payload (stdin: ホスト固有JSON)
    Node->>Entry: enableCompileCache + ホスト固有ツール名/引数を正規化
    Entry->>Pure: NormalizedToolCall (toolKind, paths, shellAst, mcpServer, mcpTool)
    alt 違反またはパース失敗 (Fail-Closed)
        Pure-->>Entry: DENY (固定コード + remediation)
        Entry-->>Host: ホスト別拒否応答 (Claude/Codex exit 2 / Copilot deny+Reason / agy exit 0 + decision deny)
    else 許可
        Pure-->>Entry: ALLOW
        Entry-->>Host: ホスト別許可応答 (exit 0 / agy JSON allow)
    end
```

- **4 ホスト別の拒否出力契約（`MUST` — [design/02](./02-host-and-os-compatibility-matrix.md) 完全準拠）**:
  1. **Claude Code (`--host claude`)**: 未捕捉例外を含む全拒否で `stderr` に固定診断コードを出力し `exit 2`（または `exit 0` + `hookSpecificOutput.permissionDecision: "deny"`）。
  2. **OpenAI Codex (`--host codex`)**: Codex は `exit 1` で Fail-Open するため、内部例外もすべて捕捉して必ず **`exit 2`** で終了し、設定側にも `"onFailure": "block"` を付与する。
  3. **GitHub Copilot (`--host copilot`)**: stdout に **`{"permissionDecision":"deny","permissionDecisionReason":"<FIXED_CODE>: <remediation>"}`**（ASCII エスケープ済み JSON・`permissionDecisionReason` 必須）を出力する。
  4. **Google Antigravity (`--host antigravity`)**: **非ゼロ終了（`exit 2` 含む）はエラー無視され Fail-Open する** ため、例外発生時も必ず **`exit 0`** で stdout に **`{"decision":"deny","reason":"<FIXED_CODE>: <remediation>"}`** を出力する（許可時は `{"decision":"allow"}`）。
- **任意 `post-tool.ts`（非ブロッキング観測専用）**: `forge.manifest.json` で `postToolEntry` が指定された場合のみ、ツール実行時間計測および Evaluator 実行時の作業ツリー変更検知テレメトリを非ブロッキングで記録する（セキュリティ遮断責務は 100% `pre-tool.ts` と Layer 2/3 が担い、PostToolUse 非対応環境でも安全性に影響しない）。
- **ローカル OS/Arch/Node 版別 Compile Cache**: V8 コードキャッシュは OS・CPU・Node マイナー版を跨げないため配布 tarball への事前同梱を行わず、`postinstall` / `forge init` / `forge doctor --rebuild-cache` で `${platform}-${arch}-${nodeVersion}` キー配下へウォームアップする。Hook 起動時は Node `>= 26.8.0` なら `module.enableCompileCache({ directory, portable: true, readOnly: true })`、Node `24.22.3+` なら `{ directory, portable: true }` を呼び出す（シェル非依存で Windows `cmd.exe` / PowerShell 5.1 / PowerShell 7 でも同一動作）。
- **YAML 保護方針（ゼロ依存 Hook）**: `domain/domain.yaml`・`changes/CHG-*/change.yaml`・`changes/CHG-*/state.json`・`changes/CHG-*/decisions.tsv`（追記も `forge` CLI の `trail/` 経由のみ）・`docs/workflow-improvements/WFI-*.yaml` および制御面（`.claude/`・`.codex/`・`.github/hooks/`・`.agents/`・`.forge/`・`AGENTS.md`・`.github/copilot-instructions.md`）への直接編集（`Edit`/`Write`/`apply_patch`/`replace_file_content` 等）は Hook が丸ごと拒否し、正規更新を `forge` CLI 経由（または人間 PR 編集）に限定することで Hook 内の YAML パーサ依存をゼロに保つ。

---

## 4. クロス OS 排他ロック回復＆原子的永続化設計

1. **変更単位ロック取得＆リース＋フェンシングトークン（`ledger/lock.ts` — `MUST`）**:
   - 対象変更の `changes/CHG-NNN/state.lock/`（リポジトリ共通台帳更新時のみ `$XDG_STATE_HOME/forge-harness/<repo-hash>/repo.lock/`）を `fs.mkdirSync(lockDir)`（`EEXIST` で排他）で作成し、その中の `owner.json` へ `fs.openSync(ownerPath, 'wx')` で **`{ pid, start_time, host_id, nonce, fencing_token, lease_expires_at }`** を書込む（`start_time` は OS のプロセス開始時刻で PID リサイクルを識別、`fencing_token` は前所有者の値 + 1 の単調増加整数）。
   - 生存中の所有者は **5 秒ごとに `lease_expires_at` を更新（ハートビート、`ttl = 30s`）** する。更新は一時ファイル → `fsyncSync` → `renameSync` で `owner.json` を原子置換し、`nonce` が自分のものでなければ更新せず `FENCED_LOCK_LOST` で中断する。
   - `EEXIST` / Windows `DELETE_PENDING`・Defender AV スキャン由来の `EPERM`・`EBUSY` に対し、最大 **2000ms** のジッタ付き指数バックオフで再試行する。
2. **Stale ロック安全回復（`SIGKILL` / `taskkill /F` / PID リサイクル対策 — `MUST`）**:
   - **未失効リースは決して奪わない**: `now < lease_expires_at` かつ `(pid, start_time)` が同一 `host_id` 上で生存一致する所有者のロックは、待機時間にかかわらず回収しない。回収対象は「`lease_expires_at` 超過」または「同一 `host_id` 上で `(pid, start_time)` が不一致・消滅（`ESRCH`）」のいずれかに限る（別 `host_id` の所有者は `lease_expires_at` 超過のみで判定）。
   - 回収者は直前に `owner.json` を再読込して **観測した `nonce` が変わっていないことを再検証** し、`renameSync(lockDir, lockDir + '.evicted.' + observedNonce)`（`state.lock → state.lock.evicted.<nonce>`）で原子的に退避できた 1 プロセスのみが、退避ディレクトリを削除して `fencing_token = 旧値 + 1` で再取得する（2 プロセス同時回復・再取得済みロックの誤退避を防止）。
   - **書込前の早期検出（補助のみ）**: `writeStateAtomic()` は書込前に `owner.json` を再読込し、`owner.nonce` が自分のものでなければ `FENCED_LOCK_LOST`（終了コード `2` / `BLOCKED`）で中断する。ただしこのユーザーランド検査は **安全性の根拠にしない**（検査直後の GC 停止・`SIGSTOP`・VM 停止で TOCTOU が残るため）。古い所有者の遅延書込の排除は §4.4 のカーネル原子的エポック確保のみで保証する。
3. **原子置換・`fsync` 境界・パス正規化**:
   - 通常の `forge` CLI プロセス（`--permission` 非適用）では「一時ファイル書込 → `fsyncSync` → `renameSync`（Win32 `EPERM`/`EBUSY` 最大 2000ms リトライ）」を行う。**注意**: Node `--permission` 有効プロセス内では `fsync`/`fchmod`/`futimes` が無条件で `ERR_ACCESS_DENIED` となるため、`--permission` 付きプロセス（`pre-tool.ts` 等）は完全 Read-Only としファイル書込を行わない。
   - `fs.realpathSync.native` 出力から Win32 拡張プレフィックス `\\?\` を除去し、ドライブレター大文字化・`\`→`/` 統一を行ってからポリシー比較する。
4. **カーネル原子的エポック確保による `state.json` 書込フェンシング（GC 停止 TOCTOU の排除 — `MUST`）**:
   - **単調フェンシングトークン**: `state.json` の各コミットは単調増加整数 `fencing_token`（[workflow-ledger.schema.json](../schemas/workflow-ledger.schema.json) の必須プロパティ、`>= 1`）を 1 つ消費する。採番源は **`changes/CHG-NNN/.epochs/` のスロット列のみ**（Git-Ignored・ローカル専用。別カウンタファイルを持たず採番源を一本化）で、次トークンは「`.epochs/` の最大スロット番号（コミット・墓標を問わない）と `state.json.fencing_token` の大きい方 + 1」とする。`owner.json.fencing_token` はリース取得時点の観測値（監査用）であり権威ではない。
   - **スロット = 排他確保点**: スロット `t` のパスは `changes/CHG-NNN/.epochs/epoch-<t を 20 桁ゼロ埋め>.json` の **1 名のみ** とし、コミット（`{ "kind": "commit", "fencing_token": t, "owner_nonce", "base_fencing_token": <基底とした直前コミットのトークン>, "prev_state_sha256": <基底 state の正準 JSON バイト列の SHA-256>, "state": <nextState> }`。`state.json` は `forge` が RFC 8785 JCS で正準直列化したバイト列として投影するため、基底が `state.json` なら `prev_state_sha256 === sha256(state.json)` が成立する）と退避墓標（`{ "kind": "evicted", "fencing_token": t, "evicted_nonce", "evicted_by_nonce" }`）は **同一パスを奪い合う**。墓標を `epoch-<t>.evicted` のような別名にすると別 inode となり相互排他が成立しないため、墓標も同一スロット名に `kind: "evicted"` で公開する。
   - **公開手順（`fs.linkSync` 単一カーネル syscall のみで確定 — フォールバックなし `MUST`）**: コミット（`kind: "commit"`）・回収墓標（`kind: "evicted"`）とも、内容を一時ファイル `changes/CHG-NNN/.epochs/.staging/tmp-<uuid>.json` へ **全量** 書込 → `fdatasync`（`fs.fdatasyncSync`）→ `close` → **`fs.linkSync(tmpPath, epochPath)`**（POSIX `link(2)` / Win32 `CreateHardLinkW`。既存なら `EEXIST` で **原子的に失敗**）→ `tmpPath` を `unlink` → `.epochs/` を `fsyncSync`（POSIX のみ）。スロットは完成済み inode へのリンクとして一瞬で出現するため、**空・0 バイト・書込途中の `epoch-<N>.json` は決して存在せず、出現したスロットの内容は常に完全かつ不変** である。
   - **非原子 FS の拒否（`MUST`）**: 2 段階の `O_CREAT|O_EXCL` 確保 + 後続 `write` へのフォールバックは **禁止** する（「確保済み・内容未書込」の窓で、停止中の旧所有者が回収者の墓標・後続コミットの後に内容を書込み `state.json` を上書きし、後続スロットの `prev_state_sha256` 連鎖を破壊する反例が成立するため）。サポート対象のローカル FS（macOS APFS / HFS+、Linux ext4 / XFS / Btrfs / tmpfs、Windows NTFS / ReFS）はすべて原子的ハードリンクを備える。`forge doctor` および `writeStateAtomic()` の初回呼出は `changes/CHG-NNN/.epochs/.staging/` 内で `fs.linkSync` プローブを行い、`ENOTSUP` / `EPERM` / `EXDEV`（例: FAT32 / exFAT 外付けドライブ）等で失敗した場合は非原子経路へ劣化せず **`UNSUPPORTED_NON_ATOMIC_FS`（終了コード `2` / `BLOCKED`）** で中断する。
   - **`writeStateAtomic(nextState)`（現所有者 A）**: (1) 最後に観測したスロット `k` から `t = k + 1` を決め `nextState.fencing_token = t` とする。(2) スロット `t` をコミットとして確保する。**`EEXIST` は回収者が墓標を置いた（または先へ進めた）ことを意味し、`state.json` に一切触れず一時ファイルを破棄して `FENCED_EPOCH_SUPERSEDED`（終了コード `2` / `BLOCKED`）で中断** する。(3) 確保成功後にのみ `state.json` を「一時ファイル → `fsyncSync` → `renameSync`」で投影する。rename 後に `.epochs/` を再走査し、`t` より大きいスロットが存在すれば最大コミットから `state.json` を再投影したうえで `FENCED_EPOCH_SUPERSEDED` で中断する。
   - **回収者 B（失効リース A の退避直後、状態の読取・書込より前）**: (1) `.epochs/` の最大スロット `m` を走査し、スロット `m + 1` に **墓標** を `fs.linkSync` で確保する。(2) `EEXIST` なら A が `m + 1` をコミット済みなので、その **完成済み・不変の** `epoch-<m+1>.json` を読んで `m ← m + 1` とし墓標確保を再試行する（A の確定コミットは失われず B の基底状態に取り込まれる。停止中の A が後から `state.json` を `state_<m+1>` で `rename` 上書きしても、B の後続スロットは `prev_state_sha256 === sha256(state_<m+1>)` で連鎖しているため `readState()` が正しく再投影する）。(3) 墓標確保に成功した時点で、停止中の A が次に試みうるスロット（A の最終観測 + 1 ≤ 墓標スロット）は **すべて既存** となり、復帰した A の確保はカーネルで必ず `EEXIST` となって `state.json` に触れる前に中断する。(4) B は `state.json` ではなく **下記の連鎖検証を通過した最大 `kind: "commit"` スロットの `state` を基底状態** として読み（A が `link` 後・`rename` 前に停止した場合も取りこぼさない）、`state.json` を再投影してから墓標スロット + 1 以降で自分のコミットを行う。
   - **`state.json` は投影（マテリアライズドビュー）— ただし `state.json` に連鎖したエポックのみ**: `.epochs/` は **`state.json` に束縛されたローカル並行制御ジャーナル** にすぎず、`state.json` から独立した権威ではない。`readState()` は毎回 `c = state.json.fencing_token`・`h = sha256(state.json)` から次の **連鎖検証** で前進し、`state.json` が古ければ（停止していた旧書込者の遅延 `rename` による巻き戻りを含む）検証済みの最終コミットの `state` から原子的に再投影してから返す。
     - **採用条件（`MUST`）**: より大きい `epoch-<N>.json`（`kind: "commit"`）を投影してよいのは、**`N === c + 1`** かつ **`prev_state_sha256 === h`**（かつ `fencing_token === N`・`base_fencing_token === c`・スキーマ適合）の場合のみ。採用後に `c ← N`・`h ← sha256(JCS(state))` として次スロットへ 1 つずつ進む（複数コミット遅れも 1 段ずつ検証）。唯一の例外は回収者の退避墓標で、`c + 1 … N - 1` が **欠番なくすべて `kind: "evicted"`** の場合に限り `N > c + 1` を許す（墓標は番号を消費するだけで状態を持たない）。
     - **偽造ジャンプの拒否**: `fencing_token: 999999` のような欠番を挟む跳躍、`prev_state_sha256` 不一致、スキーマ違反、スロット番号と `fencing_token` の不一致はいずれも **自動採用せず `FAIL`**（`state.json` は変更しない）。したがって、正当な書込者の連鎖上にある **より大きい `fencing_token` の状態は決して失われず**、連鎖外の偽造エポックは決して投影されない。
   - **エージェント改ざんの物理遮断（`MUST`）**: `changes/**/.epochs/**`（`epoch-<N>.json`・`.staging/tmp-*`）と変更単位ロック（`changes/**/state.lock/**`・`.forge/locks/**`）に対するエージェントの Read/Write/Edit/Bash/PowerShell 経由の **作成・変更・削除・リネーム・リンク** は、PreToolUse Hook の制御面保護（[05](../specs/05-security-and-governance.md) Layer 1）で物理遮断する。エポックを書込めるのは **信頼済み `forge` CLI プロセスの `writeStateAtomic()`（回収時の墓標確保を含む）のみ** であり、エージェントが高トークンのエポックを偽造して `consecutive_same_gate_failures` 等をリセットする経路を塞ぐ（Hook 回避時も上記の連鎖検証が `state.json` に連鎖しない偽造を拒否する）。
   - **クリーン CI チェックアウト**: `.epochs/` は Git-Ignored のため、CI のクリーンチェックアウトでは存在しない。この場合 `readState()` は `state.json` を **そのまま直接読む**（再投影しない）。`state.json` の遷移はコミット済みファイルとして CI `git diff`（[05](../specs/05-security-and-governance.md) Layer 2）が `history[]`（`git_sha`・`evidence_sha256`）とゲート証跡・Cloud receipt との整合で検証するため、ローカルで偽造エポックが投影されても CI で検出される。
   - **スロット名の再利用禁止**: `.epochs/` のスロットは変更ディレクトリ自体を削除・アーカイブするまで削除しない（途中で削除すると停止中の旧所有者の `link` が成功しうるため）。新規クローン等で `.epochs/` が空の場合は `state.json.fencing_token + 1` から採番を再開する。

---

## 5. 統一終了コード設計（全 CLI ＆ `diagnostic-result.schema.json` 完全一致）

| ステータス | 終了コード | 意味と振る舞い |
|---|---|---|
| `PASS` / `NO_CHANGE` | `0` | 合格または差分なし（`findings[].blocking: true` 混入禁止） |
| `FAIL` | `1` | 決定論検証失敗・契約違反（最低 1 件の `blocking: true` 診断と `remediation` に従い自律修復ループ） |
| `BLOCKED` | `2` | 承認不足（`governed`）・環境前提不足・Anti-Tampering・Hook 拒否・Hotfix 精算期限超過・不可逆 One-Way Door 到達（`IRREVERSIBLE_BOUNDARY_PAUSE`）・`PREMISE_ATTACK_REQUIRED`・`INVALID_DURATION_PREDICATE`・`FENCED_LOCK_LOST`・`FENCED_EPOCH_SUPERSEDED`・`UNSUPPORTED_NON_ATOMIC_FS`・`HOOK_BYPASS_DETECTED`・`UNISOLATED_LIVE_CREDENTIALS` |
| `UNKNOWN` | `3` | タイムアウト・通信断・外部副作用未確定・`STUCK_NO_SIDE_EFFECT`（`observe` / 回収完了まで再実行禁止） |
| `CONFIG_AUTH_ERROR` | `78` | Dashboard Publisher 認証拒否・トークン不正（バックオフ停止・オペレータ介入要求） |

---

## 6. `Overdrive Mode` 自走実行アーキテクチャ（v6.0）

`execution_mode: "overdrive"`（既定）では、`overdrive/` が以下のループを回し、人間の `Approved` を待たずに PR 作成・更新（`READY_TO_SHIP`）まで進める。停止点は **不可逆 One-Way Door** と **`Attack the Premise` 後の真の行き止まり** の 2 種類のみ（境界定義は [05](../specs/05-security-and-governance.md) §5、遷移契約は [01](../specs/01-core-kernel.md) §3）。`autonomy_grant` 発行前には必ず `forge doctor --isolation-preflight`（Hook 登録・ハッシュ信頼の検証＋ライブ書込資格情報ゼロの確認 — [design/02](./02-host-and-os-compatibility-matrix.md) §1.3）を通過させる。

- **PR 作成とマージ観測の分離（`MUST`）**: PR の作成・自 PR ブランチ更新は `READY_TO_SHIP` で完了する（`autopilot-full` 以外の Playbook はここで終了し、マージ可能 PR を残す）。**`READY_TO_SHIP → DELIVERED` は、ターゲットブランチ上でマージコミット SHA を実際に観測した時点でのみ** 記録する（`autopilot-full` のブランチ保護規則検証済み自動マージ、または人間によるマージのいずれか）。PR 作成やマージ要求の送信だけでは `DELIVERED` にしない。

```mermaid
sequenceDiagram
    participant U as Human (起動のみ)
    participant P as overdrive/ Router
    participant L as ledger/ (state.json + ALLOWED_WORKFLOW_TRANSITIONS)
    participant A as compare / measure Worktrees
    participant I as interrogate/ (adversary-breaker + comment-auditor)
    participant T as trail/ decisions.tsv

    participant G as GitHub (PR / Branch Protection)

    U->>P: forge overdrive "<goal>" --playbook auto
    P->>P: forge doctor --isolation-preflight (HOOK_BYPASS_DETECTED / UNISOLATED_LIVE_CREDENTIALS なら exit 2)
    P->>L: exit_predicate 記録 (壁時計のみなら INVALID_DURATION_PREDICATE)
    P->>A: OQ-* を forge compare で実測決着 (2〜3 候補)
    A-->>T: 勝者・計測値・敗者破棄を追記
    P->>L: P1-P6 PASS → autonomy_grant 記録 → SPEC_APPROVED (人間待ちなし)
    loop IMPLEMENTING ⇄ SELF_CHECKING / EVALUATING (役割別 stuck_after_ms 監視)
        P->>L: forge verify / forge eval 結果 / consecutive_same_gate_failures 更新
        alt 同一 gate_id で 2 連敗 (全リトライ経路共通)
            L-->>P: PREMISE_ATTACK_REQUIRED
            P->>T: forge diagnose --attack-premise → premise_checks[] 追記
        end
    end
    P->>I: forge prove-findings (comment-auditor candidate_repro → adversary-breaker run_proof、run_proof なし所見は DROPPED_UNPROVEN)
    P->>L: G1-G5 PASS + patch_identity 記録
    alt 不可逆 One-Way Door (live apply / 非隔離 DB / 共有ブランチ force-push 等)
        P-->>U: IRREVERSIBLE_BOUNDARY_PAUSE (exit 2)
    else 可逆な PR 作成・自 PR ブランチ更新
        P->>G: PR 作成 / 更新
        P->>L: READY_TO_SHIP (PR 作成完了・マージ未観測)
        P->>T: 異系統モデル trail_audit (attention_flags[])
    end
    alt autopilot-full かつ DEGRADED_SINGLE_VENDOR なし
        P->>G: ブランチ保護規則検証済み auto-merge 要求
    else それ以外の Playbook
        P-->>U: マージ可能 PR を残して終了 (人間マージ待ち)
    end
    G-->>P: ターゲットブランチ上のマージコミット SHA 観測
    P->>L: READY_TO_SHIP → DELIVERED (マージ SHA 観測時のみ)
```

### 6.1 統一 3 ケース `Patch-ID` ＆ `merge_tree_sha` Restack 表（`MUST` — [01](../specs/01-core-kernel.md) §3.4・[10](../specs/10-day2-evolution-amendment-and-bugfix.md) と同一）

`patch_identity: { head_sha, base_sha, merge_tree_sha?, patch_id }` を `READY_TO_SHIP` 到達時と各再検証時に記録し、`origin/main` 更新時は `forge impact --rebase` が次の 3 ケースで判定する（`upstream_delta` = `base_sha..new_base` の変更パス、`touched_paths` = 本変更の Blast-Radius）。

| ケース | 判定条件 | 再検証範囲 | ゲートレシート |
|---|---|---|---|
| **Case 1: Blast-Radius 非交差＆仮想マージ clean** | `touched_paths ∩ upstream_delta == ∅` かつ `git merge-tree --write-tree <new_base> <head>` がコンフリクトなし | リベースを省略（または fast-restack）し、マージツリー（`merge_tree_sha`）上で軽量 `typecheck`＋影響ユニットスモークのみ実行 | `G1–G5` と `interrogate` のレシートを再利用 |
| **Case 2: クリーンリベース＆`patch_id` 不変** | リベース後の `patch_id` が記録値と同一 | 新 `base_sha` の `merge_tree_sha` 上で決定論ビルド / `typecheck`＋影響レイヤーテストを実行 | `touched_paths` が `upstream_delta` と重ならない限り、LLM の `spec` / `domain` / `wfi` / `interrogate` 判定を再利用 |
| **Case 3: `patch_id` 変化・コンフリクト解決・契約重複** | `patch_id` 不一致、コンフリクト解決あり、または契約（スキーマ・API・`domain.yaml`・SQL / Cloud 契約）が `upstream_delta` と重複 | `SELF_CHECKING` へ戻し **フル再検証**（`L1–L4`＋`G1–G5`＋`interrogate`） | 全ゲートレシートを無効化 |

- 自 PR ブランチの更新は `--force-with-lease` のみ（共有・既定ブランチへの強制プッシュは [05](../specs/05-security-and-governance.md) §5 の One-Way Door）。
