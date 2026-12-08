$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$state = Join-Path $env:ProgramData 'ForgeWindowsCI'
$sha = 'unknown'
$taskName = 'ForgeWindowsCIVerify'
$serial = [IO.Ports.SerialPort]::new('COM1', 115200, [IO.Ports.Parity]::None, 8, [IO.Ports.StopBits]::One)
$serial.NewLine = "`r`n"
$serial.WriteTimeout = 10000

function Write-Serial([string]$Message) {
    $serial.WriteLine(($Message -replace '[\x00-\x1F\x7F-\xFF]', ' '))
    $serial.BaseStream.Flush()
}

function Wait-ForCommand($Process, [string]$Activity) {
    while (-not $Process.WaitForExit(60000)) {
        Write-Serial "FORGE guest: $Activity in progress"
    }
    $Process.WaitForExit()
    $Process.Refresh()
    return $Process.ExitCode
}

$serial.Open()
try {
    Write-Serial 'FORGE guest: Windows first logon'
    if ($PSScriptRoot -ne $state) {
        New-Item -ItemType Directory -Path $state -Force | Out-Null
        foreach ($file in @('firstboot.ps1', 'guest.ps1', 'repo.txt', 'sha.txt')) {
            Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $state $file) -Force
        }
    }
    $sha = (Get-Content -LiteralPath (Join-Path $state 'sha.txt') -Raw).Trim()
    if ($sha -cnotmatch '^[a-f0-9]{40}$') { $sha = 'invalid'; throw 'Invalid Git commit SHA' }
    $repo = (Get-Content -LiteralPath (Join-Path $state 'repo.txt') -Raw).Trim()
    if ($repo -notmatch '^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$') { throw 'Invalid public GitHub repository name' }

    $psExe = Join-Path $PSHOME 'powershell.exe'
    $version = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    Write-Serial "FORGE guest: Windows build $($version.CurrentBuildNumber).$($version.UBR)"
    $expectedBuild = '__FORGE_WINDOWS_BUILD__'
    if ($version.CurrentBuildNumber -ne $expectedBuild) { throw "Expected Windows build $expectedBuild" }
    if ([int]$version.UBR -lt 9550) {
        $attempt = Join-Path $state 'kb5124010-installed'
        if (Test-Path -LiteralPath $attempt) { throw "Windows still below $expectedBuild.9550 after installing KB5124010 and rebooting" }
        $url = 'https://catalog.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/518df5fb-59fb-43d7-a44f-990e150b948a/public/windows11.0-kb5124010-x64_95a6272121df38221bfafc90b50baa8ec3e5294e.msu'
        $digest = '2bb0e126ccede1fb770be74b2d8783ac2f941b4efc7a388fa4a21f7ef699426a'
        $msu = Join-Path $state 'windows11-kb5124010.msu'
        Write-Serial 'FORGE guest: downloading Windows update KB5124010'
        $download = Start-Process curl.exe -ArgumentList @('--fail', '--location', '--silent', '--show-error', '--retry', '4', '--retry-all-errors', '--output', "`"$msu`"", $url) -PassThru -NoNewWindow
        $code = Wait-ForCommand $download 'downloading KB5124010'
        if ($code -ne 0) { throw "KB5124010 download failed ($code)" }
        Write-Serial 'FORGE guest: checking KB5124010 SHA256'
        if ((Get-FileHash -LiteralPath $msu -Algorithm SHA256).Hash -ne $digest) { throw 'KB5124010 SHA256 mismatch' }
        $install = Start-Process dism.exe -ArgumentList @('/Online', '/Add-Package', "/PackagePath:`"$msu`"", '/Quiet', '/NoRestart') -PassThru -NoNewWindow
        $code = Wait-ForCommand $install 'installing KB5124010'
        if ($code -notin @(0, 3010)) {
            Get-Content "$env:SystemRoot\Logs\DISM\dism.log" -Tail 30 -ErrorAction SilentlyContinue | ForEach-Object { Write-Serial "FORGE dism: $_" }
            throw "KB5124010 installation failed ($code)"
        }
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
        $action = New-ScheduledTaskAction -Execute $psExe -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$state\firstboot.ps1`""
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null
        New-Item -ItemType File -Path $attempt | Out-Null
        Remove-Item -LiteralPath $msu
        Write-Serial 'FORGE guest: rebooting to apply KB5124010'
        Restart-Computer -Force
        return
    }

    $stdout = Join-Path $state 'test-output.txt'
    $stderr = Join-Path $state 'test-errors.txt'
    Write-Serial "FORGE guest: testing $repo at $sha"
    $test = Start-Process $psExe -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$state\guest.ps1`"", '-Repository', $repo, '-Sha', $sha) -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $code = Wait-ForCommand $test 'running Intel verification'
    foreach ($log in @($stdout, $stderr)) {
        Get-Content -LiteralPath $log -Tail 120 | ForEach-Object { Write-Serial "FORGE test: $_" }
    }
    if ($code -ne 0) { throw "Intel verification failed ($code)" }
    Write-Serial "FORGE_WINDOWS_11_INTEL_PASS $sha"
} catch {
    Write-Serial "FORGE guest: $($_.Exception.Message) at line $($_.InvocationInfo.ScriptLineNumber)"
    Write-Serial "FORGE_WINDOWS_11_INTEL_FAIL $sha"
    throw
} finally {
    $serial.Close()
}

# Reached only after the checked test process exited successfully and COM1 flushed.
Stop-Computer -Force
