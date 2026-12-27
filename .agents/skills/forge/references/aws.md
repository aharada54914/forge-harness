# AWS CDK and CloudFormation

## Detect
Locate cdk.json, context, stack entry and AWS:: resources in templates.

## Static checks
Inspect app code first. Use local cdk synth --no-lookups with cached context and cfn-lint on the template. Review IAM wildcards and removal policies.

## Exercise
Test the synthesized stack with CDK assertions. Only with authority create and inspect an unexecuted change set for the target account and region. Check stack events and endpoint behavior after authorized rollout.

## Failure example
A logical ID rename yields Add and Remove instead of Modify. Flag replacements, conditional replacements and data loss.

## Boundary
Synthesis runs code. Separate PR synthesis, attestation, OIDC preview without ExecuteChangeSet and approved deployment of the same ARN. Check events before retrying unknown outcomes.

[Detailed checks and failure modes](aws-risks.md)
