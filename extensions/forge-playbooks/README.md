# Forge Playbooks 0.1.1

Forge PlaybooksはForge Harnessと組み合わせて使える独立した開発支援プラグインです。クラウド、データ、アプリ、UI、リリースの5分野から今回確認する範囲を選び、プロジェクトごとの検証手順を作れます。pstack本体を改変する必要はありません。

## 最初の動作確認

Node.js 24.22.3で動作確認しました。Forge Harness v7 にルートの `package.json` はありません。リポジトリのルートで、Playbooks の依存パッケージを入れたあと、`test`と`demo`で動作を確認します。

```sh
npm --prefix extensions/forge-playbooks ci --ignore-scripts
npm --prefix extensions/forge-playbooks test
npm --prefix extensions/forge-playbooks run demo
```

デモは5分野のサンプルと、二つの保存先のうち片方で失敗するケースや、古い版の完了通知が遅れて届くケースなどを合成データで試します。クラウドや実機には接続しません。実際の環境でも成功すると判断するには、対象環境での検証が必要です。

`qa/harness.mjs`は一時的なGitリポジトリを作り、APIにジョブを追加する例で、検証手順の更新と古い版からの変更拒否を実際のCLIで試します。v7 に `bin/forge.mjs` はありません。固定した v6 コミット `5a94f7de4f27fbf7c6b6991d0697a34a3909eca2` を別ディレクトリへ置き、そのパスを渡します。試験後に一時フォルダは削除されます。隔離した環境での全検査や本番配備は行いません。

```sh
(
  set -eu
  v6=$(mktemp -d)
  trap 'rm -rf "$v6"' EXIT
  git clone --filter=blob:none https://github.com/aharada54914/forge-harness.git "$v6"
  git -C "$v6" checkout --detach 5a94f7de4f27fbf7c6b6991d0697a34a3909eca2
  npm --prefix "$v6" ci --ignore-scripts
  node extensions/forge-playbooks/qa/harness.mjs "$v6"
)
```

### ブラウザとHTTP API、SQLiteの連携試験

依存パッケージを入れたあと、リポジトリのルートで`extensions/forge-playbooks/qa/live.mjs`にChromeまたはChromiumの実行ファイルのパスを渡して実行します。Linuxでは`which google-chrome`でパスを調べられます。ローカルのHTTPサーバーと一時的なSQLiteファイルを使い、権限別の保存、8件の同時再送、列追加と再起動後の読み戻し、応答消失時の結果照会を検証します。

```sh
node extensions/forge-playbooks/qa/live.mjs /path/to/chrome
```

`app`が`PASS`、`ui`が`BLOCKED`、`device`が`false`なら想定どおりです。画面幅390ピクセルのブラウザではスマートフォン実機と人によるレビューの証拠を用意できないため、判定保留が期待値になります。実際にAzureやAWSへ配備する試験は含みません。

## 別のプロジェクトへの導入

[GitHub Release v7.0.0](https://github.com/aharada54914/forge-harness/releases/tag/v7.0.0) から配布済みの tgz アーカイブ（`SHA256SUMS.txt` で検証可能）を取得するか、プラグインのフォルダ（`extensions/forge-playbooks`）で `npm pack` を実行して tgz アーカイブを作成し、利用先の Node.js プロジェクトにローカルファイルとして開発用に追加します。配布パッケージ（45ファイル）にはランタイム・CLI・スキーマ・プレイブック・プロファイル・サンプル・スキル・4種マニフェスト（`plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json`）・`LICENSE`・`README.md` のみを同梱し、開発用の `qa/` や `test/` は含めません。以下の例のパスは取得または作成した tgz ファイルの場所へ書き換えてください。npmレジストリへ公開する必要はなく、`/forge` と `forge-pb` は別の入口として扱います。`forge-pb` は `npm exec -- forge-pb` でも実行できます。

```sh
npm pack
```

利用先のプロジェクトのルートで実行します。

```sh
npm install --save-dev --ignore-scripts /path/to/forge-playbooks-0.1.1.tgz
npm exec -- forge-pb inspect
```

## ホスト別プラグイン登録（Codex / Claude Code / Cursor）

[Forge Harness](../../README.md) · [Codex](../../.agents/plugins/marketplace.json) · [Claude Code](../../.claude-plugin/marketplace.json)

各ホスト向けのマニフェスト（`plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json`）を同梱しています。Codex / Claude Code の CLI にはリポジトリの絶対パス（`/path/to/forge-harness`）を指定して登録できます。

### Codex（Bash）

```sh
codex plugin marketplace add /path/to/forge-harness
codex plugin add forge-playbooks@forge-extensions
codex plugin list --marketplace forge-extensions --json
```

### Claude Code（Bash）

```sh
claude plugin marketplace add /path/to/forge-harness
claude plugin install forge-playbooks@forge-extensions
claude plugin list
```

### CLI（Bash）

利用先のプロジェクトのルートで実行します。

```sh
npm exec -- forge-pb inspect
```

## 分野の選択

検証したいプロジェクトのルートで`forge-pb inspect`を実行して構成を調べます。`forge-pb route`に依頼内容と変更ファイルのパスを渡すと、関係する分野とその理由がわかります。設計相談だけなら`--design`を付け、独立した変更で自動追加のReleaseが不要な場合は`--independent`で理由を添えます。配備自体が対象ならReleaseは残ります。

```sh
npm exec -- forge-pb route --goal "APIと画面に承認機能を追加" --path api/orders.ts
npm exec -- forge-pb route --goal "DB選定" --design
```

## 5分野の使い方

`forge-pb assess`に分野名と`--input`で指定したJSONを渡すと、観測結果に不足や矛盾がないか確認できます。入力ファイルは作業ディレクトリ配下に置き、出力の`findings`が指摘事項、`metrics`が評価値です。申告された結果を照合する機能のため、接続先の実測や署名検証は実行環境で別途行います。

| 分野 | 実行例（extensions/forge-playbooks） |
| --- | --- |
| [Cloud](playbooks/cloud.md) | `node bin/forge-pb.mjs assess cloud --input examples/cloud.json` |
| [Data](playbooks/data.md) | `node bin/forge-pb.mjs assess data --input examples/data.json` |
| [App](playbooks/app.md) | `node bin/forge-pb.mjs assess app --input examples/app.json` |
| [UI](playbooks/ui.md) | `node bin/forge-pb.mjs assess ui --input examples/ui.json` |
| [Release](playbooks/release.md) | `node bin/forge-pb.mjs assess release --input examples/release.json` |

```sh
node bin/forge-pb.mjs components file-upload
```

## [案件別スキルの生成と保守](SKILL-GENERATION.md)

`forge-pb skill draft --app orders`で下書きを確認し、保存する場合だけ`--write`を付けます。検出したファイル名やテスト名を手掛かりに作成した候補なので、実際の業務要件と照らし合わせてください。`--write` の結果は `DRAFT` かつ `deliverable: false` です。ホストのスキルフォルダへ pstack と同じ `verify-orders/`（Launch / Doctor / Drive / Evidence / Cleanup / Helpers と `features/`）を書きます。`.forge-pb/skills/orders/` は版管理用です。`--write` は 4 ホストのスキル出力先および上位ディレクトリのシンボリックリンク・競合を事前に検査（preflight）し、いずれかで問題がある場合は `.forge-pb/skills/<app>/current.json` を更新せずに中止します。前回生成した内容のままのホストスキルは refresh で更新し、手で変えた `SKILL.md` は上書きしません。

```sh
npm exec -- forge-pb skill draft --app orders
npm exec -- forge-pb skill draft --app orders --write
```

`forge-pb skill refresh`で前回の自動生成内容、手作業で直した内容、今回の候補を比較します。変更パスは`--path`で渡せます。手修正と競合した場合や検査が緩くなる場合は現在の版を残し、実行先の設定は生成データから分けてください。

```sh
npm exec -- forge-pb skill refresh --app orders --path api/orders.ts
npm exec -- forge-pb skill refresh --app orders --path api/orders.ts --write
```

## Forge Harnessとの連携

v7 の入口は `/forge` です。案件の検証スキルは `--write` 後にホストの `verify-<app>/` から見つかります。`/forge` はそのスキルの Launch / Drive と `features/` を読んで実画面や API を動かします。計画の JSON 連携（`plan` / `revise` / `bridge`）は Playbooks CLI のまま使えます。旧 CLI との橋渡し試験は [qa/harness.mjs](qa/harness.mjs) が固定した v6 に対してだけ実行します。

```sh
npm exec -- forge-pb skill draft --app orders --write
```

生成物は下書きです。`/forge` で Launch、Doctor、一つの機能の Drive、Evidence、Cleanup を一度実行し、証跡が Cleanup 後も残ることを確認するまで引き渡してはなりません。

### CLI の入力と出力

| コマンド | 入力と出力 |
|---|---|
| plan --input FILE | goal、project、skill、base（Gitの基点SHA）、paths、books、mode、必要ならindependent。影響、操作、前段階への依存を返す |
| revise --input FILE | goal、plan、bindings（checkとcoversの配列）、reason、observations、2回目からprevious。改訂案を返す |
| bridge --input FILE | goal、project、skill、plan、revision、state、gates。選択文書を返す |
| validate TYPE --input FILE | TYPEはgoal、project、skill、plan、revision、result。JSON Schemaの形を検査 |
| assess BOOK --input FILE | 案件から取得した観測を領域別に検査。対象はcloud、data、app、ui、release |

## [シナリオの実証](playbooks/proof.md)

`prove`は検査対象とドライバーを受け取り、正常時と意図的に不具合を起こした時を別々に確認します。負例ごとに`driver.targets`で検出すべき条件を指定し、指定がない場合や別の理由で失敗した場合は判定を保留します。操作の実行、証拠の保存と再読込、後片付けは信頼できるドライバーで行ってください。

[ドライバーの実装例](examples/minutes-driver.mjs) · [実行例](bin/forge-pb.mjs)

終了コード`0`はそのコマンドが成功、`1`は観測した結果が期待と異なる状態、`2`は必要な入力や証拠の不足などによる判定保留、`3`は処理が実際に行われたか不明な状態を表します。終了コード`3`のときは外部サービス側で結果を確認してから再試行してください。

## [pstack Arena](ARENA.md)

設計案が複数ある場合は、pstackのArenaに沿って、同じ課題で独立した案を作り、事前に決めた基準で比較します。選んだ案にほかの案の長所を取り入れ、まとめた結果を改めて検証してください。プラグインは外部AIを自動起動しません。

今回の配布物は試験版であり、Web画面の合成例、メモリ内のSQLite、一時Gitリポジトリで動作を確認しています。実機や本番クラウドへの導入を保証するものではありません。

## 出典

[デジタル庁デザインシステム](https://design.digital.go.jp/dads/) β版 v2.18.4と[部品一覧](https://github.com/digital-go-jp/design-system-example-components-html/blob/65cf9bb6dfd1e0df0a974f7b32e7f89b87bc0645/component-manifest.json)を参考に、部品依存と検査候補を本実装用に編集・加工しています。デジタル庁の認定やWCAGへの完全適合を意味しません。
