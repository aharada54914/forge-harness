<#
.SYNOPSIS
Removes the right to create symbolic links from this PowerShell process and everything it starts.
.DESCRIPTION
A standard Windows user can create junctions but not symbolic links. The hosted runner is an administrator with that
right, so a test that creates a symbolic link passes there and fails on a user's computer.
#>
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This script changes a Windows setting. Run it only on a disposable CI runner.' }

# With Developer Mode on, Windows lets every user create symbolic links.
$key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock'
if (Test-Path -LiteralPath $key) { Set-ItemProperty -LiteralPath $key -Name AllowDevelopmentWithoutDevLicense -Value 0 -Type DWord }

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class ForgeLinkPrivilege {
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct TokenPrivilege { public uint Count; public long Luid; public uint Attributes; }

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool LookupPrivilegeValueW(string system, string name, out long luid);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TokenPrivilege state, uint length, IntPtr previous, IntPtr needed);

    public static void Remove() {
        const uint AdjustPrivileges = 0x20, Query = 0x8, Removed = 0x4;
        const int NotAllAssigned = 1300;
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), AdjustPrivileges | Query, out token)) throw new Win32Exception();
        try {
            TokenPrivilege state = new TokenPrivilege { Count = 1, Attributes = Removed };
            if (!LookupPrivilegeValueW(null, "SeCreateSymbolicLinkPrivilege", out state.Luid)) throw new Win32Exception();
            bool adjusted = AdjustTokenPrivileges(token, false, ref state, 0, IntPtr.Zero, IntPtr.Zero);
            int error = Marshal.GetLastWin32Error();
            // A token that never had the right is already in the wanted state.
            if (!adjusted || (error != 0 && error != NotAllAssigned)) throw new Win32Exception(error);
        } finally {
            CloseHandle(token);
        }
    }
}
'@
[ForgeLinkPrivilege]::Remove()

# Prove the restriction with the same call that the tests use.
& node.exe (Join-Path $PSScriptRoot 'windows-standard-links.mjs')
if ($LASTEXITCODE -ne 0) { throw "The link restriction is not in effect ($LASTEXITCODE)" }
