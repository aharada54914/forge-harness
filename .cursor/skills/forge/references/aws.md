# AWS CDK and CloudFormation

## Detect
Locate cdk.json, context, stack entry and AWS:: resources in templates.

## Static checks
For read-only work inspect existing files only. Review IAM wildcards and removal policies. Inspect the app command, context, plugins and bundling before authorized execution.

Use a disposable copy with existing pinned dependencies, no credentials, an isolated home and CDK_HOME, and blocked network access. Set CDK_DISABLE_CLI_TELEMETRY=true. Use the project's installed CLI (for example `./node_modules/.bin/cdk synth --no-lookups --no-notices --no-version-reporting --quiet --output <fresh-temp-dir>`). Use cached context and a local app command. Stop if dependencies are missing or npx would fetch packages. Flags alone cannot isolate app code. Verify that templates exist, then run cfn-lint on each `*.template.json` in the assembly, excluding manifests and asset metadata.

## Exercise
Test the synthesized stack with CDK assertions. Only with authority create and inspect an unexecuted change set for the target account and region. Check stack events and endpoint behavior after authorized rollout.

## Failure example
A logical ID rename yields Add and Remove instead of Modify. Flag replacements, conditional replacements and data loss.

## Boundary
Synthesis runs code. Separate PR synthesis, attestation, OIDC preview without ExecuteChangeSet and approved deployment of the same ARN. Check events before retrying unknown outcomes.

[Detailed checks and failure modes](aws-risks.md)
