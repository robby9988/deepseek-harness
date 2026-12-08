$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false, $true)
$payload = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$tokens = $null
$parseErrors = $null
foreach ($source in @($payload.providerScript, $payload.relayScript)) {
    $null = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)
    if (@($parseErrors).Count -gt 0) { throw ($parseErrors | Out-String) }
}

$mockSource = @'
namespace DshMcpPwsh.Tests {
    public sealed class MockStream : System.IO.Stream {
        private readonly System.Collections.Generic.Queue<byte> pending = new System.Collections.Generic.Queue<byte>();
        public readonly System.Collections.Generic.List<System.Collections.Generic.Dictionary<string, object>> Requests = new System.Collections.Generic.List<System.Collections.Generic.Dictionary<string, object>>();
        public bool Closed;
        public bool WrongId;
        public bool InvalidStatus;
        public int ReadSize = 3;
        public override bool CanRead { get { return true; } }
        public override bool CanWrite { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override long Length { get { throw new System.NotSupportedException(); } }
        public override long Position { get { throw new System.NotSupportedException(); } set { throw new System.NotSupportedException(); } }
        public override long Seek(long offset, System.IO.SeekOrigin origin) { throw new System.NotSupportedException(); }
        public override void SetLength(long length) { throw new System.NotSupportedException(); }
        public override void Flush() { }
        protected override void Dispose(bool disposing) { Closed = true; base.Dispose(disposing); }
        public override int Read(byte[] buffer, int offset, int count) {
            int size = System.Math.Min(System.Math.Min(count, ReadSize), pending.Count);
            for (int i = 0; i < size; i++) buffer[offset + i] = pending.Dequeue();
            return size;
        }
        public override System.Threading.Tasks.Task<int> ReadAsync(byte[] buffer, int offset, int count, System.Threading.CancellationToken cancellation) {
            cancellation.ThrowIfCancellationRequested(); return System.Threading.Tasks.Task.FromResult(Read(buffer, offset, count));
        }
        public override System.Threading.Tasks.Task WriteAsync(byte[] buffer, int offset, int count, System.Threading.CancellationToken cancellation) {
            cancellation.ThrowIfCancellationRequested(); Write(buffer, offset, count); return System.Threading.Tasks.Task.FromResult(0);
        }
        private static System.Collections.Generic.Dictionary<string, object> Map(params object[] pairs) {
            System.Collections.Generic.Dictionary<string, object> value = new System.Collections.Generic.Dictionary<string, object>(System.StringComparer.Ordinal);
            for (int i = 0; i < pairs.Length; i += 2) value.Add((string)pairs[i], pairs[i + 1]);
            return value;
        }
        public override void Write(byte[] buffer, int offset, int count) {
            if (Closed) throw new System.ObjectDisposedException("MockStream");
            var request = Json.Object(Json.Parse(JsonLines.Utf8.GetString(buffer, offset, count))); Requests.Add(request);
            string method = Json.String(request, "method"); var args = Json.Object(request["params"]);
            object value = null; object error = null;
            switch (method) {
                case "servers": value = Map("servers", new object[] { Map("name", "Office", "toolLoading", "search", "toolCount", 2), Map("name", "office", "toolLoading", "search", "toolCount", 1) }); break;
                case "search": value = Map("tools", new object[] { Map("name", "read/表:[]😀", "description", "Read a table."), Map("name", "write", "description", "Write a table.") }, "total", 3, "nextCursor", "next-page"); break;
                case "schema":
                    if (Json.String(args, "name") == "missing") error = Map("name", "McpCatalogError", "code", "MCP_CATALOG_TOOL_UNAVAILABLE", "message", "Tool unavailable.");
                    else value = Json.Encode(Map("name", Json.String(args, "name"), "publicName", "mcp__Office__read", "inputSchema", Map("type", "object", "description", "2026-12-06T00:00:00Z", "default", "/Date(0)/")));
                    break;
                case "invoke":
                    if (Json.String(args, "name") == "denied") error = Map("name", "ApprovalError", "code", "APPROVAL_REJECTED", "message", "The request was declined.");
                    else value = Map("argumentsJson", Json.String(args, "argumentsJson"), "date", "2026-12-06T00:00:00Z", "legacyDate", "/Date(0)/", "large", Json.Parse("900719925474099312345"), "nested", Map("__type", 42));
                    break;
                case "resource_servers": value = Map("servers", new object[] { Map("name", "Office") }); break;
                case "resource_list": value = Map("resources", new object[] { Map("uri", "doc://例/one?x=../two", "name", "Example", "mimeType", "application/octet-stream") }, "nextCursor", "resource-next"); break;
                case "resource_templates": value = Map("resourceTemplates", new object[] { Map("uriTemplate", "doc://例/{id}", "name", "Document") }); break;
                case "resource_read": value = Map("contents", new object[] { Map("uri", Json.String(args, "uri"), "mimeType", "application/octet-stream", "blob", "AAEC") }); break;
                default: throw new System.InvalidOperationException("Unexpected mock method.");
            }
            var response = Map("id", WrongId ? "mismatch" : request["id"], "ok", InvalidStatus ? (object)"true" : error == null);
            response.Add(error == null ? "value" : "error", error ?? value);
            foreach (byte item in JsonLines.Utf8.GetBytes(Json.Encode(response) + "\n")) pending.Enqueue(item);
        }
    }
    public sealed class WaitingStream : System.IO.MemoryStream {
        public override async System.Threading.Tasks.Task<int> ReadAsync(byte[] buffer, int offset, int count, System.Threading.CancellationToken cancellation) {
            await System.Threading.Tasks.Task.Delay(System.Threading.Timeout.Infinite, cancellation).ConfigureAwait(false); return 0;
        }
    }
}
'@
Add-Type -TypeDefinition ($payload.commonSource + $payload.providerSource + $payload.relaySource + $mockSource)

$script:passed = 0
function Assert-Case([bool]$Condition, [string]$Message) { if (!$Condition) { throw $Message } }
function Run-Case([string]$Name, [scriptblock]$Body) {
    & $Body
    $script:passed++
    Write-Output ('PASS ' + $Name)
}
function Expect-Code([string]$Code, [scriptblock]$Body) {
    $caught = $null
    try { & $Body | Out-Null } catch { $caught = $_.Exception.GetBaseException() }
    Assert-Case ($null -ne $caught) ('Expected failure ' + $Code)
    Assert-Case ($caught -is [DshMcpPwsh.McpException]) ('Expected McpException, received ' + $caught.GetType().FullName)
    Assert-Case ($caught.Code -eq $Code) ('Expected ' + $Code + ', received ' + $caught.Code)
}
function New-ProbeClient($Stream) { return [DshMcpPwsh.McpClient]::new($Stream, 8192, 16384, 1000) }
function Read-Frame([byte[]]$Bytes, [int]$Maximum) {
    $inputStream = [IO.MemoryStream]::new($Bytes, $false)
    $outputStream = [IO.MemoryStream]::new()
    $channel = [DshMcpPwsh.JsonLines]::new($inputStream, $outputStream, $Maximum)
    try { return $channel.Read([Threading.CancellationToken]::None, 1000, $false).GetAwaiter().GetResult() }
    finally { $channel.Dispose() }
}

Run-Case 'JSON keeps dates, large numbers, reserved keys and Unicode' {
    $value = [DshMcpPwsh.Json]::Object([DshMcpPwsh.Json]::Parse('{"__type":42,"date":"2026-12-06T00:00:00Z","legacy":"/Date(0)/","large":900719925474099312345,"text":"中文😀"}'))
    Assert-Case ($value['date'] -is [string]) 'ISO date changed type.'
    Assert-Case ($value['legacy'] -eq '/Date(0)/') 'Legacy date changed.'
    Assert-Case ($value['large'].Text -eq '900719925474099312345') 'Large number changed.'
    $roundtrip = [DshMcpPwsh.Json]::Encode($value)
    Assert-Case ($roundtrip.Contains('900719925474099312345') -and $roundtrip.Contains('中文😀')) 'JSON round trip changed content.'
}
Run-Case 'JSON rejects duplicate fields and malformed syntax' {
    foreach ($invalid in @('{"id":1,"id":2}', '{"a":01}', '{"a":1e}', '{"a":true,}', '{"a":[1,]}', '{"a":"\ud800"}', '{"a":NaN}', '{}{}')) {
        Expect-Code 'MCP_PWSH_PROTOCOL' { [DshMcpPwsh.Json]::Parse($invalid) }
    }
}
Run-Case 'JSON enforces a nesting limit' {
    $deep = '{"a":' + ('[' * 65) + '0' + (']' * 65) + '}'
    Expect-Code 'MCP_PWSH_PROTOCOL' { [DshMcpPwsh.Json]::Parse($deep) }
}
Run-Case 'frames count UTF8 bytes including LF at the exact boundary' {
    $line = '{"x":"中文😀"}'
    $bytes = [DshMcpPwsh.JsonLines]::Utf8.GetBytes($line + "`n")
    Assert-Case ((Read-Frame $bytes $bytes.Length) -eq $line) 'Exact frame limit failed.'
    Expect-Code 'MCP_PWSH_FRAME_LIMIT' { Read-Frame $bytes ($bytes.Length - 1) }
}
Run-Case 'frames reject malformed UTF8, CRLF and partial EOF' {
    Expect-Code 'MCP_PWSH_PROTOCOL' { Read-Frame ([byte[]]@(123,34,120,34,58,34,255,34,125,10)) 100 }
    Expect-Code 'MCP_PWSH_PROTOCOL' { Read-Frame ([DshMcpPwsh.JsonLines]::Utf8.GetBytes("{}`r`n")) 100 }
    Expect-Code 'MCP_PWSH_PROTOCOL' { Read-Frame ([DshMcpPwsh.JsonLines]::Utf8.GetBytes('{"x":1}')) 100 }
}
Run-Case 'frame deadlines cancel a pending read' {
    $channel = [DshMcpPwsh.JsonLines]::new([DshMcpPwsh.Tests.WaitingStream]::new(), [IO.MemoryStream]::new(), 100)
    try { Expect-Code 'MCP_PWSH_TIMEOUT' { $channel.Read([Threading.CancellationToken]::None, 25, $false).GetAwaiter().GetResult() } }
    finally { $channel.Dispose() }
}
Run-Case 'outgoing frame limits precede writes' {
    $outputStream = [IO.MemoryStream]::new()
    $channel = [DshMcpPwsh.JsonLines]::new([IO.MemoryStream]::new(), $outputStream, 6)
    try {
        Expect-Code 'MCP_PWSH_FRAME_LIMIT' { $channel.Write('{"long":true}', [Threading.CancellationToken]::None, 1000).GetAwaiter().GetResult() }
        Assert-Case ($outputStream.Length -eq 0) 'Oversized frame was partly written.'
    } finally { $channel.Dispose() }
}
Run-Case 'paths preserve case-sensitive identities and opaque Unicode names' {
    $upper = [DshMcpPwsh.McpPath]::ToolPath('Office', 'read/表:[]😀')
    $lower = [DshMcpPwsh.McpPath]::ToolPath('office', 'read/表:[]😀')
    Assert-Case ($upper -cne $lower) 'Case-distinct server names collided.'
    $parsed = [DshMcpPwsh.McpPath]::Parse($upper)
    Assert-Case ($parsed.Server -ceq 'Office' -and $parsed.Name -ceq 'read/表:[]😀') 'Opaque identifier changed.'
    Assert-Case ([DshMcpPwsh.McpPath]::Parse($upper.ToUpperInvariant()).Server -ceq 'Office') 'Hex path case changed the identifier.'
}
Run-Case 'paths reject traversal and invalid encoded identifiers' {
    foreach ($invalid in @('tools/../x', 'tools/s_0/t_61.json', 'tools/s_00/t_61.json', 'tools/s_ff/t_61.json', 'tools/s_61/t_62.json/extra', 'tools/s_61/../../x', 'C:\temp')) {
        Expect-Code 'MCP_PWSH_PATH' { [DshMcpPwsh.McpPath]::Parse($invalid) }
    }
    Assert-Case (([DshMcpPwsh.NativePipe]::ClientRights -band 4) -eq 0) 'Client rights grant create-instance access.'
    foreach ($invalid in @('\\server\pipe\name', 'dsh-mcp-a\other', 'dsh-mcp-..', 'other-name')) { Expect-Code 'MCP_PWSH_PROTOCOL' { [DshMcpPwsh.NativePipe]::ValidateName($invalid) } }
}
Run-Case 'client correlates fragmented replies and preserves raw arguments' {
    $stream = [DshMcpPwsh.Tests.MockStream]::new(); $client = New-ProbeClient $stream
    try {
        $arguments = '{"date":"2026-12-06T00:00:00Z","legacy":"/Date(0)/","large":900719925474099312345}'
        $reply = [DshMcpPwsh.Json]::Object($client.Invoke('Office', 'write', $arguments))
        Assert-Case ($reply['argumentsJson'] -ceq $arguments) 'Arguments were parsed or changed in the client.'
        Assert-Case ($reply['large'].Text -eq '900719925474099312345') 'Reply number changed.'
        Assert-Case ($reply['date'] -is [string]) 'Reply date changed type.'
    } finally { $client.Dispose() }
    Assert-Case $stream.Closed 'Client disposal left its stream open.'
}
Run-Case 'remote failures preserve identity without closing a valid connection' {
    $stream = [DshMcpPwsh.Tests.MockStream]::new(); $client = New-ProbeClient $stream
    try {
        $caught = $null
        try { $null = $client.Invoke('Office', 'denied', '{}') } catch { $caught = $_.Exception.GetBaseException() }
        Assert-Case ($caught.Code -eq 'APPROVAL_REJECTED' -and $caught.ErrorName -eq 'ApprovalError') 'Remote error identity changed.'
        $null = $client.Servers()
        Assert-Case (!$stream.Closed) 'An ordinary tool refusal closed the transport.'
    } finally { $client.Dispose() }
}
Run-Case 'invalid response identity closes the connection' {
    foreach ($field in @('WrongId', 'InvalidStatus')) {
        $stream = [DshMcpPwsh.Tests.MockStream]::new(); $stream.$field = $true; $client = New-ProbeClient $stream
        try { Expect-Code 'MCP_PWSH_PROTOCOL' { $client.Servers() }; Assert-Case $stream.Closed 'Malformed reply did not close the connection.' }
        finally { $client.Dispose() }
    }
}

$providerModule = Import-Module -Assembly ([DshMcpPwsh.McpProvider].Assembly) -PassThru
$stream = [DshMcpPwsh.Tests.MockStream]::new()
$client = New-ProbeClient $stream
$commandsModule = $null
try {
    New-PSDrive -Name mcp -PSProvider DshMcp -Root ([IO.Path]::DirectorySeparatorChar.ToString()) -Connection $client -Scope Global | Out-Null
    $commandsModule = New-Module -Name DshMcpPwshProbeCommands -ScriptBlock ([scriptblock]::Create($payload.providerCommands))
    Import-Module $commandsModule -Global
    Run-Case 'provider exposes tool and resource roots' {
        $roots = @(Get-ChildItem mcp:\)
        Assert-Case ($roots.Count -eq 2 -and $roots[0].Name -eq 'tools' -and $roots[1].Name -eq 'resources') 'Provider roots differ.'
    }
    Run-Case 'provider lists one metadata page without fetching schemas' {
        $servers = @(Get-ChildItem mcp:\tools)
        Assert-Case ($servers.Count -eq 2 -and $servers[0].Name -cne $servers[1].Name) 'Server identities collided.'
        $before = @($stream.Requests | Where-Object { $_['method'] -eq 'schema' }).Count
        $script:toolItems = @(Get-ChildItem $servers[0].Path -WarningAction SilentlyContinue)
        Assert-Case ($script:toolItems.Count -eq 2) 'Tool page differs.'
        $after = @($stream.Requests | Where-Object { $_['method'] -eq 'schema' }).Count
        Assert-Case ($after -eq $before) 'Directory enumeration fetched full schemas.'
    }
    Run-Case 'provider reads an exact schema with dynamic Raw' {
        $content = Get-Content -LiteralPath $script:toolItems[0].Path -Raw
        $schema = [DshMcpPwsh.Json]::Object([DshMcpPwsh.Json]::Parse($content))
        Assert-Case ($schema['name'] -ceq 'read/表:[]😀') 'Schema path did not retain the raw name.'
        Assert-Case ($schema['inputSchema']['description'] -is [string]) 'Schema date was converted.'
        Assert-Case (!(Test-Path ([DshMcpPwsh.McpPath]::DisplayPath([DshMcpPwsh.McpPath]::ToolPath('Office', 'missing'))))) 'Missing tool was reported as present.'
    }
    Run-Case 'provider supports navigation and joins' {
        Push-Location ([DshMcpPwsh.McpPath]::DisplayPath([DshMcpPwsh.McpPath]::ServerPath('Office', $false)))
        try {
            $joined = Join-Path (Get-Location).Path $script:toolItems[0].Name
            Assert-Case ((Get-Content -LiteralPath $joined -Raw).Contains('read/表:[]😀')) 'Relative provider navigation failed.'
            Set-Location ..
            Assert-Case ((Get-Location).Path -match 'tools$') 'Parent navigation failed.'
        } finally { Pop-Location }
    }
    Run-Case 'provider rejects mutations and recursive enumeration' {
        $path = $script:toolItems[0].Path
        foreach ($operation in @(
            { Set-Content -LiteralPath $path -Value 'changed' -ErrorAction Stop },
            { Add-Content -LiteralPath $path -Value 'changed' -ErrorAction Stop },
            { Clear-Content -LiteralPath $path -ErrorAction Stop },
            { Set-Item -LiteralPath $path -Value 'changed' -ErrorAction Stop },
            { Remove-Item -LiteralPath $path -ErrorAction Stop },
            { Rename-Item -LiteralPath $path -NewName 'changed' -ErrorAction Stop },
            { Get-ChildItem mcp:\ -Recurse -ErrorAction Stop }
        )) {
            $failed = $false
            try { & $operation | Out-Null } catch { $failed = $true }
            Assert-Case $failed 'A read-only provider operation was accepted.'
        }
        Assert-Case (@($stream.Requests | Where-Object { $_['method'] -eq 'invoke' }).Count -eq 0) 'Provider mutation dispatched a tool.'
    }
    Run-Case 'exported functions survive initialization and retain cursor and JSON data' {
        $page = Find-McpTool -Server Office -Query '表' -Cursor 'next-page'
        Assert-Case ($page.nextCursor -eq 'next-page' -and $page.tools[0].path.StartsWith('mcp:\')) 'Search page metadata is unavailable.'
        $raw = Invoke-McpTool -Server Office -Name write -ArgumentsJson '{"date":"2026-12-06T00:00:00Z"}' -AsJson
        Assert-Case ($raw.Contains('900719925474099312345') -and $raw.Contains('/Date(0)/')) 'AsJson changed values.'
        Assert-Case ((Get-McpToolSchema -Server Office -Name write).Contains('inputSchema')) 'Schema command is unavailable.'
    }
    Run-Case 'resource directories expose metadata without reading content' {
        $servers = @(Get-ChildItem mcp:\resources)
        $entries = @(Get-ChildItem $servers[0].Path -WarningAction SilentlyContinue)
        $metadata = Get-Content -LiteralPath $entries[0].Path -Raw
        Assert-Case ($metadata.Contains('doc://例/one?x=../two')) 'Resource URI was changed into a filesystem path.'
        Assert-Case (@($stream.Requests | Where-Object { $_['method'] -eq 'resource_read' }).Count -eq 0) 'Listing resources fetched their content.'
    }
    Run-Case 'resource commands keep cursors, templates and binary envelopes' {
        $page = Find-McpResource -Server Office -Cursor 'resource-next'
        Assert-Case ($page.nextCursor -eq 'resource-next') 'Resource cursor changed.'
        $templates = Find-McpResource -Server Office -Templates
        Assert-Case ($templates.resourceTemplates[0].uriTemplate -ceq 'doc://例/{id}') 'Resource template changed.'
        $binary = Get-McpResource -Server Office -Uri 'doc://例/one?x=../two'
        Assert-Case ($binary.contents[0].blob -eq 'AAEC' -and $binary.contents[0].uri -ceq 'doc://例/one?x=../two') 'Binary resource envelope changed.'
    }
} finally {
    Remove-PSDrive mcp -Scope Global -Force -ErrorAction SilentlyContinue
    if ($null -ne $commandsModule) { Remove-Module $commandsModule -Force -ErrorAction SilentlyContinue }
    Remove-Module $providerModule -Force -ErrorAction SilentlyContinue
    $client.Dispose()
}
Run-Case 'drive removal closes its owned connection' { Assert-Case $stream.Closed 'Removed drive retained an open connection.' }
Write-Output ('PASS mcp-pwsh scripts: ' + $script:passed + ' cases')
