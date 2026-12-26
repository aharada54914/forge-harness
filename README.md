# Forge Harness v6.0

[![CLI v6.0.0](https://img.shields.io/badge/CLI-v6.0.0-264b72)](package.json) [![TLA+ 仕様 9 件](https://img.shields.io/badge/TLA%2B_models-9-285c42)](formal/PROOF_REPORT.md)

**Overdrive Autonomous Verification Factory**

Forge Harness v6.0 は、Claude Code・OpenAI Codex・GitHub Copilot・Google Antigravity（`agy`）の 4 つの AI 開発環境で使える自律検証ハーネスです。実装担当の AI（ワーカー）にコードを直させ、別のベンダーの AI に独立レビューさせる自律ループ（`Overdrive`）を回しながら、すべてのテスト実行を OS サンドボックス（macOS Seatbelt / Linux `bwrap` / Windows 11 ProcessContainer）に閉じ込めます。さらに、わざと仕込んだバグ（ミュータント）でテストの検出力を証明し、着手から PR マージまでの全判断を変更台帳に記録します。

```sh
forge overdrive "注文合計に数量を反映する" --check "node --test test/order.test.ts"
```

AI エージェントに開発を任せると、テストを緩めて強引に合格させたり、古いコミットのテスト結果を使い回したり、仕様の曖昧な部分を勝手な思い込みで進めてしまう事故が起きます。Forge Harness は「目標と権限」を保ちながら、途中の判断と検証結果を変更台帳（`changes/CHG-NNN/`）に積み上げ、人が確認してマージした事実までを切り分けて記録します。別の AI ホストや翌朝のセッションから同じ変更を開いても、どこまで検証済みで何が未完了なのかを一目で把握できます。

| まず知りたいこと | 読む場所 |
| --- | --- |
| 手元の Git プロジェクトで試したい | [60秒クイックスタート](#quickstart) |
| AI にどう頼めばよいか、どのスキルが使われるか知りたい | [スキルの使い方（用途別ガイド）](docs/skills.md) |
| 自律ループがどこで止まり、どう再開するか知りたい | [Overdrive の進み方](#overdrive) |
| 業務ロジックの純粋化やレビュー負荷対策を知りたい | [Software Factory ループ](#software-factory) |
| 使っている AI ホストに組み込みたい | [ホスト別セットアップ](#hosts) |
| ハッシュ検証・台帳復旧・OS 隔離の仕組みを知りたい | [アーキテクチャ](docs/architecture.md) |
| コマンド・フラグ・終了コード・スキーマを引きたい | [リファレンス](docs/reference.md) |
| プロジェクトごとの検証手順を作りたい | [Forge Playbooks](extensions/forge-playbooks/README.md) |

## Forge Playbooks

Forge PlaybooksはForge Harnessと組み合わせて使える独立した開発支援プラグインです。クラウド、データ、アプリ、UI、リリースの5分野から今回確認する範囲を選び、プロジェクトごとの検証手順を作れます。pstack本体を改変する必要はありません。

当初の目標と権限を保ったまま、新しい事実に合わせて検証手順を変えられます。`forge plan show`で最新の版を読み、`forge plan revise`で変更理由と計画を登録してください。別の変更が先に登録された場合は最新版を読み直して計画を作り直し、登録後に再検証を行います。

```sh
npm ci
npm --prefix extensions/forge-playbooks ci --ignore-scripts
npm --prefix extensions/forge-playbooks run demo
node extensions/forge-playbooks/qa/harness.mjs .
```

[導入と使い方](extensions/forge-playbooks/README.md) · [検証計画の改訂](docs/reference.md#adaptive)

## 全体の仕組み

Forge Harness は、Node.js で TypeScript を直接実行します。導入時のビルドやトランスパイルは不要です。フックは既定で macOS・Linux・Windows のすべてが同じ Node ランチャーを使います。macOS / Linux では、C11 で書かれた軽量クライアント `forge-fast` を `forge build-fast` に続けて `forge manifest sync` で任意に導入できます。`forge-fast` はフックイベントを常駐デーモン（Warm Kernel Daemon）へ中継する高速化手段です。Mac での実測では、デーモンなしで `forge-fast` 48 ms・Node 82 ms、デーモンありで `forge-fast` 2.2 ms・Node 82 ms でした。JS/TS のコメント検査は npm パッケージ `typescript` を実行時に読み込むため、初回のみチェックアウト先で `npm ci` を実行します。[依存宣言](package.json)・[コメント検査の実装](src/security/anti-alibi.ts)

```mermaid
flowchart TD
    goal["目標と Exit Predicate (完了条件となるテストや数値目標)"]
    hosts["4 ホスト用アダプター (.claude / .codex / .github / .agents)"]
    hook["PreToolUse フック (既定は Node / 任意で C11 forge-fast)"]
    kernel["Warm Kernel Daemon (Unix peer UID / Win32 DACL pipe)"]
    cli["forge CLI"]
    ledger["Overdrive 状態機械と fenced epoch 台帳"]
    packs["ドメイン契約パック (DDD / SQL / Cloud)"]
    sandbox["OS サンドボックス (macOS Seatbelt / Linux bwrap / Windows 11 ProcessContainer)"]
    evidence["ミュータント検証済みゲートと別ベンダー AI の独立レビュー"]
    ready["READY_TO_SHIP (マージ待ち)"]
    shipped["DELIVERED (マージ・監査完了)"]
    views["読み取り専用の 7 ビュー (ダッシュボード)"]

    goal --> hosts --> hook
    goal --> cli --> ledger
    hook -->|"ツール実行前の検査"| evidence
    hook -.->|"forge-fast 導入時の RPC"| kernel -.-> evidence
    ledger --> packs --> sandbox --> evidence
    evidence --> ready -->|"人の承認とマージ確認"| shipped
    ledger --> views
    shipped --> views
```

この図は上から下へ、1 つの変更が完了するまでの流れを示しています。左側のルートでは、AI ホストがツールを呼び出す直前に `PreToolUse` フック（`forge-fast` を導入した場合は常駐デーモン経由）が気になる操作や判定できない入力を警告し、実行判断をホストに委ねます。右側のルートでは、`forge CLI` が変更台帳（`fenced epoch`：古いプロセスによる上書きを防ぐ通し番号付きの記録）を進め、OS サンドボックスでのテストと別ベンダー AI のレビューが揃った時点で `READY_TO_SHIP` へ進みます。

### sdd-forge・pstack との違い

Forge Harness v6.0 は、`sdd-forge` の仕様駆動の規律と、`pstack` の実践的なプレイブックを取り込み、実行速度と安全性の境界を強化しています。速度比較は同一の Orders サンプルを使い、Forge Harness と `sdd-forge` の実測値を並べています。[設計時の比較](docs/spec/specs/09-sdd-forge-diff-and-nfr.md)・[ベンチマーク生データ](benchmarks/latest-report.json)

| 観点 | sdd-forge | pstack | Forge Harness v6.0 |
| --- | --- | --- | --- |
| 作業の入口 | 仕様、タスク、品質ゲート | モードと用途別プレイブック | 目標と実行可能な完了条件（`Exit Predicate`） |
| 同一入力の差分 QA 速度 | 828.40 ms（Orders 基準値） | ベンチ対象外 | 7.59 ms（109.12 倍高速、任意の `forge-fast` 使用時） |
| ホストごとのツール名 | ホスト別に個別設定 | 対応表または生成時置換 | 設定ファイルの生成時に書き込むため、実行時の変換は不要 |
| OS 隔離 | 本番 CLI のフックを起動 | 各ホストの実行環境に依存 | macOS Seatbelt / Linux `bwrap` / Windows 11 ProcessContainer。入れ子の子プロセスも親の制限を継承 |
| 状態の正本 | 仕様・タスク単位の成果物 | プレイブックごとの記録 | `linkSync` で確定したエポック記録と 1 つ前の記録ハッシュの連鎖 |
| 言い訳コメント・未承認の抑制 | 品質監査で検出 | `comment-auditor` レビュー | JS/TS・Python・Go・Rust・PowerShell・SQL の字句検査＋基点 `CODEOWNERS` に紐付く署名付き免除 |
| レビューの独立性 | 実装とゲートの役割分離 | 別セッション・複数モデル | `anthropic` / `google` / `openai` の系統を判別し、実装担当との独立性を機械判定 |
| 検証の厚み | 受入基準に沿ったテスト | 変異テストや形式検証スキル | カーネルの TLA+ 8 モデル、縮小付きプロパティテスト 68 件 |

<a id="software-factory"></a>

## Software Factory ループ（業務ロジックの純粋化とレビュー負荷の制御）

AI エージェントが大量の PR を高速に生成できるようになると、2 つの新しい問題が起きます。1 つ目は、状態遷移のロジックが画面・API・SQL に散らばり、仕様とコードの食い違いを人間が追えなくなる問題です。2 つ目は、仕様の細かな確認のたびに作業が止まったり、未レビューの PR が山積みになって人間の判断力が追いつかなくなる問題です。

Forge Harness v6.0 は、この 2 つの問題を次のループで解決します。

```mermaid
flowchart TD
    yaml["domain/domain.yaml (業務状態の正本)"]
    sc["forge domain model-check (AG EF Terminal 到達性検証)"]
    cg["forge domain codegen (純粋 Reducer と判別共用体を生成)"]
    ab["forge domain audit-boundary (I/O 混入と未定義遷移を AST 検出)"]
    adr["assumptions.yaml (Mini-ADR で仮決定し自律継続)"]
    wip["maxReviewWip (未レビュー PR の上限で流量制御)"]
    brief["forge brief (図解付き PR ガイドを生成)"]

    yaml --> sc --> cg --> ab
    ab --> adr --> wip --> brief
```

まず `domain/domain.yaml` に業務の状態と遷移を書き、`forge domain model-check` で `AG EF Terminal` を検査します。途中離脱を含むどの到達可能状態からでも、少なくとも 1 つの終了状態へ進む経路が残っているかを調べます。終了状態に進めない行き止まりを検出できますが、無限ループに入らないことまでは保証しません。次に `forge domain codegen` で副作用のない純粋関数（Reducer）を生成し、`forge domain audit-boundary` が TypeScript の構文木（AST）を走査して、純粋領域への DB・HTTP 呼び出しの混入や、定義ファイルにない勝手な状態変更を弾きます。

仕様に曖昧な点が見つかっても、取り返しがつく判断なら `assumptions.yaml`（Mini-ADR）に仮決定と代替案を記録して実装を止めずに進め、取り返しがつかない判断（データ削除や課金仕様など）だけを人間へ止めます。また、`forge-manifest.json` の `execution.maxReviewWip` で未レビューの PR 数を制限してレビュー待ちの渋滞を防ぎ、最後に `forge brief` が変更の意図・影響範囲・仮決定一覧を 1 ページにまとめた PR ガイドを出力します。

<a id="quickstart"></a>

## 60秒クイックスタート

ここでは、手元の Git プロジェクトに Forge Harness のフックを入れ、隔離環境の診断と最初の変更登録を行う手順を示します。

**1. Forge Harness のリポジトリで CLI を準備します。**
対応する Node.js は 24 系（24.22.3 以降）、26 系（26.13.1 以降）、または 28 以降です。Linux で OS 隔離を使うには、`--bind-fd` と `--ro-bind-fd` に対応した `bubblewrap` 0.10.0 以降（Ubuntu 24.04 の `0.9.0-1ubuntu0.1` 以降などバックポート版を含む）、非特権ユーザー名前空間、seccomp が必要です。

```sh
npm ci
npm link
forge --version
```

`npm link` は、このチェックアウトの `forge` を `PATH` から使えるようにします。グローバル領域に書き込めない環境では実行せず、以降の `forge` を `node /path/to/forge-harness/bin/forge.mjs` に読み替えます。

**2. Codex と Claude Code はユーザー単位で一度だけ設定します。**

```sh
forge plugin install --only claude,codex
```

使うホストだけ指定できます。Codex で `/hooks` を開き、Forge プラグインの PreToolUse、PostToolUse、Stop の内容を確認して承認します。各ホストを再起動すると、プロジェクト用の Forge 設定がない Git リポジトリでも、この登録を使って Overdrive を開始・再開できます。ホスト自体によるフォルダーの信頼確認は別に行われます。

ユーザー単位のフックは、Forge のプロジェクト設定か変更台帳がある作業場所で動きます。それ以外ではホストの権限設定に従い、Forge は操作を制限しません。プロジェクトごとの初期設定を省いても、Overdrive が最初の変更を登録すると警告と記録が始まります。Claude Code から `codex exec`、Codex から `claude -p` を呼び出せます。`rtk proxy` 経由でも同じです。各 CLI の認証と実行権限は引き続き必要です。

Forge はコマンドを拒否しません。`npm`、別の作業場所での Git 操作、プロジェクトへの送信、未知のツールも同じ扱いです。判定できない場合は `HOOK_UNINSPECTED` を標準エラーに出します。警告履歴はユーザー別の `~/.forge/hook-warnings.jsonl` に時刻・ホスト・コードだけを追記します。記録できない場合も実行は続きます。[フックの動作と更新方法](docs/reference.md#pretooluse-フックの実行条件)

初回コミット済みの対象プロジェクトで次を実行します。
テストコードとミュータント定義（`.mutations`）はプロジェクト側で用意します。すぐ試したい場合は、テストとミュータントが揃った Orders サンプルを参照してください。[Orders サンプル](examples/pilot-trial/run-pilot.ts)

```sh
forge doctor --json
forge doctor --isolation-preflight --json
```

`forge doctor --json` の `activeHookLauncher` が、既定の `node-esm`（`forge-fast` を導入した場合は `native-c`）であることを確認します。`forge doctor --isolation-preflight --json` で `ok` が `true` で、`issues` が空なら隔離環境は正常です。既に `forge init` 済みの場合は引き続きプロジェクト設定を検証します。設定の破損やフックの無効化はエラーになります。プロジェクト用ファイルを生成する場合や Copilot、Antigravity を使う場合は `forge init` を実行します。

**3. 小さな変更を 1 件、最後まで通します。**
外部の AI は使いません。次の例は、合計に数量が入っていない注文計算を直します。自分のプロジェクトで試すときは、ファイル名とチェックを読み替えてください。

まず、直す前のコードとテストを用意します。次の 3 つのファイルを作ってください。

`package.json`

```json
{ "name": "orders", "private": true, "type": "module", "scripts": { "test": "node --test test/order.test.js" } }
```

`src/order.js`

```js
export const total = lines => lines.reduce((sum, line) => sum + line.price, 0);
```

`test/order.test.js`

```js
import assert from 'node:assert/strict';
import test from 'node:test';
import { total } from '../src/order.js';

test('quantity is part of the total', () => {
  assert.equal(total([{ price: 100, quantity: 3 }]), 300);
});
```

コミットしてから、機能ブランチで変更を登録します。`--check` には、完了の条件になるテストのコマンドを書きます。

```sh
git add -A
git commit -m "Add the order total and Forge"
git switch -c fix-order-total
forge change "注文合計に数量を反映する" --change CHG-001 --kind bugfix --check "npm test"
npm test
```

最後の `npm test` は失敗します。直す前にテストが失敗することを、ここで確かめます。次に、コードを直し、ミュータント定義を置きます。AI エージェントは `.mutations` を書けないので、このファイルは人が作ります。

`src/order.js`

```js
export const total = lines => lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
```

`.mutations`

```json
{"id":"quantity-ignored","gate_id":"order-total","check_command":"npm test","path":"src/order.js","find":"line.price * line.quantity","replace":"line.price","test":"test/order.test.js","title":"quantity is part of the total","expected":"KILLED"}
{"id":"syntax-control","gate_id":"order-total","check_command":"npm test","path":"src/order.js","find":"line.price * line.quantity","replace":"line.price * (","test":"test/order.test.js","title":"quantity is part of the total","expected":"INVALID_MUTANT"}
```

コミットしてから、テストの検出力を測り、検証します。

```sh
git add -A
git commit -m "Multiply the price by the quantity"
forge gate-calibration
forge verify --change CHG-001
```

`.mutations` の 1 行目は、わざと戻すバグです。`check_command` は `--check` と同じ文字列にします。`package.json` に `test` スクリプトがあるプロジェクトでは、`npm test` の行も必要です。2 行目は構文エラーで、壊れたファイルを「バグを検出した」と数えないための対照です。

`forge verify` が `"code": "VERIFIED"` を返せば完了です。ブランチを push し、PR を確認してマージします。校正のあとにファイルを変えると校正は無効になるので、`forge gate-calibration` からやり直します。同じ内容をコミットするだけなら、校正は有効なままです。

**4. 自律ループで使うときは、目標と完了条件（`Exit Predicate`）を登録します。**
未使用の変更 ID（例：`CHG-001`）を指定します。ここからは、実装担当とレビュー担当の AI が別々に必要です。

```sh
forge overdrive "注文合計に数量を反映する" --change CHG-001 --check "node --test test/order.test.ts"
```

既定のリスク段階は `tier-1` です。仕様レビューがまだ提出されていないため、コマンドは `SPEC_EVALUATING` の状態で一時停止し、仕様レビューの証跡を要求します。`forge overdrive` 自体はコードの書き換えやレビュー生成を行わず、実装担当 AI とレビュー担当 AI の作業を台帳で管理します。

```sh
forge eval --phase spec --change CHG-001 --print-inputs
forge status --json
```

### 注文金額の修正を最後まで通す流れ

パイロット検証では、「単価だけを足す案」と「単価に数量を掛ける案」を同じテストで比較し、修正案 `extend-line-price` を採用しました。自分のプロジェクトで同じ流れを回す手順は次のとおりです。`candidates.json` と `findings.json` の書式は [実験コマンド](docs/reference.md#experiments) にあります。

まず仕様レビューを通してから、候補の比較（`compare`）とバグ再現の確認（`prove-findings`）を実行します。下の例は Gemini が実装担当、ログイン済み Codex がレビュー担当です。`--allow-model-cli` で外部モデル CLI を使い、`--review-file` で受入テストを追加で渡します。

```sh
forge eval --phase spec --change CHG-001 --author-model gemini-4-neon-high --allow-model-cli --review-file test/order.test.ts
forge overdrive --resume CHG-001
forge compare "数量を含む価格計算はどちらか" --candidates candidates.json --change CHG-001
forge prove-findings --findings findings.json --change CHG-001
```

実装担当 AI が `IMPLEMENTING` 状態で修正を適用し、機能ブランチにコミットします。修正前にバグが再現すれば `prove-findings` は終了コード `1` を返します。コミット後に `overdrive --resume` を呼ぶと、許可証（`autonomy_grant`）が古いコミットに紐付いているため `BLOCKED` になります。新しいコミットに対して次の順で検証とレビューを取り直します。

```sh
forge overdrive --resume CHG-001
forge unblock CHG-001 --reverify
forge gate-calibration
forge verify --change CHG-001 --force
forge eval --phase gate --change CHG-001 --author-model gemini-4-neon-high --allow-model-cli
forge prove-findings --findings findings.json --change CHG-001
forge reconcile --prepare --change CHG-001
forge overdrive --resume CHG-001
```

最後に `forge brief` で PR ガイドを作り、`forge trail-audit` で判断記録と実装ログの整合性を監査し、`forge dashboard --serve` で 7 ビューを確認します。

```sh
forge brief CHG-001
forge trail-audit CHG-001 --transcript implementation.jsonl --reviewer-model gpt-6.2-sol
forge dashboard --serve
```

パイロット検証では Claude の利用上限に達した後、Gemini が実装担当、Codex Sol が仕様とゲートのレビュー担当を務めました。2 親マージを確認して `DELIVERED` に到達し、最終の `trail-audit` で判断記録 10/10 行すべてが `VERIFIED` となりました。[パイロットの実行記録](reports/pilot-trial-report.json)

<a id="overdrive"></a>

## Overdrive の進み方（15 状態のライフサイクル）

Overdrive は「取り返しがつく作業は自動で進め、取り返しがつかない境界や同じ失敗の繰り返しだけで止める」状態機械です。

### 通常の変更と緊急修正

```mermaid
flowchart TD
    INIT --> SCOPING
    SCOPING -->|tier-1 / tier-2| SPEC_EVALUATING
    SCOPING -->|tier-0| SPEC_APPROVED
    SPEC_EVALUATING -->|仕様レビュー合格| SPEC_APPROVED
    SPEC_APPROVED --> IMPLEMENTING
    IMPLEMENTING --> SELF_CHECKING
    SELF_CHECKING -->|検証合格| EVALUATING
    SELF_CHECKING -->|tier-0 合格| READY_TO_SHIP
    EVALUATING -->|独立評価合格| READY_TO_SHIP
    READY_TO_SHIP -->|マージ確認| DELIVERED
    INIT -->|緊急修正| HOTFIX_EXPEDITED
    HOTFIX_EXPEDITED --> RECONCILING
    RECONCILING -->|事後検証完了| RECONCILED
```

### 停止・結果不明・失敗からの復帰

```mermaid
flowchart TD
    BLOCKED -->|仕様承認前| SCOPING
    BLOCKED -->|通常の再検証| SELF_CHECKING
    BLOCKED -->|緊急修正の再検証| RECONCILING
    UNKNOWN -->|通常の結果確認| SELF_CHECKING
    UNKNOWN -->|緊急修正の結果確認| RECONCILING
    FAILED -->|再起票| SCOPING
```

| 状態 | 条件 | 再開方法 |
| --- | --- | --- |
| `BLOCKED` | 同一ゲートで 2 回失敗（`PREMISE_ATTACK_REQUIRED`）、不可逆な操作（`IRREVERSIBLE_BOUNDARY_PAUSE`）など | 原因を解消し、`forge unblock CHG-001 --reverify` |
| `UNKNOWN` | 外部への副作用が未確定 | 対象環境で結果を照会 |
| `FAILED` | 回復不能な失敗 | 原因を修正して再起票 |

[全 15 状態の遷移表](src/pure/transitions.ts)

### 同じゲートで 2 回失敗したときの解除手順

同じテストゲートで 2 回連続して失敗した場合、同じ前提のままパッチを当て続けても堂々巡りになります。Forge Harness は `PREMISE_ATTACK_REQUIRED` で停止し、`forge diagnose --attack-premise` で「何を前提にしていたのか」を検証用コマンド（`--probe`）で確かめることを要求します。

```sh
forge diagnose "数量の扱いが期待と違う" --attack-premise --change CHG-001 --gate order-pricing --premise "テストは複数個の明細を読む" --probe "node --test test/order.test.ts"
```

`--gate` には、`changes/CHG-001/evidence/verify.json` の `failed_gate_id` を指定します。別の名前では、診断が成功しても失敗回数が残り、解除できません。前提が正しかったかどうかは、終了コードではなく `findings` の `PREMISE_HELD`（正しい）か `PREMISE_FALSIFIED`（誤り）で確認します。

結果をもとにコードを直してコミットし、次の順で検証をやり直します。

```sh
forge overdrive --resume CHG-001
forge unblock CHG-001 --reverify
forge gate-calibration
forge verify --change CHG-001 --force
forge overdrive --resume CHG-001
```

- 最初の `overdrive --resume` は、新しいコミットを見つけて `AUTONOMY_GRANT_STALE`（終了コード `2`）で止まります。この操作で状態が `BLOCKED` になり、`unblock` を実行できます。先に `unblock` を実行すると `NOT_BLOCKED` で止まることがあります。
- `BLOCKED` に入ると許可証（`autonomy_grant`）は失効します。`unblock --reverify` は隔離環境と完了条件を再確認し、仕様承認前なら `SCOPING`、承認済みの通常変更なら `SELF_CHECKING` へ戻します。
- `tier-1` と `tier-2` では、最後の `overdrive --resume` の前に、独立レビュー（`forge eval --phase gate`）と `forge prove-findings` も取り直します。

### 不可逆な操作とマージ後の完了記録

共有ブランチへのマージ、クラウド環境への適用、サンドボックス外の DB への書き込みは、`--irreversible` 境界として一時停止します。準備が整っていれば状態は `READY_TO_SHIP` のまま保たれます。

```sh
forge ship --change CHG-001 --dry-run
```

`forge ship` は既存の PR を確認し、なければ `gh` コマンドで PR を作成します。人間がレビューしてマージした後は、マージコミットの SHA を調べ、表示された 40 桁を `MERGE_SHA` の位置に入れて記録します。

```sh
git rev-parse main
forge overdrive --resume CHG-001 --merged-sha MERGE_SHA --target-branch main
```

対象ブランチの履歴・検証済みファイルツリー・監査証跡が一致すると、状態が `DELIVERED` に確定します。[配送判定の実装](src/overdrive/engine.ts)

## 変更台帳と証跡のデータ構造

Forge Harness は、1 つの変更にまつわる目標・状態・判断・検証結果をすべて対象リポジトリの `changes/CHG-NNN/` 以下に保存します。

```mermaid
erDiagram
    CHANGE_REQUEST ||--|| WORKFLOW_RUN : "1変更につき実行を管理"
    WORKFLOW_RUN ||--o{ EPOCH : "確定した状態を通し番号で連鎖"
    WORKFLOW_RUN ||--o{ MINI_ADR : "仮決定と人間判断を記録"
    WORKFLOW_RUN ||--o{ VERIFY_RECEIPT : "テストとレビューの証跡を保持"
    WORKFLOW_RUN ||--o| PR_BRIEF : "人間向け PR ガイドを生成"
    CHANGE_REQUEST }o..o{ DOMAIN_GRAPH : "業務モデルを参照"

    CHANGE_REQUEST {
        string change_id PK "change.yaml の変更 ID"
        string exit_predicate "exit-predicate.json の完了条件"
        string risk_tier "tier-0 / tier-1 / tier-2"
    }
    WORKFLOW_RUN {
        string run_id PK "state.json の実行 ID"
        string state "現在の 15 状態"
        string head_sha "許可証に紐付く Git コミット"
    }
    EPOCH {
        int fencing_token "古いプロセスの上書きを防ぐ通し番号"
        string prev_epoch_sha256 "1つ前のエポック記録全体の JCS ハッシュ"
    }
    MINI_ADR {
        string adr_id PK "assumptions.yaml の仮決定 ID"
        string provisional_choice "AI が選んで続行した仮決定"
        string human_choice "人間が承認または覆した最終判断"
        string status "provisional / accepted / overridden / blocked"
    }
    VERIFY_RECEIPT {
        string worktree_digest "検証開始時のファイル内容ハッシュ"
        string mutations_sha256 "ミュータント定義のハッシュ"
        string evaluator_family "レビュー AI のベンダー系統"
    }
    DOMAIN_GRAPH {
        string lock_proof_sha256 "domain.yaml 固定時のハッシュ"
        string terminal_states "終了状態の一覧"
    }
    PR_BRIEF {
        string change_id "対象の変更 ID"
        string path "changes/CHG-NNN/brief.md"
    }
```

この ER 図は、変更台帳を構成するファイル同士の繋がりを表しています。中心にある `WORKFLOW_RUN`（`state.json`）は、改ざん防止の連鎖を持つ `EPOCH`（`.epochs/epoch-*.json`）から毎回復元できます。ファイル内容にはバイト列の SHA-256、JSON データには JCS（キー順や空白を揃えて同じ内容なら必ず同じハッシュ値になる RFC 8785 正規化方式）の SHA-256、Git の履歴にはコミット ID を使い分けます。[ハッシュ紐付けの詳細](docs/architecture.md#digests)

| 確認したい内容 | 対象プロジェクト内のパス |
| --- | --- |
| 変更の目的、影響範囲、ロールバック手順 | `changes/CHG-NNN/change.yaml` |
| 完了条件となるテストコマンドや数値目標 | `changes/CHG-NNN/exit-predicate.json` |
| 確定した状態と 1 つ前のエポック記録への連鎖 | `changes/CHG-NNN/.epochs/epoch-<20桁>.json` |
| 現在の状態のサマリー（エポックから投影） | `changes/CHG-NNN/state.json` |
| 判断理由と実行 ID の一覧 | `changes/CHG-NNN/decisions.tsv` |
| 仕様の仮決定と人間による解決記録（Mini-ADR） | `changes/CHG-NNN/assumptions.yaml` |
| 仕様・テスト・ゲート・再現検証・統合準備の証跡 | `changes/CHG-NNN/evidence/` 内の各 JSON |
| 人間レビュー用の図解付き PR ガイド | `changes/CHG-NNN/brief.md` |
| ミュータント定義とゲート校正の結果 | `.mutations` と `.forge/evidence/gate-calibration.json` |

<a id="hosts"></a>

## ホスト別セットアップ

`forge init` と `forge manifest sync` は、対象プロジェクトに 4 ホスト分の設定ファイルを生成します。`forge plugin install` は、各ホスト CLI に Forge プラグインを登録します。使いたいホストだけ `--only` で絞り込めます。`--dry-run` で実行予定を確認し、`--stage-only` で登録直前のファイル生成だけを試せます。

```sh
forge plugin install --only claude,codex,copilot,agy --dry-run
forge plugin install --only claude,codex,copilot,agy --stage-only
forge plugin install --only claude,codex,copilot,agy
```

<details><summary><strong>Claude Code</strong></summary>

```sh
forge plugin install --only claude
forge doctor --isolation-preflight --json
```

内部では `claude plugin marketplace add` と `claude plugin install` を呼び出します。別途 `forge init` を実行した場合はプロジェクト側に `.claude/settings.json`（フック）、`.claude/agents/`（役割定義）、`.claude/skills/`（スキル）が生成されます。対象ツールが呼ばれる直前に `PreToolUse` フックが動き、必要に応じて警告を出します。

`.claude/settings.json` には、シェルコマンドから書き込ませないファイルの一覧（`sandbox.filesystem.denyWrite`）も入ります。Claude Code のサンドボックスを有効にすると、OS がこの一覧を強制します。既定では無効です。有効にする前に、[アーキテクチャ解説の「Claude Code のサンドボックス」](docs/architecture.md)で制限を確認してください。

</details>

<details><summary><strong>OpenAI Codex</strong></summary>

```sh
forge plugin install --only codex
forge doctor --isolation-preflight --json
```

プラグインに `.codex/hooks.json` と `.codex/agents/*.toml` が含まれます。初回は `/hooks` を開き、生成されたランチャーと引数を確認して信頼を承認してください。ランチャーを再生成したあとも `forge doctor --isolation-preflight --json` で異常がないか確認できます。

</details>

<details><summary><strong>GitHub Copilot（CLI・VS Code・Cloud Agent）</strong></summary>

```sh
forge plugin install --only copilot
forge manifest sync --check
```

インストーラーは `copilot` CLI を呼び出します。リポジトリには `.github/hooks/forge-hooks.json`、`.github/agents/*.agent.md`、`.github/copilot-instructions.md` を生成します。VS Code や Cloud Agent のようにローカル CLI と実行環境が異なる場合は、その環境内でフック登録と警告が効いているかを確認してください。Cloud Agent にはローカルのバイナリパスや信頼設定は引き継がれません。

</details>

<details><summary><strong>Google Antigravity（agy）</strong></summary>

```sh
forge plugin install --only agy
forge doctor --isolation-preflight
```

`agy plugin install` でホスト用バンドルを登録します。プロジェクト側では `.agents/hooks.json` と `.agents/agents/` を使います。Antigravity の PreToolUse は終了コード `0` と `{"decision":"allow"}` を返します。[フック応答の実装](src/security/hook-guard.ts)

</details>

<details><summary><strong>Linux（bubblewrap）の要件</strong></summary>

Linux で OS サンドボックスを有効にするには、次の 3 つが必要です。

- `--bind-fd` と `--ro-bind-fd` に対応した `bubblewrap` 0.10.0 以降（Ubuntu 24.04 の `0.9.0-1ubuntu0.1` 以降など、両オプションをバックポートした配布パッケージを含む）
- 非特権ユーザー名前空間（unprivileged user namespaces）が有効であること
- seccomp が利用可能であること

確認は `forge doctor --isolation-preflight --json` で行えます。

</details>

<details><summary><strong>Windows（Windows PowerShell 5.1・PowerShell 7）</strong></summary>

Forge Harness のリポジトリで依存パッケージを入れます。

```powershell
cmd /c npm ci
```

対象プロジェクトのルートディレクトリで実行します。`C:\path\to\forge-harness` は Forge Harness の場所に置き換えます。

```powershell
node C:\path\to\forge-harness\bin\forge.mjs init
node C:\path\to\forge-harness\bin\forge.mjs doctor --json
node C:\path\to\forge-harness\bin\forge.mjs doctor --isolation-preflight --json
```

Windows ネイティブ環境では、Node.js 製ランチャーと DACL で保護された名前付きパイプ（named pipe）を使います。生成された PowerShell ランチャーは PreToolUse で起動に失敗しても警告を出して正常終了します。Windows PowerShell 5.1 は PowerShell 7 と既定の文字コードが異なり、日本語環境の CP932 経由では非 ASCII 文字が化ける場合があります。

Windows 11 で隔離が必要なコマンドは Microsoft MXC の ProcessContainer を使用します。WSL は不要です。x64 または ARM64 の Node.js を使用し、Windows Update で [Microsoft の対応ビルド](https://github.com/microsoft/mxc/blob/main/docs/backends/process-container/os-version-support.md) に更新してください。`forge doctor --isolation-preflight --json` は初期化したプロジェクト内で実行します。テストプロセスが一時領域に書けること、検証用ファイルの読み出しと作業ツリーへの書き込みが拒否されることを確認します。OS が隔離を提供できない場合、自律実行は停止します。

**600文字のパスでの起動**　ローカル NTFS 上の Forge と既存のプロジェクトに、短い場所から PowerShell で次のようにアクセスできます。最初に、Forge とプロジェクトの短いパスをそれぞれ表示します。例のパスは実際の絶対パスに置き換えます。この 2 つは依存パッケージのインストール前に実行できます。

```powershell
node 'C:\長いインストール先\forge-harness\bin\forge.mjs' windows-path 'C:\長いインストール先\forge-harness'
node 'C:\長いインストール先\forge-harness\bin\forge.mjs' windows-path 'C:\長い作業先\project'
```

表示された Forge の短いパスを作業フォルダーにして実行します。プラグインは利用するホストだけに導入します。

```powershell
cmd /c npm ci
node .\bin\forge.mjs plugin install --only claude
node .\bin\forge.mjs plugin install --only codex
```

表示されたプロジェクトの短いパスを作業フォルダーにして実行します。`C:\short\forge` は Forge の短いパスに置き換えます。診断の前に、各ホストでプロジェクトの信頼とフックの有効化を確認してください。

```powershell
node 'C:\short\forge\bin\forge.mjs' init .
node 'C:\short\forge\bin\forge.mjs' doctor --isolation-preflight --json
```

`windows-path` は必要に応じて `%LOCALAPPDATA%\ForgeHarness\paths` にジャンクションを作ります。元の場所にファイルを残し、リンクを再利用する際は接続先を確認します。Node.js、Git、TEMP、LOCALAPPDATA は短いパスを使います。PowerShell やエディタも短縮先から起動してください。単一ファイル名の長さ、UNC、外部ツールの制限は変わりません。Git for Windows ではルート自体が長いと `git status` や `git commit` が失敗することがあります。Git 操作を含む開発には短いルートを使い、その下の長いファイル名には `git config --local core.longpaths true` を設定してください。[検証結果とスキップ24件の内訳](docs/windows-verification.md)

**Windows の通常 CI** は PR ごとに Windows Server x64 で PowerShell 5.1 と 7、Windows 11 ARM64 で OS 隔離と Overdrive を検証します。

**マシン不足で落ちた CI** は自動で再実行されます。GitHub が実行用マシンを割り当てられずに打ち切ったジョブだけが対象で、`Rerun unassigned jobs` が CI の終了時と 30 分ごとに確認し（定期実行は GitHub の都合で遅れることがあります）、1 つの実行につき最大 5 回まで再実行します。一度でも動き始めたジョブの失敗は再実行しません。

**Windows 11 Intel x64 の CI** は Windows のインストールと更新に時間がかかるため、通常の PR では実行しません。必要な場合は次のいずれかで起動します。

- 既定ブランチでは GitHub Actions の `Windows 11 Intel x64 verification` から `Run workflow` を選びます。
- PR ではリポジトリ所有者が同じリポジトリから `main` 向けに、タイトルの先頭に `[intel-ci]` を付けて作成します。既存 PR はタイトル変更後に次のコミットをプッシュするか、PR を再オープンすると起動します。以後のプッシュで再実行を止めるには、この接頭辞を外します。

Intel ジョブがスキップされた場合、Intel 環境での動作は未検証です。

既定の実行先は GitHub Actions の Intel Mac です。Windows 11 Enterprise 26H2 x64 の公式評価版を起動します。インストールと Windows Update には QEMU のソフトウェアエミュレーションを使います。電源を切った後、同じディスクを Intel Mac のハードウェア仮想化で起動して検証します。ゲスト側で Windows 11 クライアント、Intel CPU、64 ビットの OS と Node.js を確認し、対象コミットでプラグインのインストール、フックの通常応答・警告、MXC による隔離、Overdrive をテストします。セットアップの進行状況はゲストが書き込む FAT ボリュームで確認できます。

専用の Windows 11 Intel x64 ランナーを使う場合は、Windows Update と Git のインストールを済ませ、Settings → Actions → Runners で登録します。リポジトリ変数 `FORGE_WINDOWS_11_INTEL_RUNNER` に専用ラベルを設定すると、そのマシンで検証します。Windows 上で同じ検証を実行するコマンドは `./.github/workflows/scripts/windows-11-intel.ps1` です。どちらの実行方法も WSL や Azure 契約は不要です。

**Azure の Windows 11 26H2 Intel x64 で検証する場合**は、専用 VM にローカル標準ユーザーでサインインし、テストが終わるまでセッションを維持します。Azure Run Command は SYSTEM で起動し、テストは標準ユーザーの対話セッションで実行します。SYSTEM で直接 MXC を起動すると DLL 初期化エラー `0xC0000142` が発生する場合があります。

1. MicrosoftWindowsDesktop の `windows-11:win11-26h2-ent`（ビルド 26300.9550 以降）を使用します。VM に `forge-intel-ci` タグを付け、マネージド ID や本番データを置かず、テスト専用にします。
2. GitHub の環境 `windows-11-intel` を既定ブランチに制限します。Azure 側でこのリポジトリの当該環境に限定した OIDC 信頼を設定します。実行 ID には対象 VM の読み取りと Run Command の読み書きのみを許可します。
3. 環境変数として `AZURE_CLIENT_ID`、`AZURE_TENANT_ID`、`AZURE_SUBSCRIPTION_ID`、`AZURE_RESOURCE_GROUP`、`AZURE_VM_NAME` を設定し、Actions の `Azure Windows 11 Intel x64` で `Run workflow` を選びます。

Azure CLI にログインした Linux からも、同じ VM に対して `AZURE_RESOURCE_GROUP`、`AZURE_VM_NAME`、`GITHUB_REPOSITORY`（公開リポジトリの owner/name）、`FORGE_TEST_SHA`（40 桁）を設定し、`bash .github/workflows/scripts/windows-11-azure.sh` で実行できます。対象 SHA とゲストの成功記録が一致したときだけ合格です。ワークフローは既存 VM を使い、課金の停止や VM の削除は行いません。

Azure ではプラグイン、フック、OS 隔離、Overdrive の確認に続いて `npm test` を実行します。Windows x64 の検証記録で、有効なミュータントが16件以上あり、すべて検出されたことを確認します。Node 版フックは全 OS で変異させます。Windows では PowerShell の登録も変異させ、Linux と macOS では任意の C 版ランチャーとその登録も検証します。

Windows の MXC 内でさらに MXC を起動すると、`0x800706D9` で拒否されることがあります。プロジェクトの `npm test` には通常のテストを登録し、`forge gate-calibration` はデスクトップから別に実行してください。各テストは個別の読み取り専用コンテナで実行されます。

**実際の AI によるレビュー**は個人の認証情報を使うため、CI の対象外です。信頼できる Windows x64 環境で Claude Code と Codex にサインインし、次のコマンドをリポジトリのルートから実行します。

```powershell
node .github/workflows/scripts/windows-live-review.mjs --preflight
node .github/workflows/scripts/windows-live-review.mjs --live
```

`--preflight` はログイン状態を調べます。未認証なら終了コード 78 を返します。`--live` は両サービスの利用枠を消費します。一時リポジトリのサンプルについて Claude が修正仕様を書き、Forge の `eval` が Codex にレビューを依頼します。別ベンダーによる合格判定、入力のハッシュ、レビュー前後の作業ツリーの一致を確認します。

</details>

## 多層防御の流れ（1 回のツール実行から独立レビューまで）

Forge Harness は 1 つのチェックに頼らず、フック・OS 隔離・ミュータント検証済みテスト・別ベンダー AI レビューの 4 層で守ります。

```mermaid
sequenceDiagram
    participant H as AI ホスト
    participant F as PreToolUse フック
    participant K as 常駐カーネルデーモン
    participant B as OS サンドボックスと親 broker
    participant G as ミュータント検証済みテストゲート
    participant W as 実装担当 AI (例: Claude / Gemini)
    participant R as 独立レビュー AI (別ベンダー系統)

    H->>F: ツール名と実行予定のコマンド
    F->>K: ホスト設定を固定して安全性を判定
    opt 検出事項があるか判定できない場合
        K-->>H: 警告を出して記録
    end
    opt Forge が実行する検証コマンド
        H->>B: 隔離環境でテストを実行 (runSandboxedCommand)
        B->>B: 子プロセスの権限が親の範囲内か照合
        B->>G: ネットワーク・機密ファイルを遮断して実行
        G-->>H: 終了コードと検証結果ハッシュを返却
    end
    W->>H: 修正コミットを提出
    H->>R: 読み取り専用のレビュー入力を送信
    R-->>H: 観点別判定とモデル系統を記録
```

このシーケンス図は左から右へ、防御の層が順番に働く様子を示しています。`PreToolUse` は警告と記録だけを行います。Forge がテストを実行するときは、OS サンドボックスと親 broker が権限を絞った上で、ミュータントテストで検出力を証明済みのゲートを実行します。最後に、実装担当とは別ベンダーのレビュー AI が読み取り専用で結果を審査します。

## 目的別の機能一覧

AI への頼み方の例と、用途ごとの進み方・止まる場面は[スキルの使い方](docs/skills.md)で説明しています。

| やりたいこと | 使うスキル・コマンド・役割 | 残る証跡 |
| --- | --- | --- |
| 依頼に合う作業の型とスキルを選ぶ | `forge-mode` / `forge route` | 選んだ型、理由、使うスキルの一覧 |
| 変更した言語に合わせて検証する | `forge-gate` と `forge-verify-*`（TypeScript・Web・Python・Go・Rust・スクリプト） | 実行件数、検出した欠陥、未検証の範囲 |
| 着手前に影響範囲とテスト漏れを調べる | `forge-workflow` / `forge impact --check` | `affected_layers` と `missing_tests` |
| 完了条件を固定し仕様をレビューする | `forge overdrive` / `spec-reviewer-a` | `exit-predicate.json` と `eval-spec.json` |
| 業務モデルを固定し純粋 Reducer を生成する | `forge-domain` / `forge domain codegen`・`audit-boundary` | `domain/domain.yaml` の `lock_proof` と AST 診断 |
| 仕様の仮決定を記録して止めずに進める | `forge adr record`・`resolve`・`reconcile` | `changes/CHG-NNN/assumptions.yaml` |
| 複数の設計案を並べて比較する | `forge compare` | 候補ごとの合否・差分サイズ・勝者 |
| 疑わしい挙動をテストで再現させる | `adversary-breaker` / `forge prove-findings` | `run_proof` と未再現件数 |
| 言い訳コメントや未承認の警告抑制を探す | `comment-auditor` / `forge check-comments --diff` | ファイル・行番号・違反理由 |
| ポインタ切れ・ADR 実行可能ルール・スタック設定を監査する | `forge doctor --hygiene` / `forge.config.json` | 検出スタック、保護設定一覧、リンク切れ診断 |
| 編集直後の自動整形・AI アンチパターン・設定変更の警告・完了確認を行う | `forge hook pre\|post\|stop`（Plankton パターン） | 構造化 `additionalContext`、設定変更の警告、完了検証 |
| 不正・境界データでバグや情報漏えいを自動探索する | `forge fuzz [--target all\|NAME\|FILE] [--save-corpus]` | 縮小済み反例と `.forge/fuzz-corpus/` 回帰コーパス |
| 振る舞いオラクル・README 仕様・オラクルの検出力の穴を検証する | `forge oracle run` / `readme` / `gaps` | 最小反例 witness、README 実行結果、ミュータント gap |
| Accessibility Tree で UI を自律探索し不変条件違反を見つける | `forge ui-pbt [--url URL \| --dashboard] [--emit-playwright FILE]` | 最小操作列 witness と Playwright 再現テスト |
| テストが本当にバグを捕まえるか確かめる | `forge gate-calibration` / `forge verify` | 検出したミュータント数と出力ハッシュ |
| 別ベンダー AI で実装を監査する | `gate-evaluator-a` / `forge eval --phase gate` | `independence` と観点別判定 |
| SQL の適用状態を本番・検証 DB で観測する | `forge-sql` / `forge sql observe` | `db_state` と観測時刻 |
| Azure / AWS の実リソースと計画を照合する | `forge-cloud-azure`・`forge-cloud-aws` / `forge cloud verify` | 実リソースとの照合結果と receipt |
| 人間レビュー用の PR ガイドと監査報告を出す | `forge brief` / `forge trail-audit` / `forge dashboard` | `brief.md`、台帳監査、7 ビュー |

## 実測ベンチマークと検証実績

同一入力に紐付いた検証結果を再利用する差分 QA（`incrementalVerifiedBatch`）では、`sdd-forge` の中央値 828.40 ms に対して Forge Harness は **7.59 ms（109.12 倍高速）** を記録しました。

測定環境は Orders サンプル、macOS arm64、Node v26.13.1 です。Forge Harness 側の値は、任意で導入する C クライアント `forge-fast` を使って測定したもので、既定の Node ランチャーの値ではありません。各条件で先に実行する側を入れ替えて 7 回測定しました。[ベンチマーク生データ](benchmarks/latest-report.json)

| 測定条件（JSON キー） | sdd-forge 中央値 | Forge 中央値 | 速度比 |
| --- | ---: | ---: | ---: |
| 検証済み結果を再利用 `incrementalVerifiedBatch` | 828.40 ms | 7.59 ms | **109.12×** |
| まとめて実検証 `pureHarnessEngineBatch` | 807.05 ms | 19.89 ms | **40.57×** |
| 未ステージ変更後に実検証 `coldMutatedSandboxedCycle` | 830.21 ms | 49.24 ms | **16.86×** |
| クライアントを個別起動 `pureHarnessEnginePerSpawn` | 803.50 ms | 54.83 ms | **14.65×** |

```mermaid
xychart-beta
    title "sdd-forge に対する処理速度比 (倍)"
    x-axis ["差分 QA (7.59 ms)", "一括実検証 (19.89 ms)", "変更後の実検証 (49.24 ms)", "個別起動 (54.83 ms)"]
    y-axis "速度比 (倍)" 0 --> 120
    bar [109.12, 40.57, 16.86, 14.65]
```

この棒グラフは、同じテスト条件で `sdd-forge` と比べたときの速度比を表しています。一番左の「差分 QA」は、ファイル内容や依存パッケージが変わっていないときに過去の検証済み証跡を再利用するため 109.12 倍になります。ファイル変更後にサンドボックス内でテストをやり直す「変更後の実検証」でも 16.86 倍の速度を維持しています。

直前の記録（`570a72c`）での速度比は 106.23× / 41.99× / 16.59× / 14.96× でした。[前回の測定 JSON](https://github.com/aharada54914/forge-harness/blob/570a72cb52b4e692bbdd374a65f32f5e2163fecc/benchmarks/latest-report.json)

| 検証層 | 記録された結果 | 内容 |
| --- | --- | --- |
| 回帰テスト | 単体・敵対的入力・契約 354 件（うち単体 337 件）、認可 2 件、形式 8 件（`cebd179` で測定） | 3 OS マトリクスで継続検証 |
| PreToolUse の警告テスト | 20 ケース × 4 ホスト | 実行を妨げず、検出コードを返すことを検証 |
| 縮小付きプロパティテスト（PBT） | 68 プロパティ（12 スイート） | 自動生成した入力から最小の反例を探索 |
| ミュータント校正 | ハーネス本体の意味変異 35/35 検出（`sensitivity: 1`、`cebd179` で測定） | 19 種類のゲートが対象。無効変異 1 件は対照群として分母から除外 |
| 組み込みファズスイート（`forge fuzz`） | 6 ターゲット（`hook-guard` / `yaml` / `jcs` / `schema` / `windows-path` / `anti-alibi`）クラッシュ 0 件 | 最小縮小・シークレットマスク・回帰コーパス再生に対応 |
| プロパティベース UI 検証（`forge ui-pbt`） | 7 汎用不変条件＋カスタムプロパティ、実 Chrome CDP で DADS 7 ビュー自動探索 PASS | Accessibility Tree 駆動・最小操作列縮小・Playwright 再現コード生成 |
| TypeScript 有限モデル検証 | 8 モデル、14,649 状態、85,238 遷移 | 探索範囲で不変条件違反・デッドロック 0 件 |
| TLA+ / TLC 2.19 | 9 仕様すべて完走（Git index と検証証跡の鮮度を含む） | 状態表現が異なるため TS と TLC は別集計 |

TypeScript と TLA+ の双方で検査する 8 モデルの対象は、配送と再開、エポック台帳、サンドボックス権限の包含、フック応答、入力範囲、副作用観測、免除の所有者、JCS 正規化です。検証中に見つけて修正した 5 件の反例や、実 DB・Linux 実機などの未照合範囲も公開しています。[形式検証報告](formal/PROOF_REPORT.md)・[テスト実行記録](https://github.com/aharada54914/forge-harness/pull/1)

## データの扱いとセキュリティ上の注意

- 変更台帳と検証証跡は対象リポジトリ内に保存されます。実行コマンド、ファイル名、判断理由、出力の抜粋が記録に残るため、診断処理では既知の機密値を自動でマスクします。
- モデル CLI を使ったレビューでは、指定したファイルや差分が選択したモデル CLI へ送信されます。SQL / Cloud の観測、PR 作成、ホスト登録にはそれぞれ外部との通信境界があります。
- ダッシュボードサーバー（`forge dashboard --serve`）は `127.0.0.1` のみに待ち受けます。起動時に表示される一回限りの URL を開くと、トークンがセッション Cookie に交換されます。
- 静的な HTML レポートを出力するには `forge dashboard --export forge-status.html` を使います。外部へ共有する前に、出力内容に機密情報が含まれていないか確認してください。

## 関連ドキュメント

| 資料 | 読む場面 |
| --- | --- |
| [スキルの使い方](docs/skills.md) | やりたいことから、頼み方の例、使われるスキル、人の操作が必要な場面を引く |
| [アーキテクチャ](docs/architecture.md) | 純粋コアと境界の分離、ハッシュ失効、台帳復旧、OS 隔離、ドメインパックの仕組みを知る |
| [リファレンス](docs/reference.md) | 全コマンド、フラグ、役割、終了コード、JSON Schema、テスト実行手順を引く |
| [形式検証報告](formal/PROOF_REPORT.md) | 各モデルの探索範囲、反例修正、再現コマンドを確認する |
| [仕様の目次](docs/spec/README.md) | 設計意図、互換性マトリクス、Day 2 運用まで詳しく読む |

## ライセンス

[Apache License 2.0](LICENSE) で公開しています。
