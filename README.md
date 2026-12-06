# Forge Harness v6.0

[![CLI v6.0.0](https://img.shields.io/badge/CLI-v6.0.0-264b72)](package.json) [![有限モデル 8 件](https://img.shields.io/badge/formal_models-8-285c42)](formal/PROOF_REPORT.md)

**Overdrive Autonomous Verification Factory**

「注文数を変えれば合計も変わる」。この目標をテストコマンドと一緒に渡すと、Forge は変更に ID を付け、どの版で何を実行し、誰が評価したかを記録します。
Claude Code、OpenAI Codex、GitHub Copilot、Google Antigravity（agy）から同じ変更を扱えます。macOS・Linux・Windows のホスト別手順は下のセットアップにあります。
翌朝、別のホストで同じ変更を開いても、残っている作業と配送済みの版を区別できます。

```sh
forge overdrive "注文合計に数量を反映する" --check "node --test test/order.test.ts"
```

**入口は目標と完了条件、途中の判断は変更台帳、出口は確認済みのマージと監査記録です。**
著者が修正を作り、ハーネスが受け入れ条件を実行し、独立した評価者が結果を読みます。
テストが緑になった時点と、利用者に届けるブランチへ変更が入った時点は、台帳で別々に記録します。

| まず知りたいこと | 読む場所 |
| --- | --- |
| 手元の Git プロジェクトで始めたい | [60秒クイックスタート](#quickstart) |
| どこで止まり、どう再開するか | [Overdrive の進み方](#overdrive) |
| 自分のホストに組み込みたい | [ホスト別セットアップ](#hosts) |
| 入力と証跡の結び付きを追いたい | [アーキテクチャ](docs/architecture.md) |
| 引数、終了コード、スキーマを引きたい | [リファレンス](docs/reference.md) |

## 全体像

Node.js が TypeScript を直接実行し、POSIX では C11 の `forge-fast` がホストイベントをウォームデーモンに渡します。
導入時のトランスパイルは不要です。JS/TS のコメント検査は npm パッケージ `typescript` を実行時に読み込むため、チェックアウトで `npm ci` を実行します。 [依存宣言](package.json)・[字句解析器](src/security/anti-alibi.ts)

```mermaid
flowchart TD
    goal["利用者の目標と Exit Predicate"]
    hosts["4 ホストのアダプター .claude / .codex / .github / .agents"]
    hook["Layer 1 · PreToolUse · C11 forge-fast または Node"]
    kernel["Warm Kernel Daemon · Unix peer UID / Win32 DACL pipe"]
    cli["forge CLI"]
    ledger["Overdrive 状態機械と fenced epoch 台帳"]
    packs["ドメイン契約 DDD / SQL / Cloud"]
    sandbox["隔離実行 Seatbelt と親 broker / Linux bwrap"]
    evidence["変異をすべて検出したゲートと独立評価"]
    ready["READY_TO_SHIP"]
    shipped["DELIVERED"]
    views["読み取り専用の 7 ビュー"]
    goal --> hosts --> hook --> kernel
    goal --> cli --> ledger
    kernel -->|"検査 RPC"| evidence
    ledger --> packs --> sandbox --> evidence
    evidence --> ready -->|"マージと監査を確認"| shipped
    ledger --> views
    shipped --> views
```

フックはツール実行前に呼ばれます。デーモンは繰り返し検査の起動コストを減らし、CLI は台帳の遷移を担当します。
すべての CLI 操作がデーモンを経由するわけではありません。サブミリ秒は軽量経路の設計目標です。保存された計測ではクライアント起動込みの native ping 中央値は 1.83 ms です。

### sdd-forge・pstack から何を引き継いだか

比較の対象は `sdd-forge`、Cursor 向け上流 pstack と多ホスト移植版 `pstack-claude` です。
速度を実測した組み合わせは Forge と sdd-forge です。各セルはここで比較した機能・資料の範囲を表します。 [設計時の比較](docs/spec/specs/09-sdd-forge-diff-and-nfr.md)・[測定条件](benchmarks/latest-report.json)

| 観点 | sdd-forge | pstack | Forge Harness v6.0 |
| --- | --- | --- | --- |
| 作業の入口 | 仕様、タスク、品質ゲート | モードと用途別プレイブック | 目標＋実行可能な完了条件 |
| 同じ入力の差分 QA | Orders 基準値 828.40 ms | このベンチの対象外 | 7.59 ms、109.12 倍 |
| ホストのツール名 | ホスト別の配布設定 | 上流は対応表、移植版は生成時置換 | 生成時に刻印し、実行時の名前翻訳は 0 回 |
| OS 隔離 | 比較ランは本番 CLI のフックを起動 | 各ホストの実行環境を利用 | Seatbelt / bwrap、入れ子の broker が祖先の制約を継承 |
| 状態の正本 | 仕様・タスク単位の成果物 | プレイブックごとの作業記録 | `linkSync` で確定した epoch と `prev_epoch_sha256` |
| 言い訳・未承認の抑制 | 品質監査 | `comment-sicko` のレビュー | JS/TS、Python、Go、Rust、PowerShell、SQL などの字句検査＋基点の CODEOWNERS に結び付いた署名済み免除 |
| 評価者の独立性 | 実装とゲートの役割分離 | 別セッション・複数モデルのレビュー | anthropic / google / openai を識別し、著者との独立性を評価 |
| 検証手法 | タスクと受入基準に沿った検証 | 変異での感度確認や形式検証のスキル | カーネルの TLA+ 8 モデル、縮小付きプロパティ 53 件 |

<a id="quickstart"></a>

## 60秒クイックスタート

最初の目標は、対象プロジェクトにフックを生成し、隔離診断と最初の変更記録を確認することです。
初回のパッケージ取得、ホストの信頼承認、独立レビューの所要時間は環境によります。

**1. ハーネスのチェックアウトで CLI を用意します。**
対応する Node は 24 系の 24.22.3 以降、26 系の 26.13.1 以降、または 28 以降です。
Linux のカーネル隔離には、`--bind-fd` / `--ro-bind-fd` を備えた bubblewrap 0.10.0 以降（Ubuntu 24.04 の 0.9.0-1ubuntu0.1 以降など、両オプションをバックポートした配布版を含む）、非特権ユーザー名前空間、seccomp が必要です。
以下は POSIX シェルの例です。

```sh
npm ci
FORGE_BIN="$PWD/bin/forge.mjs"
forge() { node "$FORGE_BIN" "$@"; }
forge --version
```

**2. 初回コミットがある対象プロジェクトで初期化します。**
下の例のテスト、対応する `.mutations`、利用するホストの CLI はプロジェクト側で用意します。
Orders の入力例には受け入れテストと変異カタログが揃っています。 [Orders fixture](examples/pilot-trial/run-pilot.ts)

```sh
cd /path/to/project
forge init
forge doctor --json
forge doctor --isolation-preflight --json
```

`doctor` の `activeHookLauncher` は `native-c` または `node-esm` です。
`doctor --isolation-preflight` の `ok` と `issues` を確認します。自律実行では、さらに OS の書き込み拒否プローブが必須です。Codex が信頼確認を求めたら、対象プロジェクトの `/hooks` で実体を確認して承認します。

**3. 対象と条件を登録します。** 新規の対象では未使用の変更 ID を選びます。

```sh
forge overdrive "注文合計に数量を反映する" --change CHG-001 \
  --check "node --test test/order.test.ts"
```

既定は `tier-1` です。仕様レビューが未提出なら `SPEC_EVALUATING` で証跡を要求します。
ホストの著者と評価者が作業を分担し、同じ `CHG-001` を再開します。CLI はこの一回の呼び出しだけでコードやレビューを作成しません。

```sh
forge eval --phase spec --change CHG-001 --print-inputs
forge status --json
```

### 注文金額の変更を最後まで追う

パイロットでは、単価だけを足す候補と数量を掛ける候補を同じテストで比較しました。
最初の候補は失敗し、修正候補 `extend-line-price` が合格しました。次はその手順を自分のプロジェクトに当てはめる例です。
`candidates.json` は候補と検査コマンド、`findings.json` は再現に使う既存テストを指定する入力です。書式は [実験コマンド](docs/reference.md#experiments) にあります。

仕様を評価してから実装を始めます。次の例は Gemini が著者、ログイン済み Codex が評価者です。
`--allow-model-cli` で外部モデル CLI を使い、`--review-file` で受け入れテストを追加で渡します。

```sh
forge eval --phase spec --change CHG-001 --author-model gemini-4-neon-high --allow-model-cli --review-file test/order.test.ts
forge overdrive --resume CHG-001
forge arena "数量を含む価格計算はどちらか" --candidates candidates.json --change CHG-001
forge interrogate --findings findings.json --change CHG-001
```

`IMPLEMENTING` で選んだ修正を著者が適用し、機能ブランチにコミットします。修正前に欠陥が再現すれば `interrogate` は 1 を返します。コミット後の最初の再開は古い grant を検出して `BLOCKED` になります。新しい版に対して次の順に証跡を取ります。

```sh
forge overdrive --resume CHG-001
forge unblock CHG-001 --reverify
forge gate-calibration
forge verify --change CHG-001 --force
forge eval --phase gate --change CHG-001 --author-model gemini-4-neon-high --allow-model-cli
forge interrogate --findings findings.json --change CHG-001
forge reconcile --prepare --change CHG-001
forge overdrive --resume CHG-001
```

`ketchup` は決定台帳を、証跡・実装セッションの記録・独立監査と照合します。
監査に必要な記録が揃った段階で実行し、最後に 7 ビューを開きます。

```sh
forge ketchup CHG-001 --transcript implementation.jsonl --reviewer-model gpt-6.2-sol
forge dashboard --serve
```

パイロットは Claude の利用上限に達した後、Gemini が著者、Codex Sol が仕様とゲートの評価者になりました。
2 親マージを確認して `DELIVERED`、最終の `ketchup` は決定 10/10 行を `VERIFIED` と記録しました。 [パイロットの実行記録](reports/pilot-trial-report.json)

<a id="overdrive"></a>

## Overdrive の進み方

```mermaid
stateDiagram-v2
    [*] --> INIT
    INIT --> SCOPING
    SCOPING --> SPEC_EVALUATING
    SPEC_EVALUATING --> SPEC_APPROVED : 仕様の証跡
    SCOPING --> SPEC_APPROVED : tier-0
    SPEC_APPROVED --> IMPLEMENTING
    IMPLEMENTING --> SELF_CHECKING
    SELF_CHECKING --> EVALUATING : verify
    SELF_CHECKING --> READY_TO_SHIP : tier-0
    EVALUATING --> READY_TO_SHIP : ゲートと再現結果
    READY_TO_SHIP --> DELIVERED : マージと監査
    DELIVERED --> [*]
    INIT --> HOTFIX_EXPEDITED : hotfix
    HOTFIX_EXPEDITED --> RECONCILING
    RECONCILING --> RECONCILED : 事後検証
    RECONCILED --> [*]
    SELF_CHECKING --> BLOCKED : PREMISE_ATTACK_REQUIRED
    IMPLEMENTING --> BLOCKED : IRREVERSIBLE_BOUNDARY_PAUSE
    BLOCKED --> SCOPING : 仕様承認前
    BLOCKED --> SELF_CHECKING : unblock と再検証
    BLOCKED --> RECONCILING : hotfix 再検証
```

図は主要経路を示します。状態機械には副作用の結果が判定できない `UNKNOWN` と失敗の `FAILED` もあります。
ホットフィックスは `tier-2` で `HOTFIX_EXPEDITED` に入り、事後検証を `RECONCILED` で閉じます。 [全15状態の遷移表](src/pure/transitions.ts)

### 同じゲートで2回失敗したら

`state.json` の実行に対応する `last_failed_gate_id` を診断に使います（実行時フィールドは epoch から復元されます）。
次はゲートを `order-pricing` とする例です。`--probe` には、その前提の真偽を区別できるプロジェクト内のコマンドを指定します。

```sh
forge diagnose "数量の扱いが期待と違う" --attack-premise --change CHG-001 \
  --gate order-pricing --premise "テストは複数個の明細を読む" \
  --probe "node --test test/order.test.ts"
forge unblock CHG-001 --reverify
forge overdrive --resume CHG-001
```

実行したプローブの結果が `premise_checks` に入り、対象ゲートの連続失敗を解除できます。
`BLOCKED` に入ると grant は失効します。`unblock` は隔離と完了条件を検査し、承認前は `SCOPING`、承認済みの通常変更は `SELF_CHECKING` に戻します。

### 不可逆な操作と配送

共有ブランチの履歴書き換え、クラウドの適用、隔離外 DB への書き込みなどでは、自律実行の権限に境界があります。
`--irreversible` で宣言した境界は `IRREVERSIBLE_BOUNDARY_PAUSE` を返します。配送準備済みなら `READY_TO_SHIP` を保持します。

```sh
forge ship --change CHG-001 --dry-run
forge overdrive --resume CHG-001 --merged-sha "$(git rev-parse main)" --target-branch main
```

`ship` の通常実行は既存 PR を確認し、必要なら `gh` で PR を作成します。
人が承認したマージ後、対象ブランチの履歴・検証済みツリー・監査証跡が揃うと配送を記録します。
`--merged-sha` で指定したコミットも配送検証を通ります。 [配送判定](src/overdrive/engine.ts)

## 台帳と証跡を読む

```mermaid
erDiagram
    CHANGE_REQUEST ||--|| EXIT_PREDICATE : declares
    CHANGE_REQUEST ||--|| WORKFLOW_STATE : tracks
    WORKFLOW_STATE ||--o{ EPOCH_RECORD : projects
    WORKFLOW_STATE ||--o| AUTONOMY_GRANT : holds
    WORKFLOW_STATE ||--o{ QUALITY_RECEIPT : consumes
    WORKFLOW_STATE ||--o{ DECISION_ENTRY : explains
    GATE_CALIBRATION ||--o{ QUALITY_RECEIPT : qualifies
    WAIVER_RECORD }o--|| PR_ATTESTATION : requires
    QUALITY_RECEIPT }o..o{ WAIVER_RECORD : checks
    CHANGE_REQUEST }o..o{ DOMAIN_GRAPH : references
    CHANGE_REQUEST }o..o{ SQL_CONTRACT : references
    CHANGE_REQUEST }o..o{ CLOUD_RECEIPT : references
    CHANGE_REQUEST {
        string change_id PK "change.yaml"
    }
    EXIT_PREDICATE {
        string summary "exit-predicate.json"
    }
    WORKFLOW_STATE {
        string run_id "state.json"
    }
    EPOCH_RECORD {
        string prev_epoch_sha256 "先行レコードの JCS SHA-256"
    }
    AUTONOMY_GRANT {
        string head_sha "権限を発行した版"
    }
    QUALITY_RECEIPT {
        string evidence_sha256 "証跡本文のダイジェスト"
    }
    GATE_CALIBRATION {
        string mutations_sha256 "変異カタログの指紋"
    }
    DECISION_ENTRY {
        string run_id "decisions.tsv"
    }
    WAIVER_RECORD {
        string snippet_sha256 "免除の対象行"
    }
    PR_ATTESTATION {
        string codeowners_sha256 "基点の所有者定義"
    }
    DOMAIN_GRAPH {
        string content_sha256 "lock_proof 内の指紋"
    }
    SQL_CONTRACT {
        string target_product "対象製品"
    }
    CLOUD_RECEIPT {
        string preview_sha256 "承認した計画"
    }
```

線はファイル間の論理関係です。ドメイン契約は変更内容に応じて参照します。
ファイルバイトの SHA-256、構造化データを RFC 8785 JCS で正規化した SHA-256、Git コミット ID は用途が異なります。 [フィールド別の対応表](docs/architecture.md#digests)

| 読みたいもの | 対象プロジェクトからのパス |
| --- | --- |
| 目的、影響、ロールバック | `changes/CHG-NNN/change.yaml` |
| 実行する受入コマンド、比較式 | `changes/CHG-NNN/exit-predicate.json` |
| 確定した状態と直前の版 | `changes/CHG-NNN/.epochs/epoch-<20桁>.json` |
| 現在の状態の投影 | `changes/CHG-NNN/state.json` |
| 判断理由と実行 ID | `changes/CHG-NNN/decisions.tsv` |
| 仕様、実装、敵対的検証、統合準備 | `changes/CHG-NNN/evidence/` 内の `eval-spec.json`、`verify.json`、`eval-gate.json`、`interrogate.json`、`reconcile-prepare.json` |
| 校正した変異と実行環境 | `.mutations` と `.forge/evidence/gate-calibration.json` |

<a id="hosts"></a>

## ホスト別セットアップ

`init` と `manifest sync` はプロジェクトにアダプターを生成します。`plugin install` はホスト CLI にプラグインを登録します。
必要なホストだけを `--only` で選べます。`--dry-run` は呼び出し予定を返し、`--stage-only` はホスト登録の手前まで進めます。

```sh
forge plugin install --only claude,codex,copilot,agy --dry-run
forge plugin install --only claude,codex,copilot,agy --stage-only
forge plugin install --only claude,codex,copilot,agy
```

<details><summary><strong>Claude Code</strong></summary>

```sh
forge plugin install --only claude
forge manifest sync --check
```

Forge は `claude plugin marketplace add` と `claude plugin install` を呼びます。
プロジェクト側のフックは `.claude/settings.json`、役割は `.claude/agents/`、スキルは `.claude/skills/` にあります。
実行予定のツールが対象 matcher に入ると、PreToolUse が許可・拒否を返します。

</details>

<details><summary><strong>OpenAI Codex</strong></summary>

```sh
forge plugin install --only codex
forge doctor --isolation-preflight --json
```

登録先は `.codex/hooks.json` と `.codex/agents/*.toml` です。
対象プロジェクトで `/hooks` を開き、生成されたランチャーと引数を確認して信頼を承認します。
ランチャーを再生成した後も同じ診断で確認できます。パイロットの `codex_trusted_hook` に信頼したハッシュが残ります。

</details>

<details><summary><strong>GitHub Copilot（CLI・VS Code・Cloud Agent）</strong></summary>

```sh
forge plugin install --only copilot
forge manifest sync --check
```

インストーラーが呼ぶのは `copilot` CLI です。リポジトリには `.github/hooks/forge-hooks.json`、`.github/agents/*.agent.md`、`.github/copilot-instructions.md` を生成します。
VS Code や Cloud Agent のようにホスト機能が異なる環境では、その環境内でフック登録と書き込み拒否を確認します。Cloud Agent 側にローカルのバイナリパスや信頼設定は引き継がれません。

</details>

<details><summary><strong>Google Antigravity（agy）</strong></summary>

```sh
forge plugin install --only agy
forge doctor --isolation-preflight
```

`agy plugin install` がホスト用バンドルを登録します。プロジェクトでは `.agents/hooks.json` と `.agents/agents/` を参照します。
拒否でもプロセス終了コードは 0 です。ホストが標準出力の ASCII JSON の `decision` を読みます。
理由を含むフレームは改行込みで最大 512 バイトです。 [フックの応答形式](src/security/hook-guard.ts)

</details>

<details><summary><strong>Windows（Windows PowerShell 5.1・PowerShell 7）</strong></summary>

```powershell
$ForgeBin = (Resolve-Path .\bin\forge.mjs).Path
function forge { & node $ForgeBin @args }
Set-Location C:\path\to\project
forge init
forge doctor --json
forge doctor --isolation-preflight --json
```

Windows ネイティブでは Node ランチャーと DACL 付き named pipe を使います。
生成した PowerShell ランチャーは `exit $LASTEXITCODE` で拒否コードを親へ返します。
Unix の隔離バックエンドに相当する Windows ネイティブの自律実行プローブは未実装です。隔離を必須とする作業は、`--bind-fd` / `--ro-bind-fd` に対応した `bwrap`（bubblewrap 0.10.0 以降またはバックポート版）と非特権ユーザー名前空間、seccomp を備えた Linux 環境（WSL2 を含む）で診断して実行します。

</details>

## 一つのツール呼び出しを追う

```mermaid
sequenceDiagram
    participant H as ホスト
    participant F as PreToolUse ランチャー
    participant K as 判定カーネル
    participant B as 親 Seatbelt broker
    participant S as 隔離した子プロセス
    participant A as 著者 Claude または Gemini
    participant E as 独立評価者 Codex Sol
    H->>F: ツール名と入力
    F->>K: ホストを固定して判定
    alt 境界を越える操作
        K-->>H: ホスト固有の拒否応答
    else 許可した検証
        K-->>H: allow
        H->>B: 隔離検証中の runSandboxedCommand
        B->>B: 子の権限が祖先の範囲内か照合
        B->>S: 制限付きプロファイルで起動
        S-->>H: 終了値と観測結果
    end
    A->>H: 修正と検証対象の版
    H->>E: 読み取り専用の評価入力
    E-->>H: 判断とモデル系統を記録
```

## 目的から操作を選ぶ

| やりたいこと | スキル・CLI・役割 | 後で確認できる証跡 |
| --- | --- | --- |
| 着手前に影響を把握 | `forge-workflow` / `forge impact --check` | `affected_layers` と `missing_tests` |
| 完了条件を固定 | `forge overdrive` / `spec-reviewer-a` | `exit-predicate.json` と `eval-spec.json` |
| 設計の候補を比較 | `forge arena` | 候補ごとの合否・差分サイズ、選択した案 |
| 異常を再現 | `adversary-breaker` / `forge interrogate` | `run_proof`、未再現件数 |
| 言い訳・未承認の抑制を調べる | `comment-sicko` / `forge comment-sicko --diff` | ファイル、行、違反の理由 |
| 受け入れ条件の感度を確認 | `forge gate-calibration` / `forge verify` | 検出した変異、コマンド、出力の指紋 |
| モデルの相互監査 | `gate-evaluator-a` / `forge eval --phase gate` | `independence` と観点別 verdict |
| 業務モデルを固定 | `forge-domain` / `forge domain lock` | `domain/domain.yaml` の `meta.lock_proof` |
| SQL の適用状態を観測 | `forge-sql` / `forge sql observe` | `db_state` と観測時刻 |
| Azure / AWS の変更を確かめる | `forge-cloud-azure`、`forge-cloud-aws` / `forge cloud verify` | 実リソースとの照合・receipt |
| 何が起きたか報告 | `forge ketchup` / `forge dashboard` | 台帳監査の結果と読み取り専用スナップショット |

## 数字で読む検証結果

**109.12 倍**は、同一入力に結び付いたテスト証跡を再利用する場合の中央速度比です。
Orders fixture、macOS arm64、Node v26.13.1。各条件で先に実行する側を入れ替えて 7 回測定しました。

| 条件（JSON キー） | sdd-forge 中央値 | Forge 中央値 | 速度比 |
| --- | ---: | ---: | ---: |
| 証跡を再利用 `incrementalVerifiedBatch` | 828.40 ms | 7.59 ms | **109.12×** |
| まとめて実検証 `pureHarnessEngineBatch` | 807.05 ms | 19.89 ms | **40.57×** |
| 未ステージ変更後に実検証 `coldMutatedSandboxedCycle` | 830.21 ms | 49.24 ms | **16.86×** |
| クライアントを個別起動 `pureHarnessEnginePerSpawn` | 803.50 ms | 54.83 ms | **14.65×** |

図の縦軸は同じ条件の sdd-forge に対する速度比です。差分条件だけが検証済み入力のテスト結果を再利用します。

```mermaid
xychart-beta
    x-axis ["差分 QA", "一括実検証", "変更後の実検証", "個別起動"]
    y-axis "速度比（倍）" 0 --> 120
    bar [109.12, 40.57, 16.86, 14.65]
```

直前の記録 `570a72c` の同じ順序での速度比は **106.23× / 41.99× / 16.59× / 14.96×** でした。上表は 4 条件とも同一の最新レポートから取得しています。 [前回の測定 JSON](https://github.com/aharada54914/forge-harness/blob/570a72cb52b4e692bbdd374a65f32f5e2163fecc/benchmarks/latest-report.json)

1 バッチは 30 操作で、読み取り 20 件と書き込み判定 5 件を含みます。cold 条件の再校正は計測外です。
`sandbox-exec` で `true` を起動するだけで 8.03 ms、28 回のプロセス起動が 20.24 ms、隔離した受入処理は 32.15 ms でした。
各条件の生データ・交互実行順・上限の計算法を確認できます。 [ベンチマーク JSON](benchmarks/latest-report.json)

| 検証層 | 記録された結果 | 読み方 |
| --- | --- | --- |
| 回帰テスト | 167/167 合格 | 形式検証を導入した統合時の実行記録 |
| 縮小付き PBT | 53 プロパティ、21,928 ケース | 生成した入力から失敗例を縮小 |
| 変異校正 | ハーネスの意味変異 14/14 を検出 | 無効変異は対照群として分母から除外 |
| TS 有限モデル | 8 モデル、14,649 状態、85,238 遷移 | 探索した範囲で違反・デッドロック 0 |
| TLA+ | 対応する 8 仕様を TLC 2.19 で完走 | 表現が異なるため TS と TLC の状態数は別集計 |

8 モデルの対象は、配送・再開、epoch、権限の包含、フック応答、入力範囲、副作用観測、waiver の所有者、JCS 正規化です。
検証中に見つけて修正した 5 件の反例と、実 DB・Linux 実機など未照合の範囲も記録しています。 [形式検証報告](formal/PROOF_REPORT.md)・[テスト実行記録](https://github.com/aharada54914/forge-harness/pull/1)

## データの扱いと適用範囲

- 台帳と証跡は対象リポジトリに置きます。コマンド、ファイル名、理由、出力抜粋は記録に残り得ます。診断は既知の機密値をマスクします。
- モデルを使う評価では、指定した入力が選択したモデル CLI に渡ります。パイロットは合成データを使いました。SQL/Cloud の観測・PR 作成・ホスト登録にはそれぞれ外部との境界があります。
- ダッシュボードのサーバーは `127.0.0.1` にバインドします。表示された一回限りの URL を開くと、トークンがセッション Cookie に交換されます。
- 静的なスナップショットを残すには `forge dashboard --export forge-status.html` を使います。共有する場合は出力に含まれるプロジェクト情報を確認します。

## ドキュメント案内

| 資料 | 開く場面 |
| --- | --- |
| [アーキテクチャ](docs/architecture.md) | 台帳の復旧、証跡の失効、隔離とドメインパックの境界を追う |
| [リファレンス](docs/reference.md) | コマンド、フラグ、役割、エラー、スキーマを引く |
| [形式検証報告](formal/PROOF_REPORT.md) | 8 モデルの有限境界・証明書・再現手順を確認する |
| [仕様の目次](docs/spec/README.md) | 設計意図、互換性、Day 2 の運用まで読む |
