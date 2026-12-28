# pwsh scripts (read 2026-12-23)

"pwsh" is version 7. "5.1" is Windows powershell 5.1, started with `powershell.exe`. "Measured" means run with pwsh 7.6.2 on
macOS on that date. 5.1 was not run. Its rows come from official documents.

## Tools
| Tool | Version, date | Finds | Misses |
|---|---|---|---|
| pwsh | v7.7.1, 2026-12-08 | | |
| Pester | 6.3.0, 2026-12-05; needs 5.1 or 7.4+ | behaviour you assert | anything not asserted |
| PSScriptAnalyzer | 1.25.0, 2026-03-20 | aliases, unapproved patterns, some incompatible syntax | wrong logic, exit codes |

Windows 10 and Server 2016 or later ship Pester 3.4.0, and `Update-Module` cannot update that copy. Print the version that
runs: `(Get-Module Pester -ListAvailable).Version`. A project's v5 configuration does not work on 3.x or 4.x.

## Syntax check without running the script
Save as a temporary file and call `pwsh -NoProfile -File parse.ps1 path/to/script.ps1` (measured: exit 1 on a missing brace).
```powershell
$tokens = $null; $errors = $null
$path = (Resolve-Path $args[0]).Path
[void][System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
$errors | ForEach-Object { $_.Message }
exit [int]($errors.Count -gt 0)
```
Run it with `powershell.exe` too when 5.1 is a target. `&&`, `||`, `??` and `a ? b : c` parse only in 7.

## Header
```powershell
#requires -Version 7.4
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
```
| Script content (measured on 7.6.2) | Exit code |
|---|---|
| `Get-Item missing` with no header | 0 |
| `Stop` only, `git not-a-command` in the middle | 0, and the script continues |
| failing native command as the last line, with `-File` or `-Command ./x.ps1` | 0 |
| `Stop` and `$PSNativeCommandUseErrorActionPreference`, failing native command | 1, also through `\| Out-Null` |
| syntax error with `-File` | 1 |

- A tool such as `robocopy` uses non-zero codes for success. Turn the preference off in a small script block and check
  `$LASTEXITCODE` by hand.
- In 5.1 the second preference does not exist. After each native command write
  `if ($LASTEXITCODE -ne 0) { throw "git failed: $LASTEXITCODE" }`.
- To keep a tool's own exit code, end with `exit $LASTEXITCODE`. `-Command` turns other codes into 1.
- `try/catch` sees only terminating errors. `-ErrorAction SilentlyContinue` in the diff is a hidden failure until shown otherwise.

## 5.1 and 7 differ
| Topic | 5.1 | 7 |
|---|---|---|
| Script file in UTF-8 without a signature | non-ASCII text is misread | read as UTF-8 |
| `>` and `Out-File` | write UTF-16LE | write UTF-8 without a signature |
| `-Encoding UTF8` | adds a signature | no signature |
| Arguments with embedded quotes to native commands | old rules | changed in 7.3 (`$PSNativeCommandArgumentPassing`) |
| `$IsWindows`, `$IsMacOS`, `$IsLinux` | not defined, so an error under strict mode | defined |

Keep a script for both versions in ASCII, or save it as UTF-8 with a signature when only Windows runs it. A Unix shebang does not
work with a signature. Always pass `-Encoding` when another program reads the file.

On macOS and Linux paths can be case-sensitive, `\` is not a separator, and environment variable names are case-sensitive. Use `Join-Path`.

## Analyzer
```powershell
$found = @(Invoke-ScriptAnalyzer -Path . -Recurse -Severity Error, Warning)
$found | Format-Table -AutoSize
exit [int]($found.Count -gt 0)
```
- Without `-EnableExit` findings exit 0 (measured). With it, the exit code is the number of findings. On macOS and Linux codes wrap
  at 256, so 256 findings exit 0 (`exit 256` measured as 0). The form above avoids both.
- A settings file wins over `-Severity` on the command line. Read it before you trust a clean result.
- `PSUseCompatibleSyntax` checks other versions only when the settings name them in `TargetVersions`.

## Pester 5 and 6
```powershell
$c = New-PesterConfiguration
$c.Run.Path = './tests'
$c.Run.PassThru = $true
$r = Invoke-Pester -Configuration $c
if ($r.TotalCount -eq 0 -or $r.NotRunCount -gt 0 -or $r.Result -ne 'Passed') { exit 1 }
```
- `Run.Exit` and `Run.Throw` are false by default, so a failing suite exits 0 without them or without the check above.
- With a tag filter `NotRunCount` is above 0 by design. Then compare `PassedCount` with the number you expect.
- `SkippedCount` and `InconclusiveCount` are not failures. Print them.
- `FailedContainersCount` above 0 means a file broke before its tests started.
- In v5 an empty `-ForEach` silently drops the test. In v6 it throws. v5 also ignores hidden folders such as `tests/.github`; v6 runs them.
- v6 removed the v4 parameters such as `-Script` and `-EnableExit`.
- Measured on Pester 4.10.1: a failing test exits 0, `-EnableExit` exits 1, and `-EnableExit` on a missing test file exits 0.
- Test exit codes through a new process, not by dot-sourcing: `pwsh -NoProfile -File ./x.ps1; $LASTEXITCODE | Should -Be 1`.
- `Mock git` replaces the command inside the test process only. For a child process put a stub first on `$env:PATH`.

## Sources
- https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_preference_variables
- https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_pwsh
- https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_character_encoding
- https://learn.microsoft.com/powershell/utility-modules/psscriptanalyzer/overview
- https://pester.dev/docs (configuration, result object, v5 to v6 migration)
- Versions: GitHub releases of each project
