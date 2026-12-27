# 10. Day 2+ 継続進化・仕様改訂・バグ修正・緊急ホットフィックス 技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-10`
- **所属コンテキスト**: System Evolution & Change Context（Workflow Orchestration の Day 2+ 中核）
- **集約ルート**: `ChangeRequest`（`changes/CHG-NNN/change.yaml`）
- **関連スキーマ**: [change-request.schema.json](../schemas/change-request.schema.json)（`execution_mode` 既定 `"overdrive"`）, [workflow-ledger.schema.json](../schemas/workflow-ledger.schema.json)（`exit_predicate`, `autonomy_grant`, `consecutive_same_gate_failures`, `premise_checks`）
- **依存**: [00-concept.md](../00-concept.md), [01-core-kernel.md](./01-core-kernel.md), [02-pack-ddd.md](./02-pack-ddd.md), [03-pack-sql.md](./03-pack-sql.md), [04-pack-cloud.md](./04-pack-cloud.md), [05-security-and-governance.md](./05-security-and-governance.md), [08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md), [11-ui-design-and-status-dashboard.md](./11-ui-design-and-status-dashboard.md)

---

## 1. 背景と問題意識：なぜ Day 2+ 専用設計が不可欠か

新規構築（Day 1）だけに最適化された SDD / AI 開発ハーネスは、システム稼働後（Day 2+）に以下の 4 つの構造崩壊を起こす。

1. **仕様の乱立と陳腐化（Spec Graveyard）**: 機能追加や改修のたびに `specs/feat-001`〜`specs/feat-080` が積み上がり、「今動いているシステムの正しい仕様」がどれかエージェントにも人間にも分からなくなる。
2. **バグ原因の誤分類**: 仕様抜け（Spec Defect）やドメイン境界誤り（Domain Defect）、基盤設定誤り（Infra/Config Defect）なのにコードだけパッチを当て、仕様と実装の乖離が拡大する。
3. **変更波及の見落とし（Silent Cross-Layer Breakage）**: DDD の集約やデータ分類、デザイントークンを変えたのに、下流の UI・SQL 制約・RLS・Cloud IAM・既存 API 互換性が追随しない。
4. **緊急障害時のハーネス迂回（Shadow Hotfix）**: 本番障害時に通常ゲートが重すぎて人間がハーネスを外して直接パッチを当て、以後ずっと仕様・テスト・IaC がドリフトしたまま放置される。

Forge Harness v6.0 は、**「Living System Spec（現行正本）」と「Change Delta（変更差分）」の二層モデル** と **6 種の変更レーン（Break-Glass Hotfix＋事後精算義務を含む）** により、Day 1 から Day 2+ まで切れ目なく統治する。さらに `change.yaml` の `execution_mode: "overdrive"`（既定）により、可逆な Day 2+ 変更は人間 `Approved` 待ちなしで `Open → Approved → In-Progress → Reconciled` を自走する（§2.3）。人間承認を各段に挟む運用は `execution_mode: "governed"` で選択する。

---

## 2. 二層仕様モデル：Living System Spec vs Change Delta

```mermaid
flowchart TD
    subgraph LIVE["Living System Spec (稼働システムの唯一の現在正本: コア4層 + UI Design System)"]
        LD["domain/domain.yaml"]
        LS["system/specs/{context}/*.md (現行AC・API・UI契約)"]
        LUI["design-system/ (UIスコープ時: W3C DTCG / DADS)"]
        LDB["db/sql-contract.yaml + migrations"]
        LC["infra/**/cloud-intent.yaml + Bicep/CDK"]
    end

    subgraph DELTA["Change Delta (変更単位の作業集約)"]
        CHG["changes/CHG-NNN/change.yaml + state.json"]
        DSPEC["delta-spec.md (追加・変更・廃止差分のみ)"]
        DIAG["diagnosis.md (バグ/障害時)"]
    end

    LIVE -->|"forge change / diagnose で現在正本を参照"| DELTA
    DELTA -->|"1. Blast-Radius 波及算出"| IMPACT["影響リスト + STALE マーク"]
    IMPACT -->|"2. 実装 + 決定論検証 + 独立評価"| VER["PASS 証跡"]
    VER -->|"3. PR マージ時に正本へ統合 (Reconcile)"| LIVE
```

### 2.1 二層モデルの絶対原則（`MUST`）
- **単一の現在真実**: 稼働中システムの現在仕様は常に **コア 4 層（`domain/domain.yaml`・`system/specs/<context>/`・`db/sql-contract.yaml`・`infra/**/cloud-intent.yaml`）＋ UI スコープ時の `design-system/`（計 5 層：`change-request.schema.json#living_spec_refs[].layer` 完全一致）** に集約する。
- **変更は差分（Delta）として起票・PR 内原子統合**: すべての変更は `changes/CHG-NNN/change.yaml`＋`changes/CHG-NNN/state.json` として起票する（並列 PR 間のマージ競合ゼロ）。出荷前に **`forge reconcile <CHG-NNN> --prepare`** を PR ブランチ内で実行して Living System Spec への統合差分と `CHG-NNN` 状態確定を同一 PR に含め、保護 `main` ブランチへ原子マージする。マージ時に CI が `living_spec_refs[].baseline_sha256 === sha256(origin/main:<path>)` を検証し、他 PR 先行マージによる陳腐化検知時は `forge impact --rebase` と影響層の再検証を必須とする。
- **クロスレイヤー適用順序（`release_sequence` / `predecessor_change_ids`）**: SQL と Cloud の Separate Ways を維持しつつ、`change.yaml` に `release_sequence`（例：`cloud-apply → sql-expand → app-deploy → sql-backfill → sql-contract`）と `predecessor_change_ids` を宣言し、`sql-contract` PR は先行 `expand`/`backfill` 完了証跡なしでは出荷させない。

### 2.2 `ChangeRequest.status` 明示的遷移表（`ALLOWED_CHANGE_TRANSITIONS`）と `WorkflowRun` 対応

```typescript
export const ALLOWED_CHANGE_TRANSITIONS = {
  Open: ['Approved', 'Hotfix-In-Progress', 'Aborted'],
  Approved: ['In-Progress', 'Open', 'Aborted'],
  'In-Progress': ['Reconciled', 'Open', 'Aborted'],
  'Hotfix-In-Progress': ['Hotfix-Deployed', 'Aborted'],
  'Hotfix-Deployed': ['Reconciling', 'Aborted'],
  Reconciling: ['Reconciled', 'Aborted'],
  Reconciled: [],
  Aborted: ['Open'],
} as const;
```
- **対応規約**: `Open` ↔ `SCOPING`/`SPEC_EVALUATING`、`Approved` ↔ `SPEC_APPROVED`、`In-Progress` ↔ `IMPLEMENTING`/`SELF_CHECKING`/`EVALUATING`/`READY_TO_SHIP`、`Hotfix-In-Progress` ↔ `HOTFIX_EXPEDITED`（緊急修正中・適用前）、`Hotfix-Deployed` / `Reconciling` ↔ `RECONCILING`（緊急適用完了・`due_at` +72h 確定後）、`Reconciled` ↔ `DELIVERED`/`RECONCILED`、`Aborted` ↔ `FAILED`（再起票 `FAILED → SCOPING` 時は `Aborted → Open`）。`WorkflowRun` が一時停止（`BLOCKED` / `UNKNOWN`）の間は直前の `ChangeRequest.status` を保持する。
- **`BLOCKED` からの復帰と `ChangeRequest.status` の対応（`MUST`）**: `BLOCKED` 進入時点で既存の `autonomy_grant` は再利用不可となる。

  | 変更の種類（`BLOCKED` 進入前の `status`） | `WorkflowRun` の復帰経路 | `ChangeRequest.status` |
  |---|---|---|
  | 通常変更（`Open` / `In-Progress`） | 再計画 `BLOCKED → SCOPING`（または `SPEC_EVALUATING`） | `Open` へ戻す（`In-Progress → Open` は遷移表で許可済み）。再度 `Open → Approved` のガードを満たした時点で新しい `autonomy_grant` を発行 |
  | 通常変更（`In-Progress`）で前提が不変 | `forge unblock --reverify`（`exit_predicate`・`head_sha`・`forge doctor --isolation-preflight` を再検証）で `BLOCKED → SELF_CHECKING` | `In-Progress` を保持。**新しい `autonomy_grant`**（`granted_at` 更新）を発行 |
  | Break-Glass `hotfix`（`Hotfix-Deployed` / `Reconciling`） | `forge unblock --reverify` で `BLOCKED → RECONCILING`（再計画が必要な場合のみ精算用の `SCOPING`） | **`Hotfix-Deployed` / `Reconciling` を保持**し、`Open` へは戻さない。本番適用済みの事実と 72 時間の `hotfix_reconciliation_debt`の `due_at` は不変で、期限計算はリセットしない |

- **Hotfix 精算の `autonomy_grant`**: `HOTFIX_EXPEDITED` 自体は `hotfix_justification` を要し `autonomy_grant` を要求しない。`HOTFIX_EXPEDITED → RECONCILING`（`Hotfix-Deployed` 確定後の事後精算開始）で `overdrive` の **新しい `autonomy_grant`** を発行し、`RECONCILING` / `RECONCILED` ではこれを必須とする。

### 2.3 `Overdrive Mode` での自律前進（`execution_mode: "overdrive"` — `MUST`）

遷移表（`ALLOWED_CHANGE_TRANSITIONS`）自体は両モード共通で、変わるのは **遷移ガードの充足手段** のみである。`overdrive` モードでは人間承認の代わりに、決定論的かつ再計算可能な証拠が揃った時点でカーネルが遷移させる。

| 遷移 | `overdrive` モードのガード（すべて機械判定・人間停止なし） | `governed` モードの追加要件 |
|---|---|---|
| **`Open → Approved`** | `exit_predicate`（`summary`, `check_commands[]`, `metric_target?`）記録済み ＋ `forge impact --change <CHG-NNN>` の Blast-Radius マニフェスト確定 ＋ `forge eval --phase spec`（`P1〜P6`）PASS（Tier 0 は `SCOPING → SPEC_APPROVED`）＋ 実証可能な `OQ-*` を `forge compare` で解消済み → `autonomy_grant`（`mode: "overdrive"`, `granted_by_invocation: true`, `irreversible_boundary: "pause-at-apply"`）を `state.json` に記録 | 人間 `approval`（`github-pr-review` / `signed-tag` / `github-environment`, `verified: true`） |
| **`Approved → In-Progress`** | 即時（Worktree・ブランチ作成は可逆作業） | 同左 |
| **`In-Progress → Reconciled`** | `risk_tier` 別ガード（下表）＋ CI の `baseline_sha256` 鮮度検証 ＋ リポジトリのブランチ保護を満たす実マージ（マージコミット SHA を対象ブランチで観測した時点で `READY_TO_SHIP → DELIVERED`。`autopilot-full` プレイブックでは自動マージ可。ただし `DEGRADED_SINGLE_VENDOR` 時は自動マージ不可） | マージ前の人間 PR レビュー（Tier 0 は `DELIVERED` / `RECONCILING` / `RECONCILED` でのみ人間 `approval` 必須） |

**`In-Progress → Reconciled` の `risk_tier` 別ガード（`MUST`）**:

| `risk_tier` | 必須ガード | 実行しないもの |
|---|---|---|
| **`tier-0`** | 種別固有ゲート（`bugfix`: 赤→緑回帰テスト、`refactor`: Characterization Test ＋ Differential）＋ 決定論ゲート `L1–L4` ＋ Blast-Radius マニフェスト再確認（交差層ゼロ）＋ `forge reconcile <CHG-NNN> --prepare` による PR 内原子 Living Spec 統合 | 独立評価 `G1〜G5` と `forge prove-findings`（Tier 0 は決定論検証のみで完結） |
| **`tier-1` / `tier-2`** | 上記 Tier 0 の全項目 ＋ 独立評価 `G1〜G5` PASS ＋ **Run-Proven `forge prove-findings`** の生存指摘ゼロ（`source_command: "interrogate"` の生存指摘は全件 `run_proof` 付き `blocking: true`。1 件でも残れば `FAIL`）。Tier 2 と無人 `overdrive` ではクロスベンダー評価必須（単一ベンダーは `allowSingleVendorFallback: true` 時のみ `DEGRADED_SINGLE_VENDOR`） | — |

- **停止してよいのは 2 種類のみ**: ① 不可逆一方通行ドア（本番 Cloud `apply`・非サンドボックス DB 書込・共有／既定ブランチへの `git push --force`・無同意 Egress・`deprecation` の実資源削除）、② 測定で決着しない純粋なプロダクトスコープ判断（`OQ-*`）。①②に依存しない作業は停止中も継続する。
- **前提攻撃ガード**: 同一 `gate_id` の 2 連敗（`consecutive_same_gate_failures >= 2`）では 3 回目の修正を `PREMISE_ATTACK_REQUIRED` で遮断し、`forge diagnose <symptom> --attack-premise` が `premise_checks` を記録するまで再試行させない（`overdrive` では人間待ちではなく内部ループで前提反証へ誘導する）。
- **意思決定証跡**: 各遷移・`arena` 判定・`interrogate` 結果・再スタック判断を `changes/CHG-NNN/decisions.tsv`（`ts`, `run_id`, `phase`, `decision`, `why`, `evidence`, `result`；原子追記・`=`/`+`/`-`/`@`/`"` 始まりセルは `'` 前置で中和）へ追記する。無人実行の完了前に異系統モデルの独立サブエージェントが生トランスクリプト・Git コミットと突合し、差異があれば上書き行を追記して `attention_flags[]` を生成する（[11-ui-design-and-status-dashboard.md](./11-ui-design-and-status-dashboard.md) View 6）。

### 2.4 並列 PR の `Patch-ID` スマート再スタック（`Autopilot-Stack` / `Autopilot-Full` — `MUST`）

`overdrive` で複数の `CHG-NNN` PR を並列・積層（`predecessor_change_ids`）で走らせると、先行 PR のマージごとに後続 PR が rebase → 全再検証 → 再 rebase の無限ループに陥る。これを以下で防ぐ。

1. **追跡**: 各 PR について `patch_identity: { head_sha, base_sha, merge_tree_sha?, patch_id }`（`patch_id` は `git patch-id --stable` による差分内容の指紋、`merge_tree_sha` は `git merge-tree --write-tree` の結果ツリー）を記録する。
2. **統一 3 ケース `Patch-ID` ＆ `merge_tree_sha` Restack 表（`MUST` — [01](./01-core-kernel.md) §3.4・[design/01](../design/01-system-architecture-and-modules.md) §6.1 と同一）**:

   `patch_identity: { head_sha, base_sha, merge_tree_sha?, patch_id }` を `READY_TO_SHIP` 到達時と各再検証時に記録し、`origin/main` 更新時は `forge impact --rebase` が次の 3 ケースで判定する（`upstream_delta` = `base_sha..new_base` の変更パス、`touched_paths` = 本変更の Blast-Radius）。

   | ケース | 判定条件 | 再検証範囲 | ゲートレシート |
   |---|---|---|---|
   | **Case 1: Blast-Radius 非交差＆仮想マージ clean** | `touched_paths ∩ upstream_delta == ∅` かつ `git merge-tree --write-tree <new_base> <head>` がコンフリクトなし | リベースを省略（または fast-restack）し、マージツリー（`merge_tree_sha`）上で軽量 `typecheck`＋影響ユニットスモークのみ実行 | `G1–G5` と `interrogate` のレシートを再利用 |
   | **Case 2: クリーンリベース＆`patch_id` 不変** | リベース後の `patch_id` が記録値と同一 | 新 `base_sha` の `merge_tree_sha` 上で決定論ビルド / `typecheck`＋影響レイヤーテストを実行 | `touched_paths` が `upstream_delta` と重ならない限り、LLM の `spec` / `domain` / `wfi` / `interrogate` 判定を再利用 |
   | **Case 3: `patch_id` 変化・コンフリクト解決・契約重複** | `patch_id` 不一致、コンフリクト解決あり、または契約（スキーマ・API・`domain.yaml`・SQL / Cloud 契約）が `upstream_delta` と重複 | `SELF_CHECKING` へ戻し **フル再検証**（`L1–L4`＋`G1–G5`＋`interrogate`） | 全ゲートレシートを無効化 |

   - `living_spec_refs[].baseline_sha256` が `origin/main` と不一致（Living Spec 基準の陳腐化）の場合は契約重複として Case 3 扱いとする。
   - 同一 PR の再スタック後に同一 `gate_id` が 2 連敗 → `PREMISE_ATTACK_REQUIRED`（§2.3）。
3. **副作用生存監視**: 再スタック・検証を担うサブエージェントは、ログ出力ではなく副作用（コミット・証跡ファイル・`decisions.tsv` 行）の発生で生存判定し、`stuck_after_ms` を超えて副作用がなければ停止とみなして当該 Worktree の孤児プロセスを終了させてから再割当する。コミット・マージ前にも孤児プロセスの掃除を行う。
4. **境界**: `--force-with-lease` は自 PR ブランチに限る。共有・既定ブランチへの強制 push は不可逆一方通行ドアとして Hook が遮断する。

---

## 3. 6 種の変更種別（`change_kind`）と自動ガバナンス

`forge change --kind <kind>`（および `forge hotfix start <incident-id>`）により、変更の性質に応じた最小かつ抜けのない検証経路を選択する。

| `change_kind` | 目的 | 適用レーン | 必須事前成果物 | 固有ゲート |
|---|---|---|---|---|
| **`feature`** | 新機能追加 | Tier 1（高リスク時 Tier 2） | Delta Spec（`AC-*`） | 通常フルフロー |
| **`spec-amendment`** | 稼働システムの仕様改訂（要件・契約・UI・ドメイン変更） | Tier 1〜2（破壊的変更は強制 Tier 2） | 現行 Living Spec との差分＋互換性／移行計画 | **Blast-Radius 全層波及チェック**＋再承認（`overdrive`: `P1〜P6` 再評価＋`forge prove-findings` 生存指摘ゼロ／`governed`: 人間再承認）＋旧契約との互換検証 |
| **`bugfix`** | 既存挙動の不具合修正 | Tier 0〜2（欠陥層と影響領域で自動判定） | **`forge diagnose` 赤再現テスト**＋**欠陥 4 層分類** | 赤→緑回帰テスト必須＋欠陥層に応じた正本更新 |
| **`hotfix`** | 本番緊急障害対応（Break-Glass）。`hotfix_severity: "SEV1" \| "SEV2"` 必須 | **Expedited Hotfix レーン**（`workflow_lane: "hotfix-expedited", risk_tier: "tier-2"`、`status` は `Hotfix-In-Progress` / `Hotfix-Deployed` と双方向束縛） | 障害再現（または観測ログ）＋**欠陥 4 層分類**＋最小パッチ＋Incident Commander 承認（本番への適用は不可逆のため `execution_mode` に関係なく必須） | ハード安全ガード不変＋**適用完了時 72 時間以内の事後精算義務（`hotfix_reconciliation_debt`）**。通常時は `SEV1` / `SEV2` とも起票可、72h 超過凍結中は独立した `SEV1` のみ（§6.2） |
| **`refactor`** | 振る舞い不変の改善・性能最適化・負債返済 | **Tier 0〜2**（影響範囲・公開契約・データ分類で自動判定。大規模書換は `--mode rebuild`） | **Characterization Test（現行挙動固定テスト）**＋性能ベースライン | 既存入出力等価性（Differential）＋ NFR 予算検証 |
| **`deprecation`** | 機能・API・DB 列・Cloud 資源の安全廃止 | **Tier 2 強制**（`MUST`） | 廃止影響一覧・利用者通知計画（`deprecation_window_days`）・`Contract` 段階計画 | 全層連動撤去＋`approved-test-retirements.json`＋負例パリティ（`overdrive` でもコード・テスト撤去 PR までは自走し、実 DB 列削除・Cloud 資源削除は不可逆一方通行ドアで停止） |

---

## 4. バグ修正の 4 層根本原因トリアージ（`MUST`）

バグ修正（`forge diagnose` → `forge change --kind bugfix`）および `hotfix` では、推測でコードを直す前に **赤になる最小再現ループ** を構築し、根本原因を [change-request.schema.json](../schemas/change-request.schema.json) の 4 層（`defect_layer`）へ必ず分類する：

```mermaid
flowchart TD
    B["バグ報告・テスト失敗・本番インシデント"]
    D["1. forge diagnose (赤再現テスト構築 + 最小化 + 1変数切り分け)"]
    T{"根本原因はどの層か? (defect_layer)"}
    L1["code-defect (実装・SQLクエリの誤り)"]
    L2["spec-defect (仕様の抜け・矛盾・境界条件未定義)"]
    L3["domain-defect (domain.yaml 概念境界・不変条件自体の誤り)"]
    L4["infra-config-defect (IaC Bicep/CDK・IAM・環境変数・DB設定の誤り)"]

    A1["Living Spec不変 + 回帰テスト + 最小修正 (Tier 0-1)"]
    A2["Spec Amendment + Living Spec更新 + 再承認 (overdrive: P1-P6再評価 / governed: 人間承認) + 修正 (Tier 1-2)"]
    A3["forge domain update + Blast-Radius + Domain Review + 下流追随 (Tier 2)"]
    A4["pack-cloud validate + Brownfield Replace確認 + CI OIDC preview/apply (Tier 2)"]

    B --> D --> T
    T -->|"実装バグ"| L1 --> A1
    T -->|"仕様欠陥"| L2 --> A2
    T -->|"ドメイン欠陥"| L3 --> A3
    T -->|"基盤・設定欠陥"| L4 --> A4
```

- **仕様と実装の乖離禁止（`MUST`）**: `spec-defect` または `domain-defect` と判明したにもかかわらずコードだけを修正した場合、`forge verify` の Spec Drift センサーおよび `forge eval --phase gate` の `G2 / G5` 検査が `FAIL` を返す。
- **2 回再発連携（`MUST`）**: 同種の `bugfix` / `hotfix` が 2 回以上発生した場合、自動で `forge retro` の改善候補（決定論ルール昇格候補）へ登録される。

---

## 5. Cross-Layer Blast-Radius 波及解析（`forge impact --change <CHG-NNN>`）

稼働システムの変更時、1 箇所の修正が他層をサイレントに破壊する事故を防ぐため、`forge impact --change <CHG-NNN>` は以下の依存グラフを静的走査して **Blast-Radius マニフェスト** を生成する（`MUST`）：

| 変更起点 | 自動検出される下流影響（`STALE` マーク対象） | 強制アクション |
|---|---|---|
| **`domain/domain.yaml`** | 該当 `context_id` / `aggregate_id` を参照する `system/specs/`, `design-system/`, `db/sql-contract.yaml`, `infra/**/cloud-intent.yaml`, `src/` 境界 | 影響下流の確認または追随変更が完了するまで `forge ship` を `BLOCKED` |
| **`design-system/`（UI トークン・パターン）** | `design-system/generated/tokens.css`, `system/specs/*/ui-*.md`, フロントエンドコンポーネント・Visual Evidence | トークン SHA 再生成＋Web Visual Verify ＆ Gate G5 再検証 |
| **`db/sql-contract.yaml` / DDL** | 対象テーブルを読み書きするアプリ層・API 契約・旧版アプリ並存要件 | 破壊的変更時は `Expand → Backfill → Contract` 複数 PR 分割を強制 |
| **`infra/**/cloud-intent.yaml` / Bicep・CDK** | 環境変数・IAM/Managed Identity・ネットワーク・DB 接続先・後続ユニット（`predecessor_units`） | 破壊的置換（`Replace` / `Delete`）検知時はゼロダウンタイム移行手順＋Tier 2 強制 |
| **`system/specs/`（API・UI・公開契約）** | 契約テスト・クライアント実装・下流コンテキスト（`relations[]`） | 後方互換破壊時はバージョン併存または Deprecation 期間を必須確認 |

---

## 6. 緊急ホットフィックス（Break-Glass Hotfix）と事後精算義務

本番障害時にハーネスが迂回されて「野良パッチ」が放置されるのを防ぐため、制御された緊急レーン（`forge hotfix start <incident-id>`）を提供する。

### 6.1 Hotfix で短縮できるもの vs 絶対に緩めないハードガード（`MUST`）
| 区分 | 対象項目 |
|---|---|
| **短縮許可（事後精算へ繰延）** | 着工前 Spec 評価（`P1〜P6`）、Living Spec 文書更新、TLA+ 全探索、Visual Verify、WFI 回顧 |
| **絶対に緩めないハードガード（物理強制維持）** | ① PreToolUse Hook（承認偽装・ローカル本番 DB/Cloud 書込禁止）、② シークレットスキャナ（`SECRET_DETECTED`）、③ 破壊的 DDL／ロック上限なしの SQL 禁止、④ 最小再現テストまたは障害観測ログ＋4 層 `defect_layer` 分類、⑤ **Incident Commander（人間）の明示承認**（`overdrive` モードでも代替不可）、⑥ Cloud 適用は必ず CI OIDC ジョブ分離経由（Job 1a `synth` → Job 1b `attest` → Job 2 `preview` → Job 3 `apply`、同一 ChangeSet 適用） |

- **`overdrive` モードとの関係**: Hotfix レーンでも再現テスト作成・最小パッチ・`synth` / `preview` までの準備はエージェントが自走できるが、本番適用は不可逆一方通行ドアのため Incident Commander 承認で停止する。適用後の事後精算（§6.2 の 1〜3）は可逆作業のため `overdrive` で自走してよい。

### 6.2 事後精算義務（Reconciliation Debt — `changes/CHG-NNN/change.yaml` 単一正本 — `MUST`）
- `forge hotfix start <incident-id>` 起票時は `incident_id`・`incident_commander`・`hotfix_severity`（`"SEV1"` / `"SEV2"`）を記録し、緊急パッチが適用・マージされて `Hotfix-Deployed` / `RECONCILING` へ遷移した時点で **`changes/CHG-NNN/change.yaml` の `hotfix_reconciliation_debt.due_at`（適用時刻 +72 時間）および `deferred_gates`** が確定記録される（`hotfix_reconciliation_debt` は契約上の Reconciliation Debt を表す。`state.json` や別ファイルでの二重管理を行わない唯一 SSOT）。
- 精算完了（`forge reconcile <CHG-NNN>`）の条件：
  1. Living System Spec（`domain/domain.yaml` / `system/specs/` / `design-system/` / `db/sql-contract.yaml` / `infra/**/cloud-intent.yaml`）への反映完了
  2. 繰延したフル決定論ゲート＋独立評価者（`G1〜G5`）の事後 PASS
  3. Blameless Postmortem 要約の記録と `forge retro` へのインシデント種別登録
  4. **`status: "Reconciled"` 到達時の必須記録**: `hotfix_reconciliation_debt.reconciled: true` と `hotfix_reconciliation_debt.reconciled_at`（date-time）。いずれかが欠けた `change_kind: "hotfix"` の `Reconciled` はスキーマ違反（[change-request.schema.json](../schemas/change-request.schema.json)）
- **期限超過ブロック（`MUST`）**: 72 時間を超過して `reconciled: false` の Hotfix が 1 件でも残存する場合、後続の **すべての非 Hotfix 変更（`feature` / `spec-amendment` / `bugfix` / `refactor` / `deprecation`）の `forge ship` を自動的に `BLOCKED`** とする。
  - **凍結中に許可されるもの**: 当該 Hotfix の精算 PR、および **別件の独立した `hotfix_severity: "SEV1"` Break-Glass Hotfix のみ**。
  - **凍結中に拒否されるもの**: 全非 Hotfix 変更に加え、`hotfix_severity: "SEV2"` の新規 Hotfix（通常時の Break-Glass は `SEV1` / `SEV2` とも起票可）。

---

## 7. 既存システムの継続的改善・リファクタリング・4 層ドリフト監視

### 7.1 安全なリファクタリング＆性能改善（`refactor` / `--mode rebuild`）
1. **Characterization Test 先行**: 変更対象モジュールの現行挙動（境界値・エラー形式含む）をゴールデンテスト／特性テストとして先に固定する。特性テスト自体も、対象モジュールへの植込み変異（戻り値・境界条件の改変）で赤になることを確認してから合格証拠に数える。
2. **Differential & NFR 予算検証**: `forge ship --mode rebuild` により、改修前後の出力等価性およびレイテンシ・メモリ・SQL クエリ性能（隔離 DB 実測）の非退行を検証する。
3. **性能改善の科学的ループ**: 数値目標のある最適化は `forge measure --metric "<cmd>" --target "<predicate>" [--min-runs <N>]` で 1 反復 1 変更・凍結済みベンチマークの中央値判定とし、改善しない変更は即時 revert する。

### 7.2 稼働中システムの 4 層継続ドリフト監視（`forge drift`）
構築後に時間経過で生じる「設計と現実のズレ」を定期 CI および変更着手前に機械検知する（`MUST`）：

| ドリフト層 | 検出内容 | 実行場所 |
|---|---|---|
| **1. Spec Drift** | Living System Spec（`AC-*`・`design-system/`）と現行テスト・実装カバレッジの乖離 | ローカル & PR CI |
| **2. Domain Drift** | `domain/domain.yaml` と実コードの境界違反（`context-via-api` / `domain-isolated`）・禁止同義語 | ローカル & PR CI |
| **3. SQL Schema Drift** | マイグレーション履歴テーブルと実スキーマ（手動 DDL 変更等）の乖離 | 隔離検証 & 運用前チェック |
| **4. Cloud Live Drift** | IaC（Bicep / CDK）と実クラウド環境（手動コンソール変更等）の乖離 | **定期スケジュール CI（Prepare-Only OIDC `<env>-preview`。適用権限なし — [04](./04-pack-cloud.md) §6）** |

### 7.3 安全な機能廃止・撤去（`deprecation`）
機能・画面・テーブル・クラウド資源を撤去する場合は、逆順の安全シーケンスを強制する（`MUST`）：
1. **App / API / UI 層**: 呼び出し停止・Feature Flag OFF・廃止警告期間（`deprecation_window_days`）経過の確認
2. **SQL 層**: `compatibility.phase: "contract"` による旧列・旧テーブルの隔離検証＋撤去
3. **Cloud 層**: 依存ユニット確認・Deletion Protection 解除の人間承認・CI OIDC による撤去
4. **テスト＆正本層**: `.forge/approved-test-retirements.json`（CODEOWNERS 保護）による安全廃止＋Living System Spec からの除去
