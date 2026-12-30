# Windows 11 検証で見つかった問題と回帰テスト

> **アーカイブ注記（v6.0 履歴資料）**: 本書は旧版 v6.0 時点の Windows 11 ネイティブ実装検証記録です。現行 v7.0.0 の監査と検証範囲は [../assurance.md](../assurance.md) を参照してください。

## 旧版でスキップした24件

対象は Windows 11 Enterprise 26H2、Intel x64、Node.js 24.22.3 での `76cf2b2`（マージ後の `fe2d29c` と同じツリー）。`npm test` は221件合格、失敗0件、スキップ24件。下表の番号はログの出現順。各ファイル名は `tests/` 以下。20〜23は今回、Windows でも実行して合格した。残り20件は各 OS で使う実装を対象としており、Windows の合格数には含めない。

| 番号 | 何を確認するか | Windows での扱い | テストファイル |
|---:|---|---|---|
| 1 | C 版の単発起動で壊れた Antigravity 応答を拒否 | POSIX 版のみ | mutations/contracts |
| 2 | 常駐・単発の両経路で一括判定の順序を維持 | POSIX 版のみ | unit/daemon |
| 3 | 常駐 RPC がファイルの更新・作成・削除を検出 | POSIX 版のみ | unit/daemon |
| 4 | フックの制限時間を超えたプロセス群を終了 | POSIX 版のみ | unit/native-timeout |
| 5 | 接続後に停止したデーモンに対しホスト別の時間切れを返す | POSIX 版のみ | unit/native-timeout |
| 6 | Antigravity 応答のサイズと判定数を検査 | POSIX 版のみ | unit/native-timeout |
| 7 | 標準出力が詰まっても締め切りを維持 | POSIX 版のみ | unit/native-timeout |
| 8 | UNIX ソケット両端を認証し、失敗時は切断 | UNIX ソケット専用 | unit/peer-credentials |
| 9 | Node 権限制限下でアドオンなしに接続済み記述子を認証 | UNIX ソケット専用 | unit/peer-credentials |
| 10 | 校正が必要で、実行入力の変更で失効する | macOS 用の校正環境 | unit/project-calibration |
| 11 | 記録したキャッシュとリンク先に読み取りを限定 | macOS Seatbelt | unit/project-calibration |
| 12 | 受入コマンドが対象の変異だけを検出 | Seatbelt または Linux bwrap | unit/project-calibration |
| 13 | 作業ツリーでの検証時に一時領域だけ書き込み可能 | macOS Seatbelt | unit/security |
| 14 | 一時領域を削除する前に常駐プロセスを停止 | macOS Seatbelt | unit/security |
| 15 | 多重隔離時にファイル制限・書き込み禁止・ループバック禁止を継承 | Seatbelt または Linux bwrap | unit/security |
| 16 | マウントした inode が想定外なら実行前に拒否 | Linux 専用 | unit/security |
| 17 | ファイル記述子によるバインドがない bwrap を拒否 | Linux 専用 | unit/security |
| 18 | 継承したブローカーの強制力を実測 | Linux 専用 | unit/security |
| 19 | Antigravity が継承した実効ポリシーを確認 | macOS Seatbelt | unit/security |
| 20 | tier-0 の復旧で自律権限を新たに付けない | 再有効化・合格 | unit/software-factory |
| 21 | 承認がない、または古い緊急修正の復旧を拒否 | 再有効化・合格 | unit/software-factory |
| 22 | 不可逆な設計判断は承認を経て実装開始時に停止 | 再有効化・合格 | unit/software-factory |
| 23 | リンク済み作業ツリーで依存関係の複製の変更を拒否 | 再有効化・合格 | unit/verification-copy |
| 24 | ソケット用ディレクトリの正規パス、所有者、0700、84バイト未満を確認 | UNIX ソケット専用 | properties/scrub-dashboard-socket.property |

## 再発防止

- 20〜22 のテストは POSIX 用の固定リストで環境変数を選んでいた。Windows の `Path` や `SystemRoot`、一時領域を落とし得るため、OS 別の `safeEnv` と独立した一時プロファイルを使う。23 は Windows 一括除外を外して現行実装で成功した。過去に除外した理由は今回の結果だけでは断定できない。[CI](../.github/workflows/scripts/windows-recovery.mjs) は4件の名前、合格数、スキップ数を確認する。
- 独立レビューの検証では、長い仕様全文を512文字制限のある目標欄に渡していた。目標と仕様を分離し、コミットした `SPEC.md` の内容を照合して評価対象に指定する。[回帰テスト](../.github/workflows/scripts/windows-review-spec.test.mjs) は長い日本語と改行の保持を実 Git で検査し、古い入力、同じベンダー、証跡の欠落、審査中の変更も拒否する。外部 AI の回答の品質はこのテストの対象外。
- Node.js で600文字の作業ディレクトリを子プロセスに直接渡すと起動前に `ENOENT` になった。Windows の長いパス設定だけでは解消しなかった。さらに Node.js 24.22.3 では、長いインストール先でコンパイルキャッシュを有効にすると `ping` も時間内に終了しなかった。キャッシュの有無を切り替えて切り分けた。長い場所ではこの最適化を使わず、プロセス起動には照合済みの短縮パスを使う。フックは実際の起動先も照合し、長いパスへの再移動を避ける。
- MXC は作業場所とファイル許可先を別々に処理する。作業場所だけ短くしても `0x800700CE` が発生した。権限を実パスで検査した後、作業場所、許可先、拒否先をまとめて変換する。コンテナ内ではジャンクションそのものへの属性アクセスも拒否され得る。親ディレクトリに一時リンクを張り、許可を子だけに限定して、起動前後のボリューム番号とファイル ID を比較する。[TLA+ と TLC](../formal/PROOF_REPORT.md) では起動先と隔離の条件を、[実機試験](../tests/unit/windows-sandbox.test.ts) では読み書きの可否を検査する。
- Git for Windows 2.56.1 は作業ツリー探索時に短縮先を展開する。長いルートで `core.longpaths=true` でも `diff` に失敗した。インデックス参照には Git の管理領域を明示する。変更範囲の検出は、通常の検証と同じ入力を短い一時領域に複製し、元のインデックスに対して行う。クリーン判定やマージの権限にはこの複製を使わない。SQLite も長い絶対パスでは排他制御用の DB を開けないため、同一ファイルを短縮パスから開く。[CI の600文字試験](../.github/workflows/scripts/windows-path.test.mjs) でプラグインの生成、4ホストの判定、変更・削除・新規の区別、台帳の作成、リンク差し替え拒否を検査する。
