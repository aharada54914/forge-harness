# Forge Harness のアーキテクチャ

> **アーカイブ注記（v6.0 履歴資料）**: 本書は旧版 v6.0（固定コミット `5a94f7de4f27fbf7c6b6991d0697a34a3909eca2`）のアーキテクチャ解説です。現行の v7.0.0 は [リポジトリ README](../../README.md)・[ドキュメント一覧](../README.md)・[v6 からの移行手順](../migration.md) を参照してください。

同じ Git コミットでテストが一度通っても、未追跡のファイルが増えたり、依存パッケージや検証ツール本体が変わったりすれば、前回の合格結果はそのまま信用できません。Forge Harness は「入力ファイルのハッシュ値を記録し、OS が隔離した環境で検証し、結果を変更台帳に紐付ける」構造をとっています。このドキュメントでは、1 つの変更が通る 7 つの設計境界と、それぞれがなぜ必要なのかを順に解説します。

[現行 v7 README](../../README.md) · [v6 アーカイブ目次](README.md) · [コマンドと復旧手順](reference.md) · [仕様の目次](spec/README.md)

## 1. 純粋コア（`pure/`）と薄い I/O 境界の分離

業務ルールや状態遷移の判定にファイル読み書き・ネットワーク・現在時刻が混ざっていると、人間にも AI にも「仕様どおりに動くか」を検証しにくくなります。そこで Forge Harness は、判断だけを行う純粋関数群（`pure/`）を中央に置き、ファイル操作・Git 確認・外部プロセス起動などの I/O 処理を外側の薄い層に押し出しています。

```mermaid
flowchart LR
    cli["cli.ts (引数パースと終了コード)"]
    hook["bin/forge-hook.mjs (全 OS 既定のフック)"]
    native["native/forge-fast.c (任意の高速中継 / POSIX)"]
    peer["native/forge-peercred.c (OS 接続元の検証)"]
    daemon["daemon/ (ソケット接続とキャッシュ)"]
    workflow["overdrive/ (ワークフロー実行)"]
    packs["packs/ (DDD / SQL / Cloud)"]
    gen["hostgen/ (4 ホスト設定生成)"]
    views["dashboard/ (読み取り専用ビュー)"]
    ledger["ledger/ (エポック台帳と証跡)"]
    guard["security/ (フック判定と免除検証)"]
    pure["pure/ (純粋な状態遷移と JCS 正規化)"]

    cli --> workflow --> ledger --> pure
    cli --> packs --> pure
    cli --> gen
    cli --> views --> ledger
    hook --> guard
    native -.-> daemon --> guard --> pure
    daemon --> peer
    workflow --> guard
```

この図は左から右へ、外部からの入力が薄い境界層を通り抜けて純粋コア（`pure/`）へ届く流れを示しています。たとえば `pure/transitions.ts` の `evaluateTransition` は、承認状態・ミュータント校正の結果・不可逆フラグをすべて値として受け取るため、ファイルシステムや外部モデルを用意せずに全パターンの遷移を網羅検証できます。仕様書（PRD）とコードの 1 対 1 の対応を保ちやすいのも、この分離があるためです。[モジュール設計](spec/design/01-system-architecture-and-modules.md)・[遷移関数](../src/pure/transitions.ts)

フックは既定で全 OS が同じ Node ランチャーを使います。`forge-fast` は macOS / Linux で任意に導入する高速化手段です（点線の経路）。

| 境界 | 外から受け取るもの | 内側へ渡す前に確認すること |
| --- | --- | --- |
| CLI | 変更 ID、パス、フラグ、標準入力 | サブコマンドごとに型・範囲・個数を検証 |
| AI ホスト → デーモン | ホスト固有のイベント、ソケット接続 | ホストの応答形式と、接続元プロセスの OS UID |
| プロジェクト → 検証器 | 作業ツリー、依存関係、テストコマンド | 読み取り対象の範囲とファイル内容のハッシュ値 |
| レビュー担当 → 台帳 | モデル ID、役割、観点別の合否 | 対象ハッシュ、役割、署名、実装担当とのベンダー独立性 |
| 台帳 → ダッシュボード | 変更状態、イベント、検証証跡 | 書き込み権限を持たない読み取り専用スナップショットへ変換 |

<a id="digests"></a>

## 2. 入力ファイルと検証結果のハッシュ紐付け（なぜ古い「テスト合格」を信じないか）

AI 開発でよくある事故は、「さっきテストが通ったから大丈夫」という思い込みです。Git の HEAD コミットが変わっていなくても、未追跡のファイルを追加したり、`node_modules` を差し替えたり、`.mutations` やネイティブ補助バイナリ、あるいは `CODEOWNERS` や `assumptions.yaml`（Mini-ADR の仮決定）が変わっていれば、過去のテスト合格は現在の状態を表していません。Forge Harness は検証に関わるすべての入力をハッシュ値で紐付け、1 バイトでも変われば前回の証跡を自動で失効させます。

```mermaid
erDiagram
    CALIBRATION ||--o{ VERIFICATION : "校正結果とテストを紐付け"
    PROJECT_INPUT ||--o{ CALIBRATION : "対象プロジェクトの入力を固定"
    HARNESS_INPUT ||--o{ CALIBRATION : "検証ツール側の入力を固定"
    EPOCH ||--o| EPOCH : "1つ前のエポック記録と連鎖"
    REVIEW_BASE ||--o{ PR_ATTESTATION : "基点の所有者を固定"
    WAIVER ||--o{ PR_ATTESTATION : "免除申請の内容を固定"
    MINI_ADR ||--o{ VERIFICATION : "仮決定の変更を検知"
    CLOUD_PREVIEW ||--o{ CLOUD_APPLY : "承認済み計画と適用を紐付け"
    SQL_INPUT ||--o{ DB_OBSERVATION : "観測条件を固定"

    PROJECT_INPUT {
        string worktree_digest "対象プロジェクトのファイル内容 (未追跡を含む)"
        string dependency_digest "node_modules 等の依存ツリー"
    }
    HARNESS_INPUT {
        string harness_worktree_digest "Forge Harness 本体のソース"
        string harness_dependency_digest "Forge Harness 本体の依存"
        string harness_bin_digest "ネイティブ補助バイナリ (.forge/bin)"
    }
    CALIBRATION {
        string runner_sha256 "校正環境の JCS ハッシュ"
        string mutations_sha256 "ミュータント定義 (.mutations)"
    }
    VERIFICATION {
        string head_sha "テストを実行した Git コミット"
        string worktree_digest "テスト開始時のファイル内容ハッシュ"
    }
    EPOCH {
        string prev_epoch_sha256 "1つ前のエポック記録全体の JCS ハッシュ"
        int fencing_token "古いプロセスの上書きを防ぐ通し番号"
    }
    REVIEW_BASE {
        string codeowners_sha256 "マージ先ブランチ基点の CODEOWNERS"
    }
    WAIVER {
        string waivers_sha256 "免除申請 1 件分の JCS ハッシュ"
    }
    MINI_ADR {
        string assumptions_sha256 "assumptions.yaml の仮決定内容"
    }
    CLOUD_PREVIEW {
        string preview_sha256 "承認したクラウド計画のバイト列"
    }
    SQL_INPUT {
        string input_sha256 "観測条件の JCS ハッシュ"
    }
```

この ER 図は、検証結果を無効化するトリガーになる照合単位を並べています。構造化データ（JSON）には RFC 8785 の JCS（キー順や空白を揃えて、同じ意味の JSON なら必ず同じハッシュ値になる正規化方式）＋ SHA-256 を使い、ファイル本体やバイナリにはバイト列の SHA-256、Git の履歴にはコミット ID を使います。[JCS 正規化の実装](../src/pure/jcs.ts)

| ハッシュ項目 | 対象となるデータ | 一致を求める理由 |
| --- | --- | --- |
| `worktree_digest` | 対象プロジェクトのファイル群（未ステージ・未追跡を含む） | HEAD が同じでも実際にテストしたコードが変わり得るため |
| `dependency_digest` | 対象プロジェクトの `node_modules` 等の依存パッケージ | 依存の中身だけ書き換えた場合にも再検証させるため。Vite と Vitest のキャッシュ（`node_modules/.vite`、`node_modules/.vitest-cache`）は実行のたびに変わるので含めず、検証中のテストにも読ませない |
| `harness_worktree_digest` | 検証を行う Forge Harness 本体のコード | 対象コードが同じでも検証ツールが変われば過去の校正は無効になるため |
| `harness_dependency_digest` | Forge Harness 本体の依存パッケージ | 異なる字句解析器やライブラリで出した過去の判定を排除するため |
| `harness_bin_digest` | `.forge/bin` 内のネイティブ補助バイナリ | 同じ TypeScript に別ビルドの C バイナリを混ぜた状態を弾くため |
| `prev_epoch_sha256` | 1 つ前のエポック記録全体の JCS ハッシュ | 過去の所有者情報だけをこっそり書き換える改ざんを検知するため |
| `codeowners_sha256` | マージ先ブランチ基点の `CODEOWNERS` ファイル | PR 内で自分を所有者に追加して免除を自己承認する抜け道を防ぐため |
| `waivers_sha256` | 免除申請 1 件分の JCS ハッシュ | 別の行・別の理由・別の期限へ過去の承認を流用するのを防ぐため |
| `assumptions_sha256` | `changes/CHG-NNN/assumptions.yaml` の内容 | 人間が仮決定を覆したあと、古い前提のテスト結果で出荷するのを防ぐため |
| `preview_sha256` | 承認済みのクラウド変更計画（ChangeSet / What-If） | 確認した計画と実際に適用する計画の取り違えを防ぐため |
| `input_sha256` | SQL 観測・検証の入力パラメータ JSON | 別の DB や別のマイグレーション列の観測結果を使い回さないため |

ハッシュは「入力が変わっていないか」を機械判定します。承認者の本人確認はこれとは別に検証します。たとえば警告抑制の免除（waiver）は、`.forge/approvers.json` の信頼鍵と署名付き GitHub PR レビュー、対象 PR・HEAD・基点・ブランチ保護設定を照合します。[免除の検証](../src/security/waiver-review.ts)・[ミュータント校正の検証](../src/ledger/gate-calibration.ts)・[入力範囲の計算](../src/ledger/worktree-digest.ts)

## 3. Fenced Epoch 台帳とクラッシュ復旧

複数の AI ワーカーが同じ変更 ID を同時に再開したり、状態ファイルの書き込み途中でプロセスが落ちたりすると、通常の JSON 上書き方式では状態が壊れます。Forge Harness は、`fenced epoch`（古いプロセスによる上書きを防ぐ通し番号付きの記録）と OS のアトミックなハードリンク（`linkSync`）を使って、同時実行とクラッシュから台帳を守ります。

```mermaid
sequenceDiagram
    participant A as ワーカー A
    participant B as ワーカー B
    participant V as 失効回収 (Evictor)
    participant L as state.lock と token.seq
    participant S as .epochs/.staging
    participant E as 公開エポック (epoch-N.json)
    participant P as state.json (投影)

    A->>L: ロックを取得し通し番号 (token) を発行
    B->>L: ロック取得を試みる
    L-->>B: 有効な所有者がいるため拒否
    A->>S: 1つ前のハッシュと新しい状態を書き終える
    alt ワーカー A が公開前に停止しリース期限切れ
        V->>L: 期限切れと所有者を再確認
        V->>E: tombstone を置いて旧所有者を無効化 (フェンス)
        V->>L: 旧ロックを退避
        B->>L: より大きい通し番号でロック取得
        B->>E: 公開済みの連鎖から安全に再開
    else ワーカー A が公開に成功
        A->>E: linkSync で未使用スロットへ原子的に公開
        opt state.json 更新前に停止
            B->>L: 復旧時にロック取得
            B->>E: 確定済みエポック連鎖を検証
            B->>P: state.json を再生成して修復
        end
    end
```

このシーケンス図は、2 つのワーカーが競合したときと、処理途中でプロセスが落ちたときの復旧手順を示しています。まず所有権は `changes/CHG-NNN/state.lock/owner.json` に記録され、リース期限は 30 秒、生存確認（heartbeat）は 5 秒間隔です。ロック取得のたびに `.epochs/token.seq` を加算するため、一度も状態を公開せずに解放された番号も二度と再利用されません。

状態の確定は 2 段階で行います。ワーカーはまず `.epochs/.staging/` に完全なレコードを書き、そのあと `linkSync` で `.epochs/epoch-<20桁>.json` へハードリンクを作成します。すでに同じ番号のファイルが存在すれば `linkSync` は失敗するため、2 つのプロセスが同じスロットを上書きすることは起こりません。`state.json` はエポック公開のあとに更新される単なるキャッシュ（投影）なので、いつ落ちてもエポック連鎖から正確に復元できます。

| クラッシュしたタイミング | 再開時にディスクに残っているもの | Forge Harness の復旧動作 |
| --- | --- | --- |
| `.staging` への書き込み途中 | 直前までの公開済みエポックのみ | 未公開のファイルは無視し、直前の確定状態から再開 |
| `linkSync` 完了後、`state.json` 更新前 | 新しいエポックと古い `state.json` | ロック下でエポック連鎖を検証し、`state.json` を再生成 |
| リース失効後に古いワーカーが復帰 | 新しい所有者、または tombstone 済みスロット | 所有権と通し番号を再確認し、古いワーカーの更新を拒否 |
| 1 つ前のエポックハッシュ（`prev_epoch_sha256`）が不一致 | 改ざんまたは破損した履歴 | `EPOCH_CHAIN_BROKEN` で即停止し、上書きを防ぐ |

なお、Windows では Node.js の `linkSync` が内部で呼ぶ `CreateHardLinkW` に対応したファイルシステム（NTFS 等）が前提です。形式検証モデルではプロセスクラッシュと回復を網羅していますが、電源断時のストレージ書き込み順は対象外です。[エポックストアの実装](../src/ledger/epoch-store.ts)・[形式検証の照合範囲](../formal/PROOF_REPORT.md)

## 4. OS サンドボックスと入れ子権限 broker

テストコマンドや AI が実行するスクリプトは、意図せず `.env` の秘密情報を読んだり、外部ネットワークへ送信したり、対象外のファイルを書き換えたりする危険があります。Forge Harness は一時作業領域への複製（`inVerificationCopy`）と OS カーネルの隔離機能を組み合わせ、許可された範囲以外の読み書きと通信をカーネルレベルで遮断します。

```mermaid
flowchart TD
    project["対象リポジトリ"]
    scope["対象ファイルと依存範囲を特定"]
    digest["ファイル内容のハッシュ値を記録"]
    copy["inVerificationCopy (一時作業領域と外部 gitDir)"]
    runner["runSandboxedCommand"]
    mac["macOS: Seatbelt (sandbox-exec / libsandbox sandbox_check)"]
    broker["親 Seatbelt broker (入れ子権限の監視)"]
    nested["子プロセスへ親以下の権限だけを付与"]
    linux["Linux: bwrap (--bind-fd / --ro-bind-fd + --verify-mask)"]
    win["Windows 11: MXC ProcessContainer"]
    result["終了コードと検証結果"]

    project --> scope --> digest
    scope --> copy --> runner
    runner --> mac --> broker --> nested --> result
    runner --> linux --> result
    runner --> win --> result
```

この図は、テスト実行が OS ごとの隔離レイヤーを通る流れを示しています。まず `inVerificationCopy` が対象ファイルを一時ディレクトリに複製し、元の `.git`・`.env*`・Forge 自身のキャッシュを除外し、作業ツリーの外を指すシンボリックリンクを拒否します。そのうえで各 OS の隔離機構でコマンドを起動します。

- **macOS（Seatbelt と親 broker）**: `sandbox-exec` と `libsandbox` の `sandbox_check` を使って書き込みや通信を制限します。さらにサンドボックスの中から子プロセスが `runSandboxedCommand` を呼ぶ入れ子実行では、親の Seatbelt broker が仲介し、子の権限が必ず親の権限の部分集合（`Perms(child) ⊆ Perms(parent)`）に収まることを検査します。タイムアウトは親子の短い方を採用し、子からのモデル CLI 権限要求は拒否し、ネストの深さにも上限を設けます。
- **Linux（`bubblewrap` とマスク inode 検証）**: `bubblewrap` 0.10.0 以降（Ubuntu 24.04 のバックポート版 `0.9.0-1ubuntu0.1` 以降を含む）の `--bind-fd` / `--ro-bind-fd` を使い、非特権ユーザー名前空間と seccomp の中で実行します。除外ファイルはモード `000` の同種マスク、`.env` 系ファイルは空デバイスで覆います。さらに名前空間の内部から `O_PATH | O_NOFOLLOW` でマスク先の inode 同一性を照合する `--verify-mask` と、事前の live broker preflight により、マウント差し替えやマスク抜けを防ぎます。
- **Windows（MXC ProcessContainer）**: Windows 11 では、隔離が必要なコマンドを Microsoft MXC の ProcessContainer で実行します。WSL は不要です。OS が隔離を提供できない場合、自律実行は停止します。フックは他の OS と同じ Node ランチャーで、デーモン通信は DACL で保護された名前付きパイプで守ります。[Windows の隔離](../src/packs/windows-sandbox.ts)
- **デーモン接続元の認証**: Unix ソケットは `FORGE_SOCKET_DIR` の所有者・パーミッション・実パスを検査したうえで、接続元の OS UID を照合します（macOS / BSD は `getpeereid`、Linux は `SO_PEERCRED`）。通常は N-API アドオン、Node の `--permission` 下では C11 ヘルパーが検証します。[検証コピー](../src/ledger/quality-evidence.ts)・[OS プロファイル](../src/packs/support.ts)・[Seatbelt broker](../src/packs/seatbelt-broker.ts)・[接続元検証](../src/daemon/peer-credentials.ts)

### Claude Code のサンドボックスによる書き込み禁止

`forge manifest sync` は `.claude/settings.json` の `sandbox.filesystem.denyWrite` に、AI のシェルコマンドが書き込む必要のないファイルを登録します。対象は `AGENTS.md`、生成されたホスト設定、`.forge/hooks`、`.forge/bin`、承認リストです。サンドボックスの中で動くコマンドがこれらに書き込むと、コマンドの書き方にかかわらず OS が拒否します。`.claude/settings.json` などの設定ファイルは、Claude Code 自身も保護します。

Forge はサンドボックスを有効にしません。Claude Code の `/sandbox` か `sandbox.enabled` で利用者が選びます。有効にする前に、次の制限を確認してください。

- **サンドボックスの外での再実行**: 既定では、Claude Code は失敗したコマンドをサンドボックスの外で再実行できます。禁止するには `sandbox.allowUnsandboxedCommands` を `false` にします。
- **Forge の検証が動かない**: macOS では、サンドボックスの中で Forge が検証用のサンドボックスを起動できません。`forge verify` や `npm test` は、サンドボックスの外にある端末で実行します。
- **`excludedCommands` は保護の対象外**: ここに登録したコマンドは制限なしで動き、`.claude/settings.json` も書き換えられます。設定が壊れると、以後のコマンドでサンドボックスが無効になることがあります。
- **一部の Git 操作と Forge のコマンドが失敗する**: `forge init`、`forge manifest sync`、`forge build-fast` など、一覧のファイルを書き換える操作は、利用者がサンドボックスの外で実行します。
- **Linux では仮のファイルが現れる**: 一覧のファイルがまだない場合、サンドボックスのコマンドが動いている間だけ、同じ名前の空ファイルが見えることがあります。残った場合は `claude doctor` で確認します。
- **シェルコマンドだけが対象**: Edit・Write などの編集ツールは、引き続き `PreToolUse` フックが検査します。Windows ネイティブ環境では使えません。

## 5. 3 つのドメインパックと Functional Domain Factory

業務の整合性を保つため、Forge Harness は DDD（業務モデル）・SQL（データベース）・Cloud（インフラ）の 3 つの専門パックを備えています。

```mermaid
flowchart TD
    ddd["pack-ddd: domain/domain.yaml"]
    dv["参照・境界コンテキスト検証 (domain validate)"]
    sc["状態機械検証: AG EF Terminal と RESOURCE_EXHAUSTED (domain model-check)"]
    cg["判別共用体と純粋 Reducer の生成 (domain codegen)"]
    ab["AST 境界監査: I/O 混入・散在 status・未定義遷移を検出 (domain audit-boundary)"]
    dl["2 視点レビューと固定 (domain review / lock)"]

    sql["pack-sql: db/sql-contract.yaml"]
    sv["Expand / Contract 静的検査 (sql validate)"]
    st["隔離 DB での検証とミュータント (sql verify)"]
    so["稼働中 DB の時刻付き読み取り観測 --since (sql observe)"]
    unk["判定不能なら exit 3 (SQL_STATE_UNKNOWN)"]

    cloud["pack-cloud: AWS CDK / Azure Bicep 意図"]
    cs["SYNTHESIZED → ATTESTED (CI 署名チェーン)"]
    cp["PREVIEW_READY (preview_sha256 固定)"]
    ca["APPLIED (保護された CI のみ実行)"]
    cv["VERIFIED (実リソースと時刻のドリフト観測)"]

    ddd --> dv --> sc --> cg --> ab --> dl
    sql --> sv --> st
    sv --> so -->|"証明不足"| unk
    cloud --> cs --> cp --> ca --> cv
```

この図は 3 つのパックがそれぞれどのように「設計 → 検証 → 実環境との照合」を行うかを示しています。

### `pack-ddd`（Functional Domain Factory）

業務の状態遷移を `domain/domain.yaml` 1 か所に集約し、コードとのズレを構造的に防ぎます。

1. **定義と到達性の検証**: `forge domain validate` がコンテキスト・概念・関連・状態機械の参照整合性を検査します。続いて `forge domain model-check` が `AG EF Terminal` を検証します。途中離脱を含むどの到達可能状態からでも、少なくとも 1 つの終了状態へ進む経路が残っていることを確かめます。終了状態に進めない行き止まりは検出できますが、無限ループに入らないことまでは保証しません。状態空間が大きすぎて探索上限に達した場合は、曖昧に合格させず `VERIFICATION_RESOURCE_EXHAUSTED` で fail-closed（安全側で失敗）にします。
2. **純粋 Reducer の自動生成**: `forge domain codegen` が `domain/domain.yaml` から TypeScript の判別共用体（discriminated union）と純粋関数 Reducer を生成します。生成物と定義がズレていれば `--check` が `DOMAIN_CODEGEN_DRIFT` を返します。
3. **AST による境界監査**: `forge domain audit-boundary` が TypeScript の構文木（AST）を検査し、純粋ドメイン領域への I/O インポート混入、アプリ各所に散らばった `status` カラムの直接更新・SQL 書き換え（`SCATTERED_STATE_TRANSITION`）、および `domain.yaml` に書かれていない状態遷移（`UNDOCUMENTED_CODE_TRANSITION`）を検出します。
4. **独立レビューと固定**: 戦略・戦術の 2 視点レビュー（`domain review`）を通過すると、`domain lock` が `meta.lock_proof` にハッシュを刻んでモデルを固定します。[DDD パックの実装](../src/packs/ddd.ts)

### `pack-sql`（安全なマイグレーションと実 DB の読み取り観測）

互換期間（expand）にカラム削除などの破壊的 DDL が混じっていれば `sql validate` が静的検査で止めます。`sql verify` は隔離した新しい DB インスタンスでマイグレーションとミュータント検証を実行します。稼働中の DB に対しては `sql observe`（`--since` で観測時刻の下限を指定）が、エンジン種別・バージョン・マイグレーション履歴に加え、`statement_timeout_ms`・`lock_timeout_ms`・`lock_strategy`・`concurrency_guard` の 4 つの実行制限を契約と照合します。新鮮さやロック・部分適用の有無を証明できなければ `SQL_STATE_UNKNOWN`（終了コード `3`）で停止し、再適用前に新しい観測を要求します。[SQL パックの実装](../src/packs/sql.ts)

### `pack-cloud`（プレビューから適用までのハッシュ鎖とドリフト観測）

AWS CDK / Azure Bicep の変更は、CI の 4 段階（`synth` → `attest` → `preview` → `apply`）を OIDC と保護された環境で繋ぎ、直前の成果物ハッシュを次段へ引き継ぎます。`PREVIEW_READY` に記録された `preview_sha256` と一致する変更計画だけを保護された `apply` ジョブが適用します（AWS では `cdk deploy` を直接呼ばず、プレビュー済みの ChangeSet を適用）。最後に `cloud verify` が実プロバイダーのリソース ID 集合と完了時刻（`observed_at >= completed_at`）を照合し、ドリフトや未来時刻・鮮度切れを検出します。[Cloud パックの実装](../src/packs/cloud.ts)・[Cloud receipt スキーマ](../schemas/cloud-receipt.schema.json)

## 6. 人間の認知負荷を守る制御（Mini-ADR・WIP 上限・PR ガイド）

自律エージェントが高速に動くほど、人間レビューアーの判断力がボトルネックになります。Forge Harness は「止めなくてよい確認」と「必ず人間が判断すべき決定」を切り分け、レビュー待ちの渋滞を防ぎます。

```mermaid
flowchart TD
    amb["仕様の曖昧さを発見"]
    rev{"取り返しがつく判断か"}
    adr["forge adr record --provisional (assumptions.yaml に仮決定を記録し続行)"]
    stop["--irreversible (IRREVERSIBLE_DECISION_REQUIRES_HUMAN で停止)"]
    wip["execution.maxReviewWip で未レビュー PR 数を監視"]
    bp["上限到達時は REVIEW_WIP_CAP_REACHED (BACKPRESSURE)"]
    brief["forge brief CHG-NNN (図解・変更意図・仮決定一覧の 1 ページガイド)"]
    human["人間がレビューし adr resolve / reconcile で確定"]

    amb --> rev
    rev -->|"可逆 (後で直せる)"| adr --> wip
    rev -->|"不可逆 (課金・データ削除等)"| stop --> human
    wip -->|"枠あり"| brief --> human
    wip -->|"上限到達"| bp
```

この図は、仕様の迷いが発生してから人間が PR を承認するまでの流量制御を示しています。

- **Mini-ADR による仮決定の記録（`assumptions.yaml`）**: AI が仕様の曖昧さに出会ったとき、取り返しがつく判断であれば `forge adr record --provisional` で質問・選択肢・仮決定・影響範囲（`--blast-radius`）を記録して実装を止めずに進めます。取り返しがつかない判断（`--irreversible`）だけが `IRREVERSIBLE_DECISION_REQUIRES_HUMAN` で即座に人間の判断を待ちます。あとで人間が `forge adr resolve` で仮決定を覆した場合は、コード修正後に `forge adr reconcile` を通すまで出荷をブロック（`ADR_OVERRIDE_UNRECONCILED`）します。
- **レビュー待ち行列の上限（`maxReviewWip`）**: `forge-manifest.json` の `execution.maxReviewWip`（または `forge overdrive --max-review-wip N`）で、未レビューのまま積み上げられる変更数に上限を設けます。上限に達すると `REVIEW_WIP_CAP_REACHED`（`BACKPRESSURE`）を返し、既存の PR が消化されるまで新規の自動着手や出荷を抑えます。
- **人間向けの PR ガイド（`forge brief`）**: 変更の背景、状態遷移の差分、検証結果、未解決の Mini-ADR 一覧を 1 ページの Markdown（`changes/CHG-NNN/brief.md`）にまとめ、レビューアーがファイル群を行き来せずに判断できるようにします。

## 7. 4 ホスト決定論的アダプター同期

Claude Code・OpenAI Codex・GitHub Copilot・Google Antigravity の 4 つは、設定ファイルの場所もツール名もフックの応答形式も異なります。これを実行時に毎回変換すると遅くなり、変換バグも入り込みます。Forge Harness は `forge-manifest.json` を正本（基準となる定義ファイル）として、`forge manifest sync` の実行時に 4 ホスト分の設定ファイルへツール名や役割を直接書き出します。

```mermaid
flowchart TD
    manifest["forge-manifest.json と役割・スキル定義 (正本)"]
    sync["forge manifest sync (設定ファイルの生成時にツール名を書き込み)"]
    claude[".claude/ (Claude Code)"]
    codex[".codex/ (OpenAI Codex)"]
    copilot[".github/ (GitHub Copilot)"]
    agy[".agents/ (Google Antigravity)"]
    common["共通のフック判定ロジック (src/security/hook-guard.ts)"]
    notify["終了コード 0、標準出力なし"]
    frame["終了コード 0 + allow の ASCII JSON"]

    manifest --> sync
    sync --> claude --> common
    sync --> codex --> common
    sync --> copilot --> common
    sync --> agy --> common
    common -->|"Claude / Codex / Copilot"| notify
    common -->|"Antigravity"| frame
```

左の正本（`forge-manifest.json`）から `manifest sync` が 4 ホスト分の設定を生成するため、実行時のツール名変換コストはゼロです。生成された設定が手で書き換えられていないかは `forge manifest sync --check` でいつでも検知できます。

| ホスト | macOS / Linux | Windows ネイティブ | PreToolUse の応答 |
| --- | --- | --- | --- |
| Claude Code | Node ランチャー（任意で `forge-fast`） | Node / PowerShell | 終了コード `0`、標準出力なし |
| OpenAI Codex | Node ランチャー（`/hooks` で信頼承認） | Node / PowerShell（信頼承認） | 終了コード `0`、標準出力なし |
| GitHub Copilot | CLI のフック登録 | Node / PowerShell | 終了コード `0`、標準出力なし |
| Google Antigravity | `agy` のフック登録 | Node / PowerShell | 終了コード `0` ＋ `{"decision":"allow"}` |

`forge init` と `forge manifest sync` は、全 OS で既定の Node ランチャーを登録し、`forge-fast` はコンパイルしません。macOS / Linux では `forge build-fast` の後に `forge manifest sync` を実行すると `forge-fast` が登録され、以後の sync はソースが新しければ再ビルドします。本体を更新した後は、導入先のプロジェクトごとに `forge build-fast` と `forge manifest sync` を実行してください。実行するまでは古い `forge-fast` が使われます。Mac での実測は、デーモンなしで `forge-fast` 48 ms・Node 82 ms、デーモンありで `forge-fast` 2.2 ms・Node 82 ms です。

`forge doctor --isolation-preflight` はフックの有効性、OS の書き込み拒否プローブ、環境変数内の実資格情報の有無をまとめて診断します。フックが無効化されていれば `HOOK_BYPASS_DETECTED`、OS の隔離プローブに失敗すれば `ISOLATION_BOUNDARY_UNAVAILABLE`、隔離外の環境に実資格情報が残っていれば `UNISOLATED_LIVE_CREDENTIALS` を返します。[ホスト・OS 互換性仕様](spec/design/02-host-and-os-compatibility-matrix.md)・[同期の実装](../src/hostgen/sync.ts)・[フック判定の実装](../src/security/hook-guard.ts)

具体的なコマンド・フラグ・復旧手順は [リファレンス](reference.md)、8 つの有限モデル検証の詳細は [形式検証報告](../formal/PROOF_REPORT.md) を参照してください。
