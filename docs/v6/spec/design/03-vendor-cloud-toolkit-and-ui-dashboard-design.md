# 基本設計書 III：Azure Agent ＆ AWS Agent Toolkit 共存・CI OIDC・UI パイプライン・DADS ダッシュボード配信設計 (v6.0)

- **文書ID**: `FORGE-BD-03`
- **対象バージョン**: Forge Harness v6.0（2026年11月一次情報検証済みの AWS 2 モード／Azure 3 重防御・CI OIDC 4 段階ジョブ分離（Job 1a/1b/2/3）・DADS `@digital-go-jp/design-tokens@2.1.0`・W3C CSP を全継承し、`Overdrive Mode` 自走統合と View 6 判断証跡表示を追加）
- **準拠仕様**: [04-pack-cloud.md](../specs/04-pack-cloud.md), [11-ui-design-and-status-dashboard.md](../specs/11-ui-design-and-status-dashboard.md), [cloud-receipt.schema.json](../schemas/cloud-receipt.schema.json), [status-dashboard.schema.json](../schemas/status-dashboard.schema.json), [05-security-and-governance.md](../specs/05-security-and-governance.md)

---

## Part 1: Azure Agent ＆ `aws/agent-toolkit-for-aws` の任意利用＋CI OIDC 基本設計

### 1.1 ベンダー公式 MCP を任意で使う場合の 3 重物理防御

> **前提（`MUST`）**: Forge は公式プラグインと MCP サーバーに依存しない（[specs/04](../specs/04-pack-cloud.md) §1）。本節は利用者が自分の判断で導入した場合だけに適用する。製品名・ツール名・起動フラグは作成時点のもので、導入時に公式文書で確認する。

AWS の公式 MCP には **Managed AWS MCP Server**（AWS ホスト型・FAS 経由）と **ローカル OSS `awslabs/mcp` サーバー群** の 2 形態が存在し、IAM 条件キーと読取専用フラグの挙動が異なるため、両者を厳密に区別して防御する（`MUST`）：

| 防壁層 | Azure (`microsoft/azure-skills` + `@azure/mcp` + `Foundry MCP`) | AWS Mode A: Managed AWS MCP (`aws/agent-toolkit-for-aws` + `mcp-proxy-for-aws`) | AWS Mode B: Local OSS MCP (`awslabs/aws-api-mcp-server` / `cfn-mcp-server`) |
|---|---|---|---|
| **第 1 防壁：クラウド側 IAM / RBAC（最優先・物理強制）** | 専用 Read-Only 主体に **`Reader` + `Cost Management Reader`** のみ付与。Key Vault データプレーン・機密ログは隔離。`AZURE_CONFIG_DIR=~/.forge/azure-ro`＋`AZURE_TOKEN_CREDENTIALS=AzureCliCredential` で本番プロファイルから分離 | AWS Forward Access Sessions (FAS) が付与する **`aws:ViaAWSMCPService: "true"`**（および `aws:CalledViaAWSMCP: "aws-mcp.amazonaws.com"`）で書込操作を明示 `Deny`（開発者に広権限があっても遮断）＋専用 `AWS_PROFILE=forge-ro`（`ReadOnlyAccess`） | **重要：ローカル直接 API 呼出には `aws:CalledViaAWSMCP` が付与されない** ため、専用 Read-Only IAM ロール／プロファイル `AWS_PROFILE=forge-ro`（`ReadOnlyAccess` / `ViewOnlyAccess`＋書込明示 `Deny`）への分離を必須化 |
| **第 2 防壁：MCP 起動フラグ＆ホスト正規化 Hook Allowlist** | `npx -y @azure/mcp@<pinned-version> server start --read-only`（サプライチェーン保護のため版固定推奨）＋**MCP Elicitation 有効維持（`--dangerously-disable-elicitation` 禁止）**。各ホスト ACL アダプタで正規化した Azure MCP 呼出に対し読取操作のみ許可 | `mcp-proxy-for-aws-cli` に **`--read-only`** を指定（`readOnlyHint != true` ツールを除外）。Hook は知識・参照ツール（`aws___retrieve_skill`, `aws___search_documentation`, `aws___read_documentation`, `aws___list_regions`, `aws___get_regional_availability`）のみ許可し、任意 Python 実行 `aws___run_script` および `aws___get_presigned_url` を遮断 | `aws-api-mcp-server` は **`READ_OPERATIONS_ONLY=true`**、`cfn-mcp-server` / `ccapi-mcp-server` は **`--readonly`**＋Codex `enabled_tools` Allowlist。Hook は全 4 ホストの MCP 命名（Claude `mcp__*`, Copilot `<server>-<tool>`, agy `call_mcp_tool`）を正規化し、`call_aws` の Read-Only 動詞（`Describe*`, `List*`, `Get*`, `Head*`, `Check*`, `Validate*`, `Estimate*`, `Explain*`）以外を全拒否 |
| **第 3 防壁：`forge doctor --cloud` 実権限検査** | `az role assignment list --include-inherited --all` および ARM 実効権限（`Microsoft.Authorization/permissions/read`）を走査し、`*/write`・`*` 権限検知時は `BLOCKED` | `sts get-caller-identity` だけで合格にせず、`FORGE_RO_AWS_ROLE_ARN` に対する `iam:SimulatePrincipalPolicy`（書込アクション群および FAS コンテキストが `explicitDeny` / `implicitDeny` であること）を検証。検証不可時は `BLOCKED` | 同左（`AWS_PROFILE=forge-ro` 自体が直接 API 呼出でも書込不能であることを `SimulatePrincipalPolicy` で検証） |

### 1.2 CI OIDC ゼロ TOCTOU 4 段階ジョブ分離アーキテクチャ（`workflows/forge-cloud-deploy.yml`）

Untrusted PR コードを実行する `cdk synth` / `bicep build`（Job 1a）、署名証跡の発行（Job 1b）、OIDC クラウド認証（Job 2 / Job 3）を **物理的に別ジョブへ分離** し、`preview` と `apply` を **同一ワークフロー実行・同一コミット SHA・署名済みアーティファクト（`actions/attest-build-provenance`）** で束縛する。

| ジョブ | 実行コード | `permissions` | 責務 |
|---|---|---|---|
| **Job 1a `synth`** | **非信頼 PR コード**（`cdk synth` / `bicep build`・PSRule / `cdk-nag` / OPA） | `contents: read` のみ（**`id-token: write` なし**・クラウド資格情報なし） | テンプレート生成・静的検査・`cloud-receipt(plan)` をアーティファクトとしてアップロード |
| **Job 1b `attest`** | **信頼済みステップのみ（PR コードの実行ゼロ**：チェックアウトもビルドもせず、Job 1a のアーティファクトをダウンロードしてダイジェスト算出のみ） | `id-token: write`＋`attestations: write`（＋`contents: read`）・**`environment: <env>-attest`**（Deployment branches＝`All branches`・**Required Reviewers／Wait timer なし**・クラウド IAM 信頼対象外 — 下記「3 GitHub Environment」表） | `actions/attest-build-provenance` でアーティファクトに署名証跡を発行（クラウド認証には一切使わない） |
| **Job 2 `preview`** | 信頼済みステップ（証跡検証後のテンプレートのみ使用） | `id-token: write`（`environment: <env>-preview`・**Prepare-Only** ロール） | 署名検証後、ChangeSet 作成 / what-if のみ（適用なし） |
| **Job 3 `apply`** | 信頼済みステップ | `id-token: write`（`environment: <env>-apply`・Required Reviewers） | 3 条件ガード検証後、同一 ChangeSet ARN の実行 / 同一テンプレートハッシュの適用＋observe＋verify |

```mermaid
sequenceDiagram
    participant PR as Pull Request / main Merge
    participant J1a as Job 1a - synth (非信頼PRコード・id-tokenなし)
    participant J1b as Job 1b - attest (信頼済み・PRコード実行ゼロ・id-token+attestations・env attest 承認待ちなし)
    participant J2 as Job 2 - preview (OIDC Prepare-Only・env preview)
    participant Human as GitHub Environment Required Reviewers
    participant J3 as Job 3 - apply and verify (OIDC Apply・env apply)
    participant Cloud as Azure / AWS 実環境

    PR->>J1a: コードチェックアウト + SAFE_TOOL_ENV_ALLOWLIST
    J1a->>J1a: cdk synth / bicep build + PSRule / cdk-nag / OPA + cloud-receipt(plan)
    J1a->>J1b: 未署名アーティファクト (upload-artifact)
    J1b->>J1b: アーティファクトのダイジェスト算出のみ + actions/attest-build-provenance (environment: <env>-attest・Sigstore 署名専用)
    J1b->>J2: 署名付きビルド証跡 引き渡し
    J2->>J2: 証跡署名検証 + OIDC Prepare-Only 認証 (environment: <env>-preview)
    J2->>Cloud: az deployment group what-if --validation-level ProviderNoRbac / aws cloudformation create-change-set (適用なし)
    J2-->>Human: PR/Run Summary (差分・Replace/Delete警告・preview_sha256・ChangeSet ARN)
    Human->>J3: Environment Protection 明示承認 (environment: <env>-apply)
    J3->>J3: 3条件ガード検証 (Fresh Preview + Approval + Lock + Attestation一致)
    J3->>Cloud: 同一 ChangeSet ARN で execute-change-set / 同一テンプレートハッシュで az create
    J3->>Cloud: observe (Deployment Operations / Stack Events) + verify
    J3-->>PR: cloud-receipt(apply/observation) 排他保存
```

#### GitHub OIDC `sub` クレーム固定＆信頼ポリシー設計（`MUST`）
- GitHub OIDC カスタマイズ API で `include_claim_keys: ["repo", "environment", "job_workflow_ref"]` を設定し、他ワークフローからの Role 乗っ取りを物理防止する。
- **重要（`environment` クレーム必須要件）**: `include_claim_keys` に `"environment"` を含めると、`environment:` 未指定ジョブは OIDC トークンを発行できない。そのため、承認ゲート不要な Job 2（`preview`）および定期 `forge drift --layer cloud` ジョブには承認ゲート無しの **Prepare-Only** GitHub Environment **`<env>-preview`** を、本番変更を行う Job 3（`apply`）には Required Reviewers 保護付きの **`<env>-apply`** を明示設定する。Job 1a には `environment:` も `id-token: write` も与えない。Job 1b（`attest`）も OIDC トークンを要求するため `environment:` 必須となるので、**`<env>-attest`** を割り当てる。
- **3 GitHub Environment の Deployment branch ポリシー（GitHub Actions 実仕様準拠 — `MUST`）**: Environment の「Deployment branches and tags」は **`GITHUB_REF`** に対して評価される。`pull_request` イベントの `GITHUB_REF` は `refs/pull/<PR>/merge` であり保護ブランチではないため、PR 上で走る `<env>-attest`・`<env>-preview` に `Protected branches only` を設定すると PR 実行がブロックされる。また **`job_workflow_ref` は OIDC JWT クレームであり、Environment の Deployment branch ルールではない**（強制箇所は次項）。よって 3 環境を次のとおり分離する。

  | GitHub Environment | 使用ジョブ／トリガー | Deployment branches | Required Reviewers | Wait timer | クラウド IAM 信頼 |
  |---|---|---|---|---|---|
  | **`<env>-attest`** | Job 1b `attest`（同一リポジトリの `pull_request`、`main` / `release/*` への `push`）。fork PR の `pull_request` には GitHub が `id-token` をネイティブに付与しない | **`All branches`**（`pull_request` の `refs/pull/<N>/merge` を許可） | **なし** | **0**（`Overdrive Mode` で人間停止ゼロ） | **決して信頼しない**（AWS / Azure とも） |
  | **`<env>-preview`** | Job 2 `preview`（同一リポジトリの `pull_request`）＋ 定期 `drift`（`main`） | **`All branches`**（同一リポジトリ PR の `refs/pull/<N>/merge` を許可。fork PR は OIDC トークンなし） | **なし** | **0** | **Prepare-Only ロール**（AWS `CreateChangeSet` 等＋`ExecuteChangeSet` 明示 `Deny`／Azure `ProviderNoRbac` What-If） |
  | **`<env>-apply`** | Job 3 `apply`（マージ後の `push`／リリースブランチ上の `workflow_dispatch` のみ） | **`Protected branches only`**（`main`, `release/*`） | **有効**（不可逆一方通行ドア。組織指定のエフェメラル `dev` サンドボックスを構成した場合のみ例外 — §1.3） | 任意 | Apply ロール |

- **`job_workflow_ref` / `--signer-workflow` の強制箇所（`MUST`）**: Environment の Deployment branch ルールではなく、次の 2 箇所で暗号学的・IAM 的に強制する。
  1. **Job 2 `preview`・Job 3 `apply` の Attestation 検証**: Job 1b の Sigstore バンドルを `gh attestation verify <artifact> --repo <org>/<repo> --signer-workflow <org>/forge-harness/.github/workflows/forge-cloud-deploy.yml` で検証する。これは Sigstore（Fulcio）証明書に埋め込まれた OIDC `job_workflow_ref` クレーム（署名ワークフロー）を暗号学的に照合するものであり、不一致・未署名なら ChangeSet 作成／適用に進まず失敗する。
  2. **AWS IAM OIDC Trust Policy**: `StringEquals` で `token.actions.githubusercontent.com:job_workflow_ref` を信頼済み再利用ワークフローのピン留め参照（`<org>/forge-harness/.github/workflows/forge-cloud-deploy.yml@<pinned-sha>`、またはピン留めタグ `@refs/tags/<tag>`／同一リポジトリ定義なら `@refs/heads/main`）に完全一致させる（下記 JSON）。同値は `include_claim_keys` により `sub` にも埋め込まれ、`sub` の完全一致でも二重に束縛される。Azure Federated Credential も同じ `job_workflow_ref` を含む完全一致 `subject` で束縛する。
- **`<env>-attest` をクラウドが信頼することの禁止（`MUST`）**: Azure Federated Identity Credential の `subject` と AWS IAM OIDC ロール Trust Policy の `token.actions.githubusercontent.com:sub` は **`environment:<env>-attest` を決して含めない**。クラウド IAM が信頼するのは Prepare-Only 用 **`environment:<env>-preview`** と Apply 用 **`environment:<env>-apply`** の 2 つのみであり、`<env>-attest` の OIDC トークンは GitHub `actions/attest-build-provenance` の Sigstore 署名（Fulcio 証明書発行）専用とする。ワイルドカード（`environment:*`・`StringLike` の `*`）による包含も禁止し、`forge doctor --cloud` が Trust Policy / Federated Credential に `-attest` サブジェクトまたはワイルドカードを検出したら `FAIL` とする。
- **`<env>-preview` は「Read-Only」ではなく「Prepare-Only」ロール（`MUST`）**: ChangeSet 作成や what-if は純粋な読取 API ではないため、権限を次に限定する。
  - **AWS**: `cloudformation:CreateChangeSet` / `DescribeChangeSet` / `DeleteChangeSet`（＋テンプレート検証・参照系）のみ `Allow` し、**`cloudformation:ExecuteChangeSet` と `CreateStack` / `UpdateStack` / `DeleteStack` 等のスタック変更系を明示 `Deny`** する。
  - **Azure**: Azure CLI **`>= 2.76.0`**（`--validation-level ProviderNoRbac` が導入されたバージョン）の `az deployment group what-if --validation-level ProviderNoRbac` を使用し（`pack-cloud` の Azure 有効時は `forge doctor` が `az --version >= 2.76.0` を検査し、未満なら `FAIL`）、`Reader` ＋ `Microsoft.Resources/deployments/whatIf/action` のみを持つカスタムロールを付与する（**`Microsoft.Resources/deployments/write` を含めない**）。
- **AWS IAM Trust Policy 必須条件（Job 3 Apply 用；Job 2 Preview 用は `environment:<env>-preview`）**:
  ```json
  {
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:<org>/<repo>:environment:<env>-apply:job_workflow_ref:<org>/forge-harness/.github/workflows/forge-cloud-deploy.yml@<pinned-sha>",
        "token.actions.githubusercontent.com:job_workflow_ref": "<org>/forge-harness/.github/workflows/forge-cloud-deploy.yml@<pinned-sha>"
      }
    }
  }
  ```
- **Azure Federated Identity Credential**: `forge-preview-prepare`（`environment:<env>-preview`・Prepare-Only）と `forge-apply`（`environment:<env>-apply`）で別々の Managed Identity / App Registration と完全一致 `subject` を分離する。`environment:<env>-attest` を `subject` とする Federated Credential は **作成しない**（AWS も同様に `-attest` を信頼するロールを作成しない）。

### 1.3 `Overdrive Mode` 自走実行との統合（v6.0 — `MUST`）

`execution_mode: "overdrive"` でもクラウド境界の物理構造（§1.1 の 3 重防御・§1.2 の 4 段階ジョブ分離）は一切変えない。自走化するのは **可逆なローカル検証まで** であり、実環境への適用は常に One-Way Door として停止する（境界定義は [05](../specs/05-security-and-governance.md) §5）。

| 段階 | `overdrive`（既定） | `governed` | 物理強制点 |
|---|---|---|---|
| `forge cloud plan` / `validate`（`cdk synth` / `bicep build`・PSRule / `cdk-nag` / OPA・`cloud-receipt(plan)`） | **人間プロンプトなしで自走**。失敗は自己修復ループ、同一 `gate_id` 2 連敗で `PREMISE_ATTACK_REQUIRED` | 同左（実行自体は自動、仕様承認は人間） | `SAFE_TOOL_ENV_ALLOWLIST`＋Read-Only 資格情報のみ（`AWS_PROFILE=forge-ro` / Azure `Reader`） |
| 任意：Read-Only MCP 照合（Managed AWS MCP `--read-only`・OSS `READ_OPERATIONS_ONLY=true`・`@azure/mcp --read-only`） | 自走（Allowlist 内操作のみ） | 同左 | §1.1 第 1〜3 防壁 |
| PR 作成・更新（Job 1a `synth` → Job 1b `attest` → Job 2 `preview` の `<env>-preview` 実行） | 自走（PR 作成・自 PR ブランチ更新は可逆） | 自走 | CI OIDC `<env>-preview`（承認ゲートなし・Prepare-Only：AWS `ExecuteChangeSet` 明示 `Deny`／Azure `deployments/write` なし） |
| Job 3 `apply`（`<env>-apply`、`aws cloudformation execute-change-set` / 同一テンプレートハッシュの `az deployment ... create`） | **`IRREVERSIBLE_BOUNDARY_PAUSE` で停止**。`autonomy_grant.irreversible_boundary: "pause-at-apply"` を記録し、`decisions.tsv` に preview 差分・`preview_sha256`・ChangeSet ARN を追記して人間へ引き渡す | GitHub Environment Required Reviewers 承認 | GitHub Environment `<env>-apply` Required Reviewers＋OIDC `sub` 固定（ローカルからの `cdk deploy` / `az deployment create` は PreToolUse Hook で常時拒否） |
| 事前認可済みサンドボックス `dev` 環境 | プロジェクト設定で明示的に事前認可された `dev` のみ、Job 3 相当の適用を自走可。`Replace` / `Delete` を含む ChangeSet / what-if は `dev` でも停止 | 人間承認 | 環境別 OIDC 信頼ポリシー（`environment:dev-apply`）を別ロールに分離 |

- **`cdk deploy` 再合成禁止は不変**: 自走中も適用経路は §1.2 の「同一 ChangeSet ARN の `execute-change-set`」のみ。エージェントが「待ち時間短縮」を理由に別経路を選ぶことを PreToolUse Hook と OIDC `sub` 固定の両方で物理遮断する。

---

## Part 2: UI 設計パイプライン基本設計

```text
<user-project>/
├── design-system/
│   ├── design-tokens.json             # W3C DTCG 正本（DADS @digital-go-jp/design-tokens@2.1.0 プリセットまたはブランド派生）
│   ├── generated/tokens.css           # design-tokens.json から決定論生成（生カラーLint免除対象・SHA一致検査）
│   ├── design-system.md               # カラー・タイポグラフィ・余白・a11y 規約
│   └── ui-patterns.md                 # フォーム・一覧・モーダル・エラー表示パターン
├── system/specs/{context}/ui-*.md     # Living UI Spec（画面・4状態・キーボード・WCAG 2.2 AA）
├── changes/CHG-NNN/mockups/           # 変更差分 HTML モック（使い捨て）
└── reports/visual-evidence/<change-id>/
```

- **トークン Lint 例外設計**: `design-system/generated/tokens.css` のみ生カラーコード記述を免除し（`design-tokens.json` との SHA 一致を検証）、アプリ側の `.css`/`.tsx`/`.vue`/`.html` では生カラーコードを全面禁止する。
- **Visual Verify Loop（`forge eval --phase visual`）**: 組み込み `VisualProbe` は Web（Playwright / Claude Preview MCP / Antigravity Browser）に統一。対象開発サーバーは `127.0.0.1` バインド＋`SAFE_TOOL_ENV_ALLOWLIST` で起動し、完了・異常時は `killProcessTree(pid)` で孫プロセスまで確実終了する（Windows `taskkill.exe /PID <pid> /T /F`）。WPF 等のデスクトップ UI 検証はプロジェクト宣言の外部検証コマンドへ委譲する。

---

## Part 3: DADS 準拠 Jira 風 7 ビュー進捗ダッシュボード配信＆セキュリティ基本設計

### 3.1 ループバックスーパーバイザ HTTP / IPC / セキュリティ仕様（`dashboard/supervisor.ts`）

| 設計項目 | 必須仕様（`MUST`） |
|---|---|
| **状態ディレクトリ隔離** | `$XDG_STATE_HOME/forge-harness/<sha256(realpath(repoRoot)).slice(0,16)>/`（Win32: `%LOCALAPPDATA%\forge-harness\state\<hash>\`、mode `0700` / ユーザー ACL）。複数リポジトリ同時稼働時の衝突ゼロ。 |
| **バインド＆ポート発見** | `127.0.0.1:0`（エフェメラルポート）のみバインド。`supervisor.json`（mode `0600`）へ `{ pid, port, nonce, token_sha256, started_at }` を原子的書込。起動時は PID＋`GET /api/v1/health` の `nonce` 一致で生存確認し、古い PID ファイルは安全再起動。 |
| **認証・DNS Rebinding・CSRF 防御** | ①全 `/api/v1/*` で `Host === 127.0.0.1:<port>` を厳格検証（DNS Rebinding 遮断）。②`Origin` ヘッダ存在時は同一オリジン以外拒否、`Sec-Fetch-Site: cross-site` 拒否、**CORS ヘッダ非送出（`*` 禁止）**。③`Authorization: Bearer <32-byte-random>` または初回 `POST /auth`（URL フラグメント経由交換、クエリ文字列禁止）発行の `HttpOnly; SameSite=Strict` Cookie 必須。 |
| **提供エンドポイント（5 件の固定 Allowlist）** | ① **`POST /auth`**（セッションブートストラップ専用：URL フラグメント由来の 1 回限りトークンを `HttpOnly; SameSite=Strict` Cookie へ交換。`Origin` 同一オリジン＋`Host === 127.0.0.1:<port>` を検証し、**レジャー・プロジェクトへの変更はゼロ**）, ② `GET /`（DADS 7 ビュー HTML）, ③ `GET /api/v1/snapshot`（`forge-dashboard/v1`）, ④ `GET /api/v1/observations`（最大 200 件・30 日）, ⑤ `GET /api/v1/health`（コレクタ鮮度・`nonce`・`stale` 状態）。この 5 件以外のメソッド・パスは `404`／`405`。書込・承認エンドポイントは一切持たない。 |
| **XSS ＆ W3C CSP 物理防御（配信面別 3 種）** | ①**ループバック配信（HTTP レスポンスヘッダ）**: **`default-src 'none'; connect-src 'self'; script-src 'nonce-<rand>'; style-src 'nonce-<rand>'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`**。②**静的 HTML（オフライン出力・Claude Artifacts・ChatGPT Sites 用の `<meta http-equiv="Content-Security-Policy">`）**: `default-src 'none'; connect-src 'none'; script-src 'nonce-<rand>'; style-src 'nonce-<rand>'; img-src data:; base-uri 'none'; form-action 'none';`（`<meta>` 配信では `frame-ancestors` が無視されるため記載しない）。③**MCP Apps `ui://` iframe**: 埋め込み元ホストのオリジンのみを許す `frame-ancestors <host-origin>`＋`connect-src 'none'`（データはホスト経由の `postMessage` のみ受領）。3 種とも外部ホスト化を招く不正な `font-src local` 指定や外部フォント CDN 読込を禁止し、CSS `src: local('Noto Sans JP')`＋システムフォントフォールバックを使用する。埋め込み JSON（`<script type="application/json">`）は `JSON.stringify` 後に `<`→`\u003c`, `>`→`\u003e`, `&`→`\u0026`, U+2028→`\u2028`, U+2029→`\u2029` へ置換必須。クライアント JS での `innerHTML` 使用を AST Lint で禁止（`textContent`＋DOM API のみ）。 |

### 3.2 デジタル庁公式 DADS トークン（`@digital-go-jp/design-tokens@2.1.0` 完全準拠 — `dashboard/dads-renderer.ts`）

Atlassian / Jira 固有パレットの混入を排し、デジタル庁公式 `@digital-go-jp/design-tokens@2.1.0` および公式 HTML コンポーネント CSS（`button.css`, `link.css`, `notification-banner.css`）の正確なトークン値を使用する（`MUST`）：

```css
:root {
  --dads-font-sans: 'Noto Sans JP', -apple-system, BlinkMacSystemFont, sans-serif;
  --dads-font-mono: 'Noto Sans Mono', ui-monospace, SFMono-Regular, monospace;
  --dads-key-blue: #0017c1;          /* --color-key-900 / blue-900（主要ボタン・情報帯；blue-800 #0031d8 補助） */
  --dads-link-blue: #00118f;         /* --color-primitive-blue-1000（リンク標準色） */
  --dads-ink-primary: #333333;       /* --color-neutral-solid-gray-800（見出し強調は solid-gray-900 #1a1a1a） */
  --dads-ink-muted: #666666;         /* --color-neutral-solid-gray-600（WCAG AA >= 4.5:1 確保） */
  --dads-surface-bg: #f2f2f2;        /* --color-neutral-solid-gray-50（ページ背景） */
  --dads-surface-card: #ffffff;      /* --color-neutral-white（カード背景） */
  --dads-border: #767676;            /* --color-neutral-solid-gray-536（非テキストコントラスト >= 3:1） */
  --dads-error: #ec0000;             /* --color-semantic-error-1 / red-800（UNKNOWN / FAILED / BLOCKED ピン留め警告の枠線・アイコン専用。#fdeeee 上の本文色には使わない） */
  --dads-error-bg: #fdeeee;          /* --color-primitive-red-50（ピン留めアラート帯背景。本文は --dads-ink-primary #333333 = 11.22:1） */
  --dads-warn-bg: #fbf5e0;           /* --color-primitive-yellow-50（Stale / 警告背景） */
  --dads-warn-border: #927200;       /* --color-semantic-warning-yellow-2 / yellow-900（Stale 左帯） */
  --dads-success: #197a4b;           /* --color-semantic-success-2 / green-800（コントラスト >= 4.5:1） */
  --dads-focus-ring: #000000;        /* --color-neutral-black（フォーカス外枠 4px） */
  --dads-focus-glow: #ffd43d;        /* --color-primitive-yellow-300（DADS 標準黄色ハイライト 2px） */
}
button, [role="tab"], input, select { min-height: 44px; }
:focus-visible { outline: 4px solid var(--dads-focus-ring); outline-offset: 2px; box-shadow: 0 0 0 2px var(--dads-focus-glow); }
```

### 3.3 親ホスト別配信＆認証シーケンス詳細

1. **OpenAI Codex / ChatGPT 親（ChatGPT Sites）**:
   - `forge dashboard build-site` はユーザーリポジトリを一切汚さず、**隔離ステージング領域（`$XDG_STATE_HOME/forge-harness/<repo-hash>/site-worker/`）** に自己完結 Worker と `.openai/hosting.json`（`r2: "BUCKET"`, `d1: null`）を生成する（初回 Site 作成・デプロイはスタンドアロン CLI 管理画面が存在しないため、必ず **ChatGPT Desktop App または Web の親セッション** が実行する）。
   - `forge dashboard publish --url <https-origin>` は allowlist 済み HTTPS Sites オリジンのみ許可（リダイレクト無効・SSRF 遮断）。プライベート Site の Sign-In ゲートを通過する **`OAI-Sites-Authorization: Bearer <siwc_bypass_bearer_token>`**（`serviceToken`）と Worker 側認証用の **`Authorization: Bearer <FORGE_PUBLISHER_TOKEN>`**（`publisherToken`）は **stdin JSON → Unix ドメインソケット（`0600`）／Win32 ユーザー ACL Named Pipe** 経由でスーパーバイザのプロセスメモリ内のみへ渡す。認証拒否時は終了コード `78` (`CONFIG_AUTH_ERROR`) で即時停止し、パブリック公開へフォールバックしない。
2. **Claude 親（Claude Artifacts / MCP Apps）**:
   - `forge dashboard html --parent claude` で DADS 7 ビュー自己完結 HTML（CSP・JSON エスケープ済み、`<= 16 MiB`）を生成し、親のネイティブ `Artifact` ツールで単一プライベート Artifact として公開（URL 再利用；または MCP 標準拡張 **MCP Apps `ui://`** サンドボックス iframe として提供）。
   - ライブ更新は **MCP `2026-07-28`（Stateless HTTP + Multi Round-Trip Requests）または `2025-11-25`（Streamable HTTP + OAuth 2.1 PKCE + RFC 8707 + `readOnlyHint: true`）** 準拠の実リモート Read-Only コネクタ接続時のみ有効化する（ローカル `.mcp.json` stdio サーバーは公開 Web Artifact から呼出不可）。リモートコネクタ不在時は正直に `connection_state: "disconnected"`（静的スナップショット表示）とし、ローカルパスや Bearer 秘密の埋め込みを禁止する。
3. **Antigravity (`agy` CLI / 2.0 App) 親**:
   - **Antigravity App (`2.0`)**: 認証付きループバックスーパーバイザ＋Side Panel (`aux_pane`) / MCP Apps (`ui://`) / Native Artifacts へスナップショット更新。
   - **`agy` CLI**: Side Panel / Generative UI は App 専用のため、認証付きループバック URL＋Native Artifacts / Markdown 要約を使用する。
4. **GitHub Copilot / Actions 親**:
   - ローカル時は認証付きループバック、CI / PR 時は `forge status --format summary >> $GITHUB_STEP_SUMMARY`（**1 ステップ上限 `1 MiB` 未満の GFM Markdown** を厳守）。
   - **Private GitHub Pages 出力ガード（`MUST`）**: プライベートアクセス制限付き GitHub Pages は **GitHub Enterprise Cloud (GHEC) 専用** であり、非 GHEC プランのプライベートリポジトリで Pages を有効化するとインターネット全体へパブリック公開される。そのため、`forge` は GHEC Private Pages 設定が API で検証できた場合のみ静的 HTML 出力を許可し、未確認時はパブリック露出を防ぐため Pages デプロイを拒否する。

### 3.4 View 6「Observations & Decision Trail」— `decisions.tsv` ＆異系統 `trail_audit` 表示（v6.0 — `MUST`）

無人の `Overdrive Mode` 実行（夜間 `--loop` 等）の翌朝確認を 1 画面で完結させるため、既存 View 6（観測履歴＆滞在時間）に判断証跡パネルを追加する。ビュー数は 7 のまま増やさない。

- **データ源（Read-Only）**: `changes/CHG-NNN/decisions.tsv`（列 `ts`, `run_id`, `phase`, `decision`, `why`, `evidence`, `result`）と、[status-dashboard.schema.json](../schemas/status-dashboard.schema.json) の `items[].execution_mode`（`"overdrive" | "governed"`）・`items[].autonomy_grant_active`（`boolean`）・`items[].trail_audit_status`（任意、`"VERIFIED" | "DEGRADED_SINGLE_VENDOR" | "UNAUDITED" | "GAP_DETECTED"`）・`items[].run_id`（`string | null`、`overdrive` item では非 `null` 必須）・`data.trail_audit`（`{ reviewed_by_model, verified_rows, attention_flags[], audit_status, audited_run_ids[], decisions_tsv_sha256, transcript_sha256, audited_at }`：`audit_status` は同 4 値、`decisions_tsv_sha256` / `transcript_sha256` は 64 桁 16 進、`audited_at` は `date-time`）。`trail_audit` は `audited_run_ids[]` と 2 つの SHA-256 で監査対象の実行・`decisions.tsv`・トランスクリプトに束縛され、表示時に現在の `decisions.tsv` の SHA-256 と一致しなければ `GAP_DETECTED` として扱う。スーパーバイザは §3.1 の既存エンドポイント（`GET /api/v1/snapshot`）経由でのみ供給し、新規の書込・承認エンドポイントは追加しない。
- **現在の `run_id` 照合（`MUST`）**: 各 workflow item はコレクタが当該 `changes/CHG-NNN/state.json.run_id`（現在アクティブな実行）を `items[].run_id` へそのまま投影し（`execution_mode: "overdrive"` の item ではスキーマ上 `run_id` 必須・非 `null`）、View 6 は **`data.trail_audit.audited_run_ids.includes(item.run_id)`** でのみ監査済みと判定する（`CHG-NNN` 一致では判定しない）。同一 `CHG-NNN` が再実行されて `run_id` が変わると、`item.run_id` は旧 `audited_run_ids[]` に含まれなくなるため **直ちに `UNAUDITED`（「監査未実施」）表示へ戻り**、再監査で新 `run_id` が `audited_run_ids[]` に入るまで解除しない。
- **描画規約**:
  - TSV セルは数式中和用の先頭 `'` を表示時に除去せず、`textContent` で生文字列として描画する（`innerHTML` 禁止の AST Lint は不変）。埋め込み JSON のエスケープ（`<`→`\u003c`, `>`→`\u003e`, `&`→`\u0026`, U+2028→`\u2028`, U+2029→`\u2029`）と §3.1 の配信面別 3 種 CSP（ループバック `connect-src 'self'`／静的 HTML・MCP Apps `connect-src 'none'`）も不変。
  - `attention_flags[]` が 1 件以上ある `run_id`、および `audit_status` / `trail_audit_status` が `GAP_DETECTED` / `DEGRADED_SINGLE_VENDOR` の実行は、`UNKNOWN` / `FAILED` / `BLOCKED` と同じピン留めアラート帯で最上部に表示する。アラート帯は **本文テキスト `--dads-ink-primary` `#333333`（`#fdeeee` 背景に対しコントラスト比 `11.22:1`、WCAG 2.2 AA 合格）＋`--dads-error-bg` `#fdeeee` 背景＋`--dads-error` `#ec0000` の左枠線・アイコン（非テキスト要素、ステータス語はアイコン横のテキストでも併記）** で描画し、`#ec0000` を `#fdeeee` 上の本文テキスト色に使ってはならない（AA 未達）。`trail_audit` 未実行（`UNAUDITED`）の `overdrive` 実行は `--dads-warn-border` `#927200` 左帯＋`--dads-warn-bg` `#fbf5e0` 背景で「監査未実施」と表示し、`verified_rows: 0` を「問題なし」と誤表示しない（`N/A` 表記）。
  - `reviewed_by_model` は監査モデル名を表示し、実装者と同系統（`SAME_FAMILY_AUDIT`）の場合は警告表示する。`execution_mode` は各カードに `overdrive` / `governed` バッジ（`--dads-key-blue` `#0017c1` 枠・文字は `--dads-ink-primary` `#333333`）で表示する。
  - 行数は既存 Observations と同一上限（最大 200 件・30 日）に揃え、それ以上は `forge trail-audit` の Markdown 要約へ誘導する。
- **親ホスト別**: Claude Artifacts / ChatGPT Sites / Antigravity Side Panel・Artifacts / `$GITHUB_STEP_SUMMARY`（`< 1 MiB` GFM）のいずれも同じ `forge-dashboard/v1` スナップショットから描画し、`decisions.tsv` の生ファイルや絶対パスを外部公開面に埋め込まない（`evidence` 列はリポジトリ相対パスのみ）。
