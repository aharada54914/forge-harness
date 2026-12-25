---
name: forge-cloud-aws
description: AWS infrastructure via CDK with Forge governance — discovery from the bundled reference and official documentation, local forge cloud plan/validate producing schema-valid cloud receipts, OIDC trust-policy linting, and the 4-job CI workflow where apply executes the exact previewed ChangeSet (never cdk deploy).
license: Apache-2.0
compatibility: Node.js >= 24.22.3; aws-cdk in the stack for local synth; CloudFormation ChangeSets in CI
metadata:
  pack: pack-cloud
  version: 6.0.0
---

# forge-cloud-aws

Find the facts in this order: `references/verification.md`, the official documentation that it links, then
the output of the project's own `cdk`. For live state, read the change set from the preview job.
Vendor plugins and MCP servers are optional. No step needs one, and its answer is a hint, never evidence.
The guard refuses MCP tool names that it does not recognize as read-only. Continue without the tool.
Script execution tools and any local provisioning are denied.
Open `references/verification.md` before you write or judge CDK assertions, policy checks or a change set.

## Declare intent
`infra/<provider>/<unit>/cloud-intent.yaml` (or `infra/cloud-intent.yaml`):
```yaml
schema: forge-cloud-intent/v1
provider: aws
unit_id: billing-api-service
environment: staging
iac_owner: cdk
stack_path: infra/aws/billing-api
deployment_scope: account-region
region: ap-northeast-1
```

## Local loop (no cloud credentials)
1. `forge cloud plan` — writes a `forge-cloud-receipt/v1` plan receipt with input digests,
   dependency lock digest (package-lock / cdk.json) and predecessor receipts.
2. `forge cloud validate` — `cdk synth` under the safe-env allowlist + policy scan.
   Missing toolchain yields an honest `BLOCKED` receipt, never a fake pass.
3. Trust lint on IAM roles: `token.actions.githubusercontent.com:sub` must be an exact
   `StringEquals` for `environment:<env>-preview` or `environment:<env>-apply`.
   `StringLike`, `*`, or `<env>-attest` subjects fail.
4. Workflow lint: `cdk deploy` anywhere in CI fails; apply must run
   `aws cloudformation execute-change-set --change-set-name <provider_change_ref>`.
5. `forge cloud plan --write-workflow` generates `.github/workflows/forge-cloud-deploy.yml`.

## CI jobs (generated, do not weaken)
| Job | Environment | Branches | Purpose |
|---|---|---|---|
| 1a `synth` | none | PR | `cdk synth`, `contents: read` only |
| 1b `attest` | `<env>-attest` | All branches | attest `cdk.out`, no PR code |
| 2 `preview` | `<env>-preview` | All branches | `create-change-set`, ExecuteChangeSet denied |
| 3 `apply` | `<env>-apply` | Protected branches only | `execute-change-set` of the same ARN |

## Boundaries
- Replace / Delete in a ChangeSet escalates to Tier 2 and blocks implicit apply.
- Apply is an irreversible boundary: Overdrive stops with `IRREVERSIBLE_BOUNDARY_PAUSE`.
- `UNKNOWN` (exit `3`): observe stack events before any retry.

## Exit codes
`0` LOCAL_VALIDATED / PREVIEW_READY · `1` policy or synth failure · `2` blocked · `3` unknown.
