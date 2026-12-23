# Azure Run Command runs in session 0. Launch only the test in the signed-in
# standard user's desktop so MXC can initialize its private UI resources.
$ErrorActionPreference = 'Stop'
$sha = '__FORGE_SHA__'
$repo = '__FORGE_REPO__'
$tag = '__FORGE_RUN__'
if ($sha -cnotmatch '^[0-9a-f]{40}$' -or $tag -cnotmatch '^[0-9a-f]{24}$' -or
    $repo -notmatch '^[a-z0-9-]+/[a-z0-9_.-]+$') { throw 'Invalid verification parameters.' }
$login = (Get-CimInstance Win32_ComputerSystem).UserName
if (!$login) {
    $rdp = @(quser.exe | Select-String '^\s*>?(.+?)\s+rdp-tcp#\d+\s+(\d+)\s+Active\s')
    if ($LASTEXITCODE -eq 0 -and $rdp.Count -eq 1) {
        $name = $rdp[0].Matches[0].Groups[1].Value
        $session = $rdp[0].Matches[0].Groups[2].Value
        $owners = @(Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe' AND SessionId = $session" |
            ForEach-Object {
                $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwner
                if ($owner.ReturnValue -ne 0) { throw 'Cannot identify the desktop user.' }
                "$($owner.Domain)\$($owner.User)"
            } | Sort-Object -Unique)
        if ($owners.Count -eq 1 -and $owners[0] -eq "$env:COMPUTERNAME\$name") { $login = $owners[0] }
    }
}
if (!$login -or $login.Split('\')[0] -ne $env:COMPUTERNAME) { throw 'Sign in a local test user on this VM.' }
$user = Get-LocalUser -Name $login.Split('\')[1]
if ($user.SID -in (Get-LocalGroupMember -SID 'S-1-5-32-544').SID) { throw 'A standard user is required.' }
$task = "ForgeIntel-$tag"
$dir = Join-Path $env:SystemDrive $task
New-Item -ItemType Directory -Path $dir | Out-Null
try {
    $out = New-Item -ItemType Directory -Path "$dir\output"
    $guest = [Convert]::FromBase64String('__FORGE_GUEST__')
    [IO.File]::WriteAllBytes("$dir\guest.ps1", $guest)
    & icacls.exe $out.FullName /grant "*$($user.SID.Value):(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot grant access to the output directory.' }
    $cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $dir\guest.ps1 -Repository $repo -Sha $sha -FullSuite > $dir\output\test.log 2>&1"
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument "/d /c $cmd" -WorkingDirectory $dir
    $principal = New-ScheduledTaskPrincipal -UserId $login -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $task -Action $action -Principal $principal | Out-Null
    Start-ScheduledTask -TaskName $task
    $deadline = (Get-Date).AddMinutes(45)
    do {
        Start-Sleep -Seconds 4
        $state = (Get-ScheduledTask -TaskName $task).State
        $result = (Get-ScheduledTaskInfo -TaskName $task).LastTaskResult
        if ((Get-Date) -gt $deadline) { throw 'Windows verification timed out.' }
    } while ($state -in 'Running','Queued' -or $result -eq 267011)
    $log = @(Get-Content "$dir\output\test.log" -Tail 100)
    if (!$log.Count) { throw "Empty Windows test log ($state, $result)" }
    $log | Select-Object -First ($log.Count - 1) | Write-Output
    Get-Content "$dir\output\test.log" | Where-Object {
        $_ -match '^> forge-harness@\S+ test$|^\S{1,4} (tests|pass|fail|skipped|cancelled|todo) \d+$'
    } | Write-Output
    $log[-1] | Write-Output
    if ($state -ne 'Ready' -or $result -ne 0 -or $log[-1] -cne "FORGE_WINDOWS_11_INTEL_PASS $sha") {
        throw "Windows test did not pass ($state, $result)"
    }
} finally {
    if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $task
        Unregister-ScheduledTask -TaskName $task -Confirm:$false
    }
    Remove-Item -LiteralPath $dir -Recurse -Force
}
