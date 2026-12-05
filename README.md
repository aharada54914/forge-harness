# Forge Harness v6.0

Forge Harness は、変更ごとの完了条件を実行し、その結果と状態遷移を Git リポジトリに記録するローカル CLI です。Claude Code、Codex、GitHub Copilot、Antigravity で同じ台帳とフックを使えます。Node.js v26.13.1 が TypeScript を直接実行します。トランスパイルや npm ランタイム依存パッケージは不要です。

## クイックスタート

ハーネスのチェックアウトで次の関数を定義し、操作対象のプロジェクトへ移動します。例では Git に初回コミットがあり、受け入れ条件を検証する `test/smoke.test.mjs` があるものとします。

```sh
FORGE_BIN="$PWD/bin/forge.mjs"
forge() { node "$FORGE_BIN" "$@"; }

cd /path/to/project
forge --version
forge init
# Codex がフックの信頼確認を求めたら、対象プロジェクトで内容を確認して承認します。
forge doctor --isolation-preflight
forge overdrive "スモークテストが通る" --change CHG-001 --check "node --test test/smoke.test.mjs"
forge dashboard --serve
```

`init` は対象プロジェクトに4ホスト用のアダプターを生成します。POSIX 環境で C コンパイラーが利用できれば `.forge/bin/forge-fast` も構築します。ダッシュボードは表示された一回限りの URL をブラウザーで開きます。静的 HTML が必要な場合は `forge dashboard --export forge-status.html` を使います。

## Overdrive Mode

`overdrive` は最初にフックとライブ資格情報の隔離を検査し、目標とチェックを記録します。`--check` は複数回指定でき、宣言順に各コマンドをシェル展開なしで実行します。`--metric-target 'latency <= 10'` を指定すると、最後のチェックが標準出力に返した数値も比較します。経過時間だけを完了条件にすると終了コード 2 を返します。

```text
INIT → SCOPING → SPEC_EVALUATING → SPEC_APPROVED → IMPLEMENTING
     → SELF_CHECKING → EVALUATING → READY_TO_SHIP → DELIVERED
```

ゲートが失敗すると終了コード 1 を返します。同じゲートで2回連続して失敗すると `PREMISE_ATTACK_REQUIRED` で停止します。次の例は、チェックが必要とする入力ファイルについて前提を検証し、現在の HEAD に結び付いた自律実行権限を取り直す手順です。

```sh
forge diagnose "入力ファイルが読み込めない" --attack-premise --change CHG-001 \
  --gate check-1 --premise "入力ファイルが存在する" --probe "node scripts/check-input.mjs"
forge unblock CHG-001 --reverify
forge overdrive --resume CHG-001
```

`--irreversible` を指定した実行は `IRREVERSIBLE_BOUNDARY_PAUSE` で停止します。チェック合格時点の状態は `READY_TO_SHIP` です。マージ後に `forge overdrive --resume CHG-001 --merged-sha <40桁のSHA>` で配信を記録できます。自動検出する場合は `git config forge.targetBranch refs/heads/main` で対象ブランチを設定します。対象の first-parent 履歴に、検証済み HEAD を親とするマージコミットが必要です。Squash・rebase マージは明示的な SHA を使います。

新規変更の種類は `--kind`、リスクは `--risk-tier` で指定します。バグ修正の診断参照や廃止までの猶予期間など、種類ごとの必須項目は `--change-request FILE` で渡します。宣言の書式は [変更要求スキーマ](schemas/change-request.schema.json) にあります。

## 4ホストへのインストール

```sh
forge plugin install --only claude,codex,copilot,agy --dry-run
forge plugin install --only claude,codex,copilot,agy --stage-only
forge manifest sync --check
```

`plugin install` は通常は選択したホストの CLI を呼び出します。`--stage-only` はパッケージをハーネスの `.forge/staged-plugins/<host>/forge-harness/` に展開します。`--only` でインストール先を絞れます。プロジェクト内のアダプターを再生成する操作は `forge manifest sync` です。

## 実行構成と証跡

| 場所 | 内容 |
| --- | --- |
| `changes/CHG-NNN/change.yaml`、`exit-predicate.json` | 変更の宣言、対象、ロールバック方針、完了条件 |
| `changes/CHG-NNN/.epochs/`、`state.json` | 排他制御とハッシュ連鎖で確定した状態遷移、その最新状態 |
| `changes/CHG-NNN/decisions.tsv`、`evidence/` | 実行 ID、判断理由、コマンドの終了コード、出力抜粋 |
| `domain/domain.yaml`、`docs/workflow-improvements/WFI-NNN.yaml` | ドメイン定義とワークフロー改善提案 |
| `.forge/bin/forge-fast`、`.forge/run/socket.path` | ネイティブクライアントとプロジェクト専用デーモンの接続先 |

`forge daemon start` 後、POSIX では `.forge/bin/forge-fast rpc doctor` などの読み取り操作がウォームデーモンを利用できます。Node のコンパイルキャッシュはプラットフォーム、CPU、Node バージョンごとにハーネスの `.forge/cache/` に分かれます。

セッション内で検査内容が先に決まっている場合、`forge-fast batch <cwd>` は標準入力の JSON 配列を1回の通信で評価します。たとえば `[{"op":"sync-check"},{"op":"doctor"},{"op":"hook","host":"codex","payload":{"tool_name":"exec_command","tool_input":{"cmd":"git status"}}},{"op":"verify"}]` を渡すと、各検査の `exitCode`、`stdout`、`stderr` が入力順に返ります。フックが操作を拒否するとバッチも失敗します。Node CLI でも `forge batch <cwd>` を使えます。

ダッシュボードはボード、変更一覧、タイムライン、機能、品質、判断証跡、仕様の相談の7ビューを提供します。ループバック版は `127.0.0.1` にだけバインドし、`POST /auth` がブートストラップトークンをセッション Cookie に交換します。読み取り用の経路は `GET /`、`GET /api/status`、`GET /api/events`、`GET /assets/tokens.css` です。

## CLI リファレンス

| コマンド | 用途 |
| --- | --- |
| `init [dir]`、`build-fast`、`--warmup` | プロジェクトの初期化、C クライアントの構築、JS モジュールの事前読み込み |
| `daemon start\|stop\|status`、`doctor [--isolation-preflight]` | デーモンの管理、ランタイムと隔離の診断 |
| `manifest sync [--check]`、`plugin install [--only HOST,...] [--dry-run / --stage-only]` | プロジェクト内の同期とホストへのインストール |
| `overdrive GOAL`、`overdrive --resume CHG-NNN`、`unblock CHG-NNN --reverify` | 新規実行、既存の完了条件で再開、停止からの復帰 |
| `domain validate\|review\|lock\|statechart` | ドメイン定義、レビュー、ロック、状態図の検証 |
| `sql validate\|verify\|handoff`、`cloud plan\|validate` | SQL 契約とマイグレーション検証、クラウド計画の検証 |
| `verify [--scope all\|app\|ddd\|sql\|cloud]`、`eval --phase spec\|gate\|visual --change ID` | 対象ごとの検査とレビュー証跡の照合 |
| `diagnose SYMPTOM [--attack-premise ...]`、`comment-sicko [FILE ...]` | 前提の実行検証、コメントの静的検査 |
| `interrogate --findings FILE` | JSON 配列の候補から、既存のローカル Node 回帰テストで再現した指摘を抽出 |
| `arena QUESTION --candidates FILE [--change ID]` | 隔離した候補を合否、数値、差分バイト数で比較 |
| `hillclimb --metric CMD [--min-runs N]`、`ablate --target FILE [--check CMD]` | 反復測定の中央値と範囲、事前登録した3条件の比較 |
| `wfi ACTION [WFI-NNN] [--payload FILE]`、`ketchup CHG-NNN [--transcript FILE] [--reviewer-model NAME]` | 改善提案の監査と承認、意思決定履歴の照合 |
| `status`、`dashboard [--export FILE \| --serve]`、`verify-skill init APP` | 状態の取得、ダッシュボード表示、検証スキルの生成 |

`arena` の候補配列には `id`、`checkCmd`、任意の `setupCmd` と `metricCmd` を指定します。`interrogate` の各候補には `repro_command`（例 `node --test test/smoke.test.mjs`）と任意の `expect_pattern` を指定します。未実行・未再現の候補数は `dropped_unproven_count` に出ます。WFI では `create`、`audit`、`revise`、`approve`、`apply`、`verify`、`reject`、`show` を使えます。WFI の自動承認には Tier 1 と変異検証の証跡が必要です。Tier 3・4 は比較試験のスコアカード、2回目の監査、人間による PR 承認を記録します。

終了コードは 0 が合格、1 が失敗、2 がブロック、3 が判定不能です。`--json` は機械処理用、`--help` は引数一覧、`--version` はバージョン確認に使えます。


## 検証の再実行

ハーネスのルートで `npm ci`、`npm run typecheck`、`npm test` を実行します。実プロセスでのフック検証と意図的に加えた変異の検出には POSIX 環境と C コンパイラーが必要です。

- `node benchmarks/vs-sdd-forge.ts` は SDD と Forge を交互に実行し、個別の測定値を `benchmarks/latest-report.json` に保存します。
- `node examples/pilot-trial/run-pilot.ts` は `/tmp/forge-pilot-order-app` を作成し、結果を `reports/pilot-trial-report.json` に保存します。同じコマンドで再実行すると、完了済みのパイロットを隣の `forge-pilot-order-app.previous-*` に保存します。引数で指定したパスには新規作成のみ行います。パイロットは隔離プロファイルでフック登録を検証し、Gemini が生成した価格計算の修正を再生します。証跡監査では、ログイン済みの Codex CLI から合成データの台帳・トランスクリプト・Git 履歴・証跡を `gpt-6.2-sol` に渡します。
