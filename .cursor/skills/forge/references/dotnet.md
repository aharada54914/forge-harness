# C# and .NET

## Detect
Find .sln, .csproj, global.json and TargetFrameworks.

## Static checks
Run dotnet build --no-restore for each target and inspect analyzer diagnostics.

## Exercise
Use dotnet test --no-build with TRX output per framework. Exercise serialization and cancellation through the public API.

## Failure example
A missing adapter discovers no tests. Inspect executed counts and assert cancellation prevents a write.

## Boundary
MSBuild targets can execute scripts. Avoid restore against private feeds without approval.

## Test design
Follow [verification](verification.md) for coverage planning. Inventory ASP.NET endpoints and CLI commands as the denominator.
Smoke each endpoint with `WebApplicationFactory` and each CLI command on success and failure.
Run `FsCheck` only when it is already installed; otherwise report the gap. Never install it.
