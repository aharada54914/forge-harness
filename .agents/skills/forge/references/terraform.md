# Terraform and OpenTofu

## Detect
Identify .tf, .tofu, required_version, provider lock and module roots. Follow the project choice of terraform or tofu.

## Static checks
Inspect provider and module sources first. Run fmt -check -recursive and validate in a disposable initialized copy. Backend and lockfile flags alone allow registry requests. For authorized offline initialization with modules already present, use `init -backend=false -lockfile=readonly -get=false -plugin-dir=<approved-local-mirror>` with the project CLI in a network-isolated environment. If dependencies are missing, report the gap.

## Exercise
Run terraform test or tofu test with reviewed mock providers and command = plan where supported. Check resource addresses and replacement counts from authorized isolated plans.

## Failure example
Changing a for_each key unexpectedly destroys and recreates a resource. Assert no deletion in the planned actions.

## Boundary
Tests can apply by default. Providers execute code and plans may read remote data or expose state. No live backend, refresh, apply or state edits without authority.
