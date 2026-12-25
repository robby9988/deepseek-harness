/** Fixed PowerShell helper script that enumerates visible top-level Win32 windows cleanly. */
export const WIN32_WINDOWS_LIST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false, $true)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class DshWin32WindowEnumerator {
    private const int MAX_TOKEN_INFO_BYTES = 65536;
    private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    private const int DWMWA_CLOAKED = 14;
    private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }
    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT rect, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryFullProcessImageNameW(IntPtr proc, uint flags, StringBuilder path, ref uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern int GetApplicationUserModelId(IntPtr proc, ref uint length, StringBuilder aumid);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, uint length, out uint returned);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

    private static string ReadIntegrity(IntPtr proc) {
        IntPtr token;
        if (!OpenProcessToken(proc, 0x0008, out token)) return "unknown";
        try {
            uint needed = 0;
            GetTokenInformation(token, 25, IntPtr.Zero, 0, out needed);
            if (needed == 0 || needed > MAX_TOKEN_INFO_BYTES || needed < Marshal.SizeOf<TOKEN_MANDATORY_LABEL>()) return "unknown";
            IntPtr buf = Marshal.AllocHGlobal((int)needed);
            try {
                if (!GetTokenInformation(token, 25, buf, needed, out needed)) return "unknown";
                if (needed < Marshal.SizeOf<TOKEN_MANDATORY_LABEL>()) return "unknown";
                var label = Marshal.PtrToStructure<TOKEN_MANDATORY_LABEL>(buf);
                if (label.Label.Sid == IntPtr.Zero) return "unknown";
                IntPtr countPtr = GetSidSubAuthorityCount(label.Label.Sid);
                if (countPtr == IntPtr.Zero) return "unknown";
                byte count = Marshal.ReadByte(countPtr);
                if (count == 0) return "unknown";
                IntPtr ridPtr = GetSidSubAuthority(label.Label.Sid, (uint)(count - 1));
                if (ridPtr == IntPtr.Zero) return "unknown";
                uint rid = (uint)Marshal.ReadInt32(ridPtr);
                if (rid < 0x1000) return "untrusted";
                if (rid < 0x2000) return "low";
                if (rid < 0x3000) return "medium";
                if (rid < 0x4000) return "high";
                return "system";
            } finally { Marshal.FreeHGlobal(buf); }
        } finally { CloseHandle(token); }
    }

    private static string ReadAumid(IntPtr proc) {
        try {
            uint len = 256;
            var buf = new StringBuilder((int)len);
            int rc = GetApplicationUserModelId(proc, ref len, buf);
            if (rc == 0 && buf.Length > 0) return buf.ToString();
            return null;
        } catch (EntryPointNotFoundException) {
            return null;
        }
    }

    public static List<Dictionary<string, object>> ListWindows() {
        IntPtr prevDpi = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        try {
            var result = new List<Dictionary<string, object>>();
            IntPtr fg = GetForegroundWindow();
            EnumWindows((hWnd, lParam) => {
                if (!IsWindowVisible(hWnd)) return true;
                int cloaked = 0;
                if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
                int titleLen = GetWindowTextLengthW(hWnd);
                if (titleLen == 0) return true;
                var titleBuf = new StringBuilder(titleLen + 1);
                GetWindowTextW(hWnd, titleBuf, titleBuf.Capacity);
                var clsBuf = new StringBuilder(256);
                GetClassNameW(hWnd, clsBuf, clsBuf.Capacity);
                uint pid = 0;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == 0) return true;
                RECT rect;
                if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf<RECT>()) != 0) {
                    if (!GetWindowRect(hWnd, out rect)) return true;
                }
                int width = Math.Max(0, rect.Right - rect.Left);
                int height = Math.Max(0, rect.Bottom - rect.Top);
                if (width == 0 || height == 0) return true;
                string appId = "unknown.exe";
                string display = "Unknown";
                string integrity = "unknown";
                string aumid = null;
                IntPtr proc = OpenProcess(0x1000, false, pid);
                if (proc != IntPtr.Zero) {
                    try {
                        var pathBuf = new StringBuilder(1024);
                        uint size = (uint)pathBuf.Capacity;
                        if (QueryFullProcessImageNameW(proc, 0, pathBuf, ref size)) {
                            appId = Path.GetFileName(pathBuf.ToString()).ToLowerInvariant();
                            display = Path.GetFileNameWithoutExtension(appId);
                        }
                        integrity = ReadIntegrity(proc);
                        aumid = ReadAumid(proc);
                    } finally { CloseHandle(proc); }
                }
                uint dpi = GetDpiForWindow(hWnd);
                double scale = dpi > 0 ? dpi / 96.0 : 1.0;
                var entry = new Dictionary<string, object> {
                    { "windowHandle", hWnd.ToInt64().ToString() },
                    { "processId", (int)pid },
                    { "windowClass", clsBuf.ToString() },
                    { "title", titleBuf.ToString() },
                    { "appIdentifier", appId },
                    { "displayAppName", display },
                    { "bounds", new Dictionary<string, object> { { "x", rect.Left }, { "y", rect.Top }, { "width", width }, { "height", height } } },
                    { "dpiScale", scale },
                    { "foreground", hWnd == fg },
                    { "integrityLevel", integrity }
                };
                if (!string.IsNullOrEmpty(aumid)) {
                    entry["aumid"] = aumid;
                }
                result.Add(entry);
                return true;
            }, IntPtr.Zero);
            return result;
        } finally {
            if (prevDpi != IntPtr.Zero) SetThreadDpiAwarenessContext(prevDpi);
        }
    }
}
'@

$maxLineChars = 262144
while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ($line.Length -gt $maxLineChars) {
        [Console]::Error.WriteLine('Window enumeration helper received oversized input.')
        exit 1
    }
    $req = $null
    try {
        $req = ConvertFrom-Json -InputObject $line
    } catch {
        [Console]::Error.WriteLine('Invalid window enumeration helper JSON.')
        exit 1
    }
    if ($null -eq $req -or -not ($req.id -is [string]) -or $req.id.Length -eq 0 -or $req.id.Length -gt 128) {
        [Console]::Error.WriteLine('Invalid window enumeration helper request envelope.')
        exit 1
    }
    try {
        if ($req.operation -cne 'list_windows') {
            throw 'Unsupported window enumeration operation.'
        }
        $windows = [DshWin32WindowEnumerator]::ListWindows()
        $envelope = @{ id = $req.id; ok = $true; value = @{ windows = $windows.ToArray() } }
    } catch {
        $envelope = @{ id = $req.id; ok = $false; error = @{ code = 'WINDOWS_ENUM_FAILED'; message = $_.Exception.Message } }
    }
    $out = ConvertTo-Json -InputObject $envelope -Depth 8 -Compress
    [Console]::Out.WriteLine($out)
    [Console]::Out.Flush()
}
`
