/** Fixed MTA UI Automation worker; trusted startup settings and the host own budgets and process lifetime. */
export const WINDOWS_UIA_POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$script:uiaSnapshot = $null
$script:uiaSessionId = [Guid]::NewGuid().ToString('N')
$script:uiaGeneration = 0L
$script:uiaWalker = $null
$script:uiaCache = $null
$script:mutationStarted = $false

function Fail-Uia($code, $message) {
    $failure = New-Object System.InvalidOperationException($message)
    $failure.Data['desktopCode'] = $code
    throw $failure
}

function Assert-UiaFields($value, $required, $optional = @()) {
    if ($null -eq $value -or $value -isnot [pscustomobject]) {
        Fail-Uia 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected a JSON object.'
    }
    foreach ($field in $required) {
        if ($null -eq $value.PSObject.Properties[$field]) {
            Fail-Uia 'WINDOWS_DESKTOP_INVALID_ARGS' ('Missing field: ' + $field)
        }
    }
    foreach ($property in $value.PSObject.Properties) {
        if ($property.Name -cnotin ($required + $optional)) {
            Fail-Uia 'WINDOWS_DESKTOP_INVALID_ARGS' 'Unexpected UI Automation request field.'
        }
    }
}

function Assert-UiaText($value, $maximum, $allowEmpty = $false) {
    if ($value -isnot [string] -or $value.Length -gt $maximum -or $value.IndexOf([char]0) -ge 0 -or (!$allowEmpty -and $value.Length -eq 0)) {
        Fail-Uia 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected bounded text without NUL characters.'
    }
}

function Initialize-UiaProtocol {
    $compilation = @{}
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        $compilation.ReferencedAssemblies = @('System.Runtime.Serialization.dll', 'System.Xml.dll')
    }
    Add-Type @compilation -TypeDefinition @'
using System;
using System.Globalization;
using System.IO;
using System.Management.Automation;
using System.Runtime.InteropServices;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Xml;
public static class DshWindowsUiaInterop {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    public static IntPtr ParseHandle(string value) {
        bool hex = value.StartsWith("0x", StringComparison.Ordinal);
        string digits = hex ? value.Substring(2) : value;
        if (digits.Length == 0 || digits.Length > (hex ? 16 : 20)) throw new FormatException("Invalid window handle.");
        foreach (char character in digits) {
            bool valid = character >= '0' && character <= '9';
            if (hex) valid = valid || (character >= 'a' && character <= 'f') || (character >= 'A' && character <= 'F');
            if (!valid) throw new FormatException("Invalid window handle.");
        }
        ulong pointer;
        if (!UInt64.TryParse(digits, hex ? NumberStyles.AllowHexSpecifier : NumberStyles.None, CultureInfo.InvariantCulture, out pointer) ||
            pointer == 0 || (IntPtr.Size == 4 && pointer > UInt32.MaxValue)) throw new FormatException("Invalid window handle.");
        return IntPtr.Size == 4 ? new IntPtr(unchecked((int)pointer)) : new IntPtr(unchecked((long)pointer));
    }
    public static string FormatHandle(IntPtr value) {
        ulong pointer = IntPtr.Size == 4 ? unchecked((uint)value.ToInt32()) : unchecked((ulong)value.ToInt64());
        return "0x" + pointer.ToString("x", CultureInfo.InvariantCulture);
    }

    // Keep the bootstrap's strict UTF-8 TextReader, including any buffered request bytes.
    public static string ReadLine(TextReader reader, int maxBytes) {
        StringBuilder line = new StringBuilder();
        int bytes = 0;
        bool highSurrogate = false;
        for (;;) {
            int next = reader.Read();
            if (next < 0) {
                if (line.Length != 0) throw new FormatException("Incomplete UIA request frame.");
                return null;
            }
            char character = (char)next;
            bytes += character <= 0x7f ? 1 : character <= 0x7ff ? 2 :
                Char.IsLowSurrogate(character) && highSurrogate ? 1 : 3;
            highSurrogate = Char.IsHighSurrogate(character);
            if (bytes > maxBytes) throw new FormatException("UIA request exceeded maxRequestBytes.");
            if (character == '\n') return line.ToString();
            line.Append(character);
        }
    }

    // Framework JSON decoding preserves date-looking values as strings on PowerShell 5.1 and 7.
    public static object ParseJson(string json) {
        XmlDictionaryReaderQuotas quotas = new XmlDictionaryReaderQuotas();
        XmlDictionaryReaderQuotas.Max.CopyTo(quotas);
        quotas.MaxDepth = 16;
        using (XmlDictionaryReader reader = JsonReaderWriterFactory.CreateJsonReader(Encoding.UTF8.GetBytes(json), quotas)) {
            XmlDocument document = new XmlDocument();
            document.Load(reader);
            return JsonValue(document.DocumentElement);
        }
    }
    private static object JsonValue(XmlElement element) {
        switch (element.GetAttribute("type")) {
            case "object":
                PSObject value = new PSObject();
                if (element.HasAttribute("__type")) value.Properties.Add(new PSNoteProperty("__type", element.GetAttribute("__type")));
                foreach (XmlElement child in element.ChildNodes) {
                    string name = child.HasAttribute("item") ? child.GetAttribute("item") : child.LocalName;
                    value.Properties.Add(new PSNoteProperty(name, JsonValue(child)));
                }
                return value;
            case "array":
                object[] items = new object[element.ChildNodes.Count];
                int index = 0;
                foreach (XmlElement child in element.ChildNodes) items[index++] = JsonValue(child);
                return items;
            case "string": return element.InnerText;
            case "number":
                long integer;
                if (Int64.TryParse(element.InnerText, NumberStyles.Integer, CultureInfo.InvariantCulture, out integer)) return integer;
                return Double.Parse(element.InnerText, NumberStyles.Float, CultureInfo.InvariantCulture);
            case "boolean": return element.InnerText == "true";
            case "null": return null;
            default: throw new FormatException("Unsupported JSON value.");
        }
    }
}
'@
}

function Initialize-UiaDesktop {
    if ($null -ne $script:uiaWalker) { return }
    try {
        if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows UI Automation is unavailable.' }
        if ([Threading.Thread]::CurrentThread.ApartmentState -ne [Threading.ApartmentState]::MTA) { throw 'UI Automation requires MTA.' }
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
        $cache = New-Object System.Windows.Automation.CacheRequest
        $cache.TreeScope = [Windows.Automation.TreeScope]::Element
        $cache.AutomationElementMode = [Windows.Automation.AutomationElementMode]::Full
        foreach ($property in @(
            [Windows.Automation.AutomationElement]::NameProperty,
            [Windows.Automation.AutomationElement]::AutomationIdProperty,
            [Windows.Automation.AutomationElement]::ClassNameProperty,
            [Windows.Automation.AutomationElement]::ControlTypeProperty,
            [Windows.Automation.AutomationElement]::IsEnabledProperty,
            [Windows.Automation.AutomationElement]::IsOffscreenProperty,
            [Windows.Automation.AutomationElement]::IsPasswordProperty,
            [Windows.Automation.AutomationElement]::BoundingRectangleProperty,
            [Windows.Automation.AutomationElement]::ProcessIdProperty,
            [Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty,
            [Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty
        )) { $cache.Add($property) }
        $script:uiaCache = $cache
        $script:uiaWalker = [Windows.Automation.TreeWalker]::ControlViewWalker
    } catch {
        Fail-Uia 'WINDOWS_DESKTOP_UNAVAILABLE' 'Managed UI Automation could not initialize. Use built-in Windows PowerShell 5.1 in the interactive Windows session.'
    }
}

function Get-UiaRoot($handle) {
    if ($null -eq $handle) { $window = [DshWindowsUiaInterop]::GetForegroundWindow() }
    else { $window = [DshWindowsUiaInterop]::ParseHandle($handle) }
    [uint32]$processId = 0
    if ($window -eq [IntPtr]::Zero -or ![DshWindowsUiaInterop]::IsWindow($window) -or
        [DshWindowsUiaInterop]::GetWindowThreadProcessId($window, [ref]$processId) -eq 0 -or $processId -eq 0) {
        Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The requested window or its process is no longer available.'
    }
    $element = [Windows.Automation.AutomationElement]::FromHandle($window).GetUpdatedCache($script:uiaCache)
    if ($element.Cached.ProcessId -ne $processId) {
        Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The window changed while its element was acquired.'
    }
    return @{ element = $element; handle = [DshWindowsUiaInterop]::FormatHandle($window); processId = $processId }
}

function Get-UiaFirstChild($element) { return $script:uiaWalker.GetFirstChild($element, $script:uiaCache) }
function Get-UiaNextSibling($element) { return $script:uiaWalker.GetNextSibling($element, $script:uiaCache) }

function Read-UiaElement($element) {
    $cached = $element.Cached
    $rect = $cached.BoundingRectangle
    if ($rect.IsEmpty) { $bounds = @{ left = 0; top = 0; width = 0; height = 0 } }
    else {
        foreach ($coordinate in @($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)) {
            if ([double]::IsNaN($coordinate) -or [double]::IsInfinity($coordinate)) {
                Fail-Uia 'WINDOWS_DESKTOP_OPERATION_FAILED' 'The UI Automation provider returned non-finite bounds.'
            }
        }
        $left = [Math]::Floor($rect.Left)
        $top = [Math]::Floor($rect.Top)
        $width = [Math]::Ceiling($rect.Right) - $left
        $height = [Math]::Ceiling($rect.Bottom) - $top
        if ($left -lt [int]::MinValue -or $left -gt [int]::MaxValue -or $top -lt [int]::MinValue -or $top -gt [int]::MaxValue -or
            $width -lt 0 -or $width -gt [uint32]::MaxValue -or $height -lt 0 -or $height -gt [uint32]::MaxValue) {
            Fail-Uia 'WINDOWS_DESKTOP_OPERATION_FAILED' 'The UI Automation provider returned invalid bounds.'
        }
        $bounds = @{ left = [int]$left; top = [int]$top; width = [uint32]$width; height = [uint32]$height }
    }
    $patterns = New-Object 'System.Collections.Generic.List[string]'
    foreach ($entry in @(
        @{ property = [Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty; name = 'invoke' },
        @{ property = [Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty; name = 'value' }
    )) {
        $available = $element.GetCachedPropertyValue($entry.property)
        if ($available -isnot [bool]) { Fail-Uia 'WINDOWS_DESKTOP_OPERATION_FAILED' 'The UI Automation provider returned invalid pattern availability.' }
        if ($available) { $patterns.Add($entry.name) }
    }
    if ($cached.ControlType.Id -lt 0 -or $cached.ProcessId -lt 0) {
        Fail-Uia 'WINDOWS_DESKTOP_OPERATION_FAILED' 'The UI Automation provider returned an invalid control type or process ID.'
    }
    return @{
        processId = $cached.ProcessId
        node = [ordered]@{
            id = ''; name = [string]$cached.Name; automationId = [string]$cached.AutomationId; className = [string]$cached.ClassName
            controlType = $cached.ControlType.Id; enabled = $cached.IsEnabled; offscreen = $cached.IsOffscreen; password = $cached.IsPassword
            bounds = $bounds; patterns = $patterns.ToArray()
        }
    }
}

function Assert-UiaTarget($snapshot, $target) {
    $window = [DshWindowsUiaInterop]::ParseHandle($snapshot.window.handle)
    [uint32]$processId = 0
    if (![DshWindowsUiaInterop]::IsWindow($window) -or
        [DshWindowsUiaInterop]::GetWindowThreadProcessId($window, [ref]$processId) -eq 0 -or $processId -ne $snapshot.window.processId) {
        Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The snapshot window or its process changed.'
    }
    $root = [Windows.Automation.AutomationElement]::FromHandle($window)
    if (![Windows.Automation.Automation]::Compare($snapshot.root, $root) -or $target.element.Current.ProcessId -ne $target.processId) {
        Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The retained window or element was replaced.'
    }
    $candidate = $target.element
    for ($depth = 0; $depth -le $settings.uia.maxDepth; $depth++) {
        if ($null -eq $candidate) { break }
        if ([Windows.Automation.Automation]::Compare($snapshot.root, $candidate)) { return }
        if ($depth -lt $settings.uia.maxDepth) { $candidate = $script:uiaWalker.GetParent($candidate) }
    }
    Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The retained element is no longer inside the selected window.'
}

function Invoke-UiaPattern($element, $writing, $value) {
    if (!$element.Current.IsEnabled) { Fail-Uia 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION' 'The selected control is disabled.' }
    $pattern = $null
    if ($writing) { $patternId = [Windows.Automation.ValuePattern]::Pattern }
    else { $patternId = [Windows.Automation.InvokePattern]::Pattern }
    if (!$element.TryGetCurrentPattern($patternId, [ref]$pattern)) {
        Fail-Uia 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION' 'The selected control does not currently support this pattern.'
    }
    if ($writing -and $pattern.Current.IsReadOnly) {
        Fail-Uia 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION' 'The selected control is read-only.'
    }
    $script:mutationStarted = $true
    if ($writing) { $pattern.SetValue($value) } else { $pattern.Invoke() }
}

function Add-UiaReason($result, $reason) {
    $result.truncated = $true
    if ($reason -cnotin $result.reasons) { $result.reasons += $reason }
}

function Limit-UiaText($value, $result) {
    if ($value.Length -le $settings.maxTextChars) { return $value }
    $length = [int]$settings.maxTextChars
    if ($length -gt 0 -and [char]::IsHighSurrogate($value[$length - 1])) { $length-- }
    Add-UiaReason $result 'max_text_chars'
    return $value.Substring(0, $length)
}

function Get-UiaResultBytes($result, $nodeBytes, $count) {
    $metadata = @{ snapshotId = $result.snapshotId; windowHandle = $result.windowHandle; processId = $result.processId
        nodes = [object[]]@(); truncated = $result.truncated; reasons = [string[]]$result.reasons }
    $json = ConvertTo-Json -InputObject @{ value = $metadata } -Depth 16 -Compress
    return [Text.Encoding]::UTF8.GetByteCount($json) + $nodeBytes + [Math]::Max(0, $count - 1)
}

function Get-UiaSnapshot($arguments) {
    Assert-UiaFields $arguments @() @('windowHandle')
    $handle = $null
    if ($null -ne $arguments.PSObject.Properties['windowHandle']) {
        Assert-UiaText $arguments.windowHandle 20
        try { [void][DshWindowsUiaInterop]::ParseHandle($arguments.windowHandle) }
        catch { Fail-Uia 'WINDOWS_DESKTOP_INVALID_ARGS' 'windowHandle must be a nonzero decimal or 0x hexadecimal pointer.' }
        $handle = $arguments.windowHandle
    }
    $script:uiaSnapshot = $null
    if ($script:uiaGeneration -eq [long]::MaxValue) { Fail-Uia 'WINDOWS_DESKTOP_OPERATION_FAILED' 'The UI Automation generation counter was exhausted.' }
    $script:uiaGeneration++
    $snapshotId = $script:uiaSessionId + '.' + $script:uiaGeneration
    $started = [Diagnostics.Stopwatch]::GetTimestamp()
    $window = Get-UiaRoot $handle
    $result = [ordered]@{ snapshotId = $snapshotId; windowHandle = $window.handle; processId = $window.processId
        nodes = [object[]]@(); truncated = $false; reasons = [string[]]@() }
    $nodes = New-Object 'System.Collections.Generic.List[object]'
    $nodeSizes = New-Object 'System.Collections.Generic.List[int]'
    $targets = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([StringComparer]::Ordinal)
    $work = New-Object 'System.Collections.Generic.Stack[object]'
    $work.Push(@{ kind = 'visit'; element = $window.element; parentId = $null; depth = 0; siblings = $false })
    $scanned = 0
    $nodeBytes = 0L
    $budget = [int]$settings.maxResultBytes - 512
    while ($work.Count -gt 0) {
        if ($scanned -eq $settings.uia.maxScanNodes) { Add-UiaReason $result 'max_scan_nodes'; break }
        $visit = $work.Pop()
        switch ($visit.kind) {
            'child' { $visit.element = Get-UiaFirstChild $visit.element }
            'sibling' { $visit.element = Get-UiaNextSibling $visit.element }
        }
        if ($null -eq $visit.element) { continue }
        $scanned++
        $read = Read-UiaElement $visit.element
        $node = $read.node
        $parentId = $visit.parentId
        if ($visit.depth -eq 0 -or $node.name.Length -gt 0 -or $node.automationId.Length -gt 0 -or $node.patterns.Count -gt 0 -or $node.controlType -eq 50020) {
            if ($nodes.Count -eq $settings.uia.maxNodes) { Add-UiaReason $result 'max_nodes'; break }
            foreach ($field in @('name', 'automationId', 'className')) { $node[$field] = Limit-UiaText $node[$field] $result }
            $elementId = $snapshotId + '.' + $scanned
            $node.id = $elementId
            if ($null -ne $parentId) { $node.parentId = $parentId }
            $bytes = [Text.Encoding]::UTF8.GetByteCount((ConvertTo-Json -InputObject $node -Depth 16 -Compress))
            $nodeBytes += $bytes
            $nodeSizes.Add($bytes)
            $nodes.Add($node)
            $targets.Add($elementId, @{ element = $visit.element; processId = $read.processId })
            $parentId = $elementId
            if ((Get-UiaResultBytes $result $nodeBytes $nodes.Count) -gt $budget) { Add-UiaReason $result 'max_result_bytes'; break }
        }
        if ($visit.siblings) { $work.Push(@{ kind = 'sibling'; element = $visit.element; parentId = $visit.parentId; depth = $visit.depth; siblings = $true }) }
        if ($visit.depth -eq $settings.uia.maxDepth) { Add-UiaReason $result 'max_depth' }
        else { $work.Push(@{ kind = 'child'; element = $visit.element; parentId = $parentId; depth = $visit.depth + 1; siblings = $true }) }
    }
    while ((Get-UiaResultBytes $result $nodeBytes $nodes.Count) -gt $budget) {
        Add-UiaReason $result 'max_result_bytes'
        if ($nodes.Count -eq 0) { Fail-Uia 'WINDOWS_DESKTOP_OUTPUT_LIMIT' 'Snapshot metadata exceeds maxResultBytes.' }
        $last = $nodes.Count - 1
        [void]$targets.Remove($nodes[$last].id)
        $nodeBytes -= $nodeSizes[$last]
        $nodeSizes.RemoveAt($last)
        $nodes.RemoveAt($last)
    }
    $result.nodes = $nodes.ToArray()
    $script:uiaSnapshot = @{ id = $snapshotId; started = $started; root = $window.element; window = $window; targets = $targets }
    return $result
}

function Invoke-UiaAction($arguments, $writing) {
    $fields = @('snapshotId', 'elementId')
    if ($writing) { $fields += 'value' }
    Assert-UiaFields $arguments $fields
    if (!$settings.enableMutations) { Fail-Uia 'WINDOWS_DESKTOP_INVALID_ARGS' 'UI Automation mutations are disabled.' }
    Assert-UiaText $arguments.snapshotId 256
    Assert-UiaText $arguments.elementId 256
    if ($writing) { Assert-UiaText $arguments.value $settings.maxTextChars $true }
    $snapshot = $script:uiaSnapshot
    if ($null -eq $snapshot) { Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'Read a new UI Automation snapshot before acting.' }
    $elapsed = ([Diagnostics.Stopwatch]::GetTimestamp() - $snapshot.started) * 1000.0 / [Diagnostics.Stopwatch]::Frequency
    if ($elapsed -ge $settings.uia.snapshotTtlMs) {
        $script:uiaSnapshot = $null
        Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The UI Automation snapshot expired; read it again.'
    }
    if ($snapshot.id -cne $arguments.snapshotId -or !$snapshot.targets.ContainsKey($arguments.elementId)) {
        Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The element does not belong to the retained snapshot.'
    }
    $script:uiaSnapshot = $null
    $target = $snapshot.targets[$arguments.elementId]
    Assert-UiaTarget $snapshot $target
    Invoke-UiaPattern $target.element $writing $arguments.value
    return @{ completed = $true }
}

function Get-UiaFailure($error) {
    $exception = $error.Exception.GetBaseException()
    if ($script:mutationStarted) {
        return @{ code = 'WINDOWS_DESKTOP_OPERATION_FAILED'; message = 'The UI Automation action failed after dispatch. Its effect is unknown; inspect the target before retrying.' }
    }
    $code = $exception.Data['desktopCode']
    if ($null -ne $code) { return @{ code = $code; message = $exception.Message } }
    switch ($exception.HResult) {
        -2147220991 { return @{ code = 'WINDOWS_DESKTOP_STALE_ELEMENT'; message = 'The retained UI Automation element is no longer available.' } }
        -2147220992 { return @{ code = 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'; message = 'The selected control is disabled.' } }
        -2147220988 { return @{ code = 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'; message = 'The selected control does not support this operation.' } }
        -2147467262 { return @{ code = 'WINDOWS_DESKTOP_UNSUPPORTED_ACTION'; message = 'The selected control does not expose the requested pattern.' } }
        -2147024891 { return @{ code = 'WINDOWS_DESKTOP_ACCESS_DENIED'; message = 'Windows denied access to the requested UI Automation element.' } }
        -2146233083 { return @{ code = 'WINDOWS_DESKTOP_TIMEOUT'; message = 'The UI Automation provider timed out.' } }
        default { return @{ code = 'WINDOWS_DESKTOP_OPERATION_FAILED'; message = 'The UI Automation operation failed. Inspect the target application and read a new snapshot.' } }
    }
}

function Invoke-UiaOperation($request) {
    Initialize-UiaDesktop
    switch -CaseSensitive ($request.operation) {
        'uia_capabilities' { Assert-UiaFields $request.args @(); return @{ uia = $true } }
        'uia_snapshot' { return Get-UiaSnapshot $request.args }
        'uia_invoke' { return Invoke-UiaAction $request.args $false }
        'uia_set_value' { return Invoke-UiaAction $request.args $true }
        default { Fail-Uia 'WINDOWS_DESKTOP_INVALID_ARGS' 'Unsupported UI Automation operation.' }
    }
}

function Write-UiaEnvelope($envelope) {
    $encoded = ConvertTo-Json -InputObject $envelope -Depth 16 -Compress
    if (([Text.Encoding]::UTF8.GetByteCount($encoded) + 1) -gt $settings.maxResultBytes) {
        $script:uiaSnapshot = $null
        $encoded = ConvertTo-Json -InputObject @{ id = $envelope.id; ok = $false; error = @{
            code = 'WINDOWS_DESKTOP_OUTPUT_LIMIT'; message = 'UI Automation response exceeded maxResultBytes.'
        } } -Compress
        if (([Text.Encoding]::UTF8.GetByteCount($encoded) + 1) -gt $settings.maxResultBytes) { throw 'UIA response envelope exceeds maxResultBytes.' }
    }
    [Console]::Out.Write($encoded + [char]10)
    [Console]::Out.Flush()
}

Initialize-UiaProtocol

# UIA request loop.
try {
    while ($null -ne ($line = [DshWindowsUiaInterop]::ReadLine([Console]::In, $settings.maxRequestBytes))) {
        try { $request = [DshWindowsUiaInterop]::ParseJson($line) }
        catch { throw 'Invalid UI Automation request JSON.' }
        Assert-UiaFields $request @('id', 'operation', 'args', 'limits')
        Assert-UiaText $request.id 128
        Assert-UiaText $request.operation 64
        $script:mutationStarted = $false
        try {
            $value = Invoke-UiaOperation $request
            $envelope = @{ id = $request.id; ok = $true; value = $value }
        } catch {
            $envelope = @{ id = $request.id; ok = $false; error = Get-UiaFailure $_ }
        }
        Write-UiaEnvelope $envelope
    }
} finally {
    $script:uiaSnapshot = $null
    $script:uiaWalker = $null
    $script:uiaCache = $null
}
`
