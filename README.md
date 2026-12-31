# Forge Harness v7.0.0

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

### 方法 1: GitHub Release アーカイブから導入（推奨）

[GitHub Release v7.0.0](https://github.com/aharada54914/forge-harness/releases/tag/v7.0.0) の配布アーカイブには、プラグイン利用に必要なファイルのみ（開発用テスト・QAハーネス・ログを除外）を同梱しています。

- **`forge-harness-v7.0.0.tar.gz` / `.zip`**（53ファイル）: `skills/forge/`（45ファイル）、5種のプラグインマニフェスト（`plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json`, `.antigravity-plugin/plugin.json`）、`LICENSE`、`README.md`、`docs/migration.md`
- **`forge-playbooks-0.1.1.tgz`**（45ファイル）: 独立拡張 [Forge Playbooks](extensions/forge-playbooks/README.md) のランタイム・CLI・スキーマ・プレイブック・スキル・マニフェスト・`LICENSE`
- **`SHA256SUMS.txt`**: 各アーカイブの SHA-256 チェックサム

アーカイブを展開し、`skills/forge` を **references ごと**、利用先プロジェクトのホスト別スキルフォルダへコピーします（または展開ディレクトリをプラグインとして登録します）。

### 方法 2: リポジトリからコピーして導入

[skills/forge](skills/forge) ディレクトリを **references ごと**、利用先プロジェクトの次の場所のうち一つにコピーします。既存ファイルがある場合は先に[移行手順](docs/migration.md)を確認してください。Forge 用の Node.js、Python、OS 別セットアップは不要です。対象プロジェクトのビルドや試験には、そのプロジェクトのツールが必要です。

- Cursor は `.cursor/skills/forge/SKILL.md` を使用します。プラグイン導入時は `.cursor-plugin/plugin.json` を使います。このリポジトリには同じ内容を配置済みです。
- Codex は `.agents/skills/forge/SKILL.md` を使用します。プラグイン導入時は `.codex-plugin/plugin.json` またはルートの `plugin.json` を使います。このリポジトリには同じ内容を配置済みです。
- Claude Code は `.claude/skills/forge/SKILL.md` を使用します。プラグイン導入時は `.claude-plugin/plugin.json` を使います。プロジェクトスキルとして導入すると名前は `forge` です。このリポジトリには同じ内容を配置済みです。
- GitHub Copilot の Agent Skills 対応環境では `.github/skills/forge/SKILL.md`（または `.agents/skills/forge/SKILL.md`）を使用します。プラグイン導入時は `plugin.json` を使います。このリポジトリには同じ内容を配置済みです。
- Google Antigravity は `.agents/skills/forge/SKILL.md` を使用します。プラグイン導入時は `.antigravity-plugin/plugin.json` を使います。

ホストごとのスキル、規則、指示ファイルの対応は [hosts](skills/forge/references/hosts.md) にあります。`/forge` は利用先の `AGENTS.md`、`CLAUDE.md`、`.cursor/rules/*.mdc` を読み、検証スキルは `verify-<app>/` としてホストのスキルフォルダへ置きます。

新しいセッションでスキル一覧を確認します。ホストがスラッシュ入力を予約している場合は、スキル選択機能で forge を選び、通常のメッセージとして「依頼文は『/forge …』です」と渡します。Codex のスキル選択では `$forge` を使えます。この本体を直接開いた Codex CLI では `forge-harness:forge` のように名前空間が付きました。プロジェクト配置とプラグインの二重導入は避けてください。

## 動作と制約

[入口の手順](skills/forge/SKILL.md)が既存テストと変更範囲を確認し、必要な場合だけ[検証レシピ](skills/forge/references/verification.md)、[DDD](skills/forge/references/domains.md)、言語別・SQL・IaC・CI の内部資料を参照します。失敗時は入力、期待値、実測値、終了状態を残し、修正後に同じ条件で確認します。未実行や権限不足は区別して報告します。

優先順位、成功指標、改善の根拠が未確定で作業に影響するときは、ホストに表示済みの Decision Forge スキルを一つだけ提案します。例えば成功指標が未定なら `project-goals` が候補です。呼び出しは利用者が選びます。通常のバグ修正や未導入時は、追加の探索や確認なしで進みます。

v7 はホスト上で読む Markdown です。権限の強制、隔離、常駐実行、承認発行、監査台帳の自動更新、外部モデルによる独立レビューは提供しません。権限はホストと利用先の規則に従います。[監査と検証範囲](docs/assurance.md)を参照してください。

参考にした [pstack](https://github.com/cursor/plugins/tree/3f7f415a493a0d5d42c8a178469f0146e8e7f6a1/pstack) は複数の公開スキルを持ち、既定の入口は poteto-mode です。依頼による手順選択と create-verification-skill の実動作確認の考え方を参考に、Forge では一つの公開スキルにまとめました。検証スキルと形式検証スキルの生成・保守、指示ファイルの読込は `/forge` の手順に含めています。

## ドキュメント一覧

| ドキュメント | 内容 |
| --- | --- |
| [skills/forge/SKILL.md](skills/forge/SKILL.md) | `/forge` 単一入口の本体手順と各種リファレンスへの索引 |
| [skills/forge/references/hosts.md](skills/forge/references/hosts.md) | ホスト別のスキル配置先・マニフェスト・指示ファイル対応表 |
| [docs/README.md](docs/README.md) | ドキュメント全体の目次（現行 v7 資料と旧 v6 アーカイブの区分） |
| [docs/migration.md](docs/migration.md) | v6 から v7 への移行・切り戻し手順 |
| [docs/assurance.md](docs/assurance.md) | CI・TLC 形式検証・Anti-tamper・実モデル確認を含む監査と検証範囲 |
| [extensions/forge-playbooks/README.md](extensions/forge-playbooks/README.md) | 独立拡張 Forge Playbooks 0.1.1 の導入・使い方・CLI リファレンス |
| [AGENTS.md](AGENTS.md) | リポジトリ保守者向けのルールと自動テスト強制対応表 |
| [docs/v6/README.md](docs/v6/README.md) | 旧版 v6.0 仕様書・設計書・リファレンスのアーカイブ索引 |

[Forge Playbooks](extensions/forge-playbooks/README.md) は独立した拡張です。旧版の資料は [docs/v6](docs/v6/README.md)、過去の証跡は `changes`、`reports`、`benchmarks`、`examples` に残しています。
