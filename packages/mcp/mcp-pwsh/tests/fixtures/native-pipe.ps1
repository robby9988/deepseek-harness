param([Parameter(Mandatory = $true)][ValidateSet('client', 'security', 'occupy', 'hold')][string]$Mode)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false, $true)
[Console]::Out.NewLine = "`n"
if ($Mode -eq 'hold') {
    [Console]::Out.WriteLine('{"type":"holding","pid":' + $PID + '}')
    $null = [Console]::In.ReadLine()
    exit 0
}

$securitySource = @'
namespace DshMcpPwsh.NativeTests {
    public static class Security {
        [System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)]
        private static extern uint GetSecurityInfo(Microsoft.Win32.SafeHandles.SafePipeHandle handle, int objectType, uint information, out System.IntPtr owner, out System.IntPtr group, out System.IntPtr dacl, out System.IntPtr sacl, out System.IntPtr descriptor);
        [System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetAce(System.IntPtr acl, uint index, out System.IntPtr ace);
        [System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetSecurityDescriptorControl(System.IntPtr descriptor, out ushort control, out uint revision);
        [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
        private static extern System.IntPtr LocalFree(System.IntPtr value);
        private static object[] Aces(System.IntPtr acl) {
            if (acl == System.IntPtr.Zero) throw new System.InvalidOperationException("The expected ACL is absent.");
            int count = unchecked((ushort)System.Runtime.InteropServices.Marshal.ReadInt16(acl, 4));
            object[] result = new object[count];
            for (uint i = 0; i < count; i++) {
                System.IntPtr ace;
                if (!GetAce(acl, i, out ace)) throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error(), "GetAce failed.");
                if (unchecked((ushort)System.Runtime.InteropServices.Marshal.ReadInt16(ace, 2)) < 20) throw new System.InvalidOperationException("The ACL entry is too short for a SID.");
                var item = new System.Collections.Generic.Dictionary<string, object>(System.StringComparer.Ordinal);
                item.Add("type", (int)System.Runtime.InteropServices.Marshal.ReadByte(ace));
                item.Add("mask", unchecked((uint)System.Runtime.InteropServices.Marshal.ReadInt32(ace, 4)));
                item.Add("sid", new System.Security.Principal.SecurityIdentifier(System.IntPtr.Add(ace, 8)).Value);
                result[i] = item;
            }
            return result;
        }
        public static string Inspect(System.IO.Pipes.NamedPipeServerStream pipe) {
            System.IntPtr owner, group, dacl, sacl, descriptor;
            // DACL and integrity label both require READ_CONTROL, not privilege elevation.
            uint error = GetSecurityInfo(pipe.SafePipeHandle, 6, 4 | 16, out owner, out group, out dacl, out sacl, out descriptor);
            if (error != 0) throw new System.ComponentModel.Win32Exception((int)error, "GetSecurityInfo failed.");
            try {
                ushort control; uint revision;
                if (!GetSecurityDescriptorControl(descriptor, out control, out revision)) throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error(), "GetSecurityDescriptorControl failed.");
                var result = new System.Collections.Generic.Dictionary<string, object>(System.StringComparer.Ordinal);
                result.Add("type", "security"); result.Add("dacl", Aces(dacl)); result.Add("sacl", Aces(sacl)); result.Add("protectedDacl", (control & 0x1000) != 0);
                return DshMcpPwsh.Json.Encode(result);
            } finally { if (LocalFree(descriptor) != System.IntPtr.Zero) throw new System.ComponentModel.Win32Exception(System.Runtime.InteropServices.Marshal.GetLastWin32Error(), "LocalFree failed."); }
        }
    }
}
'@

try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'This native acceptance fixture requires system Windows PowerShell 5.1.' }
    $payload = ConvertFrom-Json -InputObject ([Console]::In.ReadLine())
    Add-Type -TypeDefinition ($payload.commonSource + $securitySource)
    if ($Mode -eq 'client') {
        $client = [DshMcpPwsh.McpClient]::Connect([string]$payload.pipeName, [int]$payload.relayPid, 8192, 16384, 30000, 30000)
        try {
            $result = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
            $result.Add('type', 'client-result')
            $result.Add('pid', $PID)
            $result.Add('value', $client.Servers())
            [Console]::Out.WriteLine([DshMcpPwsh.Json]::Encode($result))
        } finally { $client.Dispose() }
    } else {
        $pipe = [DshMcpPwsh.NativePipe]::CreateServer([string]$payload.pipeName, 16384)
        try {
            if ($Mode -eq 'security') { [Console]::Out.WriteLine([DshMcpPwsh.NativeTests.Security]::Inspect($pipe)) }
            else {
                [Console]::Out.WriteLine('{"type":"occupied","pid":' + $PID + '}')
                $null = [Console]::In.ReadLine()
            }
        } finally { $pipe.Dispose() }
    }
} catch {
    $failure = $_.Exception.GetBaseException()
    if ($null -eq ('DshMcpPwsh.Json' -as [type])) { throw }
    $detail = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
    $detail.Add('type', 'failure')
    $detail.Add('name', $failure.GetType().Name)
    $detail.Add('code', $(if ($failure -is [DshMcpPwsh.McpException]) { $failure.Code } else { 'NATIVE_FIXTURE_FAILED' }))
    $detail.Add('message', $failure.Message)
    [Console]::Out.WriteLine([DshMcpPwsh.Json]::Encode($detail))
    exit 1
}
