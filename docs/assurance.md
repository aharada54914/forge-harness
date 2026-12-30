# v7 の監査と検証範囲

## 保守用の検査

- Node.js 24 の `node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs` でホスト設定、単一入口、導入用コピー、リンク到達性、専門手順とテスト設計の必須項目、Playbooks の `npm pack` 範囲（4種マニフェスト・`LICENSE`・`SKILL.md` 同梱、および `qa/`・`test/`・`*.log` 除外）、Git 差分検査、ジョブ再実行スクリプトのページングと fail-closed 上限を確認します。手順の欠落や余分なスキルを入れた負例も検出します。Markdown の構造検査でモデルの判断は保証できません。
- Ubuntu の CI では一時ディレクトリへコピーし、配置と内容を検査します。v7 は Markdown のみなので、macOS と Windows の行列ジョブは置きません。実ホストを各 OS に導入する試験は含みません。
- Ubuntu の `python3 tests/recipes.py` は Python、JavaScript、Bash、C、SQLite の小さな正常例と失敗例を実行します。対象プロジェクト固有の試験は別途必要です。
- TLC は [Forge.tla](../formal/Forge.tla)（読取経路の非編集と結果不明のまま報告しない条件）と [PlaybooksPublish.tla](../formal/PlaybooksPublish.tla)（Playbooks の公開前 preflight と版ポインタ、負例 [PlaybooksPublishBroken.tla](../formal/PlaybooksPublishBroken.tla)）を探索します。さらに [PlaybooksRecovery.tla](../formal/PlaybooksRecovery.tla) で4ホストへの公開中断、再試行、手編集とポインタ更新を検査します。[再確認を省く負例](../formal/PlaybooksRecoveryBroken.cfg) は `PointerImpliesAllHosts` に違反する必要があります。実際のエージェントを拘束する仕組みはありません。他の TLA+ 資料と PROOF_REPORT は旧版の記録です。
- Security のワークフロー監査（`zizmor`）と Playbooks のパッケージ、ブラウザ、旧版ブリッジ試験を継続します。旧テストは履歴として残し、[専用の準備処理](../tests/stage-v6.mjs)で固定した v6 と現行ツリーの一致、および旧フック・CLI の再混入を Ubuntu で検査します。v6 の npm test と変異検査は v7 の配布物を試験しないため、通常の CI からは外します。Playbooks の旧連携試験だけが固定コミット `5a94f7d` を使います。再現用の基点は[移行手順](migration.md)にあります。
- CDK は `tests/cdk` で依存を固定し、CI で合成した S3 テンプレートとバージョニング欠落の負例を検査します。AWS への反映は行いません。

## 差分の保護

Anti-tamper（`.github/workflows/scripts/check-diff.mjs` / `guard.mjs`）は基点側のコードでマージ結果を Git オブジェクトとして読みます。PR 側のコードは実行しません。v7 では `changes/` と既存の `.forge/` 証跡を固定し、承認一覧（`.forge/approved-test-retirements.json`）は追記のみです。既存の検査（`tests/`・`*.test.*`）、ワークフロー（`.github/workflows/`）、形式モデル（`formal/`）、`package.json`、`extensions/forge-playbooks/qa/`、`.mutations` の変更・削除は、基点ブランチに先にマージされた期限内・SHA 一致の承認が必要です。承認者の本人性や検査の意味的な同等性は人のレビューに依存します。新規ファイルや手順変更も差分を確認してください。

製品変更の依頼を検査上の承認に転記することはありません。CI の成功とマージ可否は別々に確認してください。

## 確認済みの検証と未検証の範囲

### ホスト・実モデルでの確認

- **Codex CLI**: `0.172.0-alpha.2` の app-server で `initialize` 後に `skills/list` を実行し、配布フォルダーをコピーした合成作業場では `forge`、本体では `forge-harness:forge`（いずれも `.agents/skills/forge/SKILL.md`）が 1 件ずつ発見されることを確認しました。さらに v7.0.0 リリース前の実モデル検証として Codex（`gpt-6.3-astra` / `low`）で読取専用 `/forge` 依頼を実行し、実行前後の対象ファイル SHA-256 が完全一致することを確認しました。
- **Claude Code**: v7.0.0 リリース前の実モデル検証として Claude Code（`haiku`）で読取専用 `/forge` 調査（実行前後の対象ファイル SHA-256 完全一致）およびバグ修正 `/forge` 依頼（失敗再現→修正→再検証 `2/2 PASS`）を確認しました。
- **未確認ホスト**: GitHub Copilot および Google Antigravity の実ホスト上でのスキル自動発見と実モデル操作は未確認です。

### v7.0.0 リリースアーカイブの実物確認

- `forge-harness-v7.0.0.tar.gz` / `.zip`（53ファイル）をクリーン環境へ展開し、両アーカイブの構成一致、禁止パス・開発テスト・ログ混入 0 件、全 5 マニフェストの `forge-harness@7.0.0` 整合、`skills/forge/` 内 73 件の相対リンク全到達を確認しました。
- `forge-playbooks-0.1.1.tgz`（45ファイル）をクリーン環境へ展開し、`qa/`・`test/`・`*.log` 混入 0 件を確認した上で、`npm ci --omit=dev --ignore-scripts` 後に `forge-pb --help` および `forge-pb demo`（`status=PASS`、5ドメイン全通過）が動作することを確認しました。

### ローカル検証ツールでの確認

- **作業セッションでの最小再現確認**: 読取調査前後でのハッシュ一致、`double(3)` が期待値 6 に対し 7 を返して終了値 1 → 修正後に終了値 0（負数含む）、および `double(0)` に 1 を期待する意図的な失敗例（実測 0、終了値 1）を確認しました。
- **OpenTofu 1.9.1 / Bicep 0.34.44 / actionlint 1.7.7**: 外部プロバイダーなしの `validate` / `plan`、Bicep の `build --no-restore`（整数出力への文字列代入を `BCP033` で拒否）、actionlint の正常受理・`runs-onn` 拒否を確認済みです。Ubuntu CI でも `python3 tests/iac.py <Bicep実行ファイル> <OpenTofu実行ファイル>` を毎回実行します。
- **未検証**: Helm の取得確認（環境都合により HTTP 403）、他の言語や IaC の全専門手順、実クラウドのプレビュー・反映は未検証です。

## 変更の採否

配布前の判断には[スキル変更の評価](skill-evaluation.md)を使います。
