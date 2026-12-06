# Forge Harness v6.0 リファレンス

対象プロジェクトのルートで `forge <command>` を実行します。ソースから使う場合は `forge` を `node /path/to/forge-harness/bin/forge.mjs` に読み替えてください。以下の `ID` は `CHG-001` 形式の変更 ID、`SHA` は対象の Git コミット、`FILE` は利用者が用意する入力ファイルです。

[導入と一連の実行例](../README.md) · [アーキテクチャ](architecture.md) · [CLI 本体](../src/cli.ts) · [ライフサイクルの引数処理](../src/commands/lifecycle.ts)

## スキルを選ぶ

スキルはホストに作業手順を渡します。各スキルに独立した OS 権限やモデル系統を割り当てる設定はありません。実行権限は呼び出す操作とホストに、独立性の要件は担当する役割に従います。

| スキルと正本 | 使う場面 | 確認する証跡 |
| --- | --- | --- |
| [forge-workflow](../skills/forge-workflow/SKILL.md) | 目標の登録、実験、配送、翌朝の監査 | 変更台帳、検証 receipt、決定行 |
| [forge-domain](../skills/forge-domain/SKILL.md) | 業務用語、境界、状態機械を確定 | `domain/domain.yaml` のレビューと `lock_proof` |
| [forge-sql](../skills/forge-sql/SKILL.md) | migration の互換性や DB の適用状況を確かめる | 契約、検証試行、実 DB の観測 |
| [forge-cloud-azure](../skills/forge-cloud-azure/SKILL.md) | Azure / Bicep の意図とデプロイ計画を検証 | 意図、preview、apply、観測 receipt |
| [forge-cloud-aws](../skills/forge-cloud-aws/SKILL.md) | AWS / CDK の意図と変更セットを検証 | 合成したテンプレート、計画と実リソースの照合 |

## エージェントを選ぶ

`read-only` は入力を読み判断を返す役割、`read-and-verify` は隔離環境で検査も実行する役割です。`a` / `b` は下表の分担を表します。

| 役割の正本 | アクセス | 担当とモデル系統の方針 |
| --- | --- | --- |
| [spec-reviewer-a](../agents/spec-reviewer-a.agent.yaml) | read-only | 仕様の P1–P6。tier-2 は P1/P3/P6。著者と異なる系統を優先 |
| [spec-reviewer-b](../agents/spec-reviewer-b.agent.yaml) | read-only | tier-2 の P2/P4/P5。A・実装者と異なる系統を指定 |
| [gate-evaluator-a](../agents/gate-evaluator-a.agent.yaml) | read-and-verify | 実装の G1–G5。tier-2 は G1/G3/G5。実装者と異なる系統を優先 |
| [gate-evaluator-b](../agents/gate-evaluator-b.agent.yaml) | read-and-verify | tier-2 の G2/G4。A・実装者と異なる系統を指定 |
| [domain-reviewer-a](../agents/domain-reviewer-a.agent.yaml) | read-only | コンテキストと用語の戦略レビュー。ドメイン著者と異なる系統を優先 |
| [domain-reviewer-b](../agents/domain-reviewer-b.agent.yaml) | read-only | 集約・不変条件・トランザクションの戦術レビュー。A と異なる系統を指定 |
| [adversary-breaker](../agents/adversary-breaker.agent.yaml) | read-and-verify | 疑わしい挙動を再現。実装者と別系統。決定台帳の予備監査者 |
| [comment-sicko](../agents/comment-sicko.agent.yaml) | read-only | 字句検査で問題のある抑制やコメントを探し、候補を再現担当に渡す。系統の制約なし |
| [wfi-auditor-a](../agents/wfi-auditor-a.agent.yaml) | read-only | 改善提案の根拠、原因、対策を監査。提案者と別系統を優先 |
| [wfi-auditor-b](../agents/wfi-auditor-b.agent.yaml) | read-only | 改善案のリスク・検証・復旧と決定台帳を監査。実装者と別系統を指定 |

モデルの系統は `anthropic`、`google`、`openai` です。役割定義のモデル選定方針と、receipt を受理するコードの検査は分けて読んでください。`eval` は著者と各評価者の系統、評価者 ID の重複、対象入力を検査します。tier-2 では A・B それぞれに、仕様は P1–P6、ゲートは G1–G5 すべての PASS を要求します。評価者同士の別系統は一律には要求しません。パイロットでは別々の Codex 評価者が Gemini の実装を審査しました。単一ベンダーへの明示的なフォールバックは `DEGRADED_SINGLE_VENDOR` として記録され、独立評価が必要な配送条件を満たしません。DDD レビューでは actor、署名者、run ID の相違も要求します。 [独立性の実装](../src/ledger/quality-evidence.ts)・[実行記録](../reports/pilot-trial-report.json)

| `manifest sync` の生成先 | エージェント | スキルの配置 |
| --- | --- | --- |
| Claude Code | `.claude/agents/<role>.md` | `.claude/skills/<name>/SKILL.md` |
| OpenAI Codex | `.codex/agents/<role>.toml` | 共通の `.agents/skills/<name>/SKILL.md` |
| GitHub Copilot | `.github/agents/<role>.agent.md` | 同じ共通ディレクトリ |
| Antigravity | `.agents/agents/<role>.md` | 同じ共通ディレクトリ |

## CLI の出力を読む

グローバルの `--json` は機械処理用です。通常のコマンドは操作ごとのオブジェクトを返します。`ping` は `pong`、`hook` はホストのプロトコル、`batch` は応答配列を返します。`help` / `--help` / `-h` は全体ヘルプ、`--version` / `-V` はバージョンです。

```sh
forge --version --json
forge doctor --json
forge eval --change CHG-001 --phase spec --print-inputs --json
```

1 行目の出力は `{"version":"6.0.0"}`。2 行目は `status`、`exitCode`、`node`、`activeHookLauncher`、`manifest_errors` 等。3 行目は `inputs_sha256`、`review_inputs_sha256`、`run_id` を返します。`--print-inputs` が返すのは入力を識別する値です。通常の診断形式は `status`、`exit_code`、`findings[]`。例外の JSON は `status`、`code`、`message`、`exitCode` です。パックによっては `diagnostic` 内に診断を格納します。

### 開始、変更、配送

各行でオプション名と値の形を示します。`--check CMD` は繰り返し指定できます。計画系の `--risk-tier` は `tier-0` / `tier-1` / `tier-2` です。

| `forge` の後に入力 | 用途・必須条件 | 結果・証跡 |
| --- | --- | --- |
| `init [DIR]` | 対象リポジトリを初期化しホスト設定を作る | `sync`、`native`、`status` |
| `doctor [--isolation-preflight]` | Node・manifest または隔離診断 | 通常は環境情報、隔離時は `ok`、`issues`、終了値 |
| `plan FEATURE` | 初回の機能を登録。`--goal TEXT` でも指定可能 | feature の変更と最初の台帳 |
| `change [GOAL] --kind KIND` | `feature`、`bugfix`、`spec-amendment`、`refactor`、`deprecation` | 変更宣言、影響、開始状態 |
| `hotfix start INCIDENT` | 緊急対応を起票。`--severity SEV1` / `SEV2`、`--commander NAME` | 高リスク経路と事後照合の負債 |
| `overdrive [GOAL]` | 下表の完了条件と再開指定で進める | `state`、`code`、`changeId`、`run` |
| `unblock [ID] --reverify` | 代わりに `--change ID` 可。`BLOCKED` の原因を解消して再開 | 新しい HEAD に束縛した grant と再開状態 |
| `worktree create [ID]` / `worktree clean [ID]` | `--change ID` 可。分離 worktree の作成・片付け | `path`、`operation`。未統合・未清掃なら削除を拒否 |
| `impact [--change ID] [--check] [--rebase]` | 基点からの変更、テストの有無、上流との競合を分類 | `touched_paths`、`affected_layers`、`restack` |
| `drift [--change ID] [--layer LAYER]` | `all` / `spec` / `domain` / `sql` / `cloud` | `CLEAN`、`DRIFT`、`NOT_RUN` と個別 `checks` |
| `reconcile [ID] [--prepare]` | `--change ID` 可。仕様との照合、準備証跡、hotfix の事後処理 | `--prepare` で `reconcile-prepare.json` |
| `retro [--feature NAME] [--change ID]` | 繰り返す失敗理由を数える | 2 回以上現れた `candidates` |
| `ship [--change ID] [--mode rebuild] [--dry-run]` | 清浄な機能ブランチ、現行版の許可と網羅性を確認。rebuild は追加の受入検査が必要 | dry-run は対象ブランチ。本実行は GitHub の PR URL |

`plan`・`change`・`hotfix start` の共通パーサーは `--goal TEXT`、`--kind KIND`、`--risk-tier TIER`、`--change ID`、`--check CMD`、`--severity LEVEL`、`--commander NAME`、`--diagnosis-ref REF`、`--defect-layer LAYER` を受け取ります。種類は `plan` で feature、hotfix で hotfix に固定されます。診断参照と欠陥層は bugfix / hotfix 宣言に使います。初回コミットが必要です。

| `overdrive` のオプション | 指定する内容 |
| --- | --- |
| `--goal TEXT` または位置引数 | 目標。時間の経過だけでは終了条件にならない |
| `--change ID` / `--change-id ID` / `--resume ID` | 同じ変更を選択。再開時は記録済みの目標を使える |
| `--check CMD`、`--metric-target TEXT` | 実行可能な受入条件、任意のメトリック目標 |
| `--kind KIND`、`--risk-tier TIER`、`--playbook NAME` | 変更の種類、リスク、プレイブック |
| `--change-request FILE` | 変更宣言の YAML を読み込む |
| `--merged-sha SHA`、`--target-branch BRANCH` | 配送した版と取り込み先を指定 |
| `--irreversible` / `--crosses-irreversible-door` | 不可逆な境界に到達したことを伝えて一時停止 |

### 検証と校正

| コマンド | 指定・挙動 | 何を確認できるか |
| --- | --- | --- |
| `spec-baseline [--check]` | 仕様のスナップショットを作成。`--check` で比較 | `.forge/evidence/spec-baseline.json` |
| `gate-calibration` | 対象の `.mutations` を実行 | `killed`、`total_valid_mutants`、`gates`、`trials` |
| `verify [--scope SCOPE] [--change ID] [--force] [--merged-sha SHA]` | `all`（既定）で受入条件を実行。`app` はコメント、`ddd` / `sql` / `cloud` は各契約。`--force` は再利用を避ける。`--merged-sha` はマージ版の再検証 | 個別 `checks`、校正の状態。選択した変更には検証 receipt |
| `eval --change ID --phase PHASE` | `spec` / `gate` / `visual`。`--print-inputs` のみなら評価は実行しない | `eval-<phase>.json` に対象・著者・評価者・観点・独立性 |
| `comment-sicko [FILE ...] [--diff]` | ファイル省略時は対応ソース全体。`--diff` は追加行に限定 | `findings` にファイル・行・理由。免除は署名を検証 |

`eval` 実行時は `--author-model MODEL` を指定します。既定は `changes/ID/reviews/<role>.json` の認証済みレビューを読みます。`--evaluator-command CMD` を使う場合は必要な役割ごとに別のコマンドを指定し、対応する署名済み出力も用意します。`--allow-model-cli` は組み込み Codex 評価器を選びます。この場合だけ追加の `--review-file FILE` を繰り返し指定できます。独立性とレビューの実行経路は [評価処理](../src/cli.ts) と [組み込み評価器](../src/ledger/codex-review.ts) にあります。

<a id="experiments"></a>

### 実験、再現、原因の検証

| コマンド | 入力と使いどころ | 出力 |
| --- | --- | --- |
| `arena QUESTION --candidates FILE [--change ID]` | 異なる ID の候補を 2 件以上。それぞれ別の作業コピーで比較 | `winner`、`candidates`、`decision_trail_path` |
| `interrogate --findings FILE [--change ID]` | 仮説の配列を `node --test 相対テストパス` で再現。変更を指定すると証跡を保存 | `findings[].run_proof`、`dropped_unproven_count` |
| `diagnose SYMPTOM` | 症状を診断 | `diagnostic-result` 形式 |
| `diagnose SYMPTOM --attack-premise --change ID --gate GATE --premise TEXT --probe CMD` | 繰り返し失敗しているゲートを選び、共有前提を検証 | 実行した probe と台帳上の前提検証 |
| `hillclimb --metric CMD [--min-runs N]` | stdout に有限数値 1 個を返すコマンドを反復。既定 5 回 | `samples`、`median`、`min`、`max`、`range`、`errors` |
| `ablate --target FILE [--check CMD]` | 対象の Markdown を full / domain-only / minimal の 3 条件で検査。既定 `node --test` | `.forge/evidence/ablation/` 以下の測定証跡 |

`arena` の入力例。`setupCmd` と `metricCmd` は任意です。合格候補の中で測定値、差分バイト数、ID の順に比較します。例の `experiments/repair.mjs` は候補のコピーにだけ修正を加えるプロジェクト側の準備スクリプトです。

```json
[
  {"id":"keep","checkCmd":"node --test test/order.test.ts"},
  {"id":"quantity","setupCmd":"node experiments/repair.mjs","checkCmd":"node --test test/order.test.ts"}
]
```

`interrogate` の入力例。修正前に指定した観測が再現した場合は終了値 1、修正後に再現できなければ候補を落とします。取り除いた件数は `dropped_unproven_count` に残ります。 [実際の入力と検証](../examples/pilot-trial/run-pilot.ts)

```json
[
  {"code":"ORDER_TOTAL_MISMATCH","repro_command":"node --test test/order.test.ts","expect_pattern":"395\\s*!==\\s*745","breaks_intent":"複数個の注文で合計が小さくなる"}
]
```

### ドメインパック

| コマンド | オプションと入力 | 結果 |
| --- | --- | --- |
| `domain validate` | `domain/domain.yaml` | グラフ・参照の診断 |
| `domain review` | 同じ内容を評価した 2 役の署名済みレビュー | レビューの有効性と対象ハッシュ |
| `domain lock [--overdrive または --governed] [--approver NAME] [--approval-ref REF]` | 既定は overdrive。governed は人の承認を照合 | グラフのロックまたは承認情報 |
| `domain statechart SPEC [--view FILE] [--mutations FILE] [--name NAME] [--theorem NAME]` | `statechart` も同じ入口。検証仕様、表示用ビュー、変異、Lean の定理名を選ぶ | 状態機械の検証結果と証跡 |
| `sql validate` | 契約と migration の静的検査 | 互換性、権限、制限の診断 |
| `sql verify [--verifier CMD]` | 分離した DB でテストと変異を実行 | 検証試行、インスタンス・入力との対応 |
| `sql observe [--observer-cmd CMD] [--observation-file FILE] [--db DB] [--since TIME]` | `--observer CMD` は別名。検証済みの観測器または保存済み観測を読み、指定した下限時刻以降を要求 | `db_state`、診断。判定不能なら終了値 3 |
| `sql handoff` | 契約から運用担当への引き継ぎを生成 | 実行制限、停止条件、回復手順 |
| `cloud plan` / `cloud validate` | `--unit UNIT`、`--write-workflow`。後者は対象プロジェクトに CI ワークフローを書き出す | ローカルの計画・検証結果 |
| `cloud preview` / `cloud apply` | 下記の CI 入力により保護された処理と証跡を照合 | preview / apply receipt。適用は外部への変更を伴い得る |
| `cloud observe` / `cloud verify` | 同じ CI 入力に加え `--observer-cmd CMD` / `--observation-file FILE` | プロバイダーの観測、期待集合・完了時刻との照合 |

SQL の全操作に `--contract FILE`（既定 `db/sql-contract.yaml`）、`--migrations PATH`、`--baseline-ref REF` を指定できます。Cloud の preview / apply / observe / verify の共通引数は `--unit UNIT`、`--ci-run-id ID`、`--stage preview` / `apply`、`--repository OWNER/REPO`、`--approval-ref REF`、`--approved-by NAME` です。承認の文字列だけでは CI の成果物チェーンを代替できません。 [SQL 実装](../src/packs/sql.ts)・[Cloud 実装](../src/packs/cloud.ts)

### 運用、ホスト登録、観測

| コマンド | 用途・オプション | 確認先 |
| --- | --- | --- |
| `wfi ACTION [WFI-NNN] [--payload FILE]` | `create`、`audit`、`revise`、`approve`、`apply`、`verify`、`reject`、`show`。YAML の ID と位置引数は一致が必要 | `docs/workflow-improvements/WFI-NNN.yaml` の状態、2 回の監査、承認 |
| `ketchup [ID] [--change ID] [--reviewer-model MODEL] [--transcript FILE]` | 決定の各行を実装記録・証跡と突合 | `audit_status`、`verified_rows`、`audited_run_ids` |
| `status` / `dashboard` | スナップショットを返す | `revision`、`freshness`、`data`、`error` |
| `dashboard --export FILE` | 静的 HTML を保存 | `path`、`revision` |
| `dashboard --serve [--port N]` | ループバックで配信。0–65535、0 は自動。`--export` と排他 | `url`、`bootstrapUrl`、`port` |
| `verify-skill init APP` | 対象アプリの検証スキルを初期化 | 生成されたスキル |
| `manifest sync [--check] [--force]` | ホスト設定を同期。`--check` は差分の検査、`--force` は再生成時の上書き指定 | 同期結果・対象ファイル |
| `plugin install [--only HOST,...] [--dry-run] [--stage-only]` | `--only` は反復可。`claude-code` / `claude`、`codex`、`copilot`、`antigravity` / `agy` | 登録予定、またはハーネス側 `.forge/staged-plugins/<host>/forge-harness`。本登録用は `.forge/dist/` |
| `hook pre-tool --host HOST` / `hook post-tool --host HOST` | ホストイベントを stdin で渡す。正規ホスト名または Claude の別名 `claude` | ホスト固有の stdout / stderr と終了値 |
| `build-fast` | POSIX 用 C11 クライアントをビルド | 対象プロジェクトの `.forge/bin/forge-fast`、`built` |
| `daemon start` / `daemon status` / `daemon stop` | カーネルデーモンを起動・照会・停止 | 起動時の `socketPath`、稼働状態 |
| `batch [DIR]` | stdin から 1–256 件の JSON 配列を送る | 各操作の `exitCode`、`stdout`、`stderr` を入力順で返す |
| `ping` / `--warmup` | 応答確認または主要モジュールのロード | `pong` または `status` と Node バージョン |

```sh
printf '%s\n' '[{"op":"doctor"},{"op":"sync-check"}]' | forge batch
forge dashboard --export forge-status.html
```

`batch` は `doctor`、`verify`（`"force":true` 可）、`sync-check`、`spec-baseline`、`spec-drift`、`hook` を受けます。`hook` はイベントの `payload` と任意の `host` を渡します。ダッシュボードの 7 ビューは `board`、`backlog`、`timeline`、`features`、`quality`、`observations`、`spec-decisions` です。 [デーモン](../src/daemon/kernel-daemon.ts)・[表示](../src/dashboard/render.ts)

## 終了値と復旧

| 終了値 | 意味 | 次の操作 |
| ---: | --- | --- |
| 0 | `PASS` / `NO_CHANGE`、またはコマンド固有の正常応答 | receipt の対象 SHA と入力を確認。Antigravity の hook は 0 でも JSON の deny を読む |
| 1 | `FAIL`。検査が欠陥や不整合を検出 | `findings` の根拠を確認し、対象と同じ検査を再実行 |
| 2 | `BLOCKED`。入力・権限・証跡・環境の前提不足 | `code` または `issues` から下表の復旧先を選ぶ |
| 3 | `UNKNOWN`。副作用が起きたか判別不能 | 最新の読み取り観測を取得。再適用する前に対象と時刻を照合 |
| 78 | `CONFIG_AUTH_ERROR`。設定・認証が検証の前提を満たさない | 対象ホスト / プロバイダーの認証を修復し、該当の診断を再実行 |

```mermaid
flowchart TD
    failure["操作が止まった"]
    read["exitCode / exit_code と code / findings を読む"]
    fix["1 · 再現した欠陥を修正"]
    evidence["2 · 同じ版の権限や証跡を回復"]
    observe["3 · 副作用を読み取り観測"]
    auth["78 · 設定または認証を修復"]
    check["同じ対象で検査を再実行"]
    failure --> read
    read --> fix --> check
    read --> evidence --> check
    read --> observe --> check
    read --> auth --> check
```

以下の `ID`、`GATE`、`TIME`、パスは、停止した変更・実際の時刻・入力に置き換えます。同じゲートで 2 回失敗した場合の probe は、プロジェクト側で前提の真偽を区別できるコマンドを用意します。

| コード / 診断 | 何が起きたか | 回復後に実行するコマンド |
| --- | --- | --- |
| `HOOK_BYPASS_DETECTED` | 有効な PreToolUse が存在しない、または登録やランチャーが期待と異なる | ホストの無効化設定や信頼状態を直し、`forge manifest sync` → `forge doctor --isolation-preflight` |
| `ISOLATION_BOUNDARY_UNAVAILABLE` / `SANDBOX_UNAVAILABLE` | OS の拒否プローブまたは sandbox の起動に失敗。Linux ではマウント済みマスクの同一性不一致も含む | Seatbelt、または `--bind-fd` / `--ro-bind-fd` 対応の bwrap（bubblewrap 0.10.0 以降またはバックポート版）と非特権ユーザー名前空間、seccomp のある Linux で `forge doctor --isolation-preflight` |
| `UNISOLATED_LIVE_CREDENTIALS` | プロセス環境・対象の環境ファイルに実資格情報がある、追跡済み環境ファイルがある、または安全性を確認できない | クリーンな隔離環境で `forge doctor --isolation-preflight` |
| `MUTATION_CATALOG_REQUIRED` / `UNCALIBRATED_GATE` | カタログがない、指紋が古い、または受入コマンドに校正済みゲートがない | 対象の `.mutations` を整備し `forge gate-calibration` → `forge verify --change ID` |
| `AUTONOMY_GRANT_STALE` | 現在の HEAD と実行を許可した版が違う | `BLOCKED` を確認し `forge unblock ID --reverify` |
| `PREMISE_ATTACK_REQUIRED` | 同じゲートが連続 2 回以上失敗 | `forge diagnose "症状" --attack-premise --change ID --gate GATE --premise "前提" --probe "検査コマンド"`。前提を再検証し、ブロック中なら `forge unblock ID --reverify` |
| `REVIEW_MISSING` / `EVALUATOR_IDENTITY_UNVERIFIED` | 役割の署名済みレビューが欠落、または実行結果と署名が不一致 | 署名者・対象を確認し `forge eval --change ID --phase spec --author-model MODEL`。gate なら `--phase gate` |
| `EVALUATOR_NOT_INDEPENDENT` | 著者と同系統の評価、または配送時に独立した承認を証明できない | 別系統の担当で該当する `forge eval` を再実行 |
| `REVIEW_INPUTS_CHANGED` / `STALE_GATE_EVIDENCE` | レビューの途中または後で HEAD・作業内容・依存等が変化 | 現在の版で `forge verify --change ID --force`、必要な `eval`・`interrogate`・`reconcile --prepare` を取り直す |
| `GATE_EVIDENCE_REQUIRED` | 後続に必要な品質証跡が足りない | `forge status --json` で対象を確認し、不足分を作成して `forge overdrive --resume ID` |
| `IRREVERSIBLE_BOUNDARY_PAUSE` | 共有ブランチへのマージ等、取り消せない操作の手前に到達 | 対象と承認を確認。マージ完了後は `forge overdrive --resume ID --merged-sha SHA --target-branch BRANCH` |
| `FENCED_LOCK_LOST` / `WORKFLOW_CHANGED` | リースの期限切れ・所有者変更、または他の更新が検証中の状態を追い越した | `forge status --json` で最新の確定状態を読み、そこで必要な操作だけ再実行 |
| `EPOCH_CHAIN_BROKEN` | 公開済み epoch の連鎖を検証できない | 状態の更新を止めて履歴と信頼できるバックアップを照合。復元後に `forge status --json` |
| `SQL_STATE_UNKNOWN` | 時刻・入力・エンジン・実行制限が不一致、またはロックや部分 DDL 等が残る | `forge sql observe --observation-file FILE --since TIME` で新しい観測を照合 |
| `CLOUD_NOT_APPLIED` | 完了した apply receipt がない | 保護された CI の apply 結果を確認し `forge cloud observe --unit UNIT --observation-file FILE` |
| `SHIP_NOT_READY` | 清浄な現行版の承認・網羅性・仕様一致・状態のいずれかが不足 | 不足を解消し `forge ship --change ID --dry-run` |
| `INVALID_ARGUMENT` | サブコマンド、値、フラグの組み合わせが不正 | `forge --help` と該当する引数表を確認 |

フェンス競合の実装コードは `FENCED_LOCK_LOST` と `WORKFLOW_CHANGED` です。`FENCED_EPOCH_SUPERSEDED` という診断名はこの版の CLI にはありません。 [終了値の定義](../src/contracts.ts)・[フェンスの検査](../src/ledger/epoch-store.ts)

## 10 個の JSON Schema

各行のリンク先に `required`、列挙値、ネストした制約があります。10 件ともトップレベルは `additionalProperties: false`。構造検査の後、実行側が参照先の存在・ハッシュ・署名・時刻などを確認します。たとえば正しい形の Cloud receipt でも、実際のリソースと結び付かないものは適用証明になりません。

| スキーマと用途 | 主なフィールド | 主な制約・読み方 |
| --- | --- | --- |
| [forge-manifest](../schemas/forge-manifest.schema.json) · 配布定義 | `version`、`runtime`、`packs`、`hosts`、`skills`、`agents`、`hooks` | `schema=forge-manifest/v1`。ホスト設定を生成する入力 |
| [change-request](../schemas/change-request.schema.json) · 変更の宣言 | `change_id`、`change_kind`、`execution_mode`、`risk_tier`、`living_spec_refs`、`blast_radius`、`compatibility`、`rollback_plan` | 6 種の変更、3 段階のリスク。hotfix の severity は SEV1 / SEV2 |
| [workflow-ledger](../schemas/workflow-ledger.schema.json) · 状態の投影 | `run_id`、`change_id`、`state`、`git_base_sha`、`events`、`fencing_token`、`autonomy_grant` | モードは governed / overdrive。実行履歴、リスク、再試行上限とトークンを保持 |
| [diagnostic-result](../schemas/diagnostic-result.schema.json) · 診断 | `source_command`、`status`、`exit_code`、`timestamp`、`git_sha`、`findings` | 5 種類の終了値。`secrets_scrubbed` は true。再現証跡は finding に付く |
| [domain-graph](../schemas/domain-graph.schema.json) · 業務モデル | `meta`、`contexts`、`concepts`、`state_machines`、`relations` | `schema=domain-graph/v1`。`meta` と `contexts` が必須 |
| [sql-contract](../schemas/sql-contract.schema.json) · DB 契約 | `engine`、`target_product`、`migration_owner`、`compatibility`、`execution_limits`、`recovery`、`performance`、`sandbox` | 製品・変更種別を列挙。タイムアウト、ロック、同時実行の契約を持つ |
| [cloud-intent](../schemas/cloud-intent.schema.json) · IaC 意図 | `provider`、`unit_id`、`environment`、`iac_owner`、`stack_path` | provider は azure / aws、環境は dev / staging / prod、IaC 所有者は bicep / cdk |
| [cloud-receipt](../schemas/cloud-receipt.schema.json) · CI と観測 | `receipt_kind`、`source_revision`、`input_artifacts`、`dependency_lock_sha256`、`cloud_state`、`issued_at`、`provider_resource_ids` | 種類は plan / preview / apply / observation。`secrets_scrubbed` は true |
| [improvement-proposal](../schemas/improvement-proposal.schema.json) · WFI | `wfi_id`、`category`、`promotion_tier`、`status`、`audit_status`、`audit_attempt`、`recurrence_evidence`、`proposal`、`rollback_plan` | 改善の進捗と監査の進捗を別々に管理。承認や検証には段階ごとの追加証拠が必要 |
| [status-dashboard](../schemas/status-dashboard.schema.json) · 7 ビューの表示 | `read_only_authority`、`design_system`、`presentation`、`revision`、`freshness`、`error`、`data` | 読み取り権限は true 固定。取得エラーと表示データを区別 |

## 不変条件を増やす、反例を再現する

### TypeScript 有限モデルと TLC

```sh
node formal/model-checker.ts
node --test tests/formal/*.formal.test.ts
```

TypeScript チェッカーは各モデルから到達状態、遷移、違反、デッドロック、未探索キュー、グラフの指紋を集計します。違反・デッドロック・未探索があれば非ゼロで終了します。8 モデル合計の 14,649 状態・85,238 遷移はこのチェッカーの件数です。TLC は独立した TLA+ 仕様を探索します。 [モデル登録](../formal/model-checker.ts)・[検証時の件数と制限](../formal/PROOF_REPORT.md)

TLC 2.19 の `tla2tools.jar` を `TLA_JAR` の絶対パスに設定し、次のように各 `.tla` と同名の `.cfg` を組み合わせます。例は状態台帳です。

```sh
cd formal
java -cp "$TLA_JAR" tlc2.TLC -workers 1 -fp 0 -config FencedEpochProtocol.cfg FencedEpochProtocol.tla
```

| 変更した判断 | 拡張するモデル |
| --- | --- |
| リスク、承認、grant、配送 | [OverdriveWorkflow](../formal/OverdriveWorkflow.tla) |
| epoch 公開、ロック、回復 | [FencedEpochProtocol](../formal/FencedEpochProtocol.tla) |
| 入れ子 sandbox の権限 | [SeatbeltPrivilegeLattice](../formal/SeatbeltPrivilegeLattice.tla) |
| ホスト別の許可・拒否・故障時の挙動 | [HostHookFailClosed](../formal/HostHookFailClosed.tla) |
| digest、コピー、マスクの入力範囲 | [InputScopeEquivalence](../formal/InputScopeEquivalence.tla) |
| SQL / Cloud の時刻・対象照合 | [SideEffectObservation](../formal/SideEffectObservation.tla) |
| CODEOWNERS の基点と免除 | [WaiverBranchOwnership](../formal/WaiverBranchOwnership.tla) |
| JSON 正規化と同値性 | [JcsCanonicalBijection](../formal/JcsCanonicalBijection.tla) |

変更する操作の事前・事後状態を書き、有限の境界値を選びます。対応する TS モデルと `.tla`・`.cfg` に同じ不変条件を追加し、実装を照合する具体例も加えます。新しいモデルなら `models` に登録します。指紋が変わったら、増減した状態や反例を調べてから報告値を更新します。

### 縮小付き property test

```sh
node --test 'tests/properties/*.property.test.ts'
FORGE_PBT_SEED=123 FORGE_PBT_RUNS=200 node --test tests/properties/hook-guard.property.test.ts
```

`property` / `propertyAsync` に入力の生成器と不変条件を渡します。`int`、`array`、`tuple`、`record`、`json` 等を組み合わせると、失敗時により小さい反例を探索します。実際に失敗した seed とプロパティ名を記録し、同じテストで再現してください。統合時の集計は 53 プロパティ・21,928 ケース、テスト全体は 167/167 合格です。 [生成・縮小の実装](../tests/properties/shrinking-pbt.ts)・[フックの例](../tests/properties/hook-guard.property.test.ts)・[統合時の記録](https://github.com/aharada54914/forge-harness/pull/1)

### 変異によるゲート校正

1. 対象プロジェクトの `.mutations` に 1 行 1 JSON で変異を定義します。`id`、`gate_id`、`path`、`find`、`replace`、`test`、`title`、`expected` を指定し、必要に応じて `check_command` と `failure_marker` を追加します。
2. 通常入力で受入テストが成功し、意味のある変更で意図した検査が失敗することを定義します。無効な変異は `INVALID_MUTANT` の対照として別に置きます。通過した有効変異は `SURVIVED` です。
3. `forge gate-calibration` を実行します。`killed == total_valid_mutants`、受入コマンドとゲートの対応、無効変異の対照、環境・試行の指紋を確認します。対象プロジェクトには有効変異が最低 1 件、ハーネス自身には最低 10 件必要です。
4. `forge verify --change ID --force` で、同じ入力の校正が受け入れられることを確かめます。依存・ハーネス・C バイナリを変更したら再校正します。

ハーネスの統合記録では有効な意味変異 14/14 件を検出しました。注文金額のパイロットで採用したプロジェクト固有の意味変異は 2/2 件です。ゲートが検出できるかを示す分母は、対象プロジェクトのカタログで決まります。 [カタログ](../.mutations)・[校正実装](../src/ledger/gate-calibration.ts)・[パイロット結果](../reports/pilot-trial-report.json)
