# 08. 自己改善メタハーネス（Self-Improvement Meta-Harness）技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-08`
- **所属コンテキスト**: Self-Improvement (Meta-Harness) Context（Core Domain）
- **関連スキーマ**: [improvement-proposal.schema.json](../schemas/improvement-proposal.schema.json), [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json)
- **依存**: [00-concept.md](../00-concept.md), [01-core-kernel.md](./01-core-kernel.md), [05-security-and-governance.md](./05-security-and-governance.md), [06-host-adapters-and-packaging.md](./06-host-adapters-and-packaging.md)
- **v6.0 要点**: 4 段階修正階層（`/correct`）・AI Prose Write-Ban（`/no-prose`、理解負債ゼロ）・`Overdrive Mode` WFI 決定論ファストトラック・`forge ablate` 盲検 3 アーム Ablation（INV-27・INV-28）

---

## 1. 責務と DDD 境界

Self-Improvement (Meta-Harness) Context は、**「ハーネス自身と導入プロジェクトの品質・開発速度・安全境界を、主観ではなく事実ログから継続的に進化させる」** Core Domain である。

### 1.1 コンテキスト分離原則（`MUST`）
- **実行パスからの非結合**: 実行系コンテキスト（Workflow / Evaluation / DDD / SQL / Cloud）が発行する **Read-Only のテレメトリイベントと確定証跡のみ** を購読する。Meta-Harness 側からプロダクトコード・タスク承認・`forge eval --phase gate` 判定を直接書き換えてはならない（`MUST NOT`）。また、`.forge/factory-metrics.jsonl`・`.forge/drift-events.jsonl`・`.forge/rejected-decisions.yaml` および `docs/workflow-improvements/WFI-*.yaml` は PreToolUse Hook でエージェント直接編集を物理禁止する（カーネル追記または人間承認 PR のみ）。
- **事実検知（Computational）と改善起案（Inferential）の分離**: 指標集計・再発回数算出・ドリフト検出は 100% 決定論スクリプトで行い、改善案（WFI）の起案と独立監査のみ LLM が担う。
- **判断証跡の購読（v6.0）**: `changes/CHG-*/decisions.tsv` と `trail_audit.attention_flags[]`、`premise_checks[]`（`falsified: true` の前提誤り）、`forge prove-findings` の `run_proof` 付き所見を Read-Only で購読し、再発パターン検知の入力にする（`decisions.tsv` は追記専用のため Meta-Harness からも書換不可）。

---

## 2. テレメトリ・工場計測（Factory Metrics & OTel GenAI）

### 2.1 計測ストリーム（追記専用・本文非収集）
`forge-core` は各ゲート実行時に以下を追記専用 JSONL（および任意の OTel GenAI Exporter）へ記録する（`MUST`）：
- `.forge/factory-metrics.jsonl`: タスク別試行回数（`attemptsByTask`）、機械検証結果（`Mechanical Gate Runs`）、独立評価最終判定（`Final Independent Reviews`）、プレースホルダー検知数、実行時間（p50 / p95）、人手介入回数、**誤りの原因工程（`root_cause`: `requirements` | `design` | `code` | `test` | `harness`）**。
- `.forge/drift-events.jsonl`: `UNDECLARED_DRIFT`, `AMENDED`, `Term-Deviation`, `Boundary-Violation`, `HOOK_DENY`, **`LIVE_SQL_DRIFT`, `LIVE_CLOUD_DRIFT`, `HOTFIX_DEPLOYED`, `RECONCILIATION_OVERDUE`, `CODE_DEFECT`, `SPEC_DEFECT`, `DOMAIN_DEFECT`, `INFRA_CONFIG_DEFECT`** イベント（4 層欠陥分類と完全対応）。
- **Day 2+ インシデント・Hotfix 自動連携（`MUST`）**: `forge hotfix start <incident-id>` による本番緊急修正や `bugfix` の 4 層欠陥は、精算完了（`forge reconcile`）時に自動で `.forge/factory-metrics.jsonl` へ記録され、同種インシデントが 2 回発生した時点で `forge retro` が決定論ルール／回帰テスト昇格候補として自動抽出する（[10-day2-evolution-amendment-and-bugfix.md](./10-day2-evolution-amendment-and-bugfix.md)）。
- **OTel GenAI メタデータ準拠＆セマンティック規約版固定**: OpenTelemetry GenAI & MCP 規約（`open-telemetry/semantic-conventions-genai`：`gen_ai.*` および `mcp.*`）は 2026年11月時点で `Development` ステータスのため、Exporter 出力時は特定の Schema URL バージョンタグをピン留めして破壊的変更から保護する。モデル名・トークン数・ツール呼び出し回数・レイテンシ・終了コード等のメタデータのみを出力し、**プロンプト本文・ソースコード本文・機密値は一切収集しない（`MUST NOT`）**。

### 2.2 指標偽装防止ルール（`MUST`）
- 合格率（First-Pass / Final Pass Rate）は必ず **`Final Independent Reviews`（独立評価者の最終判定）** から算出し、`Mechanical Gate Runs`（機械チェックのみの結果）と厳密に区別する。独立評価記録がない期間は `null`（UI 表示 `N/A`）とし、機械 PASS で代用してはならない。
- ドメイン適合検査が未実行の期間は `not-run`（UI 表示 `N/A`）とし、`clean` / `0`（実行して違反ゼロ）と明確に区別する。

---

## 3. 事実駆動の振り返り（`forge retro`）

`forge retro [--feature <name>] [--change <CHG-NNN>]` は以下の 5 原則を決定論＋人間承認モデルで実行する。

### 3.1 設計原則（5 つの鉄則）
1. **2 回再発ルール（`MUST`）**: 同一パターンの不具合・ブロッカー・差し戻しが **2 回以上**（複数タスクまたは複数期間）観測された場合のみ改善候補に昇格する。単発の例外でルールやスキルを増やさない。
2. **候補 0 件の正常終了（`MUST`）**: 根拠ある再発パターンが存在しない場合は無理に提案を作らず、「改善候補 0 件（健全）」として正常終了する。
3. **複利昇格の厳格優先順位（`MUST` — スキーマ `category` ↔ `promotion_tier` 完全束縛）**:
   - **第 1 優先（`tier-1-deterministic`: `deterministic-rule` / `regression-test`）**: AST-grep ルール・OPA ポリシー・SQL Lint・回帰テスト・`forge doctor` 検査への追加（コンテキスト消費 0）。**v6.0 以降は `status` が `Approved` / `Applied` / `Verified` のすべての `tier-1-deterministic` 提案に、`approval.mechanism`（`overdrive-deterministic-gate` / `human-pr`）を問わず Planted-Mutation 証明 `mutation_proof_sha256` をスキーマ強制する**（§3.2 Level 2・3、§4.1-3）。
   - **第 2 優先（`tier-2-pitfall`: `pitfall-catalog`）**: 機械判定が困難な設計判断のみ `pitfalls/` カタログへ 1 エントリ登録（`applies_to_globs[]` による Progressive Disclosure 注入）。本文は人間が書く（§3.2 Level 4・§3.3）。
   - **第 3 優先（`tier-3-project-skill`: `project-skill`）**: 同一の多段階手順が **3 回以上** 反復（`recurrence_evidence` 最低 3 件をスキーマ強制）し、第 1・第 2 優先では防げない場合のみプロジェクトスキル化を提案する（`Approved` / `Applied` / `Verified` では `ablation_scorecard_ref` をスキーマ強制）。
   - **第 4 優先（`tier-4-plugin-core`: `plugin-improvement`）**: ハーネス本体への改修。人間 PR 必須、かつ `Approved` / `Applied` / `Verified` では `forge ablate` スコアカード参照 `ablation_scorecard_ref` をスキーマ強制（`tier-3-project-skill` と同一条件）。
   - **禁止事項**: `AGENTS.md` への場当たり的長文追記を禁止する（100 行上限を CI 強制、v6.0 では AI による追記自体を禁止 — §3.3）。
4. **却下判断の永続記録（`MUST`）**: 人間が見送り・却下した提案は理由付きで `.forge/rejected-decisions.yaml` に記録し、将来の別セッションでの同一再提案ループを防ぐ。
5. **既存改善（`Applied` WFI）の効果検証先行（`MUST`）**: 新規提案を起案する前に、既存の `status: "Applied"` な WFI を実測値で再評価する：
   - 目標達成 → `status: "Verified"` へ遷移し、`followup`（`evaluated_at`, `observed_metric`；終端状態のため `next_review_due` 不要）を記録。
   - 改善傾向・評価期間内 → `status: "Applied"` のまま `followup`（`evaluated_at`, `observed_metric`, 必須 `next_review_due`）を更新記録。
   - 期限超過未達または悪化 → `status: "Rejected"`（`rejection_reason` 必須）とし、`rollback_plan` を人間へ提示（人間承認なしに自動ロールバックしない）。

### 3.2 厳格 4 段階修正階層（`/correct` — v6.0 `MUST`）

再発した不具合への恒久対策は、**上位レベルで防げない理由を `proposal` に明記できた場合にのみ** 下位レベルへ降りる。散文（Level 4）は最後の手段である。

| Level | 手段 | 具体例 | WFI 対応 | 必須証明 |
|---|---|---|---|---|
| **1. アーキテクチャ／単一所有者** | 誤用が構造上書けなくなるよう所有権・境界を変える（責務を 1 モジュールへ集約、ディレクトリトポロジー境界、危険 API の非公開化） | 2 箇所で独自実装されていた日付正規化を 1 モジュールへ集約し他を削除 | WFI ではなく `forge change --kind refactor` として実施（境界を固定する規則が要る場合のみ Level 2 の WFI を併設） | 通常の Gate G1〜G5 ＋ `forge prove-findings` |
| **2. 型システム＆自己教示 AST / OPA Lint** | ブランド型・判別共用体・`@ast-grep` 規則・OPA ポリシーで違反をコンパイル／検査時に止める。**エラーメッセージに置換先 API 名を必ず記載**（例: `USE_PARSE_TENANT_ID: 生 string ではなく parseTenantId() を使う`） | 生 `string` のテナント ID 受け渡しを型と Lint で禁止 | `deterministic-rule`（`tier-1-deterministic`） | `mutation_proof_sha256`（違反コードを植えた状態で規則が赤になる証明） |
| **3. 振る舞いテスト** | 型で表現できない振る舞いを回帰テストで固定 | 境界日付での集計誤りを再現するテスト | `regression-test`（`tier-1-deterministic`） | `mutation_proof_sha256`（修正前コード／人工ミュータントで赤、修正後で緑） |
| **4. 人間が書く判断メモ（最後の手段）** | 機械化できない設計判断のみ、人間が `pitfalls/` に 1 エントリ記述 | 「この外部 API はレート制限が文書と異なる」 | `pitfall-catalog`（`tier-2-pitfall`） | 人間 PR（AI は必要性の提案のみ、本文を書かない） |

- `forge diagnose` と `forge prove-findings` の `remediation` も同じ順序で修正案を提示する（Level 1 から検討）。
- `@ts-ignore` / `eslint-disable` 等による抑制は Level のいずれにも該当しない「言い訳」として扱い、Anti-Alibi 規則で拒否する（[05](./05-security-and-governance.md) §6）。

### 3.3 AI Prose Write-Ban（`/no-prose` — 理解負債ゼロ — v6.0 `MUST`）

- **禁止**: エージェント（`overdrive` / `governed` を問わず、`forge retro` / `forge wfi audit` を含む）が `AGENTS.md`・`.github/copilot-instructions.md`・`SKILL.md`・`skills/*/references/*.md`・`pitfalls/` へ散文を自動追記・自動生成すること。PreToolUse Hook（制御面保護）と CI `git diff` で物理拒否する（[05](./05-security-and-governance.md) §4）。
- **理由**: AI が生成した規約文は誰も読まず誰も検証しない「理解負債（理解されないまま増える指示）」になり、コンテキストを圧迫し、モデル世代が変わるたびに有害化する。ハーネスはアーキテクトの頭に収まる大きさに保つ。
- **許可される経路**: 散文の追加・変更は人間が書いた PR のみ。`project-skill` / `plugin-improvement` / `AGENTS.md` 変更は `forge ablate` のスコアカード（`ablation_scorecard_ref`）で改善を証明しない限りマージしない。

---

## 4. WFI 2 サイクル独立監査ループ（`forge wfi audit [<WFI-NNN>]`）

`forge retro` 等で起案されたハーネス／ワークフロー改善案（`docs/workflow-improvements/WFI-NNN.yaml`、[improvement-proposal.schema.json](../schemas/improvement-proposal.schema.json) 準拠）は、人間の承認前に **独立 2 サイクルの監査** を通過しなければならない（`MUST`）。

**監査**

```mermaid
flowchart TD
    startNode((起案)) --> Draft_NotStarted
    Draft_NotStarted --> Draft_Cycle1
    Draft_Cycle1 --> Draft_NotStarted
    Draft_Cycle1 --> Draft_HumanBlocked
    Draft_Cycle1 --> Draft_Cycle2
    Draft_Cycle2 --> Draft_NotStarted
    Draft_Cycle2 --> Draft_HumanBlocked
    Draft_Cycle2 --> Draft_HumanPending
    Draft_HumanBlocked --> Draft_NotStarted
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| 起案 | `Draft_NotStarted` | 2回再発根拠で起案 (status=Draft, audit_status=Not-Started, audit_attempt=0) |
| `Draft_NotStarted` | `Draft_Cycle1` | wfi-auditor-a 起動 (audit_attempt += 1 で 1..3, audit_status=Cycle-1-In-Progress, 本文Hash記録) |
| `Draft_Cycle1` | `Draft_NotStarted` | NEEDS_REVISION かつ audit_attempt in 1..2 (Draft 差し戻し) |
| `Draft_Cycle1` | `Draft_HumanBlocked` | NEEDS_REVISION かつ audit_attempt == 3、または任意試行の BLOCKED (終端 Human-Blocked) |
| `Draft_Cycle1` | `Draft_Cycle2` | PASS かつ fail_count == 0 (Cycle-2-In-Progress, 同一 audit_attempt) |
| `Draft_Cycle2` | `Draft_NotStarted` | NEEDS_REVISION かつ audit_attempt in 1..2 (Draft 差し戻し) |
| `Draft_Cycle2` | `Draft_HumanBlocked` | NEEDS_REVISION かつ audit_attempt == 3、または任意試行の BLOCKED (終端 Human-Blocked) |
| `Draft_Cycle2` | `Draft_HumanPending` | Cycle 2 PASS (audit_attempt in 1..3, cycle2_audit.verdict=PASS 記録, audit_status=Human-Pending) |
| `Draft_HumanBlocked` | `Draft_NotStarted` | 人間介入 + 署名付き audit_attempt=0 リセット |

**承認と効果の確認**

```mermaid
flowchart TD
    Draft_HumanPending -->|承認| Approved
    Draft_HumanPending --> Rejected
    Approved --> Applied
    Applied --> Verified
    Applied --> Rejected
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `Draft_HumanPending` | `Approved` | 人間承認 (approval.mechanism=human-pr, CODEOWNERS / 署名) |
| `Draft_HumanPending` | `Approved` | overdrive 決定論ファストトラック (mechanism=overdrive-deterministic-gate, tier-1 + mutation_proof_sha256 再現成功) |
| `Draft_HumanPending` | `Rejected` | 人間却下 (rejection_reason + rejected-decisions) |
| `Approved` | `Applied` | 改修適用・マージ |
| `Applied` | `Verified` | 次回 retro で実測目標達成 (followup記録) |
| `Applied` | `Rejected` | 効果未達・悪化 (rollback_plan提示) |

### 4.0 明示的 2 軸遷移契約（`ALLOWED_WFI_TRANSITIONS` — スキーマ完全一致）
- `status`: `Draft → Approved → Applied → Verified | Rejected`（および `Draft → Rejected`）。
- `audit_status`（`status === "Draft"` の間のみ遷移。`Approved` / `Applied` / `Verified` では `Human-Pending` のまま固定）: `Not-Started → Cycle-1-In-Progress → Cycle-2-In-Progress → Human-Pending`。
- **`audit_attempt` は 1 始まり（`MUST` — スキーマ完全一致）**: 値域は `0..3`。`0` は監査未着手（`audit_status === "Not-Started"`、契約上の `Pending`）の間のみ許され、`Cycle-1-In-Progress` / `Cycle-2-In-Progress` / `Human-Pending` / `Human-Blocked` では `1..3` を必須とする。Cycle 1 起動ごとに 1 加算し（1 回目の監査 = 試行 1）、同一試行内の Cycle 2 は加算しない。差し戻し後の `Not-Started` は `0..2` のみを取る。
- **試行別の判定結果（`MUST` — Mermaid 図と 1:1）**:

  | 試行 `audit_attempt` | Cycle 1 / Cycle 2 の判定 | 遷移先 |
  |---|---|---|
  | `1` / `2` | `NEEDS_REVISION` | `Draft`（`audit_status: "Not-Started"`）へ差し戻し、本文改訂後に次試行 |
  | `3` | `NEEDS_REVISION` | **`Human-Blocked`（終端）** |
  | `1` / `2` / `3`（任意） | `BLOCKED` | **`Human-Blocked`（終端）** |
  | `1` / `2` / `3`（任意） | Cycle 1 `PASS`（`auditor_a_fail_count === 0`） | `Cycle-2-In-Progress`（同一試行） |
  | `1` / `2` / `3`（任意。試行 3 でも実行する） | Cycle 2 `PASS` | `Human-Pending`（`cycle2_audit.verdict: "PASS"` を記録）。Tier 1 は §4.1-3 の `overdrive-deterministic-gate` で `Approved` へ進み得る |

  `Human-Blocked` から再開できるのは、人間による根本解決と署名付き `audit_attempt = 0` リセット（`Not-Started`）のみ。
- **`cycle2_audit` 受領証（`MUST` — [improvement-proposal.schema.json](../schemas/improvement-proposal.schema.json) と完全一致）**: Cycle 2 の独立監査結果を `cycle2_audit`（`additionalProperties: false`）として記録する。必須フィールドは `auditor_role`（`"wfi-auditor-a"` | `"wfi-auditor-b"`。通常の Cycle 2 は `wfi-auditor-b`）、`verdict`（`"PASS"` | `"NEEDS_REVISION"` | `"BLOCKED"`）、`content_sha256`（64 桁小文字 hex。監査対象本文の `audit_content_sha256` と一致しなければ判定は失効）、`audited_at`（`date-time`）、`receipt_ref`（監査レシートへの参照・空文字不可）。`status` が `Approved` / `Applied` / `Verified` の WFI は `verdict: "PASS"` の `cycle2_audit`・`audit_attempt >= 1`・`cycle1_integrated_summary`（`auditor_a_verdict: "PASS"`・`auditor_a_fail_count: 0`）・`audit_content_sha256` をスキーマで必須とする。
- **`audit_content_sha256` 正規ハッシュ対象（`MUST`）**: 監査メタデータ更新による自己無効化を防ぐため、ハッシュ対象は **不変提案本文（`category`, `promotion_tier`, `recurrence_evidence`, `proposal`, `rollback_plan`）のみ** とし、可変フィールド（`audit_status`, `audit_attempt`, `audit_content_sha256`, `cycle1_integrated_summary`, `cycle2_audit`, `approval`, `followup`, `rejection_reason`）を除外して算出する（`audit_attempt >= 1` 時は常時必須）。

### 4.1 独立監査の厳格不変条件（`MUST`）
1. **完全コンテキスト分離と生出力非共有**:
   - **Cycle 1 (`wfi-auditor-a` — 提案品質・根拠妥当性)** と **Cycle 2 (`wfi-auditor-b` — 副作用・既存ワークフロー影響・ロールバック安全性)** は必ず別個の Read-Only サブエージェントとして実行する。
   - Cycle 2 へ進めるのは `auditor_a_verdict === "PASS"` かつ `auditor_a_fail_count === 0` の場合のみとし、Cycle 2 には Cycle 1 の生コメント・所見本文を一切渡さず機械集計された **`cycle1_integrated_summary`** のみを渡す（アンカリングバイアス防止）。
   - 監査サブエージェント自身は一切ファイル書込を行わず構造化 JSON のみを返す。ファイル保存と WFI 改訂は親オーケストレータ（`forge wfi audit`）のみが担う。
2. **収束ガード & 未変更ハッシュガード**:
   - 試行 3（`audit_attempt === 3`）は必ず実行し、その Cycle 1 / Cycle 2 が `NEEDS_REVISION` なら、または任意の試行で `BLOCKED` が返れば、即座に **`Human-Blocked`**（終端）へ遷移して停止し、人間による根本解決と署名付き明示リセット（`audit_attempt = 0`）を要求する。試行 3 で Cycle 2 まで `PASS` した場合は通常どおり `Human-Pending` へ進む（§4.0 の表）。
   - 前回差し戻し後に WFI 本文の SHA-256 が `audit_content_sha256` から変化していなければ、トークン浪費を防ぐため即停止する。
3. **承認経路の限定**: `status: "Approved"` への遷移は PreToolUse Hook でエージェント書込を物理禁止し、次の 2 経路のみ許可する。
   - **`approval.mechanism: "human-pr"`**: 人間承認（`CODEOWNERS` / 署名）。`tier-2-pitfall` / `tier-3-project-skill` / `tier-4-plugin-core` はこの経路のみ。`tier-1-deterministic` をこの経路で承認する場合も `mutation_proof_sha256` は必須（承認経路による免除なし）。
   - **`approval.mechanism: "overdrive-deterministic-gate"`（v6.0 `Overdrive Mode` WFI ファストトラック）**: `promotion_tier === "tier-1-deterministic"` かつ `mutation_proof_sha256` を持ち、2 サイクル監査を PASS（`audit_status: "Human-Pending"` 到達 — 名称はスキーマ互換のため維持）した WFI に限り、`forge wfi audit` 自身（エージェントではなくカーネル）が `mutation_proof_sha256` の再現実行に成功した場合に `Approved` を記録する。人間の `Approved` は待たない。ミュータント証明の再現に失敗した場合は `human-pr` 経路へ戻す。
   - **経路共通のスキーマ強制証跡（`status` が `Approved` / `Applied` / `Verified` のとき）**: ① `promotion_tier === "tier-1-deterministic"` は `approval.mechanism` を問わず `mutation_proof_sha256` 必須、② `promotion_tier` が `tier-3-project-skill` または `tier-4-plugin-core`（`plugin-improvement`）なら `ablation_scorecard_ref` 必須、③ 全 Tier で `verdict: "PASS"` の `cycle2_audit` 必須（[improvement-proposal.schema.json](../schemas/improvement-proposal.schema.json) の `allOf`）。
   - いずれの経路でも `status` 列挙は `["Draft", "Approved", "Applied", "Verified", "Rejected"]` のまま増やさず、`wfi_summary` 7 区分の Dashboard 集計を壊さない。

---

## 5. 動的テスト影響分析（TIA）と承認付き安全テスト改廃

機能進化に伴い不要・重複になったテストを放置すると「ゴーストテスト」が蓄積し、逆にエージェントへ無制限のテスト削除を許すとテスト改ざん（Anti-Tampering 突破）を招く。本コンテキストはこの二律背反を以下で解決する（`MUST`）。

1. **動的テスト影響分析（`forge impact --check`）**: PR の `git diff --name-status` から追加・変更・廃止された契約・コマンド・パックを走査し、対応テスト・スキーマ・生成マニフェストの連動漏れを検知する。
2. **承認付き安全テスト改廃プロトコル**:
   - 既存テストの削除・無効化は、**`CODEOWNERS` 保護ファイル `.forge/approved-test-retirements.json`**（`{ path, git_blob_sha, reason, replacement_ref, negative_parity_verified, approved_by }`）に登録されたもののみ許可する。未登録削除は Anti-Tampering（**終了コード `2` / `BLOCKED`**）で即拒否する。
   - **負例検知パリティ証明（Mutation / Negative Parity）**: テストを統合・廃止する際は、旧テストが検知していた各失敗モードごとに最低 1 件の明示的ミュータント（負例）に対し、置換先テストまたは TLA+ 検証が 100% 検知することを証明しなければならない。
3. **Planted-Mutation `GateCalibration` との統合（v6.0）**: 新規・置換テストおよび TLA+ / Lean 検査は、[01](./01-core-kernel.md) §5.3 の手順で人工ミュータントを赤にできた場合のみ有効ゲートとして数え、証明レシートの SHA-256 を `mutation_proof_sha256` として WFI と証跡に記録する。

---

## 6. ハーネス自己 Fitness Functions（劣化防止ラチェット）

Forge Harness 自身のコード・文書が時間経過で肥大化・劣化しないよう、CI で以下の建築的適応度関数（Architectural Fitness Functions）を常時強制する（`MUST`）：

| Fitness Function | 計測対象 | 強制しきい値 |
|---|---|---|
| **Pure Core Isolation** | `forge-core` 純粋判定モジュール | `node:fs`, `node:child_process`, `process.env` のインポート 0 件（AST 検査） |
| **Hook Latency & Size Ratchet** | `pre-tool.ts` 実行モジュール | コールド／キャッシュ起動 `p95 < 200ms`、外部依存 0、モジュール行数ラチェット上限超過で FAIL |
| **Context Hygiene** | `AGENTS.md` / 各 `SKILL.md` / `CLAUDE.md` / `GEMINI.md` | `AGENTS.md <= 100 行`（`copilot-instructions.md` は完全一致のみ）、各 `SKILL.md <= 80 行`、リポジトリ内の `CLAUDE.md` / `GEMINI.md` 混在 0 件 |
| **Manifest & Agent Parity** | `forge.manifest.json` / `agents/*.agent.yaml` | `forge manifest sync --check` の 4 ホスト出力差分 0 バイト |
| **Doc-Gardening** | 全仕様書・README・スキーマリンク | 壊れた相対リンク 0 件、未登録ファイル・ゴースト参照 0 件 |
| **Prose Write-Ban（v6.0）** | `AGENTS.md` / `SKILL.md` / `pitfalls/` の差分 | エージェント作成コミットによる散文変更 0 件、人間 PR は `ablation_scorecard_ref` 付きのみ |
| **Minimal Skill Count（v6.0）** | 同梱スキル | 同梱 5 スキル固定（`verify-<app>` はプロジェクトローカル生成物として別計上） |
| **Ablation Freshness（v6.0）** | 各スキル・`AGENTS.md` 節・定常セレモニー | 直近の `forge ablate` スコアカードが存在し、事前登録の改善基準を満たしていること（未達は削除候補として WFI 起票） |
| **Gate Calibration（v6.0）** | 全決定論ゲート | `gate_calibration_verified: true` でないゲートの合格根拠計上 0 件 |

---

## 7. `forge ablate` 盲検 3 アーム散文・スキル Ablation（v6.0 — INV-28 `MUST`）

「書いた規約が今のフロンティアモデルの出力を本当に改善しているか」を定期的に実験で確かめ、改善しないものは削除する（Bitter Lesson への対処）。

1. **事前登録**: `forge ablate [--target <skill-or-doc>]` は実行前に、評価タスク集合（凍結・ハッシュ固定）・主要指標（ゲート合格率、`run_proof` 付き欠陥数、トークン数、所要時間）・**改善基準（どれだけ良くなれば残すか）** を証跡へ記録する。実行後の基準変更は不可。
2. **3 アーム**: ①**Full**（全スキル＋`AGENTS.md`＋対象規約）、②**Domain-only**（対象規約を除き、ドメイン知識のみ）、③**Minimal**（素の `AGENTS.md` のみ）。各アームを使い捨て Worktree で **3 反復以上** 実行する（クリーン環境・同一モデル・同一入力）。
3. **盲検採点**: 成果物はアーム名を伏せた状態で、実装者と別系統モデルの採点者（例: Claude 実装 → Codex Sol / Gemini 採点）が評価する。採点者は `read-only`。
4. **生トランスクリプト監査**: 各アームの生セッションログを走査し、対象スキル・文書が **実際に開かれたか** を集計する。一度も開かれていない規約は効果測定以前に「未使用」として扱う。
5. **判定と削除**: Full が事前登録した改善基準で Domain-only / Minimal を上回らない規約・スキル・セレモニーは、削除提案として WFI（`category` は対象に応じて `project-skill` / `plugin-improvement`）を起票し、人間 PR で削除する。スコアカードの参照を `ablation_scorecard_ref` に記録する。
6. **安全規約は対象外**: [05-security-and-governance.md](./05-security-and-governance.md) §2 の 4 層防御・One-Way Door ガード・Anti-Tampering など **物理強制される安全境界** は ablation で削除しない（散文ではなく機構であり、効果は安全性で測る）。
