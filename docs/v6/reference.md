# Forge Harness v6.0 リファレンス

> **アーカイブ注記（v6.0 履歴資料）**: 本書は旧版 v6.0（固定コミット `5a94f7de4f27fbf7c6b6991d0697a34a3909eca2`）の CLI リファレンスです。現行の v7.0.0 には旧 `bin/forge.mjs` CLI は存在しません。現行版は [リポジトリ README](../../README.md)・[v6 からの移行手順](../migration.md) を参照してください。

このページは、Forge Harness v6.0 の終了コード、全 CLI コマンド・フラグ、同梱スキルと 10 の役割、12 個の JSON Schema、およびテスト・形式検証の実行手順をまとめた索引です。対象プロジェクトのルートディレクトリで `forge <command>` を実行してください。リポジトリのチェックアウトから直接実行する場合は、`forge` を `node /path/to/forge-harness/bin/forge.mjs` に読み替えます。表中の `ID` は `CHG-001` 形式の変更 ID、`SHA` は Git コミット、`FILE` は利用者が用意する入力ファイルです。

[現行 v7 README](../../README.md) · [v6 アーカイブ目次](README.md) · [アーキテクチャ](architecture.md) · [仕様の目次](spec/README.md)

<a id="adaptive"></a>
## Forge Playbooks と検証計画の改訂

[導入と使い方](../../extensions/forge-playbooks/README.md) · [入力例と処理の順序](../../extensions/forge-playbooks/qa/harness.mjs)

次の各コマンドは対象プロジェクトのルートで実行します。`CHG-001`は`forge plan`が返した変更IDに、目標は登録した文面に置き換えてください。入力用のJSONはそれぞれの実行前に用意します。`forge-pb`はプロジェクトに導入したものを`npm exec`で呼び出します。

従来の`forge verify-skill init orders`はWebの起動確認用ひな形を作ります。プロジェクトに合わせて先に下書きを保存しておき、`--project`を付けると、Forgeがその最新版を参照する入口を`.agents`と`.claude`に作ります。既存の異なるファイルは上書きしません。

```sh
npm exec -- forge-pb skill draft --app orders --write
forge verify-skill init orders --project
```

プロジェクトの`.forge-pb/gates.json`に`forge-pb/gates/v2`形式で目標、制約、実行先、チェックID、対応する検証コマンドを設定し、レビュー後にGitへコミットします。検証には変更着手時のコミット時点の登録簿を使い、`plan`に渡す目標文は登録簿の`goal.outcome`と一致させてください。

```sh
forge plan "Save orders using the API" --check "node --test"
```

当初の目標と権限を保ったまま、新しい事実に合わせて検証手順を変えられます。`forge plan show`で最新の版を読み、`forge plan revise`で変更理由と計画を登録してください。別の変更が先に登録された場合は最新版を読み直して計画を作り直し、登録後に再検証を行います。

`plan`は変更の影響範囲から検証計画を作成し、`revise`は各検査と要件を対応付けて改訂案を作成し、`bridge`はその改訂案をForgeが取り込める形式へ変換します。三つのコマンドの`--input`には必要なデータを一つにまとめたJSONを指定し、具体的な組み立て方は`qa/harness.mjs`の`round`関数を参考にしてください。

```sh
forge plan show --change CHG-001 --json > state.json
npm exec -- forge-pb plan --input input.json > plan.json
npm exec -- forge-pb revise --input proposal.json > revision.json
npm exec -- forge-pb bridge --input link.json > selection.json
forge plan revise --change CHG-001 --file selection.json --json
```

計画の登録成功はテストの合格を意味しません。`forge gate-calibration`は事前に用意した不具合を検査で検出できるかを確認するため、ルートに`.mutations`の設定が必要です。`forge verify`で検査を実行しますが、配備後にしか分からない結果は別に確認し、実行先が不明なときや必要な証跡がない場合は合格扱いにしません。

```sh
forge gate-calibration
forge verify --change CHG-001
```

取り込み時に別の変更も入ってコードが変わった場合、検証した版と取り込み後の版を照合して必要な検査を再実行します。1 行目が表示した 40 桁を `MERGE_SHA` の位置に入れてください。従来のnpmプロジェクトに加えて、`package.json`を持たないプロジェクトでも、事前に定めたNode.jsやPythonの対応コマンドで試験でき、結果が空の場合は成功になりません。

```sh
git rev-parse HEAD
forge verify --change CHG-001 --merged-sha MERGE_SHA
```

## 1. 終了コードと復旧手順

Forge Harness の全コマンドは、結果の意味を次の 5 つの終了コードで統一して返します。

| 終了コード | 意味 | 次に取るアクション |
| ---: | --- | --- |
| `0` | `PASS` / `NO_CHANGE`（正常終了） | 証跡の対象コミットと入力ハッシュを確認する。Antigravity のフックだけは終了コード `0` でも標準出力 JSON の `decision` を確認する |
| `1` | `FAIL`（欠陥・不整合を検出） | `findings` の根拠を確認し、コードや定義を直してから同じコマンドを再実行する |
| `2` | `BLOCKED`（前提・権限・証跡・上限の不足） | `code` または `issues` を見て下の復旧表から対応コマンドを実行する。`forge route` だけは `status` を見る（下の説明を参照） |
| `3` | `UNKNOWN`（外部への副作用が起きたか判定不能） | 再実行する前に、最新の読み取り専用観測（`sql observe` / `cloud observe`）を取得する |
| `78` | `CONFIG_AUTH_ERROR`（設定・認証エラー） | ホストやクラウドの認証情報を修復し、診断コマンドを再実行する |

`forge route` は、故障ではない次の 2 つの結果でも終了コード `2` を返します。どちらも `code` はなく、`status` で見分けます。

- **`STOP`：** 人の判断が必要な操作です。実行せずに確認します。
- **`NEEDS_SCOPE`：** 対象の変更が 1 件に決まりません。`alternatives` に候補があれば、選んで指定し直します。

```mermaid
flowchart TD
    stop["コマンドが非ゼロまたは拒否で止まった"]
    read["exitCode / exit_code と code / findings を確認"]
    c1["終了 1 (FAIL): 欠陥や境界違反を修正"]
    c2["終了 2 (BLOCKED): 証跡・権限・ADR・WIP 上限を解消"]
    c3["終了 3 (UNKNOWN): 再適用せず最新の読み取り観測を取得"]
    c78["終了 78 (CONFIG_AUTH_ERROR): 設定や認証を修復"]
    retry["同じ対象で検査または overdrive --resume を再実行"]

    stop --> read
    read --> c1 --> retry
    read --> c2 --> retry
    read --> c3 --> retry
    read --> c78 --> retry
```

このフローチャートは、コマンドが止まったときの切り分け順を示しています。終了コードだけで次の動きが決まるため、特に終了コード `3`（`UNKNOWN`）のときに勢いでコマンドを再実行せず、必ず読み取り観測から入る点が重要です。

### 主な診断コードと復旧コマンド

表中の `ID`・`GATE`・`TIME`・パスは、実際に停止した変更や時刻に置き換えて実行してください。

| 診断コード | 原因（何が起きたか） | 復旧コマンドと対処 |
| --- | --- | --- |
| `HOOK_BYPASS_DETECTED` | `PreToolUse` フックが無効、またはランチャー設定が正本と一致しない | ホスト側のフック無効設定や信頼状態を直し、`forge manifest sync` → `forge doctor --isolation-preflight`。AI ホストから起動したときは、起動元のホストだけを確認する。通常のターミナルから起動したときは、設定ファイルがある全ホストを確認する 端末から直接起動したときは入れてあるすべてのホストを調べる。Codex は、プログラムが `PATH` にないときだけ対象から外す |
| `EXPANDED_OPTION` | `find`・`git`・`rg`・`tree` に渡す変数やワイルドカードが、削除や書き込みのオプションに変わりうる | 値をそのまま書く。`rg` と `tree` は、引用符で囲んで `--` の後ろに置く。`git` は、ファイルなら `--`、リビジョンなら `--end-of-options` の後ろに置く。`find` は、引用符で囲んだフォルダ名の最後に `/` を付ける |
| `CONFIG_PROTECTION` / `HOOK_BYPASS_ATTEMPT` | リンター・フォーマッター・型・テスト設定の直接編集、または `git --no-verify` を検知 | 設定やフックを回避せず、ソースコード側の違反を修正する（設定変更は人間 PR） |
| `BROWSER_UNAVAILABLE` | `forge ui-pbt` 実行時にヘッドレス Chrome / Chromium バイナリが見つからない | Chrome / Chromium を導入するか、`FORGE_CHROME_BIN` に実行パスを指定する |
| `ISOLATION_BOUNDARY_UNAVAILABLE` / `SANDBOX_UNAVAILABLE` | OS 隔離プローブやサンドボックス起動に失敗（Linux のマスク inode 不一致を含む） | Seatbelt または `--bind-fd` / `--ro-bind-fd` 対応 `bwrap`（0.10.0 以降またはバックポート版）＋非特権ユーザー名前空間・seccomp の環境で `forge doctor --isolation-preflight` |
| `UNISOLATED_LIVE_CREDENTIALS` | 環境変数や作業ツリー内に実資格情報・追跡済み `.env` が残っている | クリーンな隔離環境へ切り替えて `forge doctor --isolation-preflight` |
| `MUTATION_CATALOG_REQUIRED` / `UNCALIBRATED_GATE` | `.mutations` がない、ハッシュが古い、またはテストにミュータント校正済みゲートがない | `.mutations` を整備し、`forge gate-calibration` → `forge verify --change ID`。`STALE_MUTANT` に名前が出た行は、コードの移動などで `find` が一致しなくなっている。人がその行を直す |
| `CALIBRATION_FAILED` | `.mutations` の行か、修正前のテストに問題があり、校正が完了しなかった | メッセージに出た行かテストを直してコミットし、`forge gate-calibration` をやり直す。`INVALID_MUTANT` の行がないときも、このコードで止まる |
| `PERSPECTIVE_INCOMPLETE` | 独立レビューに、止めるべき指摘（`BLOCKER`）か、合格していない観点がある | `message` に出た観点と指摘を直して再レビューする。レビューの全文は `changes/CHG-NNN/evidence/eval-spec.json` か `eval-gate.json` の `rejected` にある。`NOTE` の指摘では止まらない |
| `NOT_RECORDED_HERE` | 別の clone で進めた変更で、台帳がこの clone にない（`forge verify` の情報表示。失敗ではない） | 続きは、その変更を始めた clone で行う |
| `AUTONOMY_GRANT_STALE` | 現在の HEAD コミットと許可証を発行したコミットがズレている | この結果で状態は `BLOCKED` になる。`forge unblock ID --reverify` → `forge gate-calibration` → `forge verify --change ID --force` で新しいコミットを検証し直す |
| `NOT_BLOCKED` | `BLOCKED` ではない変更に `forge unblock` を実行した | 新しいコミットがあれば、先に `forge overdrive --resume ID` を実行する（`AUTONOMY_GRANT_STALE` で `BLOCKED` になる）。なければ解除は不要で、`forge verify --change ID --force` へ進む |
| `PREMISE_ATTACK_REQUIRED` | 同じテストゲートで連続 2 回以上失敗した | `forge diagnose "症状" --attack-premise --change ID --gate GATE --premise "前提" --probe "検証コマンド"` を実行する。`GATE` は `changes/ID/evidence/verify.json` の `failed_gate_id`。続きは [同じゲートで 2 回失敗したときの解除手順](../README.md#同じゲートで-2-回失敗したときの解除手順) |
| `VERIFICATION_RESOURCE_EXHAUSTED` | 状態機械検証（`domain model-check`）が状態数・時間の上限に達し、安全側で失敗した | 状態の抽象度を見直すか境界を絞り、`forge domain model-check SPEC --terminal STATE,...` を再実行 |
| `DOMAIN_CODEGEN_DRIFT` | `domain/domain.yaml` と生成済みの純粋 Reducer コードが一致していない | `forge domain codegen` を実行してコードを再生成し、`forge domain codegen --check` で確認 |
| `UNDOCUMENTED_CODE_TRANSITION` | `domain/domain.yaml` に定義されていない状態遷移がコード内に存在する | 定義ファイルへ遷移を追加するかコード側を修正し、`forge domain audit-boundary` を再実行 |
| `SCATTERED_STATE_TRANSITION` | 純粋ドメイン領域の外で `status` 等の状態フィールドを直接書き換えている（SQL 更新や I/O 混入を含む） | 状態変更を純粋 Reducer 経由に集約し、`forge domain audit-boundary` を再実行 |
| `IRREVERSIBLE_DECISION_REQUIRES_HUMAN` / `ADR_BLOCKED_ON_HUMAN` | `--irreversible` 付きで記録された Mini-ADR が人間の判断を待っている（または仮決定での続行が拒否された） | `--provisional` なしで記録したうえで、`forge adr resolve ID --id ADR-NNN --choice CHOICE --by ACTOR` → コード反映後に `forge adr reconcile ID --id ADR-NNN` を実行 |
| `ADR_OVERRIDE_UNRECONCILED` | 人間が仮決定を別の選択肢へ覆した（または `blocked` を解決した）が、コード修正の完了記録（reconcile）が済んでいない | 決定に合わせてコードを修正・検証したあと `forge adr reconcile ID --id ADR-NNN` を実行 |
| `REVIEW_WIP_CAP_REACHED` | 未レビュー PR 数が `execution.maxReviewWip` の上限に達した（`BACKPRESSURE`） | 既存の未レビュー PR をレビュー・マージして枠を空けてから再実行する |
| `REVIEW_MISSING` / `EVALUATOR_IDENTITY_UNVERIFIED` | 署名済みレビューが欠落している、または実行結果と署名が一致しない | 対象を確認して `forge eval --change ID --phase spec --author-model MODEL`（ゲートは `--phase gate`） |
| `EVALUATOR_NOT_INDEPENDENT` | 実装担当 AI と同じベンダー系統のモデルで評価した | 別ベンダー系統の評価者で該当する `forge eval` を再実行 |
| `REVIEW_INPUTS_CHANGED` / `STALE_GATE_EVIDENCE` | レビューの途中または後にコミット・ファイル・依存・`assumptions.yaml` が変わった | 現在のコミットで `forge verify --change ID --force`、必要な `eval`・`prove-findings`・`reconcile --prepare` を取り直す |
| `GATE_EVIDENCE_REQUIRED` / `GATE_EVIDENCE_INVALID` | 次の状態へ進むための品質証跡がない、または不合格・別の実行のもの | エラーの `message` に証跡の名前が 1 つ出る。[証跡の名前と取り直すコマンド](#証跡の名前と取り直すコマンド) で取り直し、`forge overdrive --resume ID`（`forge status` には出ない） |
| `IRREVERSIBLE_BOUNDARY_PAUSE` | 共有ブランチへのマージなど、取り消せない境界に到達した | 対象と承認を確認。マージ後に `forge overdrive --resume ID --merged-sha SHA --target-branch BRANCH` |
| `FENCED_LOCK_LOST` / `WORKFLOW_CHANGED` | リース期限切れ・所有者変更、または別プロセスの更新が先行した | `forge status --json` で最新の確定状態を確認し、必要な操作だけを再実行 |
| `EPOCH_CHAIN_BROKEN` | 公開済みエポックのハッシュ連鎖が壊れている | 更新を止めて履歴とバックアップを照合し、復元後に `forge status --json` |
| `SQL_STATE_UNKNOWN` | 時刻・入力・エンジン・実行制限の不一致、またはロック・部分適用が残っている | `forge sql observe --observation-file FILE --since TIME` で新しい観測を照合 |
| `CLOUD_NOT_APPLIED` | 完了した apply receipt が存在しない | 保護された CI の apply 結果を確認し、`forge cloud observe --unit UNIT --observation-file FILE` |
| `SHIP_NOT_READY` | 作業ツリーが清浄でない、または現行コミットの承認・仕様一致が不足している | 不足を解消して `forge ship --change ID --dry-run` |
| `INVALID_ARGUMENT` | サブコマンド、値、フラグの組み合わせが不正 | `forge --help` と下のコマンド表を確認 |

フェンス競合の実装コードは `FENCED_LOCK_LOST` と `WORKFLOW_CHANGED` です。[終了コード定義](../src/contracts.ts)・[フェンス検査](../src/ledger/epoch-store.ts)

### 証跡の名前と取り直すコマンド

`GATE_EVIDENCE_REQUIRED` などの `message` に出る名前と、その証跡を作るコマンドです。足りないものが複数あっても、1 回に 1 つだけ表示します。

| 名前 | コマンド |
| --- | --- |
| `verify` | `forge gate-calibration` → `forge verify --change ID --force` |
| `eval-spec` | `forge eval --change ID --phase spec --author-model MODEL` |
| `eval-gate` | `forge eval --change ID --phase gate --author-model MODEL` |
| `interrogate` | `forge prove-findings --findings FILE --change ID` |
| `reconcile-prepare` | `forge reconcile --prepare --change ID` |
| `merge-reverify` | `forge verify --change ID --merged-sha SHA` |

## 2. CLI の共通出力形式と全コマンド一覧

グローバルオプション `--json` を付けると、機械処理用の JSON を出力します。例外は、常に `pong` を返す `forge ping` と、ホストごとの形式で返す `forge hook` です。`help` / `--help` / `-h` はヘルプ、`--version` / `-V` はバージョン（`{"version":"6.0.0"}`）を返します。

```sh
forge --version --json
forge doctor --json
forge eval --change CHG-001 --phase spec --print-inputs --json
```

### 名前を変えたコマンド

pstack のスキルと同じ名前で見分けにくかったコマンドを、動作が分かる名前に変えました。古い名前で呼ぶと何も実行せず、終了コード `2` で新しい名前を案内します。

| 古い名前 | 新しい名前 |
| --- | --- |
| `forge arena` | `forge compare` |
| `forge interrogate` | `forge prove-findings` |
| `forge hillclimb` | `forge measure` |
| `forge ketchup` | `forge trail-audit` |
| `forge comment-sicko` | `forge check-comments` |
| `forge statechart` / `forge domain statechart` | `forge domain model-check` |
| エージェント `comment-sicko` | `comment-auditor` |

記録済みの変更を読み続けられるように、保存データの名前（`evidence/interrogate.json`、`source_command` の `interrogate`、判断記録の `arena` など）は変えていません。

### ステージ 1: 初期化・変更登録・自律実行（Overdrive）・出荷

`--check CMD` は複数回指定できます。`--risk-tier` は `tier-0` / `tier-1` / `tier-2` を選びます。

| コマンドと主なフラグ | 用途・前提条件 | 出力と証跡 |
| --- | --- | --- |
| `forge init [DIR]` | 対象リポジトリを初期化し 4 ホスト設定を生成。フックは全 OS で Node ランチャー | `sync`、`status` |
| `forge doctor [--isolation-preflight] [--hygiene]` | Node・manifest、OS 隔離環境、またはポインタ・ADR・スタック設定の衛生を診断 | 環境情報、隔離時は `ok`・`issues`、`--hygiene` 時は `stacks`・`findings` |
| `forge route "<request>" --workflow NAME [--path FILE]... [--json]` | エージェントが選んだ手順を依頼文（16 KiB まで）、変更パス（256 件まで）、台帳と照合する。書き込みやコマンド実行は行わない | `requested_workflow`、`workflow`、`change_kind`、`skills`、`principles`、`stacks`、`reasons`、`alternatives`、`question`、`next_command` |
| `forge plan show --change ID --json` | 最新の版を読み取る | 検証計画と改訂番号 |
| `forge plan revise --change ID --file FILE --json` | 改訂案を登録する | 改訂番号とダイジェスト |
| `forge plan FEATURE` | 初回機能を登録（`--goal TEXT` でも指定可） | 機能変更宣言と初期台帳 |
| `forge change [GOAL] --kind KIND` | `feature` / `bugfix` / `spec-amendment` / `refactor` / `deprecation` を登録 | 変更宣言、影響範囲、開始状態、`principles` |
| `forge hotfix start INCIDENT` | 緊急対応を起票（`--severity SEV1\|SEV2`、`--commander NAME`） | `tier-2` 緊急経路と事後検証の記録 |
| `forge overdrive <goal> --check CMD... [--max-review-wip N]` | 完了条件と再開指定で自律ループを進行（詳細は下表） | `state`、`code`、`changeId`、`principles`、`run` |
| `forge unblock ID --reverify` | ID は必須（`--change ID` でも指定可）。`BLOCKED` の変更を再開できる状態へ戻し、新しい HEAD に許可証を出す | 新しい許可証と再開状態 |
| `forge worktree create [ID]` / `clean [ID]` | 分離 worktree の作成と片付け（未統合・未清掃なら削除拒否） | `path`、`operation` |
| `forge impact [--change ID] [--check] [--rebase]` | 基点からの変更範囲・テスト漏れ・上流競合を検査 | `touched_paths`、`affected_layers`、`restack` |
| `forge drift [--change ID] [--layer LAYER]` | `all` / `spec` / `domain` / `sql` / `cloud` のズレを検査 | `CLEAN` / `DRIFT` / `NOT_RUN` と個別 `checks` |
| `forge reconcile [ID] [--prepare]` | 仕様照合、統合準備証跡、hotfix の事後処理 | `--prepare` で `reconcile-prepare.json` |
| `forge retro [--feature NAME] [--change ID]` | 2 回以上繰り返された失敗パターンを抽出 | `candidates` 一覧 |
| `forge ship [--change ID] [--mode rebuild] [--dry-run]` | 清浄なブランチと現行コミットの承認を確認して PR を作成 | dry-run は対象ブランチ、本実行は PR URL |

`forge route` は依頼文から手順を推測しません。`--workflow` に `bugfix`、`feature`、`refactor`、`deprecation`、`hotfix`、`perf`、`docs`、`land`、`resume`、`recover`、`readonly`、`stop`、`none` のいずれかを指定します。省略または不明な名前は `INVALID_INPUT` です。

- `requested_workflow` は指定値、`workflow` は判定結果です。`readonly`、`stop`、`none` は常に指定を維持し、スキルを返しません。
- 同じゲートで連続して 2 回以上失敗した変更があれば、前提を検証する `recover` を優先します。`resume` と `recover` は依頼文の `CHG-NNN` で対象を絞れます。対象が 1 件に定まらないときは `NEEDS_SCOPE`（終了コード 2）と候補 ID を返します。
- 共有ブランチへのマージ、本番デプロイ、本番 DB への書き込み、本番ストレージの削除、クラウドへの適用を検出すると `STOP`（終了コード 2）を返します。補助的な判定で、すべての言い回しは検出できません。操作前にエージェントが依頼内容を確認してください。
- `next_command` の二重引用符内の大文字は実行前に置き換えます。`perf` は `refactor`、`docs` は `spec-amendment` として起票します。`docs` に文書以外のパスを渡すと、そのパスに合う検証スキルも返します。

#### 原則

`AGENTS.md` と `.github/copilot-instructions.md` には、11 の原則を 1 行ずつ載せます。`forge route`、`forge change`、`forge plan FEATURE`、`forge hotfix start`、`forge overdrive`、`forge unblock` は、次の作業に必要な原則の全文を `principles`（`name` と `text`）で返します。エージェントは別のファイルを開かずに読めます。

| 変更の状態 | 返す原則 |
| --- | --- |
| 作業中 | 作業の型（`bugfix`、`feature` など）に合うもの |
| 同じゲートで 2 回以上続けて失敗 | 復旧（`recover`）用 |
| `READY_TO_SHIP` | PR を出す作業（`land`）用 |
| `DELIVERED`・`RECONCILED` | なし（空の配列） |

`forge diagnose --attack-premise` は、状態にかかわらず復旧用の原則を返します。

`forge overdrive`、`forge unblock`、`forge reconcile`、`forge diagnose --attack-premise` が途中で止まったときも、次の 2 つの形で原則が届きます。

- **`BLOCKED` などの状態を返して止まった場合：** `--json` の有無にかかわらず、標準出力の JSON に含まれます。
- **証跡不足や隔離診断の失敗などのエラーで止まった場合：** `--json` を付けると標準出力の JSON に含まれ、付けなければ標準エラー出力のメッセージに続きます。指定した変更の台帳を読めないときは、エラーだけを返します。

レビュー待ちの上限（`REVIEW_WIP_CAP_REACHED`）で新しい変更を受け付けなかったときと、`--max-review-wip 0` のように引数の値が誤っているときは、作業が始まらないので返しません。

`forge route` の `readonly`・`stop`・`none` と、対象の変更が決まらない `NEEDS_SCOPE` では空の配列です。

文面と作業の型の対応は `src/pure/principles.ts` で管理します。変更したら `forge manifest sync` を実行します。forge が保証するのは、原則を渡すことまでです。守られたかどうかは、テスト、変異、独立レビューで確かめます。

`plan`・`change`・`hotfix start` は共通で `--goal TEXT`、`--kind KIND`、`--risk-tier TIER`、`--change ID`、`--check CMD`、`--severity LEVEL`、`--commander NAME`、`--diagnosis-ref REF`、`--defect-layer LAYER` を受け取ります（初回コミットが必要）。

| `forge overdrive` の主要オプション | 説明 |
| --- | --- |
| `<goal>` または `--goal TEXT` | 達成したい目標（時間経過だけでは完了扱いにならない） |
| `--change ID` / `--change-id ID` / `--resume ID` | 対象の変更 ID を指定。再開時は記録済みの目標を再利用 |
| `--check CMD`、`--metric-target TEXT` | 完了条件として実行するテストコマンド（複数可）と数値目標 |
| `--max-review-wip N` | 未レビュー PR の上限数を上書き指定（上限到達時は `REVIEW_WIP_CAP_REACHED`） |
| `--kind KIND`、`--risk-tier TIER`、`--playbook NAME` | 変更種別、リスク段階、使用するプレイブック |
| `--change-request FILE` | 変更宣言 YAML ファイルを直接読み込む |
| `--merged-sha SHA`、`--target-branch BRANCH` | マージ済みコミットとマージ先ブランチを指定して `DELIVERED` へ確定 |
| `--irreversible` / `--crosses-irreversible-door` | 不可逆な境界に到達したことを通知して一時停止 |

### ステージ 2: 検証・ミュータント校正・独立レビュー

| コマンドと主なフラグ | 用途・挙動 | 確認できる証跡 |
| --- | --- | --- |
| `forge spec-baseline [--check]` | 仕様のスナップショットを作成、`--check` で差分比較 | `.forge/evidence/spec-baseline.json` |
| `forge gate-calibration` | `.mutations` のミュータントを実行しテストゲートの検出力を証明 | `killed`、`total_valid_mutants`、`gates`、`trials` |
| `forge verify [--scope SCOPE] [--change ID] [--force] [--merged-sha SHA]` | `all`（既定）で完了条件を実行。`app` はコメント、`ddd` / `sql` / `cloud` は各契約。`--force` はキャッシュ再利用を抑止 | 個別 `checks`、校正状態、検証 receipt |
| `forge eval --change ID --phase PHASE` | `spec` / `gate` / `visual` の独立レビューを検証・実行。`--print-inputs` は入力ハッシュ表示のみ | `eval-<phase>.json`（対象・実装担当 AI・評価者・独立性） |
| `forge check-comments [FILE ...] [--diff]` | 言い訳コメントや未承認の警告抑制を字句解析で検出。`--diff` は追加行のみ | `findings`（ファイル・行・理由）と免除署名検証 |
| `forge fuzz [--target all\|NAME\|FILE] [--runs N] [--seed N] [--corpus DIR] [--save-corpus] [--replay-only]` | 組み込み 6 ターゲットまたは対象プロジェクトのファズを実行。回帰コーパスを優先再生 | `crashes`（縮小済み最小入力・署名・再現シード）と `.forge/fuzz-corpus/` |
| `forge oracle run FILE [--runs N] [--max-steps N] [--seed N]` | 独立参照モデルと実装へランダム履歴を実行し、不一致・Laws 違反を最小履歴へ縮小 | `witness`（最小履歴・分岐ステップ・モデル/実装出力差） |
| `forge oracle readme [FILE]` | Markdown 内の `forge-spec` コードブロックを抽出・実行しドキュメント腐敗を検出 | ブロックごとの合否・ファイル・行番号 |
| `forge oracle gaps FILE --mutations FILE [--runs N] [--max-steps N] [--seed N]` | 隔離コピーへミュータントを注入してオラクルの検出力（gap）を証明 | `killed`、`survived`、`sensitivity`、`gaps` |
| `forge ui-pbt [--url URL \| --dashboard] [--runs N] [--max-steps N] [--seed N] [--driver auto\|cdp\|playwright-cli] [--emit-playwright FILE]` | Accessibility Tree から操作要素を自律発見し、汎用 7 不変条件＋カスタムプロパティ違反を縮小・Playwright 再現コード化 | `discoveredControls`、`witness`（最小操作列・`playwrightCode`） |

`forge eval` の実行時は `--author-model MODEL` を指定します。既定では `changes/ID/reviews/<role>.json` の署名済みレビューを読みます。`--allow-model-cli` を付けると組み込み Codex 評価器を使用し、追加の `--review-file FILE` を繰り返し指定できます。[評価処理](../src/cli.ts)・[組み込み評価器](../src/ledger/codex-review.ts)

<a id="experiments"></a>

### ステージ 3: 実験・再現検証・原因診断

| コマンドと主なフラグ | 入力と使いどころ | 出力 |
| --- | --- | --- |
| `forge compare QUESTION --candidates FILE [--change ID]` | 2 件以上の候補を別々の作業コピーで検証・比較 | `winner`、`candidates`、`decision_trail_path` |
| `forge prove-findings --findings FILE [--change ID]` | 疑わしい欠陥の配列をテストで実行再現。未再現の意見は自動除外 | `findings[].run_proof`、`dropped_unproven_count` |
| `forge diagnose SYMPTOM` | 症状を診断 | `diagnostic-result` 形式の JSON |
| `forge diagnose SYMPTOM --attack-premise --change ID --gate GATE --premise TEXT --probe CMD` | 連続失敗しているゲートの前提を検証コマンドで直接テスト | `premise_checks` の実行結果と台帳記録 |
| `forge measure --metric CMD [--min-runs N]` | 標準出力に数値を 1 つ返す計測コマンドを反復実行（既定 5 回） | `samples`、`median`、`min`、`max`、`range` |
| `forge ablate --target FILE [--check CMD]` | 対象 Markdown を full / domain-only / minimal の 3 条件で比較 | `.forge/evidence/ablation/` 以下の証跡 |

`compare` の入力ファイル（`candidates.json`）の例です。合格候補の中から測定値、差分サイズ、ID の順で勝者を選びます。

```json
[
  {"id":"keep","checkCmd":"node --test test/order.test.ts"},
  {"id":"quantity","setupCmd":"node experiments/repair.mjs","checkCmd":"node --test test/order.test.ts"}
]
```

`prove-findings` の入力ファイル（`findings.json`）の例です。修正前に欠陥が再現すると終了コード `1`、修正後に再現できなければ未再現として除外されます。[パイロット入力例](../examples/pilot-trial/run-pilot.ts)

```json
[
  {"code":"ORDER_TOTAL_MISMATCH","repro_command":"node --test test/order.test.ts","expect_pattern":"395\\s*!==\\s*745","breaks_intent":"複数個の注文で合計が小さくなる"}
]
```

### ステージ 4: ドメインパック（DDD / SQL / Cloud）

| コマンドと正確なフラグ | 用途・入力 | 結果・証跡 |
| --- | --- | --- |
| `forge domain validate` | `domain/domain.yaml` の参照整合性と境界コンテキストを検証 | グラフ診断結果 |
| `forge domain review` | 同じグラフハッシュに対する戦略・戦術 2 役の署名済みレビューを照合 | レビュー有効性と対象ハッシュ |
| `forge domain lock [--overdrive \| --governed] [--approver NAME] [--approval-ref REF]` | 既定は `overdrive`。`governed` は人間の承認記録を照合してモデルを固定 | `meta.lock_proof` の記録 |
| `forge domain model-check SPEC [--mutations FILE] [--view FILE] [--name NAME] [--theorem NAME] [--terminal STATE,...] [--state-var VAR]` | TLA+ / Lean 4 の状態機械検証と `AG EF Terminal`（途中離脱からの終了到達性）検査。`--state-var` は終了判定に使う TLA+ 変数を指定。上限超過時は `VERIFICATION_RESOURCE_EXHAUSTED` | 到達性・ミュータント感度・Mermaid 出力 |
| `forge domain codegen [--out DIR] [--check] [--allow-draft]` | `domain/domain.yaml` から判別共用体と純粋 Reducer を生成し、出力先と生成ファイル一覧を `.forge/domain-codegen.json` に記録。`--check` でコードのズレ（`DOMAIN_CODEGEN_DRIFT`）を検査。`--allow-draft` は未ロック定義でも実行を許可 | 生成ファイル一覧またはドリフト診断 |
| `forge domain audit-boundary [--domain-dir DIR] [--app-dir DIR] [--state-field NAME]` | TypeScript AST を走査し、純粋ドメインへの I/O 混入、散在した状態更新（`SCATTERED_STATE_TRANSITION`）、未定義遷移（`UNDOCUMENTED_CODE_TRANSITION`）を検出 | AST 境界監査の `findings` |
| `forge sql validate` | SQL 契約とマイグレーションの expand/contract 静的検査 | 互換性・権限・制限の診断 |
| `forge sql verify [--verifier CMD]` | 隔離 DB でマイグレーションとミュータントを実行 | 検証試行と入力ハッシュ |
| `forge sql observe [--observer-cmd CMD] [--observation-file FILE] [--db DB] [--since TIME]` | 稼働中 DB の読み取り観測を時刻下限（`--since`）付きで契約と照合。判定不能なら終了コード `3` | `db_state` と診断結果 |
| `forge sql handoff` | 運用担当向けの本番適用手順と停止条件を生成 | 実行制限・停止条件・復旧手順 |
| `forge cloud plan` / `forge cloud validate` | `--unit UNIT`、`--write-workflow`（4 ジョブ CI ワークフロー生成） | ローカル計画と検証結果 |
| `forge cloud preview` / `forge cloud apply` | 保護された CI 入力と成果物ハッシュを照合して計画・適用 | preview / apply receipt |
| `forge cloud observe` / `forge cloud verify` | `--observer-cmd CMD` / `--observation-file FILE` で実リソースと完了時刻を照合 | 実リソースのドリフト診断と `VERIFIED` |

生成するワークフローの GitHub Actions は [`src/packs/action-pins.json`](../src/packs/action-pins.json) のコミット SHA に固定します。版を上げるときは `version` と `sha` を更新し、直前の `sha` を `accepted` に追加します。追加しないと、公開済みの受け渡しワークフローを `CLOUD_INPUT_INVALID` で拒否します。

SQL コマンド共通オプションは `--contract FILE`（既定 `db/sql-contract.yaml`）、`--migrations PATH`、`--baseline-ref REF` です。Cloud の preview / apply / observe / verify 共通オプションは `--unit UNIT`、`--ci-run-id ID`、`--stage preview|apply`、`--repository OWNER/REPO`、`--approval-ref REF`、`--approved-by NAME` です。[SQL 実装](../src/packs/sql.ts)・[Cloud 実装](../src/packs/cloud.ts)

### ステージ 5: Mini-ADR・PR ガイド・監査・ダッシュボード・運用

| コマンドと正確なフラグ | 用途・オプション | 確認先・出力 |
| --- | --- | --- |
| `forge adr record CHG-NNN --question TEXT --option ID:LABEL:SUMMARY ... [--provisional ID] [--context TEXT] [--blast-radius PATH,...] [--irreversible]` | 仕様の曖昧さに対する選択肢を記録。`--provisional` で仮決定して自律継続、`--irreversible` で人間判断待ち停止 | `changes/CHG-NNN/assumptions.yaml` |
| `forge adr resolve CHG-NNN --id ADR-NNN --choice ID --by ACTOR` | 人間が仮決定を承認または別案へ決定 | `assumptions.yaml` の解決記録 |
| `forge adr reconcile CHG-NNN --id ADR-NNN` | 人間が仮決定を覆したあと、コード修正と再検証が完了したことを確定 | `ADR_OVERRIDE_UNRECONCILED` の解除 |
| `forge adr list [CHG-NNN]` | 指定変更（または全変更）の Mini-ADR 一覧と解決状況を表示 | ADR の一覧・未解決件数 |
| `forge brief CHG-NNN [--out FILE]` | 変更の目的、状態遷移差分、検証結果、Mini-ADR 一覧を 1 ページの人間向け PR ガイドに出力 | `changes/CHG-NNN/brief.md`（または `--out` 指定先） |
| `forge trail-audit ID [--reviewer-model MODEL] [--transcript FILE]` | 判断台帳の各行を実装ログ・証跡・独立監査と突き合わせて検証。ID は必須（`--change ID` でも指定可） | `audit_status`、`verified_rows`、`audited_run_ids` |
| `forge status` / `forge dashboard` | 読み取り専用スナップショットを取得 | `revision`、`freshness`、`data`、`error` |
| `forge dashboard --export FILE` | 静的 HTML レポートを出力 | `path`、`revision` |
| `forge dashboard --serve [--port N]` | `127.0.0.1` でダッシュボードを配信（`--export` と排他） | `url`、`bootstrapUrl`、`port` |
| `forge wfi ACTION [WFI-NNN] [--payload FILE]` | `create` / `audit` / `revise` / `approve` / `apply` / `verify` / `reject` / `show` | `docs/workflow-improvements/WFI-NNN.yaml` |
| `forge verify-skill init APP [--project]` | 対象アプリ向けの検証スキルを初期化 | 生成されたスキルファイル |
| `forge manifest sync [--check] [--force]` | 4 ホスト設定を正本から再生成。`--check` で手動改変を検知 | 同期結果と対象ファイル一覧 |
| `forge plugin install [--only HOST,...] [--dry-run] [--stage-only]` | `claude` / `codex` / `copilot` / `agy` へプラグイン登録 | ステージ結果または登録結果 |
| `forge hook pre\|post\|stop --host HOST` | ホストの `PreToolUse`（検出事項の警告と記録）・`PostToolUse`（Plankton 自動整形/リント/AI アンチパターン）・`Stop`（完了ゲート）を判定 | ホスト固有の stdout / stderr、`additionalContext`、終了コード |
| `forge build-fast` | 任意の高速化。POSIX 向け C11 クライアントをビルドし、続く `forge manifest sync` で登録（既定は全 OS で Node。Mac 実測: デーモンなし 48 ms / Node 82 ms、あり 2.2 ms / Node 82 ms） | `.forge/bin/forge-fast` |
| `forge daemon start` / `status` / `stop` | 常駐カーネルデーモンの起動・状態確認・停止 | `socketPath`、稼働状態 |
| `forge batch [DIR]` | 標準入力の JSON 配列（1〜256 件）をまとめて実行 | 各操作の `exitCode`・`stdout`・`stderr` 配列 |
| `forge ping` / `forge --warmup` | 疎通確認または主要モジュールの事前ロード | `pong`（`--json` でも同じ）または Node バージョン |

ダッシュボードの 7 ビューは `board`、`backlog`、`timeline`、`features`、`quality`、`observations`、`spec-decisions` です。[デーモン実装](../src/daemon/kernel-daemon.ts)・[ダッシュボード描画](../src/dashboard/render.ts)

変更の進み具合は、`change.yaml` の `status` ではなくダッシュボードの `state` で確認します。`status` は宣言した時点の値で、`Open` のまま残ります（書き換わるのは hotfix だけです）。台帳は Git に入らないため、clone した環境では `state` を次のように決めます。

- `MERGED`: 変更の宣言が、リモートの既定ブランチにあるものと同じ。検証結果までは示しません。
- `UNKNOWN`: まだ既定ブランチにない、宣言の内容が違う、または精算の終わっていない hotfix。

### PreToolUse フックの実行条件

4 ホストとも PreToolUse は終了コード 0 で処理を続けます。Claude Code・Codex・Copilot の標準出力は空です。Antigravity だけは `{"decision":"allow"}` を返します。ホストの権限確認、OS の隔離、Overdrive の承認条件、完了検査、GitHub の差分検査はそれぞれ独立しています。

検出事項は標準エラーの `forge warning: CODE` で確認できます。解析できない入力は `HOOK_UNINSPECTED`、時間切れは `hook_timeout` です。ユーザーのホームに書き込める場合は `.forge/hook-warnings.jsonl` に UTC 時刻、ホスト名、警告コードを記録します。入力やコマンド本文は保存しません。ランチャー自体の破損や起動不能など、記録処理を実行できないときは標準エラーだけに警告を出します。

旧版の登録には拒否する処理が残っています。ユーザー単位のプラグインは更新後に一度登録し直し、ホストを再起動します。プロジェクト固有の旧ランチャーがある場合のみ、その登録を `forge manifest sync` で更新してください。

Node.js の `--permission` を使う場合は、判定用の子プロセスを起動するために `--allow-child-process` も指定してください。指定しないと、`hook_fallback_error` の警告が出て、入力を検査できません。`--allow-worker` も指定すると、フックが強制終了されたときに、処理が止まったままの判定用プロセスも制限時間の経過後に終了します。

判定のタイムアウトには、ホストへの最終応答の書き込みは含まれません。ホストが標準出力を読み取らずパイプが満杯になると、書き込みが止まることがあります。

## 3. 同梱の 14 スキルと 10 の分離エージェント役割

### 14 の同梱スキル

スキルは AI ホストへ作業手順を渡すガイドです。スキル自体に特別な OS 権限は付かず、実際の操作権限は呼び出すコマンドと役割に従います。

用途別の頼み方と進み方は[スキルの使い方](skills.md)にあります。
最初に使うのは `forge-mode` です。依頼を読んで作業の型を選び、`forge route` が返したスキルだけを開きます。
各スキルの詳しい資料は `references/` にあり、`forge manifest sync` がスキル本体と一緒に各ホストへ配ります。

| スキルと正本 | 使う場面 | 確認する証跡 |
| --- | --- | --- |
| [forge-mode](../skills/forge-mode/SKILL.md) | すべての依頼の入口。作業の型と使うスキルを選ぶ | `forge route` の JSON |
| [forge-workflow](../skills/forge-workflow/SKILL.md) | 目標登録、Overdrive、実験、Mini-ADR、PR ガイド、出荷、翌朝の監査 | 変更台帳、検証 receipt、判断行 |
| [forge-gate](../skills/forge-gate/SKILL.md) | 求める動作を失敗するチェックに変え、欠陥を植えて検出力を確かめる | 修正前の失敗、`.mutations` の検出結果 |
| [forge-land](../skills/forge-land/SKILL.md) | PR を開く、CI やレビュー指摘を直す。マージの前で止まる | `forge ship --dry-run`、PR の状態 |
| [forge-verify-typescript](../skills/forge-verify-typescript/SKILL.md) | TypeScript / JavaScript の変更を検証する | 実行件数、検出した欠陥、未検証の範囲 |
| [forge-verify-web](../skills/forge-verify-web/SKILL.md) | 画面の動作、アクセシビリティ、見た目、競合を検証する | 状態ごとの結果、画像、手動確認の記録 |
| [forge-verify-python](../skills/forge-verify-python/SKILL.md) | 型、テスト、プロパティ、並行処理を検証する | 収集件数、スキップの理由、乱数の種 |
| [forge-verify-go](../skills/forge-verify-go/SKILL.md) | 競合検出、ファジング、ビルドタグを含めて検証する | キャッシュなしの結果、`execs`、タグの一覧 |
| [forge-verify-rust](../skills/forge-verify-rust/SKILL.md) | feature、doctest、`unsafe`、並行処理を検証する | 実行件数、Miri や loom の上限 |
| [forge-verify-scripts](../skills/forge-verify-scripts/SKILL.md) | シェル、PowerShell、GitHub Actions を検証する | 対象シェルごとの結果、未実行の対象 |
| [forge-domain](../skills/forge-domain/SKILL.md) | 業務モデル定義、状態機械検証、純粋 Reducer 生成、AST 境界監査 | `domain/domain.yaml` の `lock_proof` と AST 診断 |
| [forge-sql](../skills/forge-sql/SKILL.md) | マイグレーション互換性チェック、隔離 DB 検証、稼働 DB 観測 | SQL 契約、検証試行、観測結果 |
| [forge-cloud-azure](../skills/forge-cloud-azure/SKILL.md) | Azure / Bicep の計画、署名チェーン、適用、実リソース照合 | intent、preview、apply、observation receipt |
| [forge-cloud-aws](../skills/forge-cloud-aws/SKILL.md) | AWS / CDK の ChangeSet 限定適用、実リソース照合 | 合成テンプレート、計画と実リソースの照合 |

### 10 の分離エージェント役割

`read-only` はファイルを読むだけでコマンドを実行しません。`read-and-verify` は隔離された worktree の中だけで検証コマンドを実行し、実行前後で作業ツリーのハッシュが変わっていないことを保証します。

| 役割の正本 | 書き込み・実行権限 | 担当する仕事とモデル系統の方針 |
| --- | --- | --- |
| [spec-reviewer-a](../agents/spec-reviewer-a.agent.yaml) | `read-only` | 仕様の観点 P1–P6 を審査（`tier-2` は P1/P3/P6）。実装担当と別ベンダーを優先 |
| [spec-reviewer-b](../agents/spec-reviewer-b.agent.yaml) | `read-only` | `tier-2` の仕様観点 P2/P4/P5 を審査。A・実装担当と別系統を指定 |
| [gate-evaluator-a](../agents/gate-evaluator-a.agent.yaml) | `read-and-verify` | 実装の観点 G1–G5 を検証・審査（`tier-2` は G1/G3/G5）。実装担当と別ベンダーを優先 |
| [gate-evaluator-b](../agents/gate-evaluator-b.agent.yaml) | `read-and-verify` | `tier-2` の実装観点 G2/G4 を審査。A・実装担当と別系統を指定 |
| [domain-reviewer-a](../agents/domain-reviewer-a.agent.yaml) | `read-only` | コンテキスト分割と用語の戦略レビュー。ドメイン定義の作成者と別ベンダーを優先 |
| [domain-reviewer-b](../agents/domain-reviewer-b.agent.yaml) | `read-only` | 集約・不変条件・トランザクションの戦術レビュー。A と別系統を指定 |
| [adversary-breaker](../agents/adversary-breaker.agent.yaml) | `read-and-verify` | 疑わしい欠陥をテストで実行再現する（意見だけは不採用）。実装担当と別系統 |
| [comment-auditor](../agents/comment-auditor.agent.yaml) | `read-only` | 言い訳コメントや未承認の警告抑制を検出し、再現担当へ渡す（系統制約なし） |
| [wfi-auditor-a](../agents/wfi-auditor-a.agent.yaml) | `read-only` | ワークフロー改善提案（WFI）の根拠・原因・対策を監査。提案者と別系統を優先 |
| [wfi-auditor-b](../agents/wfi-auditor-b.agent.yaml) | `read-only` | WFI のリスク・検証・復旧と決定台帳を監査。実装担当と別系統を指定 |

モデル系統は `anthropic`、`google`、`openai` の 3 つで識別します。単一ベンダーへのフォールバックは `DEGRADED_SINGLE_VENDOR` として記録され、独立レビューが必須の出荷条件は満たしません。[独立性判定の実装](../src/ledger/quality-evidence.ts)

| ホスト | `manifest sync` によるエージェント出力先 | スキル出力先 |
| --- | --- | --- |
| Claude Code | `.claude/agents/<role>.md` | `.claude/skills/<name>/SKILL.md` |
| OpenAI Codex | `.codex/agents/<role>.toml` | `.agents/skills/<name>/SKILL.md` |
| GitHub Copilot | `.github/agents/<role>.agent.md` | `.agents/skills/<name>/SKILL.md` |
| Google Antigravity | `.agents/agents/<role>.md` | `.agents/skills/<name>/SKILL.md` |

## 4. 12 個の JSON Schema（`schemas/*.schema.json`）

全 12 スキーマともトップレベルは `additionalProperties: false` です。JSON の形がスキーマを通過したあと、CLI がハッシュ・署名・時刻・実リソースの存在を検証します。

| スキーマと用途 | 主なフィールド | 重要な制約・ポイント |
| --- | --- | --- |
| [forge-manifest](../schemas/forge-manifest.schema.json) · 配布正本 | `version`、`runtime`、`execution`、`packs`、`hosts`、`skills`、`agents`、`hooks` | `schema=forge-manifest/v1`。`execution.maxReviewWip` で未レビュー PR 上限を設定 |
| [change-request](../schemas/change-request.schema.json) · 変更宣言 | `change_id`、`change_kind`、`execution_mode`、`risk_tier`、`living_spec_refs`、`blast_radius`、`compatibility`、`rollback_plan` | 6 種の変更種別、3 段階のリスク。hotfix は `SEV1` / `SEV2` |
| [workflow-ledger](../schemas/workflow-ledger.schema.json) · 状態投影 | `run_id`、`change_id`、`state`、`git_base_sha`、`events`、`fencing_token`、`autonomy_grant` | `governed` / `overdrive` の履歴・再試行上限・トークンを保持 |
| [mini-adr](../schemas/mini-adr.schema.json) · 仮決定台帳（Mini-ADR） | `schema`、`change_id`、`items[]`（`adr_id`、`question`、`options`、`provisional_choice`、`crosses_irreversible_door`、`blast_radius`、`status`、`human_choice`） | `schema=forge-mini-adr/v1`。`changes/CHG-NNN/assumptions.yaml` の正本スキーマ |
| [diagnostic-result](../schemas/diagnostic-result.schema.json) · 診断結果 | `source_command`、`status`、`exit_code`、`timestamp`、`git_sha`、`findings` | 5 種類の終了コード。`secrets_scrubbed` は `true` 固定 |
| [domain-graph](../schemas/domain-graph.schema.json) · 業務モデル | `meta`、`contexts`、`concepts`、`state_machines`（`terminal_states` を含む）、`relations` | `schema=domain-graph/v1`。`terminal_states` は `AG EF Terminal` 検証の終了状態集合 |
| [sql-contract](../schemas/sql-contract.schema.json) · DB 契約 | `engine`、`target_product`、`migration_owner`、`compatibility`、`execution_limits`、`recovery`、`performance`、`sandbox` | タイムアウト・ロック方式・同時実行ガードを契約として固定 |
| [cloud-intent](../schemas/cloud-intent.schema.json) · IaC 意図 | `provider`、`unit_id`、`environment`、`iac_owner`、`stack_path` | `azure` / `aws`、`dev` / `staging` / `prod`、`bicep` / `cdk` |
| [cloud-receipt](../schemas/cloud-receipt.schema.json) · CI と観測証跡 | `receipt_kind`、`source_revision`、`input_artifacts`、`dependency_lock_sha256`、`cloud_state`、`issued_at`、`provider_resource_ids` | `plan` / `preview` / `apply` / `observation`。`secrets_scrubbed` は `true` 固定 |
| [improvement-proposal](../schemas/improvement-proposal.schema.json) · WFI | `wfi_id`、`category`、`promotion_tier`、`status`、`audit_status`、`audit_attempt`、`recurrence_evidence`、`proposal`、`rollback_plan` | 改善の進捗と 2 段階監査の進捗を分離して管理 |
| [status-dashboard](../schemas/status-dashboard.schema.json) · 7 ビュー表示 | `read_only_authority`、`design_system`、`presentation`、`revision`、`freshness`、`error`、`data` | `read_only_authority` は `true` 固定。取得エラーと表示データを分離 |
| [forge-config](../schemas/forge-config.schema.json) · プロジェクト設定 | `stacks`、`protectedConfigs`、`adrRulesDir`、`plankton`、`hygiene` | `schema=forge-config/v1`。対象プロジェクトの `forge.config.json` に置く。ファイルがなければスタックを自動で検出 |

## 5. テスト・プロパティテスト・ミュータント校正・形式検証の実行方法

### 回帰テストと縮小付きプロパティテスト（PBT）

`npm test` は認可、単体・敵対的入力・契約、縮小付きプロパティ、形式検証のテストを順に実行し、最後にミュータントを検査します。件数は [README の検証結果](../README.md#実測ベンチマークと検証実績) にあります。

```sh
npm test
node --test 'tests/properties/*.property.test.ts'
node tests/properties/replay.ts --seed 123 --runs 200 tests/properties/hook-guard.property.test.ts
```

縮小付きプロパティテストは 12 スイート・68 プロパティで構成されています。失敗時は、表示された `FORGE_PBT_SEED` の値を `replay.ts` の `--seed` に渡すと、同じ反例を再現できます。[縮小 PBT 実装](../tests/properties/shrinking-pbt.ts)・[フック PBT 例](../tests/properties/hook-guard.property.test.ts)

### ミュータントによるテストゲート校正

テストが「常に pass するだけの空テスト」でないことを証明するため、わざと仕込んだバグ（ミュータント）をすべて検知できるか検証します。

1. 対象プロジェクトの `.mutations` に 1 行 1 JSON でミュータントを定義します（`id`、`gate_id`、`path`、`find`、`replace`、`test`、`title`、`expected`、必要に応じ `check_command` と `failure_marker`）。
2. 意味のある変更で意図したテストが失敗するケースを有効ミュータント、無効な変異は `INVALID_MUTANT` 対照群として登録します。
3. `forge gate-calibration` を実行し、`killed == total_valid_mutants`（生き残り `SURVIVED` が 0 件）であることを確認します（対象プロジェクトは有効変異 1 件以上、ハーネス本体は 10 件以上が必要）。
4. `forge verify --change ID --force` で校正結果がテストゲートに受理されることを確認します。依存パッケージやネイティブバイナリを更新したら再校正してください。[ミュータントカタログ](../.mutations)・[校正実装](../src/ledger/gate-calibration.ts)

### プルリクエストの差分検査（Anti-tamper）

`Anti-tamper` ワークフローは、`main` 向けのプルリクエストをマージした結果と現在の `main` を比べ、検証を弱める変更を拒否します。検査の規則は `main` にあるものを使い、プルリクエストの内容は Git のデータとして読むだけで実行しません。

| コード | 拒否する変更 |
|---|---|
| `TEST_DELETION_UNAPPROVED` | テストの削除・移動、テスト定義の減少、`skip`・`only`・`todo` による常時の無効化、ファイル内のアサーション呼び出しの全削除 |
| `TEST_COMMAND_REDUCED` | `npm test` の既存コマンドの削除・並べ替え・打ち切り、`.npmrc` への設定追加（`save-exact`・`engine-strict`・`fund`・`audit` を除く） |
| `PLANTED_FAULT_REMOVED` | `.mutations` にある既存ミュータントの削除・変更（Windows での扱いを変える `win32` の追加を含み、テスト名を示す `title` だけの変更を除く） |
| `CONTROL_PLANE_TAMPERING` | フック登録の削除・緩和、`.claude/settings.local.json` と `.codex/config.toml` の追加・変更、大文字・小文字だけが違う名前による保護対象の差し替え、記録済み台帳の書き換え、検査に必要なファイルの削除 |

意図して変更するときは、先に別のプルリクエストで `.forge/approved-test-retirements.json` に承認を登録し、`main` へマージします。承認には、対象の `path`、変更前の内容を示す `git_blob_sha`、`reason`、`replacement_ref`、`approved_by`、`negative_parity_verified: true`、期限の `expires_at` が必要です。

```sh
git rev-parse main:tests/unit/example.test.ts
git rev-parse main HEAD
node .github/workflows/scripts/check-diff.mjs MAIN_SHA HEAD_SHA
```

1 行目は `git_blob_sha` を調べるコマンドです。2 行目と 3 行目は、同じ検査を手元で実行するコマンドです。2 行目が表示する 2 つの SHA を、順に `MAIN_SHA` と `HEAD_SHA` の位置に入れます。新しいファイルと、`.claude/settings.local.json`・`.codex/config.toml`・`.npmrc`、保護対象と大文字・小文字だけが違う名前のファイルには、変更後の内容の値を使います。1 行目の `main` を変更後のブランチ名に置き換えて調べます。削除するときは、どのファイルでも変更前の内容の値を使います。

`main` と競合するプルリクエストは、マージ結果を読めないため失敗します。ブランチを更新してください。

この検査は件数と構造を比べます。アサーションとして数えるのは、名前が `assert` か `expect` で始まる呼び出しだけです。アサーションの内容が弱くなったかどうかや、`skip` の条件が実際には常に成り立つかどうかは判定できません。変数や別に宣言した関数を経由してテストを無効にする書き方も検出しません。ワークフロー、`src/security/`、`.mutations` など検査の中身を決めるファイルの変更は、警告を出すだけで拒否しません。どちらも人がレビューで確認します。

### TypeScript 有限モデル検証と TLA+ / TLC 形式証明

カーネルの重要な不変条件は、TypeScript 製の有限モデルチェッカーと独立した TLA+ 仕様（TLC 2.19）の二重で検証しています。

```sh
node formal/model-checker.ts
node --test 'tests/formal/*.formal.test.ts'
```

TypeScript チェッカーは 8 モデル合計 14,649 状態・85,238 遷移を探索し、不変条件違反・デッドロック・未探索キューが 1 件でもあれば非ゼロで終了します。TLC 2.19 で TLA+ 仕様を直接検証する場合は、`tla2tools.jar` の絶対パスを渡して実行します。Java が必要です。全仕様に加えて、わざと壊した仕様で反例が出ることも確認します。

```sh
npm run tlc -- /path/to/tla2tools.jar
```

| 変更した仕組み | 更新・再検証する TLA+ モデル |
| --- | --- |
| リスク段階、承認、許可証、配送判定 | [OverdriveWorkflow](../formal/OverdriveWorkflow.tla) |
| エポック公開、ロック、クラッシュ復旧 | [FencedEpochProtocol](../formal/FencedEpochProtocol.tla) |
| 入れ子サンドボックスの権限包含 | [SeatbeltPrivilegeLattice](../formal/SeatbeltPrivilegeLattice.tla) |
| ホスト別の警告と故障時の応答 | [HostHookAdvisory](../formal/HostHookAdvisory.tla) |
| ハッシュ計算、検証コピー、マスク範囲 | [InputScopeEquivalence](../formal/InputScopeEquivalence.tla) |
| SQL / Cloud の時刻と実リソース照合 | [SideEffectObservation](../formal/SideEffectObservation.tla) |
| 基点 `CODEOWNERS` と免除承認者 | [WaiverBranchOwnership](../formal/WaiverBranchOwnership.tla) |
| JCS 正規化と同値性 | [JcsCanonicalBijection](../formal/JcsCanonicalBijection.tla) |

新しい不変条件を足すときは、TS モデルと対応する `.tla`・`.cfg` の両方を更新し、反例がないことを確認してから [形式検証報告](../formal/PROOF_REPORT.md) の探索件数とグラフハッシュを更新してください。[モデル登録一覧](../formal/model-checker.ts)
