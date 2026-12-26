# Forge Harness カーネルの有限状態検証

2026-12-06、macOS arm64。TypeScript チェッカーは 8 モデルの 14,649 状態・85,238 遷移を探索した。各モデルの違反、デッドロック、残キューはいずれも 0。独立した TLA+ 仕様 8 件も TLC で探索を完了した。

| 仕様 | TS 状態 | TS 遷移 | 実装照合 | TLC 生成 / 固有 | 違反 / デッドロック |
|---|---:|---:|---:|---:|---:|
| INV-1 [OverdriveWorkflow](OverdriveWorkflow.tla) · [状態図](OverdriveWorkflow.mmd) | 10392 | 60696 | 259204 | 62640 / 10392 | 0 / 0 |
| INV-2 [FencedEpochProtocol](FencedEpochProtocol.tla) · [状態図](FencedEpochProtocol.mmd) | 1514 | 3092 | 4 | 45611 / 20259 | 0 / 0 |
| INV-3 [SeatbeltPrivilegeLattice](SeatbeltPrivilegeLattice.tla) · [状態図](SeatbeltPrivilegeLattice.mmd) | 353 | 18560 | 20482 | 38272 / 1280 | 0 / 0 |
| INV-4 HostHookFailClosed（旧仕様） | 192 | 192 | 54 | 320 / 192 | 0 / 0 |
| INV-5 [InputScopeEquivalence](InputScopeEquivalence.tla) · [状態図](InputScopeEquivalence.mmd) | 36 | 36 | 71 | 54 / 36 | 0 / 0 |
| INV-6 [SideEffectObservation](SideEffectObservation.tla) · [状態図](SideEffectObservation.mmd) | 240 | 260 | 84 | 880 / 640 | 0 / 0 |
| INV-7 [WaiverBranchOwnership](WaiverBranchOwnership.tla) · [状態図](WaiverBranchOwnership.mmd) | 48 | 72 | 13 | 108 / 72 | 0 / 0 |
| INV-8 [JcsCanonicalBijection](JcsCanonicalBijection.tla) · [状態図](JcsCanonicalBijection.mmd) | 1874 | 2330 | 1166 | 630 / 420 | 0 / 0 |

TS は初期集合から到達した状態を直列化して識別する。遷移数には終端の `Done` を含む。TS と TLC は状態表現が異なるため、探索件数も異なる。

## CHG-034　操作の警告と記録

[HostHookAdvisory](HostHookAdvisory.tla)（[状態図](HostHookAdvisory.mmd)）は上表の旧 INV-4 を置き換える。4 ホストで、判定不能、タイムアウト、出力先の障害を含めて終了コードを 0 とする。警告用の出力が可能なら標準エラーにコードを送り、標準出力は Antigravity の許可応答だけを使う。OS の隔離境界に関する `GrantBound` は維持する。

macOS の実装照合では 224 状態と 224 遷移を探索した。判定処理 48 件と C クライアントの出力・フレーム検査 22 件で違反、デッドロック、残キューは 0。

## 追加検証　Git index と証跡の鮮度

[READY_TO_SHIP に進むときの証跡判定](IndexReceiptIdentity.tla) では、verify と reconcile の各時点で HEAD、作業ファイル、ステージ内容、Git のキャッシュを記録する。各項目を 2 値に抽象化し、検証前後の変更と元に戻る操作を探索する。他のゲートを満たした状態で再開したとき、両証跡の入力が現在と一致すれば受理し、いずれかが異なれば失効する。

TLC は 25,937 状態を生成し、8,464 固有状態を探索した。違反・残キューは 0。キャッシュまで比較する旧方式に置き換えると `NoFalseStale` に、ステージ内容を比較から外すと `NoFalseReady` に反例が出る。Git のバイナリ形式はモデルの外にあり、[実際の Git を使う証跡テスト](../tests/unit/quality-evidence.test.ts) で保存形式の変更とステージ内容の変更を区別できることを検査する。

[実装照合](index-receipt-observations.ts) は HEAD、作業ファイル、ステージ内容、index 形式（v2/v4）をそれぞれ 2 通りに設定し、本番の `computeWorktreeStateDigest` を 16 回呼ぶ。TLC は観測したハッシュで同じ 2 不変条件を再検査する。旧版 `cb30a7c` の観測値では `NoFalseStale` の反例を再現できる。再実行には CI が SHA-256 を固定した JAR を指定する。

```sh
npm run tlc -- /path/to/tla2tools.jar
```

モデルが対象とするのは、他のゲートが成立した状態での証跡比較である。Git コマンドの並行実行中に起きる全順序、実 OS のクラッシュ、ハッシュ衝突をこの照合で保証することはできない。ゲートの実動作とステージのフラグや競合は別途 CLI と実 Git のテストで検査する。

## 2026-12-08 の既存仕様の再点検

上表は12月6日の測定値。実装 `90fa89f` との照合で、次の性質を追加した。

| 性質 | 失敗を見分ける条件 | 検査場所 |
|---|---|---|
| 入力が同じ証跡を維持し、ステージ変更を検出する | 旧実装の実測値で誤失効。ステージを無視する対照でも誤受理 | [実測値の採取](index-receipt-observations.ts)、[TLC の正例と負例](check-tlc.sh)、[実 Git の境界例](../tests/unit/index-identity.test.ts) |
| BLOCKED から正しいフェーズに復旧できる | FAILED へ進めるだけでは復旧とはいえない。旧方式で手動承認モードに自律権限を要求すると `RecoveryAvailable` 違反 | [モデルと復旧条件](OverdriveWorkflow.tla)、[実 CLI の回帰テスト](../tests/unit/software-factory.test.ts) |
| 同じ前提で2回失敗した変更を再試行させない | 前提を更新せず復旧が可能なら `PremiseRequired` 違反 | [TLC 設定](OverdriveWorkflow.cfg) |
| 未解決の Mini-ADR がある間はフェーズを進めない | IMPLEMENTING と SELF_CHECKING で待機し、再開を繰り返しても fencing token を消費しない。解決後は通常のゲートに戻る | [実 CLI の回帰テスト](../tests/unit/software-factory.test.ts)。このケースで EVALUATING・READY_TO_SHIP は未検査 |

更新した OverdriveWorkflow は 95,616 状態を生成し、固有 16,518 状態を探索した。復旧条件をすべて満たせば正しい遷移を選べることを検査する。承認者が将来必ず応答するという仮定は置いていない。TypeScript チェッカーの8モデルと新しい TLC の探索範囲は異なる。

仕様を変えるときは上の性質に対応する実装・CLI ケースも更新し、旧動作を戻した際に意図した不変条件が破れることを確認する。これは pstack の[形式検証の作成](https://github.com/cursor/plugins/blob/main/pstack/skills/create-formal-verification-skill/SKILL.md)・[保守](https://github.com/cursor/plugins/blob/main/pstack/skills/maintain-formal-verification-skill/SKILL.md)にある対象範囲・実装対応・反例の記録をこのプロジェクトに適用したもの。実装の観測結果を仕様と照合する方法は [TLA+ の Trace Validation](https://docs.tlapl.us/using:tlc:trace_validation) と [OmniLink（2026）](https://arxiv.org/abs/2601.11836) を参照した。ここで TLC に渡す入力は16通りの実測ハッシュであり、並行プロセスのイベント列の採取と再生は対象外。

## 発見した 5 件の反例と修正

| 発見元 | 修正前の反例 | 修正と回帰検証 |
|---|---|---|
| 縮小付き PBT | Antigravity の拒否理由に長い ASCII や `é` を含めると、エスケープ後の JSON と改行が 512 バイトを超え、C クライアントが理由を失った。 | [hook-guard.ts](../src/security/hook-guard.ts) はコードポイント単位で JSON 表現の長さを積算する。[プロパティ](../tests/properties/hook-guard.property.test.ts) がフレーム長と復号を確認する。 |
| INV-2 | A が取得後に書かずに解放すると、別プロセスの B が同じトークンを受け取った。 | [epoch-store.ts](../src/ledger/epoch-store.ts) は取得時に発行済み最大値を永続化する。[実プロセス照合](epoch.ts) でスロットが同じでも B のトークンが増えることを確認した。 |
| INV-2 | 2 番目の epoch に先行レコード全体の参照がなく、state と runtime の個別ハッシュだけでは所有者情報の変更を検出できなかった。 | [epoch-store.ts](../src/ledger/epoch-store.ts) が先頭の `null` と後続の `jcsSha256(previousEpochRecord)` を記録・検証する。既存履歴との境界、先頭リンクの欠落、前任メタデータの変更は [unit テスト](../tests/unit/epochs.test.ts) で検査する。 |
| INV-5 | Linux の除外ファイル `.DS_Store` が `/dev/null` に置き換わり、対象パスを空ファイルとして読めた。 | [support.ts](../src/packs/support.ts) は通常の除外に同種のモード 000 のマスクを使い、`.env` 系ファイルに空デバイスを使う。[入力照合](inputs.ts) は生成引数と実マスクの種別・権限を確認する。 |
| INV-6 | 完了 T−10 秒に対して、T−20 秒に観測した SQL 状態を受理した。 | [sql.ts](../src/packs/sql.ts) と [CLI](../src/cli.ts) に下限 `minObservedAt` / `--since` を追加した。[観測照合](observations.ts) は完了前と未来を拒否し、境界を含む有効期間の一致を受理することを確認する。 |

## 不変条件と実装照合の範囲

1. **配送と再開**　15 状態、tier 0–2、2 モード、独立性、権限、不可逆性、連続失敗 0・1・2（2 以上の代表）、ドリフト、校正 3 値、tier 2 の hotfix を組み合わせた。1,152 条件 × 15 遷移元 × 15 遷移先を [evaluateTransition](../src/pure/transitions.ts) と照合。不可逆操作の配送拒否、BLOCKED での grant 失効、再開時の再発行を含む。さらに履歴と最新の評価証跡の独立性を 4 組で [requireIndependentEvaluations](../src/ledger/quality-evidence.ts#L84) と照合した。復旧モデルは人の承認や再校正が可能と仮定する。実際の unblock は失敗 2 回以上で前提の再検証を要求し、仕様承認前なら SCOPING、hotfix なら RECONCILING に戻る（[分岐](../src/overdrive/engine.ts#L492)）。承認と grant を 1 つの権限ビットにまとめており、失効した承認や Git の移動との完全な直積、[proveDelivery](../src/overdrive/engine.ts#L375) のファイル・Git 操作を含む全遷移は未照合。
2. **epoch と復旧**　2 ワーカー、1 evictor、3 スロット、取得系列を最大 5 として取得・解放・期限切れ・退避・ステージ・リンク・リンク前後のクラッシュ・投影・回復を探索。ログの prefix 保持と投影の上限を検査し、実 ledger でトークン、前任参照、2 件の公開、state.json 消失後の読み出しと修復を確認した。全スケジュールで実 OS をクラッシュさせる検証、電源喪失やファイルシステムの永続化順序は対象外。
3. **入れ子 sandbox**　7 個の 2 値オプションの外側 128 × 内側 128 組について [broker の要求検証](../src/packs/seatbelt-broker.ts#L38) を実行。macOS では許容される 4,096 組の [生成プロファイル](../src/packs/support.ts#L461) を調べ、祖先の read・write 制限、mask、localhost との一致を確認した。実 sandbox で無害なコマンドの起動も確認。任意段の包含は有限の権限集合の交差による帰納的性質。パス、モデル CLI の資格情報、ソケットの全種類を実カーネルで照合したものではない。
4. **ホストフック（旧仕様）**　4 ホスト × 6 結果 × 境界 2 値 × 危険度 2 値を列挙。通常の許可・拒否は実 hook を 32 ケースで照合。実 [C クライアント](../native/forge-fast.c#L124) を使った 22 ケースでは、拒否・タイムアウト応答・期限切れの書込・Antigravity の ASCII JSON フレームを検査した。故障を判定した後の出力関数を直接呼ぶ検査で、実 daemon の子プロセス停止や満杯パイプの全タイミングは未検証。境界欠落時の grant はモデルと[実装の境界検査](../src/security/hook-guard.ts#L1340)を読み合わせた。全ホストで grant 発行を実走させてはいない。
5. **入力範囲**　tracked、untracked、ルートと入れ子の .git、.DS_Store、.env*、.forge の bin・cache・run・staged-plugins・evidence、変更の state.json と runtime、依存パッケージ・依存 cache、相対・絶対・外向きリンクの 18 ケース。個々の内容変更またはリンクの削除で実 digest の変化を測り、[実 verification copy](../src/ledger/quality-evidence.ts)、Seatbelt のマスク式、bwrap の生成引数と照合。外向きリンクでは digest と copy の双方が同じエラーで入力を拒否した。元データの可視性について代表クラスの比較は一致。通常の除外には読み取り権限のないマスク、.env ファイルには空デバイスが生成されることも確認した。Linux の bwrap 実行は未検証。
6. **SQL・Cloud 観測**　時刻を 5 分超の過去・完了前・完了時・現在・未来に分割。SQL の入力ハッシュ・エンジン・実行制限・マイグレーション列、Cloud の一致・不足・過剰・changeRef 混入を検査。SQL 公開 API を 60 ケース、[Cloud の本体観測関数](../src/packs/cloud.ts#L1343) をローカルの読み取り専用テスト入力で 20 ケース、SQL CLI を 4 ケース実行。Cloud が VERIFIED 相当を返したのは、新鮮でリソースが一致したケースだけだった。DB やクラウドの実リソース、再試行コマンドから適用に至る全経路は未検証。
7. **waiver 所有権**　実 Git DAG で基点、PR、進んだ main の 3 候補を試し、PR による CODEOWNERS 編集と main の更新の有無を組み合わせた。[ownersOfWaivers](../src/security/waiver-review.ts#L28) で基点の所有者だけが認められ、PR の追加所有者は認められなかった。署名なしの公開 API の拒否も確認。署名付き承認の全経路、複数 merge-base や任意サイズの DAG は未証明。
8. **JCS の正規化**　15 個の JSON 葉、空コンテナ、配列、オブジェクト、入れ子、特殊キーと UTF-16 の順序を含む有限集合。キー順の全置換、型をまたぐ衝突、復号結果を [canonicalizeJcs](../src/pure/jcs.ts) に対して照合。数値の同値類では +0 と −0 を同一視する。無限の JSON 値域、任意の深さ、任意精度数を証明するものではない。

daemon のソケット所有者・peer credentials、キャッシュ失効、schema ごとのデコード、hostgen の配布物とインストール済みフックの対応、side effect と ledger 更新の間のクラッシュは、上の 8 モデルで独立した不変条件として全探索していない。今回の結果からカーネルの暗黙的不変条件をすべて発見したとは結論できない。


## 証明書と再現方法

各 SHA-256 は TS チェッカーが探索順に記録した状態・遷移・違反ラベルに対応する。実装照合の結果は同じコマンドの `violations` に含まれる。

| 領域 | グラフ SHA-256 |
|---|---|
| INV-1 | `a6a31417e483bbcde88668b7f6d4a8fbe1815e10b4d3d324d53585af9f1d5357` |
| INV-2 | `8e232e50b213e8c013dc5e58f86b997d20dc18ceaf7c5f81b07a786c0a8ffc99` |
| INV-3 | `4e722c7bc89282d51faa6ca929d8cb9066e71d1edf9914f77806d71f95238196` |
| INV-4 | `38c3676d89788b2d71b9e500bc63df1ef5fdd0ae507e9d116d7a03033697a38b` |
| INV-5 | `16fb63f811dfc346a1272a9d55aee107051d0979ce55be648879bef09a25187c` |
| INV-6 | `a9c80e08cf299efe605df9fa9a901621137977d285537d1524bcbbf3d862eb0d` |
| INV-7 | `23cb09a17bed7909f0119f07e76dcdd880a1b2741aff5535dc198188f307db03` |
| INV-8 | `40fe917a29c42d8349eca9dea5047d6c382237d4f1e41a68f4a50f35664adade` |

```sh
node formal/model-checker.ts
node --test 'tests/formal/*.formal.test.ts'
npm test
```

TLC 2.19 は各仕様のディレクトリで `java -cp "$TLA_JAR" tlc2.TLC -workers 1 -fp 0 -config <model>.cfg <model>.tla` を実行した。全 8 件のログで `No error has been found` と残キュー 0 を確認した。

## ライブ試行

Claude の利用上限を検出し、読み取り専用の著者ディレクトリで `gemini-4-neon-high` が修正を生成した。仕様とゲートの評価は `gpt-6.2-sol` が担当し、どちらも `INDEPENDENT`。校正の終了コードは 0、2 親マージ後は `DELIVERED`、監査は 10/10 `VERIFIED`。[試行記録](../reports/pilot-trial-report.json)

## Windows の起動先と OS 隔離

[WindowsLaunchIdentity](WindowsLaunchIdentity.tla) は通常のパスと短縮パスを区別し、短縮先が準備後に消える場合、別ディレクトリに差し替わる場合、隔離が成立しない場合を探索する。起動先が許可済みのプロジェクトと一致し、隔離に成功した場合だけ受理する。TLC 1.7.4 で生成 59 状態、固有 38 状態、残キュー・違反・デッドロックは 0。起動時に存在だけを確認する変異で `SameProject`、隔離失敗を無視する変異で `FailClosed` の反例が出ることも CI で要求する。

モデルでは起動時の照合を一つの操作に抽象化する。NTFS の操作の原子性、呼び出し中の競合、Windows API の文字数制限までは証明しない。実装ではコンテナ内でも作業ディレクトリを照合し、[Windows テスト](../tests/unit/windows-sandbox.test.ts) で書き込み禁止と保護対象の読み取り禁止を検査する。
