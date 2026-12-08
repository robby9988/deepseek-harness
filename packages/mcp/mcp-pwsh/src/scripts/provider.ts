import { Buffer } from 'node:buffer'
import { commonSource } from './common.ts'

/** Read-only provider and bounded metadata retained by its single drive. */
export const providerSource = String.raw`
namespace DshMcpPwsh {
    using System.Management.Automation.Provider;

    public enum McpPathKind { Root, Tools, ToolServer, Tool, Resources, ResourceServer, Resource }
    public sealed class McpPath {
        public McpPathKind Kind { get; private set; }
        public string Server { get; private set; }
        public string Name { get; private set; }
        private McpPath(McpPathKind kind, string server, string name) { Kind = kind; Server = server; Name = name; }
        public static string Segment(string prefix, string value) {
            byte[] bytes = JsonLines.Utf8.GetBytes(value); StringBuilder text = new StringBuilder(prefix);
            foreach (byte item in bytes) text.Append(item.ToString("x2", CultureInfo.InvariantCulture));
            return text.ToString();
        }
        private static string Decode(string prefix, string value) {
            if (!value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || value.Length <= prefix.Length || (value.Length - prefix.Length) % 2 != 0) throw Invalid();
            byte[] bytes = new byte[(value.Length - prefix.Length) / 2];
            for (int i = 0; i < bytes.Length; i++) {
                if (!Byte.TryParse(value.Substring(prefix.Length + i * 2, 2), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out bytes[i])) throw Invalid();
            }
            string result;
            try { result = JsonLines.Utf8.GetString(bytes); } catch (DecoderFallbackException) { throw Invalid(); }
            if (result.IndexOf('\0') >= 0) throw Invalid();
            return result;
        }
        private static McpException Invalid() { return new McpException("MCP_PWSH_PATH", "Use a path returned by the MCP drive; identifiers are encoded path components."); }
        public static McpPath Parse(string path) {
            if (path == null || path.IndexOf(':') >= 0 || path.IndexOf('\0') >= 0) throw Invalid();
            string normalized = path.Replace('\\', '/').Trim('/');
            if (normalized.Length == 0) return new McpPath(McpPathKind.Root, null, null);
            string[] parts = normalized.Split('/');
            if (parts.Length > 3) throw Invalid();
            bool resources = String.Equals(parts[0], "resources", StringComparison.OrdinalIgnoreCase);
            if (!resources && !String.Equals(parts[0], "tools", StringComparison.OrdinalIgnoreCase)) throw Invalid();
            if (parts.Length == 1) return new McpPath(resources ? McpPathKind.Resources : McpPathKind.Tools, null, null);
            string server = Decode("s_", parts[1]);
            if (parts.Length == 2) return new McpPath(resources ? McpPathKind.ResourceServer : McpPathKind.ToolServer, server, null);
            if (!parts[2].EndsWith(".json", StringComparison.OrdinalIgnoreCase)) throw Invalid();
            string name = Decode(resources ? "r_" : "t_", parts[2].Substring(0, parts[2].Length - 5));
            return new McpPath(resources ? McpPathKind.Resource : McpPathKind.Tool, server, name);
        }
        public static string ServerPath(string server, bool resources) { return (resources ? "resources/" : "tools/") + Segment("s_", server); }
        public static string ToolPath(string server, string name) { return ServerPath(server, false) + "/" + Segment("t_", name) + ".json"; }
        public static string ResourcePath(string server, string uri) { return ServerPath(server, true) + "/" + Segment("r_", uri) + ".json"; }
        public static string DisplayPath(string path) { return "mcp:\\" + path.Replace('/', '\\'); }
        public bool Container { get { return Kind != McpPathKind.Tool && Kind != McpPathKind.Resource; } }
    }

    public sealed class McpDrive : PSDriveInfo {
        public McpClient Client { get; private set; }
        private readonly HashSet<string> tools = new HashSet<string>(StringComparer.Ordinal);
        private readonly Dictionary<string, object> resources = new Dictionary<string, object>(StringComparer.Ordinal);
        public McpDrive(PSDriveInfo drive, McpClient client) : base(drive) { Client = client; }
        public bool KnowsTool(string server, string name) { return tools.Contains(McpPath.ToolPath(server, name)); }
        public object ResourceMetadata(string server, string uri) { object result; return resources.TryGetValue(McpPath.ResourcePath(server, uri), out result) ? result : null; }
        public object ToolPage(string server, object response) {
            Dictionary<string, object> page = Json.Object(response);
            IList entries = Json.Required(page, "tools") as IList;
            if (entries == null) throw new McpException("MCP_PWSH_PROTOCOL", "Expected a tool search page.");
            tools.Clear();
            foreach (object entry in entries) {
                Dictionary<string, object> item = Json.Object(entry); string name = Json.String(item, "name");
                string path = McpPath.ToolPath(server, name); tools.Add(path); item["path"] = McpPath.DisplayPath(path);
            }
            return page;
        }
        public object ResourcePage(string server, object response) {
            Dictionary<string, object> page = Json.Object(response);
            IList entries = Json.Required(page, "resources") as IList;
            if (entries == null) throw new McpException("MCP_PWSH_PROTOCOL", "Expected a resource page.");
            resources.Clear();
            foreach (object entry in entries) {
                Dictionary<string, object> item = Json.Object(entry); string uri = Json.String(item, "uri");
                string path = McpPath.ResourcePath(server, uri); item["path"] = McpPath.DisplayPath(path); resources[path] = item;
            }
            return page;
        }
    }

    [CmdletProvider("DshMcp", ProviderCapabilities.None)]
    public sealed class McpProvider : NavigationCmdletProvider, IContentCmdletProvider {
        public sealed class DriveOptions { [Parameter(Mandatory = true)] public McpClient Connection { get; set; } }
        public sealed class ContentOptions { [Parameter] public SwitchParameter Raw { get; set; } }
        private sealed class Entry {
            public string Path;
            public string Name;
            public bool Container;
            public PSObject Value;
        }
        private McpDrive Drive { get { McpDrive drive = PSDriveInfo as McpDrive; if (drive == null) throw new McpException("MCP_PWSH_CLOSED", "The MCP drive is unavailable."); return drive; } }
        protected override object NewDriveDynamicParameters() { return new DriveOptions(); }
        protected override PSDriveInfo NewDrive(PSDriveInfo drive) {
            DriveOptions options = DynamicParameters as DriveOptions;
            if (options == null || options.Connection == null) throw new McpException("MCP_PWSH_PROTOCOL", "An owned MCP connection is required.");
            if (drive.Root != "/" && drive.Root != "\\" && drive.Root != "") throw new McpException("MCP_PWSH_PATH", "The MCP drive root must be '/'.");
            return new McpDrive(drive, options.Connection);
        }
        protected override PSDriveInfo RemoveDrive(PSDriveInfo drive) { McpDrive owned = drive as McpDrive; if (owned != null) owned.Client.Dispose(); return drive; }
        protected override bool IsValidPath(string path) { try { McpPath.Parse(path); return true; } catch (McpException) { return false; } }
        protected override bool IsItemContainer(string path) { return McpPath.Parse(path).Container; }
        protected override bool ItemExists(string path) {
            McpPath parsed;
            try { parsed = McpPath.Parse(path); } catch (McpException) { return false; }
            if (parsed.Kind == McpPathKind.Root || parsed.Kind == McpPathKind.Tools || parsed.Kind == McpPathKind.Resources) return true;
            if (parsed.Kind == McpPathKind.Resource) return Drive.ResourceMetadata(parsed.Server, parsed.Name) != null;
            if (parsed.Kind == McpPathKind.Tool) {
                if (Drive.KnowsTool(parsed.Server, parsed.Name)) return true;
                try { Drive.Client.Schema(parsed.Server, parsed.Name); return true; }
                catch (McpException error) { if (error.Code == "MCP_CATALOG_TOOL_UNAVAILABLE") return false; throw; }
            }
            Dictionary<string, object> page = Json.Object(parsed.Kind == McpPathKind.ResourceServer ? Drive.Client.ResourceServers() : Drive.Client.Servers());
            IList servers = Json.Required(page, "servers") as IList;
            if (servers == null) throw new McpException("MCP_PWSH_PROTOCOL", "Expected a server list.");
            foreach (object server in servers) if (Json.String(Json.Object(server), "name") == parsed.Server) return true;
            return false;
        }
        protected override string MakePath(string parent, string child) { return (parent ?? "").TrimEnd('/', '\\') + Path.DirectorySeparatorChar + (child ?? "").TrimStart('/', '\\'); }
        protected override string GetParentPath(string path, string root) {
            string normalized = path.Replace('\\', '/').TrimEnd('/');
            int split = normalized.LastIndexOf('/');
            if (split < 0) return "";
            return split == 0 ? Path.DirectorySeparatorChar.ToString() : normalized.Substring(0, split).Replace('/', Path.DirectorySeparatorChar);
        }
        protected override string GetChildName(string path) { string normalized = path.Replace('\\', '/').TrimEnd('/'); int split = normalized.LastIndexOf('/'); return normalized.Substring(split + 1); }
        private Entry MakeEntry(string path, string displayName, bool container, string kind, string server, string name, object metadata) {
            PSObject value = new PSObject(); string child = GetChildName(path);
            value.Properties.Add(new PSNoteProperty("Name", child)); value.Properties.Add(new PSNoteProperty("DisplayName", displayName));
            value.Properties.Add(new PSNoteProperty("Kind", kind)); value.Properties.Add(new PSNoteProperty("Path", McpPath.DisplayPath(path)));
            if (server != null) value.Properties.Add(new PSNoteProperty("Server", server));
            if (name != null) value.Properties.Add(new PSNoteProperty(kind == "resource" ? "Uri" : "Tool", name));
            if (metadata != null) value.Properties.Add(new PSNoteProperty("Metadata", Json.PowerShellValue(metadata)));
            return new Entry { Path = path, Name = child, Container = container, Value = value };
        }
        protected override void GetItem(string path) {
            McpPath parsed = McpPath.Parse(path);
            if (!ItemExists(path)) { WriteError(new ErrorRecord(new ItemNotFoundException("The MCP entry is unavailable; list its page again."), "MCP_PWSH_NOT_FOUND", ErrorCategory.ObjectNotFound, path)); return; }
            Entry item = MakeEntry(path, parsed.Name ?? parsed.Server ?? (parsed.Kind == McpPathKind.Root ? "mcp" : GetChildName(path)), parsed.Container, parsed.Kind == McpPathKind.Resource ? "resource" : parsed.Kind == McpPathKind.Tool ? "tool" : "directory", parsed.Server, parsed.Name, parsed.Kind == McpPathKind.Resource ? Drive.ResourceMetadata(parsed.Server, parsed.Name) : null);
            WriteItemObject(item.Value, item.Path, item.Container);
        }
        private List<Entry> Children(string path) {
            McpPath parsed = McpPath.Parse(path); List<Entry> result = new List<Entry>();
            if (parsed.Kind == McpPathKind.Root) {
                result.Add(MakeEntry("tools", "tools", true, "directory", null, null, null));
                result.Add(MakeEntry("resources", "resources", true, "directory", null, null, null));
            } else if (parsed.Kind == McpPathKind.Tools || parsed.Kind == McpPathKind.Resources) {
                bool resources = parsed.Kind == McpPathKind.Resources;
                Dictionary<string, object> page = Json.Object(resources ? Drive.Client.ResourceServers() : Drive.Client.Servers());
                IList servers = Json.Required(page, "servers") as IList; if (servers == null) throw new McpException("MCP_PWSH_PROTOCOL", "Expected a server list.");
                foreach (object value in servers) {
                    string server = Json.String(Json.Object(value), "name"); result.Add(MakeEntry(McpPath.ServerPath(server, resources), server, true, "server", server, null, value));
                }
            } else if (parsed.Kind == McpPathKind.ToolServer || parsed.Kind == McpPathKind.ResourceServer) {
                bool resources = parsed.Kind == McpPathKind.ResourceServer;
                Dictionary<string, object> page = Json.Object(resources ? Drive.ResourcePage(parsed.Server, Drive.Client.Resources(parsed.Server, null, false)) : Drive.ToolPage(parsed.Server, Drive.Client.Search(parsed.Server, null, null)));
                IList entries = (IList)page[resources ? "resources" : "tools"];
                foreach (object value in entries) {
                    Dictionary<string, object> entry = Json.Object(value); string key = Json.String(entry, resources ? "uri" : "name");
                    object display; string label = entry.TryGetValue("name", out display) && display is string ? (string)display : key;
                    result.Add(MakeEntry(resources ? McpPath.ResourcePath(parsed.Server, key) : McpPath.ToolPath(parsed.Server, key), label, false, resources ? "resource" : "tool", parsed.Server, key, value));
                }
                object cursor;
                if (page.TryGetValue("nextCursor", out cursor) && cursor is string && ((string)cursor).Length > 0) WriteWarning("This directory contains one page. Continue with " + (resources ? "Find-McpResource" : "Find-McpTool") + " -Server '" + parsed.Server.Replace("'", "''") + "' -Cursor '" + ((string)cursor).Replace("'", "''") + "'.");
            }
            return result;
        }
        protected override void GetChildItems(string path, bool recurse) {
            if (recurse) throw new McpException("MCP_PWSH_RECURSION", "Enumerate one MCP directory page at a time; recursive enumeration is disabled.");
            foreach (Entry entry in Children(path)) WriteItemObject(entry.Value, entry.Path, entry.Container);
        }
        protected override void GetChildNames(string path, ReturnContainers containers) { foreach (Entry entry in Children(path)) WriteItemObject(entry.Name, entry.Path, entry.Container); }
        protected override bool HasChildItems(string path) { return McpPath.Parse(path).Container; }
        private void ReadOnly(string path) { ThrowTerminatingError(new ErrorRecord(new McpException("MCP_PWSH_READ_ONLY", "The MCP drive is read-only. Invoke tools explicitly with Invoke-McpTool."), "MCP_PWSH_READ_ONLY", ErrorCategory.PermissionDenied, path)); }
        protected override void SetItem(string path, object value) { ReadOnly(path); }
        protected override void ClearItem(string path) { ReadOnly(path); }
        protected override void NewItem(string path, string type, object value) { ReadOnly(path); }
        protected override void RemoveItem(string path, bool recurse) { ReadOnly(path); }
        protected override void RenameItem(string path, string name) { ReadOnly(path); }
        protected override void CopyItem(string path, string destination, bool recurse) { ReadOnly(path); }
        protected override void MoveItem(string path, string destination) { ReadOnly(path); }
        public IContentReader GetContentReader(string path) {
            McpPath parsed = McpPath.Parse(path);
            if (parsed.Kind == McpPathKind.Tool) return new Content(Drive.Client.Schema(parsed.Server, parsed.Name));
            if (parsed.Kind == McpPathKind.Resource) {
                object metadata = Drive.ResourceMetadata(parsed.Server, parsed.Name);
                if (metadata == null) throw new McpException("MCP_PWSH_NOT_FOUND", "List this resource page again to read its metadata. Use Get-McpResource -Server -Uri to read resource content.");
                return new Content(Json.Encode(metadata));
            }
            throw new McpException("MCP_PWSH_PATH", "Select one tool schema or resource metadata entry.");
        }
        public object GetContentReaderDynamicParameters(string path) { return new ContentOptions(); }
        public IContentWriter GetContentWriter(string path) { ReadOnly(path); return null; }
        public object GetContentWriterDynamicParameters(string path) { return null; }
        public void ClearContent(string path) { ReadOnly(path); }
        public object ClearContentDynamicParameters(string path) { return null; }
        private sealed class Content : IContentReader {
            private readonly string value; private bool read;
            public Content(string value) { this.value = value; }
            public IList Read(long count) { if (read) return new object[0]; read = true; return new object[] { value }; }
            public void Seek(long offset, SeekOrigin origin) { if (offset != 0 || origin == SeekOrigin.Current) throw new PSNotSupportedException("MCP content is one JSON item."); read = origin == SeekOrigin.End; }
            public void Close() { read = true; }
            public void Dispose() { read = true; }
        }
    }
}
`

/** Functions retain no bootstrap variables; the mounted drive owns their connection. */
export const providerCommands = String.raw`
function Get-DshMcpDrive {
    $ownedDrive = Microsoft.PowerShell.Management\Get-PSDrive -Name mcp -ErrorAction Stop
    if ($ownedDrive -isnot [DshMcpPwsh.McpDrive]) { throw 'MCP_PWSH_CLOSED: the owned MCP drive is unavailable.' }
    return ,$ownedDrive
}
function Find-McpTool {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Server, [AllowEmptyString()][string]$Query, [string]$Cursor)
    $ownedDrive = Get-DshMcpDrive
    $queryValue = $null; $cursorValue = $null
    if ($PSBoundParameters.ContainsKey('Query')) { $queryValue = $Query }
    if ($PSBoundParameters.ContainsKey('Cursor')) { $cursorValue = $Cursor }
    return ,([DshMcpPwsh.Json]::PowerShellValue($ownedDrive.ToolPage($Server, $ownedDrive.Client.Search($Server, $queryValue, $cursorValue))))
}
function Get-McpToolSchema {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Server, [Parameter(Mandatory = $true)][string]$Name)
    return (Get-DshMcpDrive).Client.Schema($Server, $Name)
}
function Invoke-McpTool {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Server, [Parameter(Mandatory = $true)][string]$Name, [Parameter(Mandatory = $true)][AllowEmptyString()][string]$ArgumentsJson, [switch]$AsJson)
    $result = (Get-DshMcpDrive).Client.Invoke($Server, $Name, $ArgumentsJson)
    if ($AsJson) { return [DshMcpPwsh.Json]::Encode($result) }
    return ,([DshMcpPwsh.Json]::PowerShellValue($result))
}
function Find-McpResource {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Server, [string]$Cursor, [switch]$Templates)
    $ownedDrive = Get-DshMcpDrive
    $cursorValue = $null
    if ($PSBoundParameters.ContainsKey('Cursor')) { $cursorValue = $Cursor }
    $page = $ownedDrive.Client.Resources($Server, $cursorValue, [bool]$Templates)
    if (!$Templates) { $page = $ownedDrive.ResourcePage($Server, $page) }
    return ,([DshMcpPwsh.Json]::PowerShellValue($page))
}
function Get-McpResource {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string]$Server, [Parameter(Mandatory = $true)][string]$Uri, [switch]$AsJson)
    $result = (Get-DshMcpDrive).Client.Resource($Server, $Uri)
    if ($AsJson) { return [DshMcpPwsh.Json]::Encode($result) }
    return ,([DshMcpPwsh.Json]::PowerShellValue($result))
}
Export-ModuleMember -Function Find-McpTool, Get-McpToolSchema, Invoke-McpTool, Find-McpResource, Get-McpResource
`

/** Host-owned configuration for one PowerShell drive and its authenticated relay. */
export interface ProviderOptions {
  /** Local pipe name created by the relay. */
  pipeName: string
  /** OS process id of the relay, verified before sending a request. */
  relayPid: number
  /** Complete outgoing JSON frame limit, including its LF. */
  maxRequestBytes: number
  /** Complete incoming JSON frame limit, including its LF. */
  maxResponseBytes: number
  /** Connection and acceptance deadline. */
  connectTimeoutMs: number
  /** Each complete request or response deadline. */
  requestTimeoutMs: number
}

/**
 * Build a trusted in-memory provider bootstrap without interpolating configuration as PowerShell source.
 * @param options - Host-owned endpoint, peer identity, and resolved byte/time budgets.
 * @returns PowerShell source to run before the first model command; removing its drive closes the connection.
 */
export function providerScript(options: ProviderOptions): string {
  const configuration = Buffer.from(JSON.stringify(options), 'utf8').toString('base64')
  return String.raw`
& {
    $ErrorActionPreference = 'Stop'
    if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'MCP_PWSH_LANGUAGE_MODE: use the MCP search and load tools in this PowerShell language mode.' }
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'MCP_PWSH_UNSUPPORTED_PLATFORM: this MCP pipe provider requires Windows.' }
    if (Microsoft.PowerShell.Management\Get-PSDrive -Name mcp -ErrorAction SilentlyContinue) { throw 'MCP_PWSH_DRIVE_EXISTS: an mcp drive is already mounted.' }
    foreach ($commandName in @('Find-McpTool', 'Get-McpToolSchema', 'Invoke-McpTool', 'Find-McpResource', 'Get-McpResource')) {
        if (Microsoft.PowerShell.Core\Get-Command $commandName -ErrorAction SilentlyContinue) { throw ('MCP_PWSH_COMMAND_EXISTS: ' + $commandName + ' is already defined.') }
    }
    if ($null -eq ('DshMcpPwsh.McpProvider' -as [type])) {
        Add-Type -TypeDefinition @'
${commonSource}${providerSource}
'@
    }
    $settings = [DshMcpPwsh.Json]::Object([DshMcpPwsh.Json]::Parse([DshMcpPwsh.JsonLines]::Utf8.GetString([Convert]::FromBase64String('${configuration}'))))
    $connection = [DshMcpPwsh.McpClient]::Connect([string]$settings['pipeName'], [int]([DshMcpPwsh.JsonNumber]$settings['relayPid']).Text, [int]([DshMcpPwsh.JsonNumber]$settings['maxRequestBytes']).Text, [int]([DshMcpPwsh.JsonNumber]$settings['maxResponseBytes']).Text, [int]([DshMcpPwsh.JsonNumber]$settings['connectTimeoutMs']).Text, [int]([DshMcpPwsh.JsonNumber]$settings['requestTimeoutMs']).Text)
    $providerModule = $null
    $commandsModule = $null
    $driveMounted = $false
    try {
        $providerModule = Import-Module -Assembly ([DshMcpPwsh.McpProvider].Assembly) -PassThru
        New-PSDrive -Name mcp -PSProvider DshMcp -Root ([IO.Path]::DirectorySeparatorChar.ToString()) -Connection $connection -Scope Global | Out-Null
        $driveMounted = $true
        $commandsModule = New-Module -Name DshMcpPwshCommands -ScriptBlock {
${providerCommands}
        }
        Import-Module $commandsModule -Global
    } catch {
        if ($driveMounted) { Remove-PSDrive -Name mcp -Scope Global -Force -ErrorAction SilentlyContinue }
        $connection.Dispose()
        if ($null -ne $commandsModule) { Remove-Module $commandsModule -Force -ErrorAction SilentlyContinue }
        if ($null -ne $providerModule) { Remove-Module $providerModule -Force -ErrorAction SilentlyContinue }
        throw
    }
}
`
}
