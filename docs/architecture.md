# Forge Harness のアーキテクチャ

同じ Git コミットでテストが通っても、未追跡ファイル、依存パッケージ、検証器のいずれかが変われば、前回の合格を次の配送には使えません。Forge は入力を採取し、OS が制限した環境で検証し、その結果を変更台帳に結び付けます。ここでは一つの変更が通る境界を順に追います。

[使い始める](../README.md) · [コマンドと復旧手順](reference.md) · [仕様の目次](spec/README.md)

## 1. 判断する層、実行する層、外部に接する層

```mermaid
flowchart LR
    cli["cli.ts · 引数と終了値"]
    native["native/forge-fast.c · イベント転送"]
    peer["native/forge-peercred.c · OS 資格情報"]
    daemon["daemon/ · 接続とキャッシュ"]
    workflow["overdrive/ · 変更を進める"]
    packs["packs/ · DDD / SQL / Cloud"]
    gen["hostgen/ · ホスト別の設定生成"]
    views["dashboard/ · 読み取りと表示"]
    ledger["ledger/ · epoch と証跡"]
    guard["security/ · hook と waiver"]
    pure["pure/ · 遷移判定と JCS"]
    cli --> workflow --> ledger --> pure
    cli --> packs --> pure
    cli --> gen
    cli --> views --> ledger
    native --> daemon --> guard --> pure
    daemon --> peer
    workflow --> guard
```

矢印は主な呼出しやデータの利用方向です。`pure/` は状態・入力・ポリシーを値として受け取ります。たとえば `evaluateTransition` には承認、校正、不可逆性を渡すため、ファイルやモデルを用意せずに遷移を列挙できます。`principle-boundary-discipline` は、Git の状態、書き込み権限、他者の JSON を、それが入ってくる境界で確認する設計です。 [モジュール設計](spec/design/01-system-architecture-and-modules.md)・[遷移関数](../src/pure/transitions.ts)

| 境界 | 受け取るもの | 次の層へ渡す条件 |
| --- | --- | --- |
| CLI | ID、パス、オプション、標準入力 | サブコマンドごとに型・範囲・個数を検査 |
| ホスト → デーモン | ホスト固有のイベント、ソケット接続 | ホストに合う応答形式、信頼できる接続相手 |
| プロジェクト → 検証器 | 作業ツリー、依存、受入コマンド | 読める入力の範囲と指紋を確定 |
| 評価者 → 台帳 | モデル ID、役割、観点別判定 | 対象ダイジェスト、役割、署名または組み込み実行、独立性を照合 |
| 台帳 → 表示 | 現在の変更、イベント、証跡 | ダッシュボードの読み取り専用スナップショットに投影 |

<a id="digests"></a>

## 2. どの入力が変わると証跡が失効するか

```mermaid
erDiagram
    CALIBRATION ||--o{ VERIFICATION : binds
    PROJECT_INPUT ||--o{ CALIBRATION : identifies
    HARNESS_INPUT ||--o{ CALIBRATION : identifies
    EPOCH ||--o| EPOCH : precedes
    REVIEW_BASE ||--o{ PR_ATTESTATION : authorizes
    WAIVER ||--o{ PR_ATTESTATION : identifies
    CLOUD_PREVIEW ||--o{ CLOUD_APPLY : constrains
    SQL_INPUT ||--o{ DB_OBSERVATION : identifies
    PROJECT_INPUT {
        string worktree_digest "対象プロジェクトの検証入力"
        string dependency_digest "対象の依存ツリー"
    }
    HARNESS_INPUT {
        string harness_worktree_digest "ハーネス本体の入力"
        string harness_dependency_digest "ハーネスの依存"
        string harness_bin_digest "ネイティブ成果物"
    }
    CALIBRATION {
        string runner_sha256 "校正環境の JCS ハッシュ"
        string mutations_sha256 "変異カタログ"
    }
    VERIFICATION {
        string head_sha "受入検証した Git コミット"
        string worktree_digest "検証開始時の入力"
    }
    EPOCH {
        string prev_epoch_sha256 "前任レコード全体"
        int fencing_token "所有権を区別する番号"
    }
    REVIEW_BASE {
        string codeowners_sha256 "信頼した基点の所有者定義"
    }
    WAIVER {
        string waivers_sha256 "単一の免除申請の内容"
    }
    CLOUD_PREVIEW {
        string preview_sha256 "プロバイダーの計画"
    }
    SQL_INPUT {
        string input_sha256 "観測要求の正規化 JSON"
    }
```

ER 図のエンティティは照合単位です。SQL のリレーションや、すべてのファイルに共通の外部キーを表すものではありません。JSON 構造には RFC 8785 JCS と SHA-256、ファイルや成果物にはバイト列の SHA-256、Git の版にはコミット ID を使います。 [正規化実装](../src/pure/jcs.ts)

| フィールド | 何を比較するか | 一致を要求する理由 |
| --- | --- | --- |
| `worktree_digest` | 対象の検証入力。未ステージ・未追跡の対象ファイルを含む | HEAD は同じでも実際にテストしたコードが変わり得る |
| `dependency_digest` | 対象の依存パッケージの内容 | インストール済みモジュールだけを変更した場合も再検証する |
| `harness_worktree_digest` | 検証を行う Forge 自身のツリー | 対象が同じでも検証器の変更で校正は失効する |
| `harness_dependency_digest` | Forge の依存内容 | 別の字句解析器や依存コードによる過去の判定を排除する |
| `harness_bin_digest` | ハーネスの `.forge/bin` の名前・実体ダイジェスト | 同じ TypeScript に別の native 成果物を組み合わせた校正を排除する |
| `prev_epoch_sha256` | 直前の公開済みレコード全体の JCS | 前任の所有者情報だけの改変も後続から検出する |
| `codeowners_sha256` | PR と信頼する対象ブランチの基点にある CODEOWNERS のバイト列 | PR 内で自分を所有者に追加しても免除の承認者になれない |
| `waivers_sha256` | 自己参照フィールドを除いた免除エントリーの JCS | 他の行、別の理由・対象・期限への承認流用を検出する |
| `preview_sha256` | 承認対象となるクラウド計画のバイト列 | 確認した計画と適用対象の取り違えを検出する |
| `input_sha256` | SQL の検証・観測プロトコルごとの入力 JSON | 他の DB、別の migration 列や実行制限の結果を排除する |

ハッシュは一致・不一致を判定します。承認者の身元は別に検証します。免除は `.forge/approvers.json` の信頼鍵と署名付き `github-pr-review`、対象 PR・HEAD・基点・ブランチ保護を照合します。ゲート校正は測定試行から receipt を再構成して比較します。 [免除の検証](../src/security/waiver-review.ts)・[校正の検証](../src/ledger/gate-calibration.ts)・[入力範囲](../src/ledger/worktree-digest.ts)

## 3. 二人のワーカーが同時に再開したら

```mermaid
sequenceDiagram
    participant A as Worker A
    participant B as Worker B
    participant V as Evictor
    participant L as state.lock と token.seq
    participant S as .epochs/.staging
    participant E as 公開 epoch スロット
    participant P as state.json
    A->>L: 所有権を取得してトークンを発行
    B->>L: 取得を試みる
    L-->>B: 有効な所有者がいる
    A->>S: 前任ハッシュと新状態を書き終える
    alt A が公開前に停止しリース失効
        V->>L: 期限と所有者を再確認
        V->>E: tombstone で旧所有者をフェンス
        V->>L: 旧ロックを退避
        B->>L: より大きいトークンを取得
        B->>E: 公開済みの連鎖から再開
    else A が公開に成功
        A->>E: linkSync で未使用名に公開
        opt 投影前に停止
            B->>L: 回復時にロック取得
            B->>E: 確定済みレコードを検証
            B->>P: 投影を再構成
        end
    end
```

`changes/CHG-NNN/state.lock/owner.json` が所有者を記録します。通常のリース期限は 30 秒、heartbeat の間隔は 5 秒です。取得時に `.epochs/token.seq` を進めるので、一度も変更を公開せずに解放した所有者の番号も再利用されません。公開位置 `next_epoch` とリース番号は独立です。

ワーカーは `.epochs/.staging/` に完全なレコードを書き、`linkSync` で `.epochs/epoch-<20桁>.json` に公開します。既存名に対するリンク作成は失敗します。Windows では Node のハードリンク操作に対応する `CreateHardLinkW` と、ハードリンクをサポートするファイルシステムが前提です。投影 `state.json` の更新は公開の後です。

| 中断した時点 | 再開時に読めるもの | 処理 |
| --- | --- | --- |
| stage だけが存在 | 直前までの公開済み epoch | 未公開の内容を状態に採用しない |
| リンク後、投影前 | 新しい epoch と古い投影 | ロック下で連鎖を読み、投影を修復 |
| 所有者失効後に旧プロセスが復帰 | 新しい所有者またはフェンス済みスロット | 所有権を再確認し、旧更新を拒否 |
| 前任のダイジェスト不一致 | 矛盾した履歴 | 失敗を返し、履歴の出所を調査 |

新形式の先頭の前任参照は `null`、後続は前任レコード全体のハッシュです。旧形式の prefix との互換境界も検査します。形式モデルはプロセスクラッシュと回復を扱います。電源断時の媒体への書き込み順序は未検証です。 [epoch ストア](../src/ledger/epoch-store.ts)・[実装との照合範囲](../formal/PROOF_REPORT.md)

## 4. 検証器から何が見えるか

```mermaid
flowchart TD
    project["対象リポジトリ"]
    scope["対象パスと依存範囲を採取"]
    digest["指紋を計算"]
    copy["inVerificationCopy · work と外部 gitDir"]
    runner["runSandboxedCommand"]
    mac["macOS · sandbox-exec"]
    broker["親の Seatbelt broker"]
    nested["子のプロファイルに祖先の制約を適用"]
    linux["Linux · bwrap の名前空間とマスク"]
    result["終了値と観測結果"]
    project --> scope --> digest
    scope --> copy --> runner
    runner --> mac --> broker --> nested --> result
    runner --> linux --> result
```

- **入力の同一性。** `inVerificationCopy` は対象ファイルを一時作業領域に複製し、Git の管理領域を外側に置きます。元の `.git`、`.env*`、Forge 自身のキャッシュ・実行時生成物等を検査入力から外します。外部に出るリンクは拒否します。Linux は一般の除外にモード 000 の同種マスク、`.env` 系ファイルに空デバイスを使用します。比較対象は元のデータを読めるかどうかです。
- **入れ子。** macOS では親が子の `runSandboxedCommand` を受け、祖先の読み書き範囲、マスク、localhost 制限をすべて適用します。`Perms(child) ⊆ Perms(parent)` となるよう scratch の場所を検査し、タイムアウトは親子の小さい方、子のモデル CLI 権限要求は拒否します。ネストの深さにも上限があります。
- **接続相手。** `FORGE_SOCKET_DIR` は Unix ソケット用ディレクトリの指定です。所有者やモード、実パスを検査し、接続後は OS の UID を照合します。macOS/BSD 系は `getpeereid`、Linux は `SO_PEERCRED`。通常は N-API アドオン、Node の `--permission` 下では C11 ヘルパーが接続相手を検査します。Windows は DACL 付き named pipe を使います。
- **確認範囲。** 有限モデルと実装では代表 18 種の入力を照合しました。Linux の `bwrap` 引数・マスクを検査した記録と、macOS の実カーネルでプロセスを起動した記録を区別しています。 [検証コピー](../src/ledger/quality-evidence.ts)・[OS プロファイル](../src/packs/support.ts)・[broker](../src/packs/seatbelt-broker.ts)・[接続相手の検証](../src/daemon/peer-credentials.ts)

## 5. ドメイン契約と副作用の観測

```mermaid
flowchart TD
    ddd["DDD · domain/domain.yaml"]
    dv["参照と bounded context を検査"]
    dr["戦略と戦術の独立レビュー"]
    dl["Verified-Locked と lock_proof"]
    formal["状態機械 · TLA+ / Lean 4 と変異"]
    sql["SQL · db/sql-contract.yaml"]
    sv["Expand / Contract と実行上限"]
    trial["隔離 DB の検証と変異"]
    obs["対象 DB を時刻付きで観測"]
    unknown["UNKNOWN · exit 3 で停止"]
    cloud["Cloud · intent とソース版"]
    synth["SYNTHESIZED"]
    attest["ATTESTED · CI 署名成果物"]
    preview["PREVIEW_READY"]
    apply["APPLIED"]
    verified["VERIFIED · 観測結果"]
    ddd --> dv --> dr --> dl
    ddd --> formal
    sql --> sv --> trial
    sv --> obs -->|"証明不足"| unknown
    cloud --> synth --> attest --> preview --> apply --> verified
```

### DDD — 境界と用語を固定する

`domain validate` はコンテキスト、概念、関連、状態機械の ID・参照を検査します。`domain review` は同じグラフのダイジェストを評価した戦略・戦術レビューを照合します。`domain lock` は `meta.lock_proof` に固定した内容を保存します。グラフを編集すればレビュー対象も変わります。`domain statechart` では実行可能な TLA+ / Lean 4 の結果と表示用の図を区別し、変異で検証の感度を試せます。 [ドメイン実装](../src/packs/ddd.ts)

### SQL — SQL ファイル、検証用 DB、稼働中の DB を区別する

互換期間の expand に破壊的 DDL が含まれれば静的検査で止まります。検証器は新しいインスタンスで migration とテストを実行します。稼働中の DB の状態は別途、読み取り観測で確認します。`sql observe` の `--observer-cmd` または `--observation-file` で、エンジンの family・version、順序付き migration、入力ハッシュと次の 4 項目を契約に照合します。

| 実行制限 | 照合する内容 |
| --- | --- |
| `statement_timeout_ms` | 文の制限時間 |
| `lock_timeout_ms` | ロック取得の待機時間 |
| `lock_strategy` | 契約で選んだロック方式 |
| `concurrency_guard` | 同時実行を抑える条件 |

`--since` は観測時刻の下限を含みます。新鮮さ、ロック、実行中の処理、部分適用を判定できなければ `SQL_STATE_UNKNOWN` と終了値 3 が返ります。再試行の前に、同じ DB の新しい観測を取得します。 [SQL 観測器](../src/packs/sql.ts)

### Cloud — 意図、計画、適用、観測をつなぐ

CI の 4 段階は synth、attest、preview、apply です。OIDC と保護された環境を使い、各段階が直前の成果物ハッシュを引き継ぎます。`attested.json` は署名付きチェーンの一段です。`PREVIEW_READY` には期限と `preview_sha256` があり、`APPLIED` には完了時刻と実リソース ID が入ります。

最終の `cloud verify` は apply receipt と新しい観測を比較します。観測した `provider_resource_ids` は期待集合と過不足なく一致し、変更要求自体の ID を含まず、`observed_at >= completed_at` を満たす必要があります。未来時刻・鮮度切れも拒否します。`VERIFIED` は観測による判定です。receipt の `cloud_state` と CI ジョブの名前・観測結果は別のフィールドです。 [実装](../src/packs/cloud.ts)・[receipt スキーマ](../schemas/cloud-receipt.schema.json)

## 6. 4 ホスト × 3 OS の吸収点

```mermaid
flowchart LR
    manifest["forge-manifest.json と役割定義"]
    sync["manifest sync · ツール名を生成時に刻印"]
    claude[".claude · Claude Code"]
    codex[".codex · Codex"]
    copilot[".github · Copilot"]
    agy[".agents · Antigravity"]
    common["共通のフック判定"]
    deny["終了 2 で拒否"]
    frame["終了 0 と ASCII JSON で拒否"]
    manifest --> sync
    sync --> claude --> common
    sync --> codex --> common
    sync --> copilot --> common
    sync --> agy --> common
    common -->|"Claude / Codex / Copilot"| deny
    common -->|"Antigravity"| frame
```

| ホスト | macOS | Linux | Windows ネイティブ | 拒否を伝える方法 |
| --- | --- | --- | --- | --- |
| Claude Code | POSIX launcher | POSIX launcher | Node / PowerShell | exit 2 |
| OpenAI Codex | 同左、`/hooks` で信頼承認 | 同左 | Node / PowerShell、信頼承認 | exit 2 |
| GitHub Copilot | CLI のフック登録 | CLI・クラウド環境の機能を確認 | Node / PowerShell | exit 2 |
| Google Antigravity | `agy` のフック登録 | ホストで有効な登録を確認 | Node / PowerShell | exit 0 と改行込み 512 B 以下の ASCII JSON |

OS の列はアダプターの選択を示します。POSIX ではネイティブクライアントをビルドできれば使い、Windows は Node ESM を使います。Windows PowerShell 5.1 の既定の入出力エンコーディングは PowerShell 7 と異なり、日本語環境の CP932 経由では非 ASCII の文字が変わり得ます。生成ランチャーは終了値を `exit $LASTEXITCODE` で返します。判定側は PowerShell のバッククォートと UTF-16LE `-EncodedCommand` を考慮します。 [ホスト・OS 仕様](spec/design/02-host-and-os-compatibility-matrix.md)・[生成実装](../src/hostgen/sync.ts)・[フック判定](../src/security/hook-guard.ts)

`doctor --isolation-preflight` は設定、呼び出し経路、資格情報を診断します。`HOOK_BYPASS_DETECTED` はフック無効化、`ISOLATION_BOUNDARY_UNAVAILABLE` は OS の書き込み拒否プローブ失敗、`UNISOLATED_LIVE_CREDENTIALS` は隔離していない環境内の実資格情報を示します。自律実行では OS 境界が必要です。Windows の DACL は IPC の保護であり、ネイティブの自律実行に必要なプロセス隔離は提供しません。

読み取り専用ダッシュボードは同じ台帳を使います。操作・復旧は [CLI リファレンス](reference.md)、探索した状態と未検証の境界は [有限モデルの報告](../formal/PROOF_REPORT.md) を参照してください。
