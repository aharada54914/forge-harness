# Shell and PowerShell

## Detect
Check shebangs, .sh, .ps1, required shell versions and CI invocation.

## Static checks
Use bash -n or sh -n as appropriate, ShellCheck, PowerShell Parser.ParseFile and PSScriptAnalyzer.

## Exercise
Run Bats or Pester in scratch directories with spaced paths. Inject a failing native command and check both stderr and the caller exit code.

## Failure example
A pipeline masks the first failure or PowerShell ignores $LASTEXITCODE. Verify the outer process fails.

## Boundary
Stub deletion and external operations first. Compare declared shells and versions only.

## Test design
Follow [verification](verification.md) for coverage planning. Inventory scripts and subcommands from `--help` output.
Exercise success and failure paths in a temporary directory with `bash` or `pwsh`.
Property and fuzz checks do not apply.

## Further recipes
- [pwsh](scripts/pwsh.md)
- [shell](scripts/shell.md)
- [workflows](scripts/workflows.md)
