---
name: forge-playbooks
description: Cloud、データ、アプリ、UI、配備の変更を設計し、案件固有の検証をForge Harnessに結び付ける。
---

業務目標、作業権限、破ってはいけない条件を確認する。案件の構成は forge-pb inspect で調べ、変更の候補は forge-pb route で絞る。設計相談は --design とし、実行・変更の依頼と区別する。

実装仕様や計画に複数の妥当な形があるときは [Arena](../../../extensions/forge-playbooks/ARENA.md) を使う。成果の判定方法を保ち、手段と仮説は新事実に応じて改訂する。

必要な資料を選ぶ。[Cloud](../../../extensions/forge-playbooks/playbooks/cloud.md) / [Data](../../../extensions/forge-playbooks/playbooks/data.md) / [App](../../../extensions/forge-playbooks/playbooks/app.md) / [UI](../../../extensions/forge-playbooks/playbooks/ui.md) / [Release](../../../extensions/forge-playbooks/playbooks/release.md)。

案件固有の操作と観測には [生成と保守](../../../extensions/forge-playbooks/SKILL-GENERATION.md) と [実証](../../../extensions/forge-playbooks/playbooks/proof.md) を参照。`--write` はホストの `verify-<app>/` に pstack 互換の検証スキルを置く。`.forge-pb/` は版管理用。生成直後は DRAFT であり、Launch / Doctor / Drive / Evidence / Cleanup を一度実行するまで成果物にしない。合成例の成功は実環境の成功を意味しない。

導入済みのpstackでは必要な設計や検証手法だけを利用する。実行権限・独立評価・マージ管理はForgeに一元化する。新しい確認事項は実効検査と対応づけ、成否不明の処理を再実行する前に保存先を照会する。
