# 04. `pack-cloud` Azure / AWS クラウド基盤 技術仕様書（ベンダー公式プラグイン非依存） (v6.0)

- **文書ID**: `FORGE-SPEC-04`
- **担当スキル**: `forge-cloud-azure`（Bicep/AVM + CI OIDC）, `forge-cloud-aws`（CDK + `execute-change-set` CI OIDC）
- **関連スキーマ**: [cloud-intent.schema.json](../schemas/cloud-intent.schema.json), [cloud-receipt.schema.json](../schemas/cloud-receipt.schema.json), [diagnostic-result.schema.json](../schemas/diagnostic-result.schema.json)
- **依存**: [01-core-kernel.md](./01-core-kernel.md), [02-pack-ddd.md](./02-pack-ddd.md), [03-pack-sql.md](./03-pack-sql.md), [05-security-and-governance.md](./05-security-and-governance.md), [07-verification-and-acceptance.md](./07-verification-and-acceptance.md), [03-vendor-cloud-toolkit-and-ui-dashboard-design.md](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md)

---

## 1. 責務と設計原則：ベンダー公式プラグインに依存しない Forge ガバナンス

Microsoft（**Azure Skills `microsoft/azure-skills` ＋ Azure MCP Server `@azure/mcp` ＋ Foundry MCP**）および AWS（**Agent Toolkit for AWS `aws/agent-toolkit-for-aws` ＋ Managed AWS MCP Server ＋ `awslabs/mcp`**）は、膨大な最新クラウドサービス知識・クォータ／コスト照合・診断・IaC 執筆ガイドを公式提供している。

ただし、公式プラグインと MCP サーバーのスキル名・ツール名・引数は頻繁に変わる。Forge の手順がこれらを前提にすると、ベンダー側の更新だけで動作や判断が変わる。また、ベンダー公式ツールキット単体には **仕様レビュー・人間承認ゲート・独立検証・証跡束縛・未承認 Apply 防止** が存在しない。

したがって `pack-cloud` は以下の **役割分担と制御境界** を標準採用する（`MUST`）：

1. **公式プラグイン・MCP に依存しない（`MUST`）**:
   - `pack-cloud` の全手順は、公式プラグインと MCP サーバーが 1 つもない環境で完了できなければならない。調査は、同梱の `references/verification.md`、公式ドキュメント、プロジェクトの `bicep` / `cdk` の出力の順に行う。実環境との差分は CI Job 2（`preview`）の結果で読む。
   - 公式プラグインや MCP の回答はヒントとして扱い、ゲートの証拠やレシートの根拠にしてはならない（`MUST NOT`）。`forge-manifest.json` の `mcpServers` にも登録しない。
   - 生成する CI が使う GitHub Actions は `src/packs/action-pins.json` のコミット SHA だけを参照し、`@v4` のような動くタグを使わない（`MUST`）。版を上げるときは、公開済みの受け渡しワークフローを拒否しないよう、直前の SHA を `accepted` に残す。
   - 利用者が任意で導入する場合の参考（製品名とツール名は変わり得る）:
     - **Azure**: `microsoft/azure-skills`（`azure-prepare`, `azure-validate`, `azure-cost`, `azure-quotas`, `azure-compliance`, `azure-diagnostics` 等）＋ `Azure MCP Server`（40+ サービス・200+ ツール）＋ `Foundry MCP`
     - **AWS**: `aws/agent-toolkit-for-aws`（`aws___retrieve_skill` によるオンデマンド公式スキル＋ Managed AWS MCP Server ドキュメント検索）および必要に応じたローカル OSS `awslabs/mcp` Read-Only 照合
2. **任意で MCP を使う場合の書込境界（3 重物理防御・Managed vs Local OSS 厳格区別 — 使う場合は `MUST`）**:
   - ホストやセッション形態によっては PreToolUse Hook だけでは MCP 通信を捕捉できないケース（マルチリポジトリ Cloud セッション等）があるほか、AWS の **`aws:ViaAWSMCPService` / `aws:CalledViaAWSMCP` 条件キーは AWS ホスト型 Managed MCP Server（FAS 経由）でのみ付与され、ローカル OSS `awslabs/aws-api-mcp-server` には付与されない**。
   - したがって、[design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §1.1 に従い **①クラウド側 Read-Only IAM/RBAC（Azure `Reader`＋隔離 `AZURE_CONFIG_DIR`、AWS `AWS_PROFILE=forge-ro` `ReadOnlyAccess`＋Managed 用 `aws:ViaAWSMCPService: "true"` 書込明示 Deny）**・**②起動フラグ（`@azure/mcp --read-only`＋Elicitation 維持、`mcp-proxy-for-aws-cli --read-only`、`aws-api-mcp-server` `READ_OPERATIONS_ONLY=true`、`cfn-mcp-server --readonly`）＆4 ホスト正規化 Hook Allowlist（Managed の任意 Python 実行 `aws___run_script` 遮断含む）**・**③`forge doctor --cloud` 実効権限検証** の 3 重防御を強制する。
3. **18 項目手動 JSON の撤廃（ユニット単位 `infra/**/cloud-intent.yaml`）**: 人間・エージェントはユニットごとの **`infra/**/cloud-intent.yaml`**（単一ユニット時は `infra/cloud-intent.yaml`、複数時は `infra/<provider>/<unit>/cloud-intent.yaml`；`schema` ヘッダ＋必須 5 項目：`provider`, `unit_id`, `environment`, `iac_owner`, `stack_path`）のみを宣言し、`source_revision`, `input_artifacts` SHA-256, `dependency_lock_sha256`, `predecessor_receipt_sha256s` は `forge cloud plan` が [cloud-receipt.schema.json](../schemas/cloud-receipt.schema.json) へ決定論的に自動計算する。
4. **ローカル無権限 × CI OIDC 実行**: ローカルでは調査・設計・IaC 生成＋`forge cloud validate`（Synth + Lint + Policy）までを実行し、`preview`（`what-if` / `create-change-set`）・`apply`・`observe` は **CI（GitHub Actions ジョブ分離 OIDC — Job 1a `synth` / Job 1b `attest` / Job 2 `preview` / Job 3 `apply` ＋ Environment Protection 人間承認）限定** とする（`MUST`）。
5. **SQL との厳格分離**: Cloud `apply` に DB マイグレーションを混在させず、Cloud `apply` の成功を DB 移行成功と読み替えてはならない（`MUST NOT`）。
6. **`Overdrive Mode` Cloud 境界**: `execution_mode: "overdrive"`（既定）では Discovery から CI Job 2（`preview`）までを人間停止ゼロで自走し、物理的に不可逆な Job 3（`apply`）の一方通行ドアでのみ停止する（§1.1）。

### 1.1 `Overdrive Mode` Cloud 自走範囲と一方通行ドア（`MUST`）

```mermaid
flowchart TD
    D["1. Discovery (同梱 references・公式ドキュメント・bicep / cdk の出力)"]
    A["2. Bicep / CDK Authoring"]
    P["3. forge cloud plan (cloud-receipt 自動導出)"]
    V["4. forge cloud validate (Synth + PSRule/cdk-nag + OPA)"]
    PR["5. PR 作成・更新"]
    J1A["6a. CI Job 1a: synth (PR コード実行・contents: read のみ・id-token なし)"]
    J1B["6b. CI Job 1b: attest (信頼済み再利用ワークフロー・PR コード非実行・Attestation 署名)"]
    J2["7. CI Job 2: preview (OIDC &lt;env&gt;-preview Prepare-Only)"]
    GATE{{"一方通行ドア: CI Job 3 apply (OIDC &lt;env&gt;-apply)"}}

    D --> A --> P --> V --> PR --> J1A --> J1B --> J2 --> GATE
```

| 段階 | `overdrive` モード | `governed` モード |
|---|---|---|
| 1〜5（ローカル Discovery・IaC 執筆・`forge cloud plan`・`forge cloud validate`・PR 作成） | 人間停止ゼロ。ローカル Lint / Policy 失敗による `BLOCKED` / `FAILED` は修正後 `forge cloud plan` で `ROUTED` へ自律再計画（`ALLOWED_CLOUD_TRANSITIONS` の範囲内） | 同左＋計画承認 |
| 6〜7（CI Job 1a `synth`・Job 1b `attest`・Job 2 `preview`） | PR イベントで自動実行。`preview` 結果（What-If / ChangeSet 差分・コスト差分）を PR コメントへ投稿して停止せず次の作業へ進む | 同左 |
| 8（CI Job 3 `apply`） | **停止**。`<env>-apply` Environment の Required Reviewers 承認を待つ | 停止（同左） |

- **サンドボックス例外（組織ポリシーによる事前認可のみ）**: 使い捨ての `dev` サンドボックスアカウント／サブスクリプションに限り、人間が CODEOWNERS 保護下で事前に宣言した組織ポリシー（対象アカウント／サブスクリプション ID・`environment: "dev"`・使い捨て宣言・有効期限）を CI が SHA-256 検証できた場合に、Job 3 を自動実行してよい。この場合も `has_fresh_preview` と `lock_valid` は省略せず、`has_valid_approval` は検証済み事前認可ポリシーのハッシュで充足し、`cloud-receipt` に記録する。エージェントはこのポリシーを作成・編集できない（Hook ＋ CODEOWNERS）。
- **サンドボックスでも停止するもの**: `preview` に `Delete` / `Replace` を含む変更、サンドボックス外リソースへの参照変更、本番・共有環境（`<env>` ≠ 事前認可済み `dev`）。
- **UNKNOWN の扱い**: `overdrive` でも `UNKNOWN`（exit `3`）からの無断再試行は禁止。`forge cloud observe` で実状態を確定するまで次の判断を行わない（§2.2）。

---

## 2. Fail-Closed クラウドデプロイ状態マシン（再計画復帰対応・デッドロックゼロ）

クラウド操作は外部副作用を伴うため、`forge-core` レジャー（`cloud_units[unit_id]`）配下に独立した明示的状態マシンを保持し、すべての遷移を `validateCloudTransition()` で検証する（不正ジャンプは即 `BLOCKED`；ローカル Lint 失敗等の `FAILED`/`BLOCKED` からは修正後に `ROUTED` へ再計画復帰できる）。

**通常の遷移**

```mermaid
flowchart TD
    INIT --> ROUTED
    ROUTED --> PLANNED
    PLANNED --> LOCAL_VALIDATED
    LOCAL_VALIDATED --> PREPARE_AUTHORIZED
    PREPARE_AUTHORIZED --> PREVIEW_READY
    PREPARE_AUTHORIZED --> NO_CHANGE
    PREVIEW_READY --> APPLY_AUTHORIZED
    PREVIEW_READY --> NO_CHANGE
    APPLY_AUTHORIZED --> EXECUTING
    APPLY_AUTHORIZED --> NO_CHANGE
    EXECUTING --> OBSERVED
    OBSERVED --> VERIFIED
    VERIFIED --> EVIDENCE_COMPLETE
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `INIT` | `ROUTED` | forge cloud plan (owner discovery) |
| `ROUTED` | `PLANNED` | 意図・依存ロック・入力ハッシュ確定 |
| `PLANNED` | `LOCAL_VALIDATED` | synth + lint + OPA/Policy 通過 |
| `LOCAL_VALIDATED` | `PREPARE_AUTHORIZED` | CI OIDC 認証・Attestation検証 |
| `PREPARE_AUTHORIZED` | `PREVIEW_READY` | what-if / create-change-set 完了 |
| `PREPARE_AUTHORIZED` | `NO_CHANGE` | 差分ゼロ |
| `PREVIEW_READY` | `APPLY_AUTHORIZED` | Fresh Preview + Human Approval + Lock Valid |
| `PREVIEW_READY` | `NO_CHANGE` | 差分ゼロ |
| `APPLY_AUTHORIZED` | `EXECUTING` | 同一ChangeSet/Templateで CI Apply 開始 |
| `APPLY_AUTHORIZED` | `NO_CHANGE` | 適用直前差分ゼロ確定 |
| `EXECUTING` | `OBSERVED` | プロバイダ状態取得完了 |
| `OBSERVED` | `VERIFIED` | ヘルスチェック・ドリフト・契約検証通過 |
| `VERIFIED` | `EVIDENCE_COMPLETE` | 署名付き cloud-receipt 確定 |

**BLOCKED**

```mermaid
flowchart LR
    INIT --> BLOCKED
    ROUTED --> BLOCKED
    PLANNED --> BLOCKED
    LOCAL_VALIDATED --> BLOCKED
    PREPARE_AUTHORIZED --> BLOCKED
    PREVIEW_READY --> BLOCKED
    APPLY_AUTHORIZED --> BLOCKED
    EXECUTING --> BLOCKED
    OBSERVED --> BLOCKED
    VERIFIED --> BLOCKED
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `INIT` | `BLOCKED` | 初期前提・混在オーナー違反 |
| `ROUTED` | `BLOCKED` | 混在オーナー・権限不足 |
| `PLANNED` | `BLOCKED` | ポリシー違反 |
| `LOCAL_VALIDATED` | `BLOCKED` | OIDC条件不一致 |
| `PREPARE_AUTHORIZED` | `BLOCKED` | 権限・前提不足 |
| `PREVIEW_READY` | `BLOCKED` | 承認未取得・期限切れ |
| `APPLY_AUTHORIZED` | `BLOCKED` | 3条件再検証失敗 |
| `EXECUTING` | `BLOCKED` | ガード中断 |
| `OBSERVED` | `BLOCKED` | ドリフト・保護違反検出 |
| `VERIFIED` | `BLOCKED` | シークレット検知・証跡排他衝突 |

**FAILED**

```mermaid
flowchart LR
    INIT --> FAILED
    ROUTED --> FAILED
    PLANNED --> FAILED
    LOCAL_VALIDATED --> FAILED
    PREPARE_AUTHORIZED --> FAILED
    PREVIEW_READY --> FAILED
    APPLY_AUTHORIZED --> FAILED
    EXECUTING --> FAILED
    OBSERVED --> FAILED
    VERIFIED --> FAILED
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `INIT` | `FAILED` | 初期化異常 |
| `ROUTED` | `FAILED` | 探索異常 |
| `PLANNED` | `FAILED` | ビルド失敗 |
| `LOCAL_VALIDATED` | `FAILED` | 証跡検証異常 |
| `PREPARE_AUTHORIZED` | `FAILED` | プレビュー失敗 |
| `PREVIEW_READY` | `FAILED` | プレビュー証跡破損 |
| `APPLY_AUTHORIZED` | `FAILED` | 起動失敗 |
| `EXECUTING` | `FAILED` | プロバイダエラー確定 |
| `OBSERVED` | `FAILED` | ポストデプロイ検証失敗 |
| `VERIFIED` | `FAILED` | 証跡書込失敗 |

**UNKNOWN**

```mermaid
flowchart TD
    EXECUTING --> UNKNOWN
    OBSERVED --> UNKNOWN
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `EXECUTING` | `UNKNOWN` | タイムアウト・通信断・結果未確定 |
| `OBSERVED` | `UNKNOWN` | 観測中通信断 |

**再開と再計画**

```mermaid
flowchart TD
    UNKNOWN --> OBSERVED
    UNKNOWN --> BLOCKED
    UNKNOWN --> FAILED
    BLOCKED --> ROUTED
    FAILED --> ROUTED
```

| 遷移元 | 遷移先 | 条件 |
| --- | --- | --- |
| `UNKNOWN` | `OBSERVED` | forge cloud observe で実状態確定 |
| `UNKNOWN` | `BLOCKED` | 手動介入必須 |
| `UNKNOWN` | `FAILED` | 回復不能 |
| `BLOCKED` | `ROUTED` | 前提解消・修正後の再計画 (forge cloud plan) |
| `FAILED` | `ROUTED` | 修正後の再計画 (forge cloud plan) |

### 2.0 明示的遷移表（`ALLOWED_CLOUD_TRANSITIONS` — Mermaid 図と 1:1 完全一致 — `MUST`）

```typescript
export const ALLOWED_CLOUD_TRANSITIONS = {
  INIT: ['ROUTED', 'BLOCKED', 'FAILED'],
  ROUTED: ['PLANNED', 'BLOCKED', 'FAILED'],
  PLANNED: ['LOCAL_VALIDATED', 'BLOCKED', 'FAILED'],
  LOCAL_VALIDATED: ['PREPARE_AUTHORIZED', 'BLOCKED', 'FAILED'],
  PREPARE_AUTHORIZED: ['PREVIEW_READY', 'NO_CHANGE', 'BLOCKED', 'FAILED'],
  PREVIEW_READY: ['APPLY_AUTHORIZED', 'NO_CHANGE', 'BLOCKED', 'FAILED'],
  APPLY_AUTHORIZED: ['EXECUTING', 'NO_CHANGE', 'BLOCKED', 'FAILED'],
  EXECUTING: ['OBSERVED', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  OBSERVED: ['VERIFIED', 'BLOCKED', 'FAILED', 'UNKNOWN'],
  VERIFIED: ['EVIDENCE_COMPLETE', 'BLOCKED', 'FAILED'],
  UNKNOWN: ['OBSERVED', 'BLOCKED', 'FAILED'],
  BLOCKED: ['ROUTED'],
  FAILED: ['ROUTED'],
  EVIDENCE_COMPLETE: [],
  NO_CHANGE: [],
} as const;
```

### 2.1 Apply 保護 3 条件（`APPLY_GUARDED_STATES` — `MUST`）
`APPLY_AUTHORIZED` および `EXECUTING` への遷移は、以下の **3 条件すべてが真** の場合のみ許可される（1 つでも欠ければ `APPLY_GUARD_VIOLATION` で停止）：
1. **`has_fresh_preview`**: 直前の `PREVIEW_READY` が現在の `source_revision` および `input_artifacts` SHA-256 と完全一致し、有効期限内（デフォルト 60 分以内）であること。
2. **`has_valid_approval`**: 該当 `preview_sha256` と `source_revision` に対する **人間承認（GitHub Environment Protection Review）** が検証済みであること（`execution_mode` に関係なく必須。唯一の例外は §1.1 の CODEOWNERS 保護済み事前認可ポリシーで宣言された使い捨て `dev` サンドボックスで、その場合はポリシーハッシュの CI 検証で充足する）。
3. **`lock_valid`**: IaC ツール（`bicep` / `cdk` / `node` / `opa`）および依存パッケージのロックファイルが検証済みインベントリと一致すること。

### 2.1.1 `cloud-receipt` の状態別条件付き必須フィールド（[cloud-receipt.schema.json](../schemas/cloud-receipt.schema.json) と一致 — `MUST`）

| レシートの状態 | 条件付き必須フィールド | 意味 |
|---|---|---|
| `cloud_state: "PREVIEW_READY"` | `preview_sha256` / `preview_expires_at` / `provider_change_ref` / `has_destructive_replace` | Fresh Preview（§2.1 の 1）と破壊的置換判定（§5 の 1）の束縛対象 |
| 適用実行の記録（`receipt_kind: "apply"` で適用を実行した `APPLIED` 段） | `approval_ref` / `applied_at`（＋ preview から引き継ぐ `preview_sha256` / `provider_change_ref`） | 人間承認（§2.1 の 2）と適用時刻の束縛。未承認の適用記録はスキーマ違反 |
| `cloud_state: "BLOCKED"` / `"FAILED"` | `failure_reason`（`minLength: 1`） | 再計画（`BLOCKED` / `FAILED` → `ROUTED`）時の修正根拠 |

- 上記以外の状態（`ROUTED` / `PLANNED` / `LOCAL_VALIDATED` 等）では preview・承認系フィールドを要求しない（計画段階レシートが未発生の値を捏造しないため）。

### 2.2 `UNKNOWN` 状態の安全回復（`MUST`）
- `EXECUTING` または `OBSERVED` 中にタイムアウトや接続断が発生した場合は、`FAILED` と断定せず **`UNKNOWN`（終了コード `3`）** へ遷移し、無断リトライ（`ROUTED` への直接巻き戻し含む）を物理禁止する。
- `forge cloud observe` でプロバイダ API（Azure Deployment Operations / CloudFormation Stack Events）の実状態を取得し、`OBSERVED` へ遷移した後にのみ次の判断を行う。

---

## 3. 共通 `CloudAdapter` インターフェース仕様

初期実装は **Azure（Bicep + AVM）** と **AWS（AWS CDK TypeScript）** の 2 アダプタとし、将来 Terraform 等を無改修で追加できる単一 TypeScript インターフェースを規定する。

```typescript
export interface CloudAdapter {
  readonly provider: 'azure' | 'aws' | string;
  readonly supportedOwners: readonly string[];

  /** ユニット内の IaC オーナー検出・混在衝突チェック（ローカル実行可） */
  discover(intent: CloudIntent, ctx: LocalContext): Promise<DiscoveryResult>;

  /** コンパイル／Synth・構文検証・公式 Linter（ローカル実行可・無権限） */
  validate(intent: CloudIntent, ctx: LocalContext): Promise<DiagnosticResult>;

  /** 共通 OPA/Rego + プロバイダ固有ポリシー + DDD PII/Tenant 整合 + コスト差分 */
  policyCheck(intent: CloudIntent, synthDir: string, domainRef?: DomainGraphRef): Promise<DiagnosticResult>;

  /** CI 専用: クラウド実環境との差分生成（what-if / create-change-set） */
  preview(intent: CloudIntent, ciCtx: CiOidcContext): Promise<PreviewReceipt>;

  /** CI 専用: 3条件ガード通過後の環境適用（同一 ChangeSet ARN / テンプレートハッシュ固定） */
  apply(intent: CloudIntent, preview: PreviewReceipt, approval: ApprovalReceipt, ciCtx: CiOidcContext): Promise<ApplyReceipt>;

  /** CI 専用: デプロイ後・UNKNOWN 時の実状態観測 */
  observe(intent: CloudIntent, ciCtx: CiOidcContext): Promise<ObservationReceipt>;

  /** CI 専用: ポストデプロイ契約・ヘルス・ドリフト検証 */
  verify(intent: CloudIntent, observation: ObservationReceipt, ciCtx: CiOidcContext): Promise<DiagnosticResult>;
}
```

---

## 4. プロバイダ別アダプタ仕様

### 4.1 Azure アダプタ（`provider: "azure"`, `iac_owner: "bicep"`）
- **公式ツールキット連携（任意・なくても以下のゲートはすべて完了する）**:
  - 設計・IaC 生成フェーズで **`microsoft/azure-skills`**（`azure-prepare`, `azure-validate`, `azure-cost`, `azure-quotas`, `azure-compliance`, `azure-kubernetes` 等）と **Azure MCP Server**（`@azure/mcp server start --read-only`、Entra ID `Reader` / `Cost Management Reader`）・**Foundry MCP** を活用し、既存リソース・クォータ・料金・最新 **Azure Verified Modules (AVM)** 仕様を正確にグラウンディングする。
  - ローカルでの `azure-deploy` や PowerShell `New-Az*Deployment` 等の書込操作は、**Entra ID Read-Only RBAC（第 1 防壁）＋ PreToolUse Hook（第 2 防壁）** で物理遮断する。
- **ローカル決定論ゲート（無権限）**:
  1. `bicep build`（テンプレート生成・型検証）
  2. `bicep lint`（公式 Linter ルール）
  3. `PSRule for Azure`（ホストに `pwsh` 7.2+ がある場合は直接実行、Windows PowerShell 5.1 のみの端末では Digest 固定 `--internal` コンテナ経由で実行）
  4. 共通 `OPA/Rego` ポリシー（`domain.yaml` で `PII`/`Secret` があるユニットは Private Endpoint・TLS 1.2+・Public Network Access Disabled・暗号化・Managed Identity 必須）
- **CI OIDC 実行（Privileged Delivery Plane）**:
  - `preview`: `az deployment group|sub|mg what-if --result-format FullResourcePayloads --validation-level ProviderNoRbac`（Azure CLI `>= 2.76.0` 必須 — `--validation-level ProviderNoRbac` は `2.76.0` で導入。`pack-cloud` の Azure 有効時は `forge doctor` が `az --version >= 2.76.0` を検査し未満なら `FAIL`。秘密スクラブ後に PR コメント投稿、ビルド済み JSON テンプレートハッシュを `provider_change_ref` に記録）。`<env>-preview` の **Prepare-Only** ID は `Reader` ＋ `Microsoft.Resources/deployments/whatIf/action` のみを持つカスタムロールとし、`Microsoft.Resources/deployments/write` を付与しない（`ProviderNoRbac` により書込 RBAC 検査を省いた What-If 検証を Prepare-Only 権限で実行できる）。
  - `apply`: 人間承認後に固定バージョンロック済み `az` で、`preview` 署名検証済みと同一ハッシュのビルド済みテンプレートのみを `create` 実行
  - `observe`: デプロイ後や `UNKNOWN` 障害時はデプロイ操作履歴と実稼働状態を観測
- **明示的非対応（初期スコープ外・衝突時は `BLOCKED`）**: `azd` 暗黙デプロイ、混在 Terraform、手動リソースインポート。

### 4.2 AWS アダプタ（`provider: "aws"`, `iac_owner: "cdk"`）
- **公式ツールキット連携（任意・なくても以下のゲートはすべて完了する）**:
  - 設計・IaC 生成フェーズで **`aws/agent-toolkit-for-aws`** のオンデマンドスキル（`aws___retrieve_skill`: `aws-cdk`, `aws-serverless`, `aws-iam`, `amazon-bedrock` 等）と **Managed AWS MCP Server**（`mcp-proxy-for-aws-cli --read-only`）またはローカル OSS Read-Only MCP（`AWS_PROFILE=forge-ro`）を活用し、最新 L2/L3 CDK Construct・VPC/IAM 境界をグラウンディングする。
  - ローカルでの `aws___run_script`・書込 `call_aws`・AWS CLI / AWS Tools for PowerShell 直接プロビジョニングは、**Read-Only IAM（`aws:ViaAWSMCPService` Deny 含む第 1 防壁）＋ PreToolUse Hook（第 2 防壁）** で物理遮断する。
- **ローカル決定論ゲート（無権限・`SAFE_TOOL_ENV_ALLOWLIST` 適用）**:
  1. `cdk synth`（CloudFormation テンプレート生成・TypeScript 型検査）
  2. `cdk-nag`（Synth 時セキュリティ・最小権限検証）
  3. `cfn-lint` + `Checkov` / 共通 `OPA/Rego` ポリシー（`PII`/`Secret` ユニットでは S3 Block Public Access・KMS 暗号化・VPC 内配置・IAM ワイルドカード禁止を強制）
- **CI OIDC 実行（Privileged Delivery Plane — ゼロ TOCTOU）**:
  - `preview`: 署名済み `cdk.out/*.template.json` から `aws cloudformation create-change-set`（適用なし）を実行し、発行された正確な **ChangeSet ARN** を `provider_change_ref` として記録＋差分・コスト差分（Infracost 任意連携）を PR コメント投稿。`<env>-preview` の **Prepare-Only** IAM ロールは `cloudformation:CreateChangeSet` / `DescribeChangeSet` / `DeleteChangeSet` ＋読取 API（`Describe*` / `Get*` / `List*`）のみを許可し、`cloudformation:ExecuteChangeSet` および `CreateStack` / `UpdateStack` / `DeleteStack` 等のスタック変更操作を **明示的 IAM `Deny`** で拒否する。
  - `apply`: 人間承認後、同一 Run・同一 SHA 上で **`aws cloudformation execute-change-set --change-set-name <provider_change_ref>`** を実行する（**別 ChangeSet を再合成・新規作成し得る `cdk deploy` 直打ちを禁止**）
  - `observe`: CloudFormation Stack Events / AWS Read-Only API で実状態を観測
- **明示的非対応（初期スコープ外・衝突時は `BLOCKED`）**: SAM 混在、生 CloudFormation 手書き混在、暗黙の `cdk bootstrap` 実行。

### 4.3 将来拡張（Terraform アダプタ等の追加契約）
- 新規 IaC アダプタを追加する場合、`CloudAdapter` の 7 メソッドすべてを実装し、`discover` で他オーナーとの混在禁止を保証し、同じ Fail-Closed 状態遷移表と CI OIDC ゲートに接続するだけで統合できる。

---

## 5. Day 2+ 稼働中クラウドの変更・Brownfield 保護・定期 Live Drift 監視（`MUST`）

1. **Brownfield 既存リソース保護と破壊的置換（`Replace` / `Delete`）検知**:
   - `preview`（`az deployment what-if` / CloudFormation ChangeSet）の出力に既存本番リソース（特に DB・ストレージ・VNet・KMS 鍵・IAM ロール）の **`Delete` または `Replace`（再作成を伴う更新）** が含まれる場合、自動で **Tier 2＋ゼロダウンタイム移行手順（Blue-Green / Expand-Contract）明示確認** へ昇格し、暗黙適用をブロックする。
2. **定期スケジュール CI による Live Cloud Drift 監視（`forge drift --layer cloud`）**:
   - 再利用可能ワークフローに日次または週次の **OIDC ドリフト検知ジョブ**（`environment: <env>-preview` の Prepare-Only ロールのうち読取 API と What-If / ChangeSet 作成・削除のみを使用し、適用権限なし）を同梱し、手動コンソール操作等で実クラウド環境と IaC（Bicep / CDK）に乖離が生じた場合、自動で `ChangeRequest`（ドリフト精算候補）を起票して通知する。
3. **緊急 Hotfix 時のクラウド適用**:
   - `forge hotfix start <incident-id>` 時も **ローカル端末からの `apply` は絶対に許可しない**。必ず CI OIDC の緊急優先パイプライン（`synth` → `preview` → Incident Commander 承認 → `apply` → `observe`）を経由し、72 時間以内に事後精算（`forge reconcile`）を完了させる。

---

## 6. 再利用可能 CI ワークフロー契約（GitHub Actions OIDC ジョブ分離: 1a / 1b / 2 / 3）

`workflows/forge-cloud-deploy.yml` は [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §1.2 に従い、以下を強制する（`MUST`）：
1. **`synth`（Job 1a）と `attest`（Job 1b）の分離**: 任意 PR コードの実行と署名用 OIDC トークンの発行を同一ジョブに同居させない。

   | ジョブ | 実行内容 | `permissions` | 禁止事項 |
   |---|---|---|---|
   | **Job 1a `synth`**（信頼されない PR コード） | `cdk synth` / `bicep build` を実行し、テンプレート一式と `manifest_sha256`（全テンプレートファイル SHA-256 の正規化マニフェストのハッシュ）を Artifact としてアップロード | `{ contents: read }` のみ | `id-token: write`・`attestations: write`・クラウド資格情報の付与 |
   | **Job 1b `attest`**（信頼済み再利用ワークフローの手順） | Job 1a の Artifact をダウンロードし、`manifest_sha256` を独立に再計算・照合したうえで `actions/attest-build-provenance` で検証済み `manifest_sha256` 対象の Attestation に署名 | `{ contents: read, id-token: write, attestations: write }`＋`environment: <env>-attest`（承認待ちなし） | PR コードのチェックアウト・リポジトリ内スクリプト／`package.json` scripts／ビルドツールの実行（ゼロ PR コード実行） |

   - Job 1b は保護ブランチ上の信頼済み再利用ワークフロー（`job_workflow_ref` 固定）に定義し、Artifact をデータとしてのみ扱う。`manifest_sha256` 不一致時は署名せず失敗する。
   - `include_claim_keys` に `"environment"` を含むため、`environment:` を持たないジョブには GitHub が OIDC トークンを発行しない。よって Job 1b には **`environment: <env>-attest`** を宣言する。
   - **3 GitHub Environment の Deployment branch ポリシー（GitHub Actions 実仕様準拠 — `MUST`）**: Environment の「Deployment branches and tags」は **`GITHUB_REF`** を評価し、`pull_request` では `GITHUB_REF = refs/pull/<PR>/merge`（保護ブランチではない）となるため、PR 上で走る環境に `Protected branches only` を設定すると PR 実行がブロックされる。また **`job_workflow_ref` は OIDC JWT クレームであり Deployment branch ルールではない**。詳細表は [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §1.2。
     1. **`<env>-attest`**（Job 1b。同一リポジトリの `pull_request` と `main` / `release/*` への `push` で実行。fork PR の `pull_request` には GitHub が `id-token` をネイティブに付与しない）: Deployment branches＝**`All branches`**（`refs/pull/<N>/merge` を許可）、Required Reviewers＝**なし**、Wait timer＝**0**（**人間承認待ちゼロ**：`Overdrive Mode` は Job 1b で停止しない）。クラウド IAM 信頼＝**決して信頼しない**（AWS / Azure とも）。
     2. **`<env>-preview`**（Job 2 `preview` を同一リポジトリの `pull_request` で、定期 `drift` を `main` で実行）: Deployment branches＝**`All branches`**（同一リポジトリ PR の `refs/pull/<N>/merge` を許可。fork PR は OIDC トークンなし）、Required Reviewers＝**なし**、Wait timer＝**0**。クラウド IAM 信頼＝**Prepare-Only ロール**（AWS は `CreateChangeSet` 等＋`ExecuteChangeSet` 明示 `Deny`／Azure は `ProviderNoRbac` What-If — §4.1 / §4.2）。
     3. **`<env>-apply`**（Job 3 `apply`。マージ後の `push`／リリースブランチ上の `workflow_dispatch` のみ）: Deployment branches＝**`Protected branches only`（`main`, `release/*`）**、Required Reviewers＝**有効**（不可逆一方通行ドア。組織指定のエフェメラル `dev` サンドボックスを構成した場合のみ例外 — [design/03](../design/03-vendor-cloud-toolkit-and-ui-dashboard-design.md) §1.3）。
   - **`job_workflow_ref` / `--signer-workflow` の強制箇所（`MUST`）**: ① Job 2（`preview`）と Job 3（`apply`）は Job 1b の Sigstore バンドルを **`gh attestation verify <artifact> --repo <org>/<repo> --signer-workflow <org>/forge-harness/.github/workflows/forge-cloud-deploy.yml`** で検証する（Sigstore 証明書内の OIDC `job_workflow_ref` クレームを暗号学的に照合。不一致・未署名なら失敗）。② AWS IAM OIDC Trust Policy は `StringEquals: { "token.actions.githubusercontent.com:job_workflow_ref": "<org>/forge-harness/.github/workflows/forge-cloud-deploy.yml@<pinned-sha>" }`（またはピン留めタグ `@refs/tags/<tag>`／同一リポジトリ定義なら `@refs/heads/main`）で完全一致を強制し、同値を `include_claim_keys` 経由で `sub` にも埋め込んで二重に束縛する。
   - **Azure Federated Credential・AWS IAM OIDC Trust Policy は `environment:<env>-attest` を決して信頼しない**（ワイルドカード包含も禁止）。クラウド IAM が信頼するのは `environment:<env>-preview`（Prepare-Only）と `environment:<env>-apply`（Apply）のみで、`<env>-attest` は `actions/attest-build-provenance` の Sigstore 署名専用である。`forge doctor --cloud` は信頼設定に `-attest` サブジェクトまたはワイルドカードがあれば `FAIL` とする。
   - これにより PR コードが OIDC トークンや Attestation 署名権限に到達する経路を物理的に断つ。
2. **OIDC `sub` 固定認証＆Environment 分離**: GitHub OIDC `include_claim_keys: ["repo", "environment", "job_workflow_ref"]` を強制し、`preview` / `drift` ジョブには承認ゲート無しの `<env>-preview`（**Prepare-Only** ロール：AWS は ChangeSet の作成・参照・削除＋読取 API のみで `ExecuteChangeSet`・スタック変更を明示 `Deny`、Azure は `Reader` ＋ `whatIf/action` のカスタムロールで `deployments/write` なし — §4.1 / §4.2）、`apply` ジョブには Required Reviewers 付きの `<env>-apply` を割り当て、`attest` ジョブには署名専用・承認待ちなしの `<env>-attest`（クラウド IAM の信頼対象外）を割り当て、長期静的シークレットを全面禁止する。
3. **同一 Run・同一 SHA・同一 ChangeSet 実行（TOCTOU 根絶）**: `preview` ジョブが署名済みテンプレートから発行した `provider_change_ref`（ChangeSet ARN / テンプレートハッシュ）のみを `apply` ジョブが実行する。
4. **改ざん不能な証跡保存**: 各段階の `forge-cloud-receipt/v1` をシークレットスキャン後に排他作成（上書き禁止）し、CI Artifact および Attestation として保存する。
5. **`Overdrive Mode` での PR 自動駆動**: `overdrive` モードのエージェントが作成・更新した PR では Job 1a（`synth`）・Job 1b（`attest`）・Job 2（`preview`）が自動起動し、エージェントは `preview` 結果を読んで修正 → 再 push を自律反復できる。Job 3（`apply`）は `<env>-apply` の Required Reviewers により物理的に待機し、エージェント・ワークフロー定義のいずれからも承認を代行・スキップできない（§1.1 のサンドボックス例外を除く）。
6. **ポリシー感度の証明**: 共通 `OPA/Rego`・PSRule・cdk-nag のローカルゲートは、`PII` ユニットで Public Network Access 有効化・暗号化無効化・IAM ワイルドカード付与等の植込み違反フィクスチャを必ず `FAIL` にすることを CI で証明する（[07-verification-and-acceptance.md](./07-verification-and-acceptance.md) の Gate Mutation Catch Rate）。
