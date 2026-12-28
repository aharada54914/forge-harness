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
