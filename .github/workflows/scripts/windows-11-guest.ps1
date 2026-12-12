[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$')]
    [string]$Repository,

    [Parameter(Mandatory)]
    [ValidatePattern('^[0-9a-fA-F]{40}$')]
    [string]$Sha,

    [switch]$FullSuite
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$version = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$os = Get-CimInstance Win32_OperatingSystem
$revision = "$($os.BuildNumber).$($version.UBR)"
if ($os.ProductType -ne 1 -or $os.Caption -notmatch '\bWindows 11\b' -or
    $version.DisplayVersion -ne '26H2' -or $os.BuildNumber -ne '26300' -or [int]$version.UBR -lt 9550) {
    throw "Expected Windows 11 26H2 build 26300.9550 or later in the same release, got $($os.Caption) $($version.DisplayVersion) $revision"
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Install-VerifiedArchive([string]$Url, [string]$ExpectedHash, [string]$Destination) {
    $zip = "$Destination.zip"
    & curl.exe --fail --silent --show-error --location --retry 3 --output $zip $Url
    if ($LASTEXITCODE) { throw "Download failed for $Url" }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $ExpectedHash) {
        throw "SHA256 mismatch for $Url"
    }
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $Destination)
    Remove-Item -LiteralPath $zip
}

$work = Join-Path $env:TEMP ('forge-ci-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $git = Join-Path $work 'git'
    $node = Join-Path $work 'node'
    Install-VerifiedArchive 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip' 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28' $git
    Install-VerifiedArchive 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip' 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f' $node

    $gitBin = Join-Path $git 'cmd'
    $nodeBin = Join-Path $node 'node-v24.22.3-win-x64'
    $env:PATH = "$nodeBin;$gitBin;$env:PATH"
    $env:GIT_TERMINAL_PROMPT = '0'
    $env:GIT_CONFIG_COUNT = '1'
    $env:GIT_CONFIG_KEY_0 = 'core.autocrlf'
    $env:GIT_CONFIG_VALUE_0 = 'false'

    $checkout = Join-Path $work 'src'
    & git.exe init --quiet $checkout
    if ($LASTEXITCODE -ne 0) { throw "git init failed ($LASTEXITCODE)" }
    & git.exe -C $checkout fetch --quiet --no-tags --depth=1 "https://github.com/$Repository.git" $Sha
    if ($LASTEXITCODE -ne 0) { throw "git fetch failed ($LASTEXITCODE)" }
    & git.exe -C $checkout checkout --quiet --detach FETCH_HEAD
    if ($LASTEXITCODE -ne 0) { throw "git checkout failed ($LASTEXITCODE)" }
    $head = & git.exe -C $checkout rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $head -ne $Sha) { throw "Expected commit $Sha, got $head" }

    & (Join-Path $checkout '.github/workflows/scripts/windows-11-intel.ps1')
    if ($LASTEXITCODE -ne 0) { throw "Intel verification failed ($LASTEXITCODE)" }
    if ($FullSuite) {
        Push-Location $checkout
        try {
            $env:FORGE_TEST_REQUIRE_WINDOWS_SANDBOX = '1'
            & npm.cmd test
            if ($LASTEXITCODE -ne 0) { throw "Windows test suite failed ($LASTEXITCODE)" }
            $proof = Get-Content -LiteralPath '.forge/evidence/gate-calibration.json' -Raw | ConvertFrom-Json
            if ($proof.platform -ne 'win32' -or $proof.arch -ne 'x64' -or $proof.status -ne 'PASS' -or
                $proof.killed -lt 16 -or $proof.killed -ne $proof.total_valid_mutants) {
                throw 'Windows mutation calibration failed.'
            }
            Write-Output "npm test passed, $($proof.killed)/$($proof.total_valid_mutants) valid mutants killed"
        } finally {
            Pop-Location
        }
    }
} finally {
    Remove-Item -LiteralPath $work -Force -Recurse -ErrorAction SilentlyContinue
}

$cpu = @(Get-CimInstance Win32_Processor)[0]
Write-Output "$($os.Caption), 26H2 build $revision, $($cpu.Manufacturer) $($cpu.Name), $($cpu.AddressWidth)-bit"
Write-Output "FORGE_WINDOWS_11_INTEL_PASS $head"
