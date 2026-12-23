# 02. `pack-ddd` ドメインモデリング技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-02`
- **所属コンテキスト**: Domain Modeling Context（Supporting Subdomain）
- **集約ルート**: `DomainGraph`（`domain/domain.yaml`）
- **公開インターフェース**: Published Language `domain-graph/v1`（[domain-graph.schema.json](../schemas/domain-graph.schema.json)）
- **依存**: [01-core-kernel.md](./01-core-kernel.md), [05-security-and-governance.md](./05-security-and-governance.md), [07-verification-and-acceptance.md](./07-verification-and-acceptance.md)
- **担当スキル**: `forge-domain`（3 ティア DDD・`Verified-Locked` 自律ロック・`forge domain model-check` TLA+ / Lean 4 可視化）

---

## 1. 目的と設計転換

`pack-ddd` は、AI エージェントが境界を壊して密結合なモノリスや貧血データモデルを生成するのを防ぐ上流構造コンパスである。

1. **戦略的 DDD 3 ティア（Lite / Standard / Full）**: 小規模 CLI やツールに戦術的 DDD（Aggregate/Repository スキャフォールディング）を一律強制すると過剰抽象化と CRUD 退行を招くため、プロジェクト規模とドメイン複雑度に応じて 3 ティアを選択する。
2. **正本の逆転**: 7 本の手動編集 Markdown から JSON 契約を射影する方式を廃止し、**機械可読な `domain/domain.yaml` を単一正本** とし、Markdown 文書・Mermaid 図を派生ビューとして決定論的に生成する。
3. **下流（SQL / Cloud / App）への Published Language 伝搬**: `data_classifications`（`PII`, `Secret`, `Financial`, `TenantScoped`）と `state_machines[]` を正本に組み込み、`pack-sql`・`pack-cloud`・AST Fitness Function が自動消費する。
4. **人間ロック待ちの撤廃（`Overdrive Mode` 自律ロック）**: `execution_mode: "overdrive"`（既定）では、決定論検証＋独立 2 視点レビューの証明ハッシュで `domain.yaml` を `Verified-Locked` へ自律ロックし、人間 `approval` 停止をゼロにする。人間署名の `Locked` は `governed` モード専用として残す（§6.1）。
5. **形式仕様の平易化と感度証明**: TLA+ / Lean 4 の検査結果を `forge domain model-check` が運用者語彙の Mermaid 図へ変換し、同時に `.mutations`（人工バグ植込み）で検査自体が欠陥を検出できることを証明する（§4.3）。

---

## 2. 戦略的 DDD 3 ティア仕様

| ティア | 適用対象 | `domain/domain.yaml` の必須要素（スキーマ完全一致） | 強制される Fitness Function |
|---|---|---|---|
| **`lite`** | 小規模 CLI・単一ユーティリティ・PoC | `contexts`（単一可）＋ `terms[]`（ユビキタス言語＆禁止同義語） | 用語逸脱チェック（`ubiquitous-language`）のみ |
| **`standard`** | 通常 Web API・業務アプリ・モジュラーモノリス | `lite` ＋ 1 つ以上の `contexts`（最低 1 コンテキストは `aggregates[]` を保持；Generic/Read-Model コンテキストは省略可）＋ `relations[]`（Context Map）＋ `concepts[]` | `domain-isolated` + `context-via-api` + `ubiquitous-language` + Concept Test |
| **`full`** | 複雑コアドメイン・金融／医療・高並列・マルチクラウド基盤 | `standard` ＋ `state_machines[]`（最低 1 件は `formal_verification: required`）＋ Domain Events ＋ TLA+ / Lean 4 / PBT 連携 | `standard` 全項目 ＋ CI TLA+（任意で Lean 4）形式検証ゲート ＋ **`forge domain model-check --mutations` 感度証明（全有効ミュータント検出）** ＋ Domain Review 2 視点必須 |

> **`full` ティアの Domain Events 必須条件（スキーマ一致）**: [domain-graph.schema.json](../schemas/domain-graph.schema.json) に合わせ、`meta.tier: "full"` では少なくとも 1 つの `contexts[]` が空でない `events`（`minItems: 1`）を保持しなければならない。全コンテキストの `events` が欠落または空の `full` グラフはスキーマ違反（`forge domain validate` exit `1`）とする。

---

## 3. Canonical Domain Graph（`domain/domain.yaml`）構造＆参照整合

正本 `domain/domain.yaml` は [domain-graph.schema.json](../schemas/domain-graph.schema.json) に厳格準拠し、`forge domain validate` が以下の決定論的参照整合を検査する（`MUST`）：
1. `concepts[].context_id` と `relations[].upstream/downstream` がすべて実在する `contexts[].id` を指していること。
2. `concepts[].distinguished_from[]` に自己参照・未定義 ID がないこと。
3. 同一コンテキスト内で `terms[].canonical` と `forbidden_synonyms[]` が衝突しないこと。
4. `state_machines[]` の全遷移元／遷移先が `states[]` に存在し、初期状態から到達不能な孤立状態がないこと。
5. `PII` / `Secret` / `Financial` を持つ集約は必ず `retention_policy` を宣言していること。
6. **`meta.status` 整合**: `meta.status` は `"Draft" | "Reviewed" | "Verified-Locked" | "Locked"` のいずれかであり、`Verified-Locked` の場合は `meta.lock_proof`（`mode: "overdrive"`, `validator_sha256`, `reviewer_verdicts_sha256`, `content_sha256`, `locked_at`）が全項目揃い、`content_sha256` が現行本文の再計算値と一致すること（不一致は `STALE` として `Draft` 扱い）。
7. **`content_sha256` の決定論的計算（自己参照ゼロ — `MUST`）**: `content_sha256` は `domain/domain.yaml` を YAML 1.2 としてパースしたデータモデルから **`meta.status` / `meta.approval` / `meta.lock_proof` / `meta.updated_at`（存在する場合）を除外**したオブジェクトを、**RFC 8785 JSON Canonicalization Scheme（JCS）** で正規化した UTF-8 バイト列の SHA-256（小文字 64 桁 hex）とする。
   - ハッシュ値自身を格納する `meta.lock_proof` / `meta.approval` と、ロック操作で必ず書き換わる `meta.status` / `meta.updated_at` を除外するため、ハッシュの自己参照循環は発生しない。
   - YAML の書式（インデント・キー順・コメント・改行コード CRLF/LF・末尾改行）は正規化前のパースで消えるため、OS・エディタを問わずハッシュは同一になる（クロスプラットフォーム決定論）。
   - `lock_proof.content_sha256`（`Verified-Locked`）と `approval.content_sha256`（`Locked`）は同一アルゴリズムで計算し、`forge domain validate` は同手順で再計算・照合する。

---

## 4. 実行モードと適応型ワークフロー

```txt
forge domain new [seed...]       # 適応型ソクラテス対話モデリング（既存メモ・Issue一括取込）
forge domain reverse [target]    # 既存コードベース静的逆解析 → 候補 domain.yaml 生成
forge domain update              # 部分更新＋影響する下流 SQL/Cloud/UI/Spec の自動列挙
forge domain validate            # スキーマ + 参照整合 + 禁止同義語 + 孤立状態 + lock_proof 整合チェック
forge domain diff                # 現行 Verified-Locked / Locked 版との SemVer 差分判定 + 下流 STALE 契約列挙
forge domain review              # 独立 2 視点並列レビュー（戦略 + 戦術）
forge domain render              # domain/views/*.md & Mermaid Context Map / State Diagram 生成
forge domain tla-seed            # formal_verification=required の状態マシンから CI 用 TLA+ 雛形 + .mutations 雛形を生成（ローカル JVM 不要）
forge domain lock --overdrive       # overdrive: validate + 2 視点 review PASS の証明ハッシュで Verified-Locked（人間停止なし）
forge domain lock                # governed: 人間承認検証後に Locked 状態＆ content_sha256 確定
forge domain model-check <spec.tla|file.lean> [--theorem <name>] [--view <file>] [--mutations <file>]
                                 # TLA+ 状態機械 / Lean 4 証明木 → 運用者語彙 Mermaid + 植込み変異感度検証（exit 0/1/2）
```

### 4.1 Domain Review Loop（独立 2 視点並列・生出力非共有 — `MUST`）
`forge domain review` は、`forge domain validate` 通過後、ロック（`Verified-Locked` / `Locked`）前に **2 つの独立 Read-Only コンテキスト** で並列レビューを実行する（並列未対応ホストは別コンテキスト順次実行、他方の生出力は非共有）：

| レビュアー | 観点 | 主な検査項目 |
|---|---|---|
| **`domain-reviewer-a`（戦略・概念モデル）** | コンテキスト境界・言語・概念区別 | `CONTEXT-BOUNDARY-CLARITY`, `RELATION-PATTERN-VALID`, `EVENT-COVERAGE`, `TERM-UNIQUENESS`, `AGGREGATE-CONTEXT-OWNERSHIP`, `CONCEPT-DISTINCTION-JUSTIFIED`, `MULTI-ROLE-CONCEPT` |
| **`domain-reviewer-b`（戦術・実装可能性）** | 集約・不変条件・ライフサイクル | `INVARIANT-VERIFIABLE`, `TRANSACTION-BOUNDARY-REALISTIC`, `NO-GOD-AGGREGATE`, `NO-ANEMIC-MODEL`, `LIFECYCLE-DEFINED`, `AGGREGATE-SIZE-PROPORTIONATE` |

- 下流仕様の欠陥ではなく承認済み概念モデル自体の見直しが必要な指摘は **`UPSTREAM_CONCEPT_ISSUE`** として明示分類し、`forge domain update` へ誘導する。
- 両レビュアーの最終判定 JSON（生出力ではなく構造化 verdict）を正規化連結した SHA-256 が `lock_proof.reviewer_verdicts_sha256` となる。いずれかが `FAIL` / 未完了なら `forge domain lock --overdrive` は exit `1` で拒否する。

### 4.2 Concept Test（概念検証）— 実証可能な反例は `forge compare` で決着
- `concepts[].distinguished_from` が定義された組に対し反例シナリオを生成し、判断 `decision: "distinguish" | "merge" | "defer" | "reject"`（小文字固定の 4 値 enum）を `domain/concept-tests.yaml` に記録する。
- **実証で決着できる反例（`MUST`）**: 「区別しないと不変条件が破れるか」「統合すると集約が肥大化するか」等、実装で測定可能な論点は、`forge compare "<反例シナリオ>" --candidates 2..3` で `distinguish` 案と `merge` 案を使い捨て Worktree に並列試作し、Fitness Function・テスト・集約サイズ測定の結果で判定する。判定には arena レポートの SHA-256 を証拠として併記し、人間裁定待ちで `BLOCKED` にしない。
- **人間裁定に残すもの**: 測定で優劣が決まらない **純粋なプロダクトスコープ／事業方針の選好**（例：「法人顧客と個人顧客を別製品として扱うか」）のみ。`overdrive` モードでもこの論点は `OQ-*` として残し、該当概念に依存しない作業は継続する。
- **判断値とワークフロー状態の対応（`MUST`）**:

  | `decision` | ワークフローへの影響 |
  |---|---|
  | `"distinguish"` / `"merge"`（`forge compare` の実証決着を含む） | ブロックしない。判断をドメイングラフへ反映して続行 |
  | `"defer"`（測定で決まらない純粋なプロダクトスコープ論点が未解決） | 該当概念に依存する作業は `BLOCKED`（`OQ-*` 記録）。非依存作業は継続 |
  | `"reject"` | `BLOCKED`（反例により概念モデル自体が不成立。`forge domain update` で修正が必要） |

- `"defer"`（未解決）/ `"reject"` の Concept Test が 1 件でも残る場合、後段の `forge verify` および `forge domain lock` はコマンド実行前に停止する（`MUST`）。

### 4.3 `forge domain model-check` — TLA+ / Lean 4 の平易化可視化＆植込み変異感度証明（`MUST`）
`full` ティアの `formal_verification: required` 状態マシン、およびハーネス自身の高リスク状態マシン（[07-verification-and-acceptance.md](./07-verification-and-acceptance.md) L2）は、検査結果を人間が読める形に落とし、かつ検査器自体の感度を証明しなければならない。

1. **入力と生成物**:
   - `forge domain tla-seed` が `state_machines[]` から `<machine>.tla`（`Init` / `Next` / 型不変条件 / 安全性不変条件）と `<machine>.mutations`（植込み変異雛形）を生成する。
   - `forge domain model-check <spec.tla> --view <file>` は TLC の到達状態グラフを、`--view` の語彙マッピング（例：`st = "PENDING_PAY"` → 「支払待ち」、アクション `Cancel` → 「顧客キャンセル」）で運用者語彙の Mermaid `stateDiagram-v2` へ変換し、`domain/views/statecharts/<machine>.md` に出力する。
   - `forge domain model-check <file.lean> --theorem <name>` は Lean 4 の証明木を前提・帰結の平易な木構造 Mermaid（`flowchart TD`）へ変換する。
2. **健全性規則（可視化が嘘をつかない — `MUST`）**:
   - TLC 反例トレース、デッドロック状態、到達不能状態、違反した不変条件は図から省略せず、赤ラベル＋テキスト「検査失敗」付きで必ず描画する。
   - Lean 4 の `sorry` / `admit`、および `#print axioms <theorem>` で検出された標準 3 公理（`propext`, `Classical.choice`, `Quot.sound`）以外の独自 `axiom` は、該当ノードに「未証明」「独自公理」ラベルを付けて表示し、図全体の判定を `UNPROVEN` とする。
   - `--view` のマッピングで既存状態を非表示にする・2 状態を 1 ラベルへ潰す変換は拒否（exit `2`）。語彙変換は 1 対 1 の改名のみ許可する。
3. **植込み変異感度証明（`.mutations` — `MUST`）**:
   - `.mutations` には「ガード条件削除」「遷移先差し替え」「不変条件を満たさない初期状態」「Lean 前提の弱化」等の変異を最低 3 件宣言する。各ミュータントは **`expected_violated_invariant`**（違反が期待される TLA+ の不変条件／時相プロパティ名、または Lean 4 の定理名）を必ず指定する。
   - `forge domain model-check --mutations <file>` は各変異を一時コピーへ適用して TLC / `lake build` を再実行し、各ミュータントを次のように分類する：
     - **`KILLED`**: 検査が **`expected_violated_invariant` で指定した不変条件／プロパティ／定理の違反・証明失敗** で失敗した場合のみ。
     - **`INVALID_MUTANT`**: 構文エラー・型エラー・`expected_violated_invariant` と無関係なコンパイル／ビルド失敗・別の不変条件違反で失敗した場合。検出数にも分母にも数えず（mutation catch rate に算入しない）、ミュータント定義の修正を要求する。有効ミュータントが 3 件未満になった場合は exit `2`。
     - **`SURVIVED`**: 検査が成功した場合。
   - 有効ミュータント（`INVALID_MUTANT` 以外）の **全件が `KILLED`** であることを要求する。1 件でも `SURVIVED` の場合は `GATE_INSENSITIVE`（exit `1`）とし、その形式検証ゲートは合格証拠として数えない。
   - 元仕様は緑・有効変異は期待不変条件で赤、の双方向結果と、各ミュータントの分類（`KILLED` / `INVALID_MUTANT` / `SURVIVED`）・実際に違反した不変条件名・実行コマンド・終了コードを証跡へ保存する。
4. **終了コード**: `0` = 元仕様検査 PASS ＋全有効変異 `KILLED` ＋健全性規則違反なし、`1` = 検査失敗・`UNPROVEN`・生存ミュータントあり、`2` = 入力不正・ツール不在・不正な `--view` マッピング・有効ミュータント 3 件未満。

---

## 5. Domain Conformance Fitness Functions（建築的適応度関数）

`forge verify` は `domain/domain.yaml`（`standard` / `full`）が存在するリポジトリで以下を自動検査し、違反件数を `.forge/drift-events.jsonl` へ記録する（[08-meta-harness-and-self-improvement.md](./08-meta-harness-and-self-improvement.md) の回顧入力となる）：
- **`domain-isolated`**: ドメイン層からインフラ／DB／フレームワーク層への逆依存を AST 検査で禁止。
- **`context-via-api`**: `relations[]` に宣言のない Bounded Context 間の直接内部参照を禁止（`Boundary-Violation Count`）。
- **`ubiquitous-language`**: 仕様・新規コード内の `forbidden_synonyms` 使用を検知（`Term-Deviation Count`）。
- 各 Fitness Function も [07-verification-and-acceptance.md](./07-verification-and-acceptance.md) の植込み変異規約に従い、境界違反・禁止同義語を意図的に植えたフィクスチャで赤になることを CI で証明する。

---

## 6. ロック方式・Day 2+ ドメイン改訂・SQL / Cloud との境界

### 6.1 2 系統ロック（`Verified-Locked` / `Locked`）と改ざん防止（`MUST`）

| 項目 | `overdrive` モード（既定）: `Verified-Locked` | `governed` モード: `Locked` |
|---|---|---|
| **コマンド** | `forge domain lock --overdrive` | `forge domain lock` |
| **前提** | `forge domain validate` PASS ＋ `forge domain review` 2 視点 PASS ＋ 未解決 `"defer"` / `"reject"` の Concept Test ゼロ ＋（`full` ティア）`forge domain model-check --mutations` exit `0` | 左記に加え、人間承認（`github-pr-review` / `signed-tag` / `github-environment`, `verified: true`） |
| **記録** | `meta.status: "Verified-Locked"` ＋ `meta.lock_proof`（`mode: "overdrive"`, `validator_sha256`, `reviewer_verdicts_sha256`, `content_sha256`, `locked_at`） | `meta.status: "Locked"` ＋ `meta.approval.content_sha256`（§3-7 と同一アルゴリズム）＋ 承認レシート |
| **人間停止** | **なし**（証明ハッシュが承認の代替） | あり |

- **直接編集遮断**: `domain/domain.yaml` へのエージェント直接ファイル編集は両モードとも PreToolUse Hook で物理遮断し、変更は `forge domain update` 経由に限定する。`meta.status` / `meta.lock_proof` / 承認レシートの手書きは CLI・Hook の双方で拒否する。
- **自己承認の偽装禁止**: エージェントは `Locked`（人間署名）を生成できない。`Verified-Locked` は人間承認を偽装したものではなく、再計算可能な証明ハッシュ束であり、`forge domain validate` がいつでも `validator_sha256` / `content_sha256` を再計算して検証する。
- **モード間の扱い**: `governed` モードの下流ゲートは `Verified-Locked` を承認済みとみなさず `Locked` を要求する。ロック後に本文が 1 バイトでも変わると `content_sha256` 不一致で `Draft` へ戻り、再 validate・再 review が必要になる。

### 6.2 Day 2+ 稼働後ドメイン改訂（`forge domain diff` / SemVer 規約 — `MUST`）
- バグ調査で **`domain-defect`**（概念境界・不変条件自体の誤り）と判明した場合や仕様改訂時は、必ず `ChangeRequest`（[10-day2-evolution-amendment-and-bugfix.md](./10-day2-evolution-amendment-and-bugfix.md)）と紐づけて `forge domain update` を実行する。
- 後方互換な用語・属性追加は `minor` 更新、既存コンテキスト分割・統合・不変条件変更・`PII`/`TenantScoped` 追加は `major` 更新（破壊的変更・Tier 2 強制）とし、`forge domain diff` が影響する下流 `system/specs/`・`design-system/`・`db/sql-contract.yaml`・`infra/**/cloud-intent.yaml` を自動列挙して `STALE` マークする。
- `overdrive` モードの `major` 更新は人間停止なしで `Verified-Locked` まで進むが、Tier 2 の要件（独立 2 視点レビュー・`forge prove-findings` の生存 `run_proof` 指摘ゼロ・状態マシン変更時の `forge domain model-check --mutations`）を一切省略しない。下流 SQL / Cloud の不可逆操作は各パックの物理境界（[03-pack-sql.md](./03-pack-sql.md) §1.1、[04-pack-cloud.md](./04-pack-cloud.md) §1.1）で停止する。

### 6.3 SQL / Cloud 境界（`MUST`）
- `pack-ddd` の集約は論理トランザクション境界であり物理テーブルと同一視しない。Bounded Context もマイクロサービス 1:1 分割を強制しない（モジュラーモノリス許容）。
