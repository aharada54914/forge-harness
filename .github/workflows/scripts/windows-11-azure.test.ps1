$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -LiteralPath "$PSScriptRoot/windows-11-azure.ps1"
$check = [scriptblock]::Create($source.Substring($source.IndexOf('$login ='), $source.IndexOf('$task =') - $source.IndexOf('$login =')) + '$login')
function Get-CimInstance($ClassName, $Filter) {
    if ($ClassName -eq 'Win32_ComputerSystem') { return @{UserName=$console} }
    if ($Filter -match 'SessionId = 2$') { $owners }
}
function quser.exe { $sessions }
function Invoke-CimMethod($InputObject, $MethodName) { $InputObject }
function Get-LocalUser($Name) { @{SID=$Name} }
function Get-LocalGroupMember($SID) { @{SID='admin'} }
function Expect-Rejection($message) {
    try { & $check } catch { if ($_.Exception.Message -eq $message) { return }; throw }
    throw 'Unexpected login accepted'
}
$previous = $env:COMPUTERNAME
try {
    $env:COMPUTERNAME = 'forge-win11'
    $LASTEXITCODE = 0
    $console = $null
    $sessions = ' forgeqa1223           rdp-tcp#0           2  Active          .  12/23/2026 1:22 AM'
    $owners = @{Domain='forge-win11'; User='ForgeQA1223'; ReturnValue=0}
    if ((& $check) -ne 'forge-win11\ForgeQA1223') { throw 'Missing active RDP user' }
    $local = 'Sign in a local test user on this VM.'
    $sessions = @($sessions, ' other rdp-tcp#1 3 Active .')
    Expect-Rejection $local
    $sessions = $sessions[0]
    $owners.Domain = 'elsewhere'
    Expect-Rejection $local
    $owners.Domain = 'forge-win11'
    $owners = @($owners, @{Domain='forge-win11'; User='other'; ReturnValue=0})
    Expect-Rejection $local
    $owners = $owners[0]
    $sessions = ' admin rdp-tcp#0 2 Active .'
    $owners.User = 'admin'
    Expect-Rejection 'A standard user is required.'
    $sessions = ' admin                              2  Disc'
    Expect-Rejection $local
    $console = 'forge-win11\admin'
    Expect-Rejection 'A standard user is required.'
    $console = 'forge-win11\console'
    if ((& $check) -ne $console) { throw 'Missing console user' }
} finally { $env:COMPUTERNAME = $previous }
