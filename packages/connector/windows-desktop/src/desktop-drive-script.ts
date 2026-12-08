/** Read-only PowerShell navigation over the caller's last accepted UIA snapshot. @module */

/** Provider source uses only framework APIs available in Windows PowerShell 5.1. */
export const desktopProviderSource = String.raw`
using System;
using System.Collections;
using System.Diagnostics;
using System.IO;
using System.Management.Automation;
using System.Management.Automation.Provider;

namespace DshDesktopTree {
    public sealed class DesktopDrive : PSDriveInfo {
        private string handle;
        private string json;
        private long deadline;
        public DesktopDrive(PSDriveInfo drive) : base(drive) { }
        public void Update(string windowHandle, string snapshot, int ttlMs) {
            handle = windowHandle; json = snapshot;
            deadline = Stopwatch.GetTimestamp() + (long)ttlMs * Stopwatch.Frequency / 1000;
        }
        public string WindowHandle { get { return Stopwatch.GetTimestamp() < deadline ? handle : null; } }
        public string Snapshot { get { return WindowHandle == null ? null : json; } }
        public void Clear() { handle = null; json = null; deadline = 0; }
    }
    [CmdletProvider("DshDesktopTree", ProviderCapabilities.None)]
    public sealed class DesktopProvider : NavigationCmdletProvider, IContentCmdletProvider {
        public sealed class ReadOptions { [Parameter] public SwitchParameter Raw { get; set; } }
        private DesktopDrive Drive { get { return (DesktopDrive)PSDriveInfo; } }
        private static string Normalize(string path) {
            if (path == null || path.IndexOf(':') >= 0 || path.IndexOf('\0') >= 0) throw new PSArgumentException("Invalid desktop path.");
            string value = path.Replace('\\', '/').Trim('/');
            foreach (string part in value.Split('/')) if (part == "." || part == "..") throw new PSArgumentException("Use a path returned by desktop:.");
            return value;
        }
        private string WindowPath { get { return Drive.WindowHandle == null ? null : "windows/" + Drive.WindowHandle; } }
        protected override PSDriveInfo NewDrive(PSDriveInfo drive) {
            if (drive.Root != "/" && drive.Root != "\\" && drive.Root != "") throw new PSArgumentException("The desktop drive root must be '/'.");
            return new DesktopDrive(drive);
        }
        protected override PSDriveInfo RemoveDrive(PSDriveInfo drive) { ((DesktopDrive)drive).Clear(); return drive; }
        protected override bool IsValidPath(string path) { try { Normalize(path); return true; } catch (PSArgumentException) { return false; } }
        protected override bool ItemExists(string path) {
            string value = Normalize(path);
            return value == "" || value == "windows" || (WindowPath != null && (value == WindowPath || value == WindowPath + "/tree.json"));
        }
        protected override bool IsItemContainer(string path) { return ItemExists(path) && !Normalize(path).EndsWith("/tree.json", StringComparison.Ordinal); }
        protected override string MakePath(string parent, string child) { return (parent ?? "").TrimEnd('/', '\\') + Path.DirectorySeparatorChar + (child ?? "").TrimStart('/', '\\'); }
        protected override string GetParentPath(string path, string root) {
            string value = Normalize(path);
            int split = value.LastIndexOf('/');
            return split < 0 ? "" : value.Substring(0, split).Replace('/', Path.DirectorySeparatorChar);
        }
        protected override string GetChildName(string path) { string value = Normalize(path); return value.Substring(value.LastIndexOf('/') + 1); }
        private void WriteEntry(string path, bool namesOnly) {
            string child = GetChildName(path);
            if (namesOnly) { WriteItemObject(child, path, IsItemContainer(path)); return; }
            PSObject value = new PSObject();
            value.Properties.Add(new PSNoteProperty("Name", child));
            value.Properties.Add(new PSNoteProperty("Path", "desktop:\\" + path.Replace('/', '\\')));
            value.Properties.Add(new PSNoteProperty("WindowHandle", Drive.WindowHandle));
            value.Properties.Add(new PSNoteProperty("Observation", "Last accepted UIA snapshot; use windows_uia_snapshot to refresh."));
            WriteItemObject(value, path, IsItemContainer(path));
        }
        protected override void GetItem(string path) {
            if (!ItemExists(path)) throw new ItemNotFoundException("Snapshot is absent or expired. Call windows_uia_snapshot first.");
            WriteEntry(Normalize(path), false);
        }
        private void Children(string path, bool recurse, bool namesOnly) {
            string value = Normalize(path);
            if (!ItemExists(path)) throw new ItemNotFoundException("Snapshot is absent or expired. Call windows_uia_snapshot first.");
            if (value == "") { WriteEntry("windows", namesOnly); if (!recurse) return; value = "windows"; }
            if (value == "windows" && WindowPath != null) { WriteEntry(WindowPath, namesOnly); if (!recurse) return; value = WindowPath; }
            if (WindowPath != null && value == WindowPath) WriteEntry(WindowPath + "/tree.json", namesOnly);
        }
        protected override void GetChildItems(string path, bool recurse) { Children(path, recurse, false); }
        protected override void GetChildNames(string path, ReturnContainers containers) { Children(path, false, true); }
        protected override bool HasChildItems(string path) { string value = Normalize(path); return value == "" || (WindowPath != null && (value == "windows" || value == WindowPath)); }
        private void ReadOnly(string path) { ThrowTerminatingError(new ErrorRecord(new PSNotSupportedException("desktop: is read-only. Use the approved UIA Invoke/SetValue tools for actions."), "DESKTOP_READ_ONLY", ErrorCategory.PermissionDenied, path)); }
        protected override void SetItem(string path, object value) { ReadOnly(path); }
        protected override void ClearItem(string path) { ReadOnly(path); }
        protected override void NewItem(string path, string type, object value) { ReadOnly(path); }
        protected override void RemoveItem(string path, bool recurse) { ReadOnly(path); }
        protected override void RenameItem(string path, string name) { ReadOnly(path); }
        protected override void CopyItem(string path, string destination, bool recurse) { ReadOnly(path); }
        protected override void MoveItem(string path, string destination) { ReadOnly(path); }
        public IContentReader GetContentReader(string path) {
            if (WindowPath == null || Normalize(path) != WindowPath + "/tree.json" || Drive.Snapshot == null) throw new ItemNotFoundException("Snapshot is absent or expired. Call windows_uia_snapshot first.");
            return new Content(Drive.Snapshot);
        }
        public object GetContentReaderDynamicParameters(string path) { return new ReadOptions(); }
        public IContentWriter GetContentWriter(string path) { ReadOnly(path); return null; }
        public object GetContentWriterDynamicParameters(string path) { return null; }
        public void ClearContent(string path) { ReadOnly(path); }
        public object ClearContentDynamicParameters(string path) { return null; }
        private sealed class Content : IContentReader {
            private readonly string value; private bool read;
            public Content(string value) { this.value = value; }
            public IList Read(long count) { if (read) return new object[0]; read = true; return new object[] { value }; }
            public void Seek(long offset, SeekOrigin origin) { if (offset != 0 || origin == SeekOrigin.Current) throw new PSNotSupportedException("Desktop content is one JSON item."); read = origin == SeekOrigin.End; }
            public void Close() { read = true; }
            public void Dispose() { read = true; }
        }
    }
}
`

/**
 * Install an instance-owned drive without writing files or loading third-party modules.
 * @returns trusted setup source; UIA names and values are never interpolated into code.
 */
export function desktopDriveInstallScript(): string {
  const encoded = Buffer.from(desktopProviderSource, 'utf8').toString('base64')
  return `$dshDesktopSource = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); `
    + 'try { if (-not ("DshDesktopTree.DesktopProvider" -as [type])) { Add-Type -TypeDefinition $dshDesktopSource -ErrorAction Stop }; '
    + 'Import-Module -Assembly ([DshDesktopTree.DesktopProvider].Assembly) -ErrorAction Stop; '
    + 'if (Get-PSDrive desktop -ErrorAction SilentlyContinue) { throw "desktop: is already mounted" }; '
    + 'New-PSDrive -Name desktop -PSProvider DshDesktopTree -Root ([IO.Path]::DirectorySeparatorChar.ToString()) -Scope Global -ErrorAction Stop | Out-Null; '
    + 'Write-Output "DSH_DESKTOP_DRIVE_READY" } finally { Remove-Variable dshDesktopSource -ErrorAction SilentlyContinue }'
}

/**
 * Replace or clear the drive's single observation before a model command.
 * @param snapshot - accepted snapshot JSON, or absent to clear stale state.
 * @param handle - canonical decimal HWND; absent when clearing.
 * @param ttlMs - remaining lifetime, measured again inside PowerShell.
 * @returns trusted source containing only base64 data and a validated numeric handle.
 */
export function desktopDriveUpdateScript(snapshot: string | undefined, handle: string | undefined, ttlMs: number): string {
  const drive = '(Microsoft.PowerShell.Management\\Get-PSDrive -Name desktop -ErrorAction Stop)'
  if (snapshot === undefined || handle === undefined || ttlMs <= 0) return `$ErrorActionPreference = 'Stop'; ${drive}.Clear(); Microsoft.PowerShell.Utility\\Write-Output 'DSH_DESKTOP_DRIVE_UPDATED'`
  if (!/^[1-9][0-9]{0,19}$/.test(handle) || !Number.isSafeInteger(ttlMs)) throw new TypeError('Invalid desktop observation identity or lifetime')
  return `param([long]$DshRemaining = ${ttlMs}); $ErrorActionPreference = 'Stop'; if ($DshRemaining -le 0) { ${drive}.Clear() } else { `
    + `${drive}.Update('${handle}', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(snapshot, 'utf8').toString('base64')}')), [Math]::Min($DshRemaining, ${ttlMs})) }; Microsoft.PowerShell.Utility\\Write-Output 'DSH_DESKTOP_DRIVE_UPDATED'`
}
