<#
.SYNOPSIS
Checks the Windows 11 Intel x64 host, installs locked dependencies and runs Forge's native isolation and Overdrive tests.
#>
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'This check requires Windows 11 on Intel x64.'
}

$os = Get-CimInstance Win32_OperatingSystem
$processors = @(Get-CimInstance Win32_Processor)
$hardware = $processors | Select-Object Manufacturer, Name, Architecture, AddressWidth
$nodeArchitecture = & node.exe -p process.arch
if ($LASTEXITCODE -ne 0) { throw "node.exe -p process.arch failed ($LASTEXITCODE)" }
$nodeVersion = & node.exe --version
if ($LASTEXITCODE -ne 0) { throw "node.exe --version failed ($LASTEXITCODE)" }

[ordered]@{
    os = $os.Caption
    build = "$($os.BuildNumber).$((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').UBR)"
    productType = $os.ProductType
    processors = @($hardware)
    nodeArchitecture = $nodeArchitecture
    nodeVersion = $nodeVersion
} | ConvertTo-Json -Depth 3 | Write-Output

if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 22000 -or $os.Caption -notmatch '\bWindows 11\b') {
    throw 'This check requires a Windows 11 client installation.'
}
if ($processors.Count -eq 0) { throw 'Windows did not report a CPU.' }
foreach ($processor in $processors) {
    # Win32_Processor.Architecture 9 is x64; 12 is ARM64.
    if ($processor.Manufacturer -ne 'GenuineIntel' -or $processor.Architecture -ne 9 -or $processor.AddressWidth -ne 64) {
        throw 'This check requires a GenuineIntel x64 CPU running a 64-bit OS.'
    }
}
if ($nodeArchitecture -ne 'x64') { throw 'Install x64 Node.js to run this check.' }

$priorRequirement = $env:FORGE_TEST_REQUIRE_WINDOWS_SANDBOX
Push-Location (Join-Path $PSScriptRoot '../../..')
try {
    $env:FORGE_TEST_REQUIRE_WINDOWS_SANDBOX = '1'
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed ($LASTEXITCODE)" }
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .github/workflows/scripts/windows-smoke.ps1
    if ($LASTEXITCODE -ne 0) { throw "Plugin installation or hook checks failed ($LASTEXITCODE)" }
    & node.exe .github/workflows/scripts/windows-recovery.mjs
    if ($LASTEXITCODE -ne 0) { throw "Windows recovery tests failed ($LASTEXITCODE)" }
    & node.exe --test tests/unit/windows-sandbox.test.ts .github/workflows/scripts/windows-path.test.mjs .github/workflows/scripts/windows-review-spec.test.mjs
    if ($LASTEXITCODE -ne 0) { throw "Windows isolation tests failed ($LASTEXITCODE)" }
    & node.exe --test '--test-name-pattern=^Overdrive' tests/mutations/contracts.test.ts
    if ($LASTEXITCODE -ne 0) { throw "Overdrive tests failed ($LASTEXITCODE)" }
} finally {
    $env:FORGE_TEST_REQUIRE_WINDOWS_SANDBOX = $priorRequirement
    Pop-Location
}
