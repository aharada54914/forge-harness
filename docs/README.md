# Forge Harness ドキュメント一覧

このディレクトリには、現行の **Forge Harness v7.0.0** 向けドキュメントと、旧版 **v6.0** のアーカイブ資料を収めています。

[リポジトリ README](../README.md) · [スキル本体 (`skills/forge`)](../skills/forge/SKILL.md) · [Forge Playbooks](../extensions/forge-playbooks/README.md) · [保守者規約 (`AGENTS.md`)](../AGENTS.md)

## 現行ドキュメント（v7.0.0）

| ドキュメント | 内容 |
| --- | --- |
| [migration.md](migration.md) | v6 から v7.0.0 への移行・切り戻し手順、リリースアセット導入方法 |
| [assurance.md](assurance.md) | CI・TLC 形式検証・Anti-tamper・Playbooks パッケージ検査・実モデル確認の範囲と制約 |

### 関連する現行ドキュメント（リポジトリ内）

- [../README.md](../README.md): v7.0.0 の概要、導入手順、配布アセット一覧
- [../skills/forge/SKILL.md](../skills/forge/SKILL.md): `/forge` 単一入口の手順本体と専門リファレンス群
- [../skills/forge/references/hosts.md](../skills/forge/references/hosts.md): Cursor / Claude Code / Codex / Copilot / Antigravity の配置・マニフェスト対応表
- [../extensions/forge-playbooks/README.md](../extensions/forge-playbooks/README.md): 独立拡張 Forge Playbooks 0.1.1 の導入・使い方・CLI リファレンス
- [../extensions/forge-playbooks/SKILL-GENERATION.md](../extensions/forge-playbooks/SKILL-GENERATION.md): 案件別検証スキル（`verify-<app>`）の生成・更新手順
- [../extensions/forge-playbooks/ARENA.md](../extensions/forge-playbooks/ARENA.md): 複数設計案の比較・統合手順（pstack Arena 準拠）
- [../AGENTS.md](../AGENTS.md): リポジトリ保守者向けルールと自動検査対応表

## アーカイブ済みドキュメント（v6.0 履歴）

- [v6/README.md](v6/README.md): 旧版 v6.0（固定コミット `5a94f7de4f27fbf7c6b6991d0697a34a3909eca2`）のアーキテクチャ・CLI リファレンス・スキルガイド・仕様書群の索引。現行 v7 には存在しない旧 CLI やフック仕様を含むため、新規導入では参照しないでください。
