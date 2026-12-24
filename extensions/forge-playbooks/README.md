# Forge Playbooks 0.1.1

Forge PlaybooksはForge Harnessと組み合わせて使える独立した開発支援プラグインです。クラウド、データ、アプリ、UI、リリースの5分野から今回確認する範囲を選び、プロジェクトごとの検証手順を作れます。pstack本体を改変する必要はありません。

## 最初の動作確認

Node.js 24.24.0で動作確認しました。リポジトリのルートで、Forge Harness側とForge Playbooks側の依存パッケージをそれぞれ入れたあと、`test`と`demo`で動作を確認します。

```sh
npm ci
npm --prefix extensions/forge-playbooks ci --ignore-scripts
npm --prefix extensions/forge-playbooks test
npm --prefix extensions/forge-playbooks run demo
```

デモは5分野のサンプルと、二つの保存先のうち片方で失敗するケースや、古い版の完了通知が遅れて届くケースなどを合成データで試します。クラウドや実機には接続しません。実際の環境でも成功すると判断するには、対象環境での検証が必要です。

`qa/harness.mjs`は一時的なGitリポジトリを作り、APIにジョブを追加する例で、検証手順の更新と古い版からの変更拒否を実際のCLIで試します。試験後に一時フォルダは削除されます。隔離した環境での全検査や本番配備は行いません。

```sh
node extensions/forge-playbooks/qa/harness.mjs .
```

### ブラウザとHTTP API、SQLiteの連携試験

依存パッケージを入れたあと、リポジトリのルートで`qa/live.mjs`にChromeまたはChromiumの実行ファイルのパスを渡して実行します。Linuxでは`which google-chrome`でパスを調べられます。ローカルのHTTPサーバーと一時的なSQLiteファイルを使い、権限別の保存、8件の同時再送、列追加と再起動後の読み戻し、応答消失時の結果照会を検証します。

```sh
node extensions/forge-playbooks/qa/live.mjs /path/to/chrome
```

`app`が`PASS`、`ui`が`BLOCKED`、`device`が`false`なら想定どおりです。画面幅390ピクセルのブラウザではスマートフォン実機と人によるレビューの証拠を用意できないため、判定保留が期待値になります。実際にAzureやAWSへ配備する試験は含みません。

## 別のプロジェクトへの導入

プラグインのフォルダで`npm pack`を実行してtgzアーカイブを作り、利用先のNode.jsプロジェクトにローカルファイルとして開発用に追加します。以下の例のパスは作成したtgzファイルの場所へ書き換えてください。npmレジストリへ公開する必要はなく、`forge`と`forge-pb`は別コマンドとして扱います。文中の`forge`はForge HarnessのCLIが`PATH`に通っている前提の書き方で、`forge-pb`は`npm exec -- forge-pb`でも実行できます。

```sh
npm pack
```

利用先のプロジェクトのルートで実行します。

```sh
npm install --save-dev --ignore-scripts /path/to/forge-playbooks-0.1.1.tgz
npm exec -- forge-pb inspect
```

## Codex / Claude Code

[Forge Harness](../../README.md) · [Codex](../../.agents/plugins/marketplace.json) · [Claude Code](../../.claude-plugin/marketplace.json)

ホストのCLIにプラグインを登録します。Forgeのフックは`codex`と`claude`のコマンドを拒否するため、`forge init`をしていないフォルダーで実行してください。`/path/to/forge-harness`はリポジトリの絶対パスに置き換えます。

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

`forge-pb skill draft --app orders`で下書きを確認し、保存する場合だけ`--write`を付けます。検出したファイル名やテスト名を手掛かりに作成した候補なので、実際の業務要件と照らし合わせてください。DRAFTは検証済みという意味ではありません。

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

[入力例と処理の順序](qa/harness.mjs)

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

取り込み時に別の変更も入ってコードが変わった場合、検証した版と取り込み後の版を照合して必要な検査を再実行します。1行目で表示された40桁を`MERGE_SHA`の位置に入れてください。従来のnpmプロジェクトに加えて、`package.json`を持たないプロジェクトでも、事前に定めたNode.jsやPythonの対応コマンドで試験でき、結果が空の場合は成功になりません。

```sh
git rev-parse HEAD
forge verify --change CHG-001 --merged-sha MERGE_SHA
```

### CLI の入力と出力

| コマンド | 入力と出力 |
|---|---|
| plan --input FILE | goal、project、skill、base（Gitの基点SHA）、paths、books、mode、必要ならindependent。影響、操作、前段階への依存を返す |
| revise --input FILE | goal、plan、bindings（checkとcoversの配列）、reason、observations、2回目からprevious。改訂案を返す |
| bridge --input FILE | goal、project、skill、plan、revision、state（forge plan show の結果）、gates。Forgeへ渡す選択文書を返す |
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
