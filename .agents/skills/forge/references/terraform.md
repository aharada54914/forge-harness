# Terraform and OpenTofu

## Detect
Identify .tf, .tofu, required_version, provider lock and module roots. Follow the project choice of terraform or tofu.

## Static checks
Run fmt -check -recursive and validate in a disposable initialized copy. For approved cached dependencies use init -backend=false -lockfile=readonly. Inspect provider sources first.

## Exercise
Run terraform test or tofu test with reviewed mock providers and command = plan where supported. Check resource addresses and replacement counts from authorized isolated plans.

## Failure example
Changing a for_each key unexpectedly destroys and recreates a resource. Assert no deletion in the planned actions.

## Boundary
Tests can apply by default. Providers execute code and plans may read remote data or expose state. No live backend, refresh, apply or state edits without authority.
