# Forge Harness v7

**開発依頼の入口は `/forge` 一つです。** 調査、設計、修正、機能追加、レビュー、進捗確認、再開を依頼文から選び、変更時には利用者が触れる画面や API、コマンドなどで結果を確かめます。

```text
/forge 注文の合計がずれる原因を調査だけして。ファイル変更禁止。
/forge 二重送信を防ぐ設計と、既存データを移行する手順を提案して。
/forge 空のカートで例外が出る。再現して直し、同じ操作と既存テストで確認して。
/forge CSV 出力を追加して。日本語と空欄を含む入力でも検証して。
/forge main との差分を読み取り専用でレビューして。
/forge 進捗と未検証の項目を教えて。
/forge 前回の作業を再開して。失敗した検査の原因を切り分け、同じ条件で再検証して。
```

## 導入

[skills/forge](skills/forge) ディレクトリを **references ごと**、利用先プロジェクトの次の場所のうち一つにコピーします。既存ファイルがある場合は先に[移行手順](docs/migration.md)を確認してください。Forge 用の Node.js、Python、OS 別セットアップは不要です。対象プロジェクトのビルドや試験には、そのプロジェクトのツールが必要です。

- Cursor は `.cursor/skills/forge/SKILL.md` を使用します。プラグイン導入時は `.cursor-plugin/plugin.json` を使います。このリポジトリには同じ内容を配置済みです。
- Codex は `.agents/skills/forge/SKILL.md` を使用します。このリポジトリには同じ内容を配置済みです。
- Claude Code は `.claude/skills/forge/SKILL.md` を使用します。プロジェクトスキルとして導入すると名前は `forge` です。このリポジトリには同じ内容を配置済みです。
- GitHub Copilot の Agent Skills 対応環境では `.github/skills/forge/SKILL.md` を使用します。このリポジトリには同じ内容を配置済みです。
- Google Antigravity は `.agents/skills/forge/SKILL.md` を使用します。

ホストごとのスキル、規則、指示ファイルの対応は [hosts](skills/forge/references/hosts.md) にあります。`/forge` は利用先の `AGENTS.md`、`CLAUDE.md`、`.cursor/rules/*.mdc` を読み、検証スキルは `verify-<app>/` としてホストのスキルフォルダへ置きます。

新しいセッションでスキル一覧を確認します。ホストがスラッシュ入力を予約している場合は、スキル選択機能で forge を選び、通常のメッセージとして「依頼文は『/forge …』です」と渡します。Codex のスキル選択では `$forge` を使えます。この本体を直接開いた Codex CLI では `forge-harness:forge` のように名前空間が付きました。プロジェクト配置とプラグインの二重導入は避けてください。

## 動作と制約

[入口の手順](skills/forge/SKILL.md)が既存テストと変更範囲を確認し、必要な場合だけ[検証レシピ](skills/forge/references/verification.md)、[DDD](skills/forge/references/domains.md)、言語別・SQL・IaC・CI の内部資料を参照します。失敗時は入力、期待値、実測値、終了状態を残し、修正後に同じ条件で確認します。未実行や権限不足は区別して報告します。

v7 はホスト上で読む Markdown です。権限の強制、隔離、常駐実行、承認発行、監査台帳の自動更新、外部モデルによる独立レビューは提供しません。権限はホストと利用先の規則に従います。[監査と検証範囲](docs/assurance.md)を参照してください。

参考にした [pstack](https://github.com/cursor/plugins/tree/3f7f415a493a0d5d42c8a178469f0146e8e7f6a1/pstack) は複数の公開スキルを持ち、既定の入口は poteto-mode です。依頼による手順選択と create-verification-skill の実動作確認の考え方を参考に、Forge では一つの公開スキルにまとめました。検証スキルと形式検証スキルの生成・保守、指示ファイルの読込は `/forge` の手順に含めています。

[Forge Playbooks](extensions/forge-playbooks) は独立した拡張です。旧版の資料は [docs/v6](docs/v6)、過去の証跡は changes、reports、benchmarks、examples に残しています。
