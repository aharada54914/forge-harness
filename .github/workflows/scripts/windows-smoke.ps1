$ErrorActionPreference = 'Stop'
function Invoke-Forge {
    $output = & node bin/forge.mjs @args
    if ($LASTEXITCODE -ne 0) { throw "forge $args failed ($LASTEXITCODE): $output" }
    $output
}
$package = Get-Content -Raw package.json | ConvertFrom-Json
$version = Invoke-Forge --version
if ($version -ne $package.version) { throw "Unexpected forge version: $version" }
$check = Invoke-Forge manifest sync --check --json | ConvertFrom-Json
if ($check.ok -ne $true -or $null -eq $check.driftedFiles -or $check.driftedFiles.Count -ne 0) { throw 'Generated files drifted before installation' }
$install = Invoke-Forge manifest sync --json | ConvertFrom-Json
if ($install.ok -ne $true -or $null -eq $install.writtenFiles -or $install.writtenFiles.Count -ne 0) { throw 'Manifest installation rewrote committed files' }
$after = Invoke-Forge manifest sync --check --json | ConvertFrom-Json
if ($after.ok -ne $true -or $null -eq $after.driftedFiles -or $after.driftedFiles.Count -ne 0) { throw 'Generated files drifted' }
$audit = Invoke-Forge check-comments --json | ConvertFrom-Json
if ($null -eq $audit.findings -or $audit.findings.Count -ne 0) { throw 'Static governance findings' }
& node .github/workflows/scripts/windows-hooks.mjs (Get-Process -Id $PID).Path
exit $LASTEXITCODE
