# Kubernetes and Helm

## Detect
Find Chart.yaml, values, kustomization.yaml, apiVersion and kind.

## Static checks
Use helm lint and helm template with local dependencies. Check rendered resources using kubeconform -strict with local schemas including CRDs. Inspect RBAC and securityContext.

## Exercise
Check Service selectors against pod labels. With permission use kubectl apply --dry-run=server in the intended test namespace. After an authorized disposable rollout check readiness, endpoint routing and denied access.

## Failure example
A mismatched selector passes schema validation but yields zero endpoints. Verify a request reaches the expected pod.

## Boundary
Server dry runs contact admission webhooks. Never use an implicit live context, expose rendered Secrets, install charts or change cluster roles without approval.
