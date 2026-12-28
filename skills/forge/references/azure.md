# Azure Bicep and ARM

## Detect
Find .bicep, .bicepparam, ARM deploymentTemplate schema, AVM versions and targetScope.

## Static checks
For authorized builds with local modules use `bicep build --no-restore --stdout main.bicep` in a disposable copy to avoid overwriting main.json. Inspect emitted ARM resource types, scopes, secure parameters and public networking. For read-only work inspect existing files only.

## Exercise
With explicit read and what-if authority use az deployment group what-if at the approved scope. Compare create, delete and modify against the built template. After separately authorized deployment verify provisioning state and service response.

## Failure example
A changed resource name creates a second endpoint. Check identities and treat unresolved what-if expressions as unknown.

## Boundary
Keep PR build separate from attestation, OIDC preview and protected deployment. Bind the reviewed template digest and parameters. Never deploy during preview or retry an uncertain deployment before checking status.

[Detailed checks and failure modes](azure-risks.md)
