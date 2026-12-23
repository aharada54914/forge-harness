# 03. `pack-sql` データベース・SQL 開発技術仕様書 (v6.0)

- **文書ID**: `FORGE-SPEC-03`
- **関連スキーマ**: [sql-contract.schema.json](../schemas/sql-contract.schema.json), [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json)
- **依存**: [01-core-kernel.md](./01-core-kernel.md), [02-pack-ddd.md](./02-pack-ddd.md), [05-security-and-governance.md](./05-security-and-governance.md), [07-verification-and-acceptance.md](./07-verification-and-acceptance.md)
- **担当スキル**: `forge-sql`（Testcontainers `--internal`・植込み変異 SQL ゲート較正・Expand-Contract）

---

## 1. 責務と基本不変条件

`pack-sql` は、PostgreSQL・Microsoft SQL Server / Azure SQL・MySQL を対象に、DDD 論理モデルから安全かつ検証可能な物理スキーマ・マイグレーション・クエリ開発を実現するドメインパックである。

以下の 4 つの不変条件を **すべて必須要件（`MUST`）** として機械強制する：
1. **DB 内部とクラウド基盤の厳格分離**: `pack-sql` は DB 内部（スキーマ・マイグレーション・クエリ・権限／RLS・アプリ互換性）のみを担当し、DB インスタンスやネットワーク作成は `pack-cloud` に委ねる。Cloud の `apply` に SQL 移行を混在させてはならない（`MUST NOT`）。
2. **本番・共有 DB へのローカル接続禁止**: ローカルエージェントは合成データ入りの隔離コンテナのみに接続する。環境変数に偶然存在する本番／共有接続文字列の使用、および隔離ホスト外への `psql` / `sqlcmd` / `mysql` / PowerShell `Invoke-Sqlcmd` 実行を Hook と CLI で物理遮断する（`MUST`）。
3. **厳格なエンジン・版一致**: `Azure` / `AWS` / `SQL` といった曖昧指定でエンジンを推測しない。Azure SQL Database ≠ Managed Instance、RDS ≠ Aurora と区別し、SQLite や他エンジン・モックによる代替合格を禁止する（`MUST NOT`）。
4. **独自の Migration Runner / SQL パーサを作らない**: 対象プロジェクトが採用する既存 Migration Owner（Atlas / Prisma / Flyway / EF Core / DacPac / Liquibase / Raw SQL）を隔離環境上でオーケストレーションする。

### 1.1 `Overdrive Mode` における自律実行範囲と不可逆境界（`MUST`）

`execution_mode: "overdrive"`（既定）では、ローカルで完結し破棄可能な SQL 作業を人間 `approval` 停止なしで端から端まで自走させる。一方、稼働 DB への書込は物理境界で止める。

| 区分 | 対象 | `overdrive` モードでの扱い |
|---|---|---|
| **完全自走（可逆）** | `db/sql-contract.yaml` 起草・マイグレーション／クエリ実装 → `forge sql validate` → `forge sql verify`（§3 の 7 段階、`--internal` 隔離コンテナ）→ 植込み変異ゲート較正（§3.2）→ `forge sql handoff` バンドル生成・PR 添付 | 人間停止ゼロ。合否は構造化証跡のみで判定し、失敗時は自己修復ループへ戻る（同一ゲート 2 連敗で `PREMISE_ATTACK_REQUIRED`） |
| **不可逆一方通行ドア（停止）** | 本番・共有・非サンドボックス DB への DDL / DML / Data Patch 適用、`contract` 段階の列・テーブル削除の実環境適用 | `forge sql handoff` までで停止。実適用は保護 CI・DB 運用者の承認経路に委ね、エージェントは実行しない |

- **Pre-Flight 隔離検査（`MUST`）**: `forge overdrive` は `autonomy_grant` 発行前に `forge doctor --isolation-preflight` を通過しなければならない。同検査は環境変数および `.env*` を走査し、稼働 DB（本番・共有）への書込可能な接続文字列・資格情報を検出した場合は **`UNISOLATED_LIVE_CREDENTIALS`（exit `2`）** で停止する。PreToolUse Hook がスキップされた場合でもローカルからの稼働 DB 書込経路を残さないための事前遮断であり、CI・Branch Protection・Cloud IAM だけでローカルの稼働 DB アクセスを止められるとはみなさない。
- **モード非依存のハードガード**: 本番／共有 DB へのローカル接続遮断（§1 の 2）、エンジン厳格一致、Tier 0 降格禁止、`UNKNOWN` 時の無断再実行禁止は `overdrive` / `governed` で同一に強制する。`overdrive` は「人間待ちの撤廃」であり「検証の省略」ではない。
- **Tier 2 の扱い**: Tier 2 条件（§2.3）に該当する変更も `overdrive` では人間承認待ちにならないが、独立 2 体評価・植込み変異較正・`forge prove-findings` の生存 `run_proof` 指摘ゼロを必須証拠とする。`governed` モードでは従来どおり人間承認を加える。

---

## 2. SQL 開発契約（`db/sql-contract.yaml`）

SQL 変更を含むすべてのタスクは、[sql-contract.schema.json](../schemas/sql-contract.schema.json) に準拠した `db/sql-contract.yaml` を保持しなければならない（`MUST`）。

### 2.1 必須宣言項目
| フィールド | 検証内容 |
|---|---|
| `engine` | `postgresql` / `mssql` / `mysql` と正確なバージョン・Edition・Collation・Compatibility Level / SQL Mode |
| `target_product` | `local-container` / `azure-sql-db` / `azure-sql-mi` / `aws-rds` / `aws-aurora` / `self-hosted` |
| `migration_owner` | 単一オーナー（`atlas` / `prisma` / `flyway` / `efcore` / `dacpac` / `liquibase` / `raw-sql`）と正本ディレクトリ・ツール版。**同一オブジェクトに対する複数オーナー衝突は即 `BLOCKED`** |
| `domain_refs[]` | 紐づく `domain/domain.yaml` の集約 ID・`domain_sha256`（`PII`/`TenantScoped` 分類を自動継承） |
| `change_kind` | `additive-schema` / `destructive-ddl` / `query-only` / `backfill` / `data-patch` / `routine-trigger` / `security-rls` |
| `compatibility` | 旧アプリ／新アプリの並存要件（`expand-contract` 段階宣言: `none` / `expand` / `backfill` / `contract`、`contract` 時は `predecessor_expand_ref` 必須） |
| `execution_limits` | `statement_timeout_ms`, `lock_timeout_ms`, `lock_strategy`, `concurrency_guard`（同時適用防止機構） |
| `recovery` | `ddl_atomicity`（`transactional_ddl`, `allows_non_transactional_statements`, `post_failure_checks[]` — MySQL 暗黙コミット DDL および PostgreSQL `CREATE INDEX CONCURRENTLY` の非トランザクション特性を明示表現）、途中失敗時の観測手順、`resume_key`、roll-forward / restore 方針 |
| `performance` | 性能検証要否（`required: true` なら `warmup_runs`, `iterations`, `synthetic_row_count`, `data_skew`, `max_p95_ms` を事前宣言、`false` なら `skip_reason` 必須） |
| `sandbox` | 公式レジストリ（または社内ミラー）＋`@sha256:<64-hex>` Digest 固定イメージ、`synthetic_data_only: true`, `separate_app_role: true` |

- **フィールド間整合（`engine` ↔ `target_product` ↔ `sandbox.container_image` — `MUST`）**: [sql-contract.schema.json](../schemas/sql-contract.schema.json) の `allOf` 条件と `forge sql validate` が、エンジン系列・対象製品・隔離イメージの組合せ不一致を拒否する（推測による代替合格を防ぐ §1 の 3 の機械強制）。

  | `engine.family` | 許可される `target_product` | `sandbox.container_image` のリポジトリ名 |
  |---|---|---|
  | `postgresql` | `local-container` / `aws-rds` / `aws-aurora` / `self-hosted` | `postgres` |
  | `mssql` | `local-container` / `azure-sql-db` / `azure-sql-mi` / `aws-rds` / `self-hosted` | `mssql/server`（MCR `mcr.microsoft.com/mssql/server`） |
  | `mysql` | `local-container` / `aws-rds` / `aws-aurora` / `self-hosted` | `mysql` |

  例：`engine.family: "postgresql"` に `mssql/server` イメージ、`target_product: "azure-sql-db"` に `postgres` イメージを組み合わせた契約はスキーマ違反（exit `1`）とする。

### 2.2 CLI コマンド
- `forge sql validate`: `db/sql-contract.yaml` のスキーマ・Single Migration Owner・イメージ Digest・DDD 分類整合を静的検証する。
- `forge sql verify [--mutations <file>]`: Testcontainers 隔離実機検証を実行する（§3）。`security-rls` / `TenantScoped` / `PII` / 制約追加を含む変更では植込み変異ゲート較正（§3.2）を自動実行する。
- `forge sql observe`: `UNKNOWN` 状態または失敗後に実 DB の実行中処理・ロック・`pg_index.indisvalid = false`・部分適用状態を観測する。
- `forge sql handoff`: 本番運用引き継ぎバンドルを生成する（§5）。

### 2.3 リスクレーン自動マッピング（`MUST`）
- **Tier 2（High Risk）強制条件**: 本番・共有 DB 対象、`PII` / `Secret` / `Financial` 列、権限・ロール・RLS・テナント分離変更、破壊的 DDL（`DROP` / `ALTER TYPE` / `RENAME` / デフォルト無し `NOT NULL`）、大規模 Backfill、ストアド／トリガ／UDF／動的 SQL。
- **Tier 1（Standard）**: 後方互換なテーブル・列・インデックス追加、既存クエリ改修（非 PII）。
- **Tier 0 禁止（`MUST NOT`）**: スキーマ・マイグレーション変更は例外なく Tier 0 への降格を許可しない。

---

## 3. Testcontainers 隔離実機検証（`forge sql verify`）

`forge sql verify` は、ローカル Docker / OCI ランタイム上に **対象エンジンと同一メジャー版の隔離コンテナ** を起動し、以下の 7 段階検証を決定論的に実行する。

```mermaid
flowchart TD
    S1["1. 隔離コンテナ起動 (合成データ専用・外部ネットワーク遮断・資源ID記録)"]
    S2["2. Fresh Build 検証 (空DBへ全履歴適用)"]
    S3["3. Upgrade 検証 (前版ベースライン -> 今回変更適用)"]
    S4["4. 履歴チェックサム検証 + 実スキーマ独立比較 (Fresh vs Upgrade一致 & Drift検知)"]
    S5["5. 安全性・セキュリティ検査 (破壊的DDL / ロック / PII暗号化・RLS / 最小権限アプリ接続)"]
    S6["6. アプリ互換性・境界値・失敗/再実行テスト (空集合 / NULL / 重複 / Timeout挙動)"]
    S7["7. 性能計測(該当時) + 秘密・リテラルスクラブ + 証跡保存 + 記録資源のみ破棄"]

    S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7
```

### 3.1 実運用落とし穴に対する必須機械ガード（`MUST`）

1. **CLI 終了コード非依存の判定**:
   - マイグレーションツールの exit code `0` だけで成功とみなしてはならない（実例：Flyway 13.x の `flyway validate -outputType=json` は `validateWithResult()` が例外を送出しないため、`validationSuccessful: false` でも exit code `0` を返す）。
   - アダプタはツールの構造化出力（`validationSuccessful === true`, `invalidMigrations.length === 0`, checksum 不一致配列等）を直接パースして合否を判定し、生出力をスクラブ後に証跡へ保存する。
2. **履歴検証と実スキーマ比較の分離**:
   - マイグレーション履歴テーブルのチェックサム検証とは別に、`Fresh Build` 後の実スキーマダンプと `Upgrade` 後の実スキーマダンプ（テーブル・列型・制約・インデックス・RLS・権限）を独立比較し、手動 DDL や履歴改変による drift を検知する。
   - 適用済みバージョン付きマイグレーションファイルの書き換えを Git 差分で検知し、即 `FAIL` とする。
3. **破壊的 DDL と Expand-Contract の自動強制**:
   - `DROP TABLE/COLUMN`, `ALTER COLUMN TYPE`, `RENAME`, 無デフォルト `NOT NULL` 追加、全表ロックを伴うインデックス作成（PostgreSQL の非 `CONCURRENTLY` 等）を検知した場合、`compatibility.phase` が `expand-contract` に従って分割されていなければ `FAIL` とし、自己修復ガイド（Expand PR → Backfill → Contract PR の分割手順）を返却する。
4. **SQL インジェクション・静的解析・隔離 Lint**:
   - 値は必ずパラメータ化。テーブル名・列名・ソート方向等の識別子はアプリ所有のホワイトリストのみ許可（文字列連結・エスケープ依存を AST Lint で検知）。
   - SQLFluff templating、dbt macro、`.sqlproj` ビルドは任意コード／SQL を実行し得るため、**`SAFE_TOOL_ENV_ALLOWLIST` 適用下の資格情報ゼロ隔離環境**でのみ実行する。
5. **権限分離（Migration 権限 ≠ App 実行権限）**:
   - 隔離検証時、マイグレーションは DDL 権限ロールで実行し、アプリテスト・クエリ検証は **DDL 権限を持たない最小権限ロール** で実行して権限過多を検知する。
6. **失敗・タイムアウト時の `UNKNOWN` 状態管理＆非トランザクション DDL 観測**:
   - クライアント側のタイムアウトや接続切断だけで DB 側の停止・ロールバックを断定してはならない。
   - **エンジン固有の非トランザクション DDL**: MySQL 8+ の DDL は暗黙コミットを発行するため複数文移行での部分適用を、PostgreSQL の `CREATE INDEX CONCURRENTLY` は失敗時に残存する **`pg_index.indisvalid = false` な無効インデックス** を `forge sql observe` および `verify` で必ず検査する。
   - 異常終了時は `EXIT_CODES.UNKNOWN (3)` を返し、`forge sql observe` で実行中クエリ・残存トランザクション・ロック・実スキーマ・履歴テーブルを観測するまで再実行をブロックする。
   - **`repair`・`clean`・`baseline`・無条件 `down` マイグレーションによる自動エラー隠蔽を禁止する（`MUST NOT`）**。
7. **隔離コンテナネットワーク設計・秘密スクラブ・限定クリーンアップ**:
   - **ネットワーク隔離（Host 疎通と外部遮断の両立）**: DB コンテナおよびマイグレーション／Lint 実行コンテナ（`sqlfluff`/`dbt`/`prisma`）は **デフォルトゲートウェイを持たない Docker `--internal` ネットワーク** に接続してインターネットおよびクラウドメタデータ（`169.254.169.254`）への外部到達を物理遮断する。ホスト側からの検証接続は `127.0.0.1:<ephemeral>` バインドまたは同一 `--internal` ネットワーク上の兄弟コンテナ経由で行う（`TESTCONTAINERS_RYUK_DISABLED=true` 環境ではラベル指定 `finally` クリーンアップを実行）。
   - **エンジン別実行計画＆スクラブ**: 隔離 DB 限定の実測実行計画（PostgreSQL: `EXPLAIN (ANALYZE, FORMAT JSON)`、MSSQL: `SET STATISTICS XML ON`、MySQL 8.0.18+: `EXPLAIN ANALYZE`）およびエラーログを証跡保存する前に、接続文字列・秘密・パラメータリテラルを自動マスクする。
   - クリーンアップは起動時に記録したコンテナ／ボリューム ID のみを対象とし、名前部分一致による推測削除を禁止する。

### 3.2 植込み変異による SQL ゲート較正（Planted-Mutation Gate Calibration — `MUST`）

マイグレーションテストや RLS／権限テストが緑でも、それが「制約や RLS が壊れたら赤になる」ことを証明しなければ合格証拠として数えない（[07-verification-and-acceptance.md](./07-verification-and-acceptance.md) の Gate Mutation Catch Rate = 100%）。

1. **変異カタログ（`sql-contract.yaml` から決定論生成＋任意の `.mutations` 追加）**:

   | 対象 | 植込み変異例 | 赤になるべきテスト |
   |---|---|---|
   | 整合性制約 | `NOT NULL` / `CHECK` / `UNIQUE` / `FOREIGN KEY` の削除 | 境界値・重複・孤児行の拒否テスト |
   | RLS・テナント分離 | PostgreSQL: `ALTER TABLE ... DISABLE ROW LEVEL SECURITY` / `DROP POLICY` / `USING` 述語を `true` に置換；MSSQL: Security Policy を `STATE = OFF`；MySQL: テナント絞込 View の `WHERE tenant_id` 除去 | 別テナント行の読取／更新拒否テスト |
   | 権限分離 | アプリ実行ロールへの `GRANT ALL` / DDL 権限付与 | 最小権限ロールでの DDL 拒否テスト（§3.1 の 5） |
   | PII 保護 | 暗号化列の平文型への置換・マスキング関数除去 | PII 非露出テスト |
   | 実行制限 | `lock_timeout_ms` / `statement_timeout_ms` の未設定化 | 実行制限検査（静的＋実行時） |

   **適用条件別の必須変異（`MUST`）** — 該当しない統制の変異を要求して較正不能にすることも、分類済みなのに統制が欠落している状態を見逃すことも防ぐため、必須カテゴリを適用条件で分割する：

   | # | 必須変異カテゴリ | 必須となる条件 | 統制が存在しない場合 |
   |---|---|---|---|
   | ① | **権限分離**（`app_role` への DDL / 管理権限付与 → DDL・管理操作拒否テストが赤）＋ **整合性制約／`CHECK`**（制約削除 → 拒否テストが赤） | **全スキーマ移行で常に必須**（`change_kind` が `query-only` 以外） | 制約が 1 件もない新規テーブルでも権限分離変異は必須。制約変異は移行が宣言する制約数だけ生成 |
   | ② | **RLS・テナント越境漏洩**（RLS 無効化／Policy 削除／述語の `true` 置換 → 別テナント行の読取・更新拒否テストが赤） | **`tenant_scoped: true` の場合に限り必須**（`domain_refs` が `TenantScoped` 分類の集約を参照、または `change_kind: "security-rls"`） | `tenant_scoped: true` なのに RLS / Security Policy / テナント絞込 View が存在しない場合は変異を生成できないため、**統制欠落として `FAIL`（exit `1`）** |
   | ③ | **PII マスキング／列権限**（暗号化列の平文化・マスキング関数除去・列 `GRANT` 拡大 → PII 非露出テストが赤） | **`PII`（および `Secret` / `Financial`）分類列が存在する場合に限り必須** | 分類列があるのに暗号化・マスキング・列権限のいずれも存在しない場合は **統制欠落として `FAIL`（exit `1`）** |

   - `tenant_scoped: false` かつ分類列なしのテーブルに対して ② / ③ の変異を要求してはならない（不可能な変異要求の禁止）。
   - 実行制限変異（`lock_timeout_ms` / `statement_timeout_ms` 未設定化）は `execution_limits` を持つ全移行で生成する。
2. **実行規約**:
   - 各変異は Git 管理下のマイグレーションを書き換えず、一時コピーへ適用したうえで **変異ごとに新規 `--internal` 隔離コンテナ** で Fresh Build してテスト群を再実行する（MySQL 暗黙コミット DDL の残留を避けるため、セーブポイント巻戻しで代用しない）。
   - 合格条件は双方向：元マイグレーションで全テスト緑、かつ **適用条件を満たす全変異でいずれかの対象テストが赤（ミュータント検出）**。
   - 1 件でも変異が生存した場合は `GATE_INSENSITIVE` として `forge sql verify` を `FAIL`（exit `1`）とし、テスト追加・強化を促す自己修復ガイドを返す。生存変異を `.mutations` から削除して合格させる操作は TIA（`approved-test-retirements.json` と同等の CODEOWNERS 保護）なしでは拒否する。
3. **証跡**: 変異 ID・適用 SQL（スクラブ済み）・実行コマンド・終了コード・赤化したテスト名・コンテナ ID を `forge sql verify` の証跡バンドルへ記録し、`forge sql handoff` へ引き継ぐ。

---

## 4. Day 2+ 稼働中 DB の仕様改訂・バグデータ修復・Hotfix 制約（`MUST`）

稼働済みシステムへの DB 変更（[10-day2-evolution-amendment-and-bugfix.md](./10-day2-evolution-amendment-and-bugfix.md)）では、以下を追加強制する：
1. **バグデータ修復（Data Patch / Backfill）と DDL 移行の分離**: 障害による既存レコード修復は、一度きりのスキーマ移行へ混ぜず、**安定した主キー範囲・処理済みチェックポイント・冪等条件・ドライラン件数確認** を備えた独立 Data Patch として隔離コンテナで検証する。
2. **緊急 Hotfix 時でも絶対に緩めない SQL ハード制約**: `forge hotfix start <incident-id>` であっても、破壊的 DDL（`DROP` / `ALTER TYPE` / 無デフォルト `NOT NULL`）、`statement_timeout_ms` / `lock_timeout_ms` 未設定、ローカルからの本番接続は **物理禁止のまま維持** する。緊急時はインデックス追加（`CONCURRENTLY` / `ONLINE`）やクエリ修正等の非破壊変更に限定する。
3. **定期スキーマ Drift 観測**: 運用引き継ぎ後の手動ホットフィックスや運用者 DDL によるドリフトを検知するため、`forge drift --layer sql` が期待スキーマハッシュと履歴チェックサムの整合を運用前チェックとして検証する。

---

## 5. クラウド・運用引き継ぎ契約（`forge sql handoff`）

本番適用はローカルエージェントの範囲外であり、`forge sql handoff` が以下の情報を構造化した **運用引き継ぎバンドル** を生成して PR に添付する（`overdrive` モードではここまでを自走し、本番適用の一方通行ドアで停止する — §1.1）：
- 対象 DB 製品・実環境識別子・実行主体・必要な DB 権限・保護 CI 承認要件
- 対象 Git Revision・マイグレーション成果物 SHA-256・前提スキーマ／履歴チェックサム
- 植込み変異ゲート較正結果（変異総数・検出数・生存 0 件の確認、§3.2）
- 適用前 drift 再確認コマンド・停止条件（lock/statement timeout）・切替／復元手順と RPO/RTO・**適用後に受け付けた更新の潜在的損失範囲**
- 「ローカル隔離コンテナ検証済み」と「実環境（Azure SQL / RDS / Aurora）受入・本番性能・本番復旧は未実施」の明確な区別表示
