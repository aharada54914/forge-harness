---
name: forge-cloud-azure
description: Azure infrastructure via Bicep/AVM with Forge governance — discovery from the bundled reference and official documentation, local forge cloud plan/validate producing schema-valid cloud receipts, OIDC trust-policy linting, and the 4-job CI workflow (synth, attest, preview, apply) where only the protected apply job can change the cloud.
license: Apache-2.0
compatibility: Node.js >= 24.22.3; Azure CLI >= 2.76.0 in CI (what-if --validation-level ProviderNoRbac); bicep CLI for local validate
metadata:
  pack: pack-cloud
  version: 6.0.0
---

# forge-cloud-azure

Find the facts in this order: `references/verification.md`, the official documentation that it links, then
the output of the installed `bicep`. For live state, read the what-if from the preview job.
Vendor plugins and MCP servers are optional. No step needs one, and its answer is a hint, never evidence.
The guard refuses MCP tool names that it does not recognize as read-only. Continue without the tool.
Local deployment commands are always denied.
Open `references/verification.md` before you choose tests for a Bicep change, use a snapshot or judge a what-if result.

## Declare intent
`infra/<provider>/<unit>/cloud-intent.yaml` (or `infra/cloud-intent.yaml`):
```yaml
schema: forge-cloud-intent/v1
provider: azure
unit_id: billing-network-core
environment: staging
iac_owner: bicep
stack_path: infra/azure/billing-network
deployment_scope: resource-group
```

## Local loop (no cloud credentials)
1. `forge cloud plan` — derives `source_revision`, input artifact SHA-256s, dependency lock
   digest and predecessor receipts into a `forge-cloud-receipt/v1` plan receipt.
2. `forge cloud validate` — `bicep build` + lint + policy scan. Missing tools give an honest
   `BLOCKED` receipt with `failure_reason`, never a fake pass.
3. Trust lint: federated credentials must bind exact subjects for `environment:<env>-preview`
   or `environment:<env>-apply`; any wildcard or `<env>-attest` subject fails.
4. `forge cloud plan --write-workflow` generates `.github/workflows/forge-cloud-deploy.yml`.

## CI jobs (generated, do not weaken)
| Job | Environment | Branches | Purpose |
|---|---|---|---|
| 1a `synth` | none | PR | build templates, `contents: read` only |
| 1b `attest` | `<env>-attest` | All branches | sign artifacts, no PR code |
| 2 `preview` | `<env>-preview` | All branches | what-if `--validation-level ProviderNoRbac` |
| 3 `apply` | `<env>-apply` | Protected branches only | same template hash, human reviewers |

## Boundaries
- `<env>-attest` is never trusted by any Azure identity.
- Preview identity: Reader + `Microsoft.Resources/deployments/whatIf/action`, no `deployments/write`.
- Apply is an irreversible boundary: Overdrive stops with `IRREVERSIBLE_BOUNDARY_PAUSE`.
- `UNKNOWN` (exit `3`) after apply: observe the deployment before any retry.

## Exit codes
`0` LOCAL_VALIDATED / PREVIEW_READY · `1` policy or build failure · `2` blocked · `3` unknown.
