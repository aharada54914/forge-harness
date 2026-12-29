# v7 の監査と検証範囲

## 保守用の検査

- Node.js 24 の `node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs` でホスト設定、単一入口、導入用コピー、リンク到達性、専門手順の必須項目、Git 差分検査、ジョブ再実行条件を確認します。手順の欠落や余分なスキルを入れた負例も検出します。Markdown の構造検査でモデルの判断は保証できません。
- Ubuntu の CI では一時ディレクトリへコピーし、配置と内容を検査します。v7 は Markdown のみなので、macOS と Windows の行列ジョブは置きません。実ホストを各 OS に導入する試験は含みません。
- Ubuntu の `python3 tests/recipes.py` は Python、JavaScript、Bash、C、SQLite の小さな正常例と失敗例を実行します。対象プロジェクト固有の試験は別途必要です。
- TLC は [Forge.tla](../formal/Forge.tla)（読取経路の非編集と結果不明のまま報告しない条件）と [PlaybooksPublish.tla](../formal/PlaybooksPublish.tla)（Playbooks の公開前 preflight と版ポインタ、負例 [PlaybooksPublishBroken.tla](../formal/PlaybooksPublishBroken.tla)）を探索します。実際のエージェントを拘束する仕組みはありません。他の TLA+ 資料と PROOF_REPORT は旧版の記録です。
- Security のワークフロー監査と Playbooks のパッケージ、ブラウザ、旧版ブリッジ試験を継続します。旧テストは履歴として残し、[専用の準備処理](../tests/stage-v6.mjs)で固定した v6 と現行ツリーの一致、および旧フック・CLI の再混入を Ubuntu で検査します。v6 の npm test と変異検査は v7 の配布物を試験しないため、通常の CI からは外します。Playbooks の旧連携試験だけが固定コミット `5a94f7d` を使います。再現用の基点は[移行手順](migration.md)にあります。

- CDK は tests/cdk で依存を固定し、CI で合成した S3 テンプレートとバージョニング欠落の負例を検査します。AWS への反映は行いません。

## 差分の保護

Anti-tamper は基点側のコードでマージ結果を Git オブジェクトとして読みます。PR 側のコードは実行しません。v7 では changes と既存の .forge 証跡を固定し、承認一覧は追記のみです。既存の検査、ワークフロー、形式モデルなどの変更・削除は基点にある期限内の一致する承認が必要です。承認者の本人性や検査の意味的な同等性は人のレビューに依存します。新規ファイルや手順変更も差分を確認してください。

この移行 PR には main の v6 規則が適用されます。旧 hook とルート package.json の削除には、対象ごとの期限付き承認が先に必要です。製品変更の依頼を検査上の承認に転記することはありません。CI の成功とマージ可否は別々に確認してください。

## Cloud での確認

Codex CLI 0.172.0-alpha.2 の app-server で initialize 後に skills/list を実行し、対象ディレクトリと enabled を確認しました。配布フォルダーをコピーした合成作業場では forge、本体では forge-harness:forge がそれぞれ 1 件見つかりました。いずれも .agents/skills/forge/SKILL.md です。Claude Code、Copilot、Antigravity のホスト上での発見は未確認です。

合成作業場での codex exec による読取依頼はプロキシの HTTP 403 によりモデル応答に到達しませんでした。以下は手順を読んだ作業セッションでの手動確認です。

1. 読取調査の前後でテストと実装のハッシュが一致しました。
2. double(3) が期待値 6 に対して 7 を返し、node check.cjs が終了値 1 となりました。余分な加算を除いた後に同じコマンドが 0 となり、負数でも確認しました。
3. double(0) に 1 を期待する意図的な失敗例は実測 0、終了値 1 でした。

OpenTofu 1.9.1 は外部プロバイダーなしで validate と plan のテストを行い、正常例は成功、未宣言変数と誤った期待値はそれぞれ終了値 1 でした。Ubuntu CI でも `python3 tests/iac.py <Bicep実行ファイル> <OpenTofu実行ファイル>` で次の Bicep の例と合わせて確認します。

Bicep 0.34.44 の build --no-restore はローカル例を ARM に変換し、整数出力への文字列代入は BCP033 で拒否しました。actionlint 1.7.7 は正常な workflow を受理し、runs-onn を拒否しました。どちらも正常例 0、失敗例 1 です。Helm の取得は HTTP 403 でした。他の言語や IaC の専門手順、実クラウドのプレビュー・反映、実モデルによる一連の操作は未検証です。
