/** Fixed STA worker program. The host initializes UTF-8 stdin before bootstrap and owns deadlines and disposal. */
export const WINDOWS_DESKTOP_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$script:documents = @{}
$script:mutationStarted = $false

function ConvertFrom-DesktopJson($line) {
    if ($script:jsonStringDates) { return ,(ConvertFrom-Json -InputObject $line -DateKind String -NoEnumerate) }
    return ,([DshWindowsDesktopNative]::ParseJson($line))
}

function Fail-Desktop($code, $message) {
    $failure = New-Object System.InvalidOperationException($message)
    $failure.Data['desktopCode'] = $code
    throw $failure
}

function Assert-Fields($value, $required, $optional = @()) {
    if ($null -eq $value -or $value -isnot [pscustomobject]) {
        Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected a JSON object.'
    }
    foreach ($field in $required) {
        if ($null -eq $value.PSObject.Properties[$field]) {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' ('Missing field: ' + $field)
        }
    }
    foreach ($property in $value.PSObject.Properties) {
        if ($property.Name -cnotin ($required + $optional)) {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Unexpected request field.'
        }
    }
}

function Assert-Text($value, $maximum, $allowEmpty = $false) {
    if ($value -isnot [string] -or $value.Length -gt $maximum -or $value.IndexOf([char]0) -ge 0 -or (!$allowEmpty -and $value.Length -eq 0)) {
        Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected bounded text without NUL characters.'
    }
}

function Assert-Limits($limits) {
    Assert-Fields $limits @('maxItems', 'maxCells', 'maxTextChars', 'maxResultBytes')
    foreach ($property in $limits.PSObject.Properties) {
        if (($property.Value -isnot [int] -and $property.Value -isnot [long]) -or $property.Value -lt 1 -or $property.Value -gt [int]::MaxValue) {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Limits must be positive 32-bit integers.'
        }
    }
}

function Initialize-DesktopInterop {
    if ($null -ne ('DshWindowsDesktopNative' -as [type])) { return }
    $compilation = @{}
    # Core supplies framework references by default; Windows PowerShell adds these to its default references.
    if ($PSVersionTable.PSEdition -eq 'Desktop') { $compilation.ReferencedAssemblies = @('System.Runtime.Serialization.dll', 'System.Xml.dll') }
    Add-Type @compilation -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Management.Automation;
using System.Runtime.InteropServices;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Xml;
public static class DshWindowsDesktopNative {
    // Preserve JSON strings, including ISO and legacy date text, on every supported PowerShell edition.
    public static object ParseJson(string json) {
        XmlDictionaryReaderQuotas quotas = new XmlDictionaryReaderQuotas();
        XmlDictionaryReaderQuotas.Max.CopyTo(quotas);
        // Host input bytes are bounded; the fixed request schema needs fewer than 16 levels.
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
                if (element.HasAttribute("__type")) {
                    value.Properties.Add(new PSNoteProperty("__type", element.GetAttribute("__type")));
                }
                foreach (XmlElement child in element.ChildNodes) {
                    string name = child.HasAttribute("item") ? child.GetAttribute("item") : child.LocalName;
                    value.Properties.Add(new PSNoteProperty(name, JsonValue(child)));
                }
                return value;
            case "array":
                object[] items = new object[element.ChildNodes.Count];
                int index = 0;
                foreach (XmlElement child in element.ChildNodes) { items[index++] = JsonValue(child); }
                return items;
            case "string": return element.InnerText;
            case "number":
                long integer;
                if (Int64.TryParse(element.InnerText, NumberStyles.Integer, CultureInfo.InvariantCulture, out integer)) { return integer; }
                return Double.Parse(element.InnerText, NumberStyles.Float, CultureInfo.InvariantCulture);
            case "boolean": return element.InnerText == "true";
            case "null": return null;
            default: throw new FormatException("Unsupported JSON value.");
        }
    }
    [DllImport("oleaut32.dll", PreserveSig = false)]
    private static extern void GetActiveObject(ref Guid clsid, IntPtr reserved, [MarshalAs(UnmanagedType.IUnknown)] out object result);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLengthW(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr window, StringBuilder text, int count);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    public static object Active(Guid clsid) {
        object result;
        GetActiveObject(ref clsid, IntPtr.Zero, out result);
        return result;
    }
    public static Dictionary<string, object> Foreground(int maxChars) {
        IntPtr window = GetForegroundWindow();
        uint processId = 0;
        int length = GetWindowTextLengthW(window);
        int capacity = Math.Min(length, maxChars);
        StringBuilder text = new StringBuilder(capacity + 1);
        GetWindowTextW(window, text, capacity + 1);
        GetWindowThreadProcessId(window, out processId);
        string title = text.ToString();
        bool truncated = length > maxChars;
        if (title.Length > 0 && Char.IsHighSurrogate(title[title.Length - 1])) {
            title = title.Substring(0, title.Length - 1);
            truncated = true;
        }
        return new Dictionary<string, object> {
            { "windowHandle", window.ToInt64().ToString() },
            { "processId", processId }, { "title", title },
            { "titleTruncated", truncated }
        };
    }
}
'@
}

function Get-OfficeClsid($application) {
    $progIds = @{ excel = 'Excel.Application'; word = 'Word.Application'; outlook = 'Outlook.Application' }
    if (!$progIds.ContainsKey($application)) { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Unsupported Office application.' }
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry64, [Microsoft.Win32.RegistryView]::Registry32)) {
        $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::ClassesRoot, $view)
        try {
            $key = $registry.OpenSubKey(($progIds[$application] + '\CLSID'), $false)
            if ($null -eq $key) { continue }
            try {
                $clsid = [Guid]::Empty
                if ([Guid]::TryParse([string]$key.GetValue(''), [ref]$clsid)) { return $clsid }
            } finally { $key.Dispose() }
        } finally { $registry.Dispose() }
    }
    return $null
}

function Get-ActiveOffice($application) {
    $clsid = Get-OfficeClsid $application
    if ($null -eq $clsid) { Fail-Desktop 'WINDOWS_DESKTOP_NOT_RUNNING' 'The requested classic Office application is not registered.' }
    Initialize-DesktopInterop
    try { return ,([DshWindowsDesktopNative]::Active($clsid)) }
    catch {
        if ($_.Exception.GetBaseException().HResult -eq -2147221021) {
            Fail-Desktop 'WINDOWS_DESKTOP_NOT_RUNNING' 'No running Office instance is available through ROT. Open the document, switch focus away from Office, and list documents again.'
        }
        Fail-Desktop 'WINDOWS_DESKTOP_OPERATION_FAILED' 'Could not attach to Office. It may be busy or running in another user session or permission level.'
    }
}

function Release-DesktopCom($value) {
    if ($null -ne $value -and [Runtime.InteropServices.Marshal]::IsComObject($value)) {
        try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($value) }
        catch { [Console]::Error.WriteLine('Could not release an Office reference; worker disposal will reclaim it.') }
    }
}

function Clear-DesktopDocuments($application) {
    foreach ($key in @($script:documents.Keys)) {
        $entry = $script:documents[$key]
        if ($null -eq $application -or $entry.application -ceq $application) {
            $script:documents.Remove($key)
            Release-DesktopCom $entry.document
        }
    }
}

function Get-DesktopDocument($documentId, $application) {
    Assert-Text $documentId 64
    if (!$script:documents.ContainsKey($documentId) -or $script:documents[$documentId].application -cne $application) {
        Fail-Desktop 'WINDOWS_DESKTOP_STALE_DOCUMENT' 'Document reference is unavailable. List documents again before continuing.'
    }
    $entry = $script:documents[$documentId]
    try { [void]$entry.document.Name }
    catch {
        $script:documents.Remove($documentId)
        Release-DesktopCom $entry.document
        Fail-Desktop 'WINDOWS_DESKTOP_STALE_DOCUMENT' 'The document is closed or unavailable. List documents again before continuing.'
    }
    return $entry
}

function Get-DesktopDocuments($arguments, $limits) {
    Assert-Fields $arguments @('application')
    if ($arguments.application -cnotin @('excel', 'word')) { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'List supports Excel or Word.' }
    $application = $arguments.application
    Clear-DesktopDocuments $application
    $office = $null
    $collection = $null
    $items = New-Object 'System.Collections.Generic.List[object]'
    try {
        $office = Get-ActiveOffice $application
        if ($application -ceq 'excel') { $collection = $office.Workbooks } else { $collection = $office.Documents }
        $count = [int]$collection.Count
        for ($index = 1; $index -le [Math]::Min($count, $limits.maxItems); $index++) {
            $document = $collection.Item($index)
            $retained = $false
            try {
                $id = [Guid]::NewGuid().ToString('D')
                $path = $null
                if (![string]::IsNullOrEmpty([string]$document.Path)) { $path = [string]$document.FullName }
                $item = @{ id = $id; name = [string]$document.Name; path = $path; saved = [bool]$document.Saved }
                $script:documents[$id] = @{ application = $application; document = $document }
                $retained = $true
                $items.Add($item)
            } finally { if (!$retained) { Release-DesktopCom $document } }
        }
        return @{ application = $application; documents = $items.ToArray(); truncated = $count -gt $limits.maxItems }
    } catch {
        Clear-DesktopDocuments $application
        throw
    } finally {
        Release-DesktopCom $collection
        Release-DesktopCom $office
    }
}

function Convert-ExcelColumn($letters) {
    $column = 0
    foreach ($character in $letters.ToUpperInvariant().ToCharArray()) { $column = $column * 26 + [int]$character - 64 }
    return $column
}

function Get-ExcelArea($range, $maxCells) {
    Assert-Text $range 40
    $match = [regex]::Match($range, '\A\$?([a-zA-Z]{1,3})\$?([1-9][0-9]{0,6})(?::\$?([a-zA-Z]{1,3})\$?([1-9][0-9]{0,6}))?\z')
    if (!$match.Success) { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected one bounded A1 cell or rectangular range.' }
    $left = Convert-ExcelColumn $match.Groups[1].Value
    $top = [int]$match.Groups[2].Value
    $right = $left
    $bottom = $top
    if ($match.Groups[3].Success) {
        $right = Convert-ExcelColumn $match.Groups[3].Value
        $bottom = [int]$match.Groups[4].Value
    }
    $cells = ([long]$right - $left + 1) * ([long]$bottom - $top + 1)
    if ($right -lt $left -or $bottom -lt $top -or $right -gt 16384 -or $bottom -gt 1048576 -or $cells -gt $maxCells) {
        Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Range is outside Excel or exceeds the configured cell limit.'
    }
    return @{ rows = $bottom - $top + 1; columns = $right - $left + 1; cells = $cells }
}

function Convert-DesktopCell($value, $maxTextChars, $writing) {
    if ($null -eq $value -or $value -is [DBNull]) { return $null }
    if ($value -is [string]) {
        if ($writing) { Assert-Text $value $maxTextChars $true }
        elseif ($value.Length -gt $maxTextChars) { Fail-Desktop 'WINDOWS_DESKTOP_OUTPUT_LIMIT' 'A cell exceeds the configured text limit. Request a smaller value through another document tool.' }
        if ($writing -and $value -match '^[\s\x00-\x1f]*[=+@-]') {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Formula-like strings are not allowed; supply literal values.'
        }
        return $value
    }
    if ($value -is [bool]) { return $value }
    if ($value -is [byte] -or $value -is [int16] -or $value -is [int] -or $value -is [long] -or $value -is [double] -or $value -is [decimal]) {
        if ([double]::IsNaN([double]$value) -or [double]::IsInfinity([double]$value)) { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Cell numbers must be finite.' }
        return $value
    }
    if ($writing) { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Cells must contain JSON scalar values or null.' }
    Fail-Desktop 'WINDOWS_DESKTOP_OPERATION_FAILED' 'Excel returned a cell value that cannot be represented as a JSON scalar.'
}

function Invoke-ExcelRange($arguments, $limits, $writing) {
    $fields = @('documentId', 'sheet', 'range')
    if ($writing) { $fields += 'values' }
    Assert-Fields $arguments $fields
    Assert-Text $arguments.sheet 31
    $area = Get-ExcelArea $arguments.range $limits.maxCells
    $matrix = $null
    if ($writing) {
        if ($arguments.values -isnot [array] -or $arguments.values.Length -ne $area.rows) { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Values must match the requested range dimensions.' }
        $matrix = [Array]::CreateInstance([object], [int[]]@($area.rows, $area.columns))
        for ($rowIndex = 0; $rowIndex -lt $area.rows; $rowIndex++) {
            $row = $arguments.values[$rowIndex]
            if ($row -isnot [array] -or $row.Length -ne $area.columns) { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Values must be a rectangular array matching the range.' }
            for ($columnIndex = 0; $columnIndex -lt $area.columns; $columnIndex++) {
                $matrix.SetValue((Convert-DesktopCell $row[$columnIndex] $limits.maxTextChars $true), $rowIndex, $columnIndex)
            }
        }
    }
    $entry = Get-DesktopDocument $arguments.documentId 'excel'
    if ($writing -and [bool]$entry.document.ReadOnly) {
        Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'The selected workbook is read-only.'
    }
    $sheets = $null
    $sheet = $null
    $target = $null
    try {
        $sheets = $entry.document.Worksheets
        $sheet = $sheets.Item($arguments.sheet)
        $target = $sheet.Range($arguments.range)
        if ($writing) {
            $merged = $target.MergeCells
            if ($null -eq $merged -or [bool]$merged) {
                Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Writing merged or partly merged cell ranges is not supported.'
            }
            $script:mutationStarted = $true
            $target.Value2 = $matrix
            return @{ documentId = $arguments.documentId; sheet = $arguments.sheet; range = $arguments.range; updatedCells = $area.cells; saved = $false }
        }
        $values = $target.Value2
        $rows = New-Object 'System.Collections.Generic.List[object]'
        for ($rowIndex = 0; $rowIndex -lt $area.rows; $rowIndex++) {
            $row = New-Object 'System.Collections.Generic.List[object]'
            for ($columnIndex = 0; $columnIndex -lt $area.columns; $columnIndex++) {
                if ($area.cells -eq 1) { $value = $values }
                else { $value = $values.GetValue($rowIndex + $values.GetLowerBound(0), $columnIndex + $values.GetLowerBound(1)) }
                $row.Add((Convert-DesktopCell $value $limits.maxTextChars $false))
            }
            $rows.Add($row.ToArray())
        }
        return @{ documentId = $arguments.documentId; sheet = $arguments.sheet; range = $arguments.range; values = $rows.ToArray() }
    } finally {
        Release-DesktopCom $target
        Release-DesktopCom $sheet
        Release-DesktopCom $sheets
    }
}

function Get-WordOutline($arguments, $limits) {
    Assert-Fields $arguments @('documentId')
    $entry = Get-DesktopDocument $arguments.documentId 'word'
    $paragraphs = $null
    $headings = New-Object 'System.Collections.Generic.List[object]'
    try {
        $paragraphs = $entry.document.Paragraphs
        $count = [int]$paragraphs.Count
        $truncated = $count -gt $limits.maxItems
        for ($index = 1; $index -le [Math]::Min($count, $limits.maxItems); $index++) {
            $paragraph = $null
            $range = $null
            try {
                $paragraph = $paragraphs.Item($index)
                $level = [int]$paragraph.OutlineLevel
                if ($level -lt 1 -or $level -gt 9) { continue }
                $range = $paragraph.Range
                if ($range.End - $range.Start -gt $limits.maxTextChars) {
                    $range.End = $range.Start + $limits.maxTextChars
                    $truncated = $true
                }
                $text = ([string]$range.Text).TrimEnd([char[]]@([char]13, [char]7))
                if ($text.Length -gt 0 -and [char]::IsHighSurrogate($text[$text.Length - 1])) {
                    $text = $text.Substring(0, $text.Length - 1)
                    $truncated = $true
                }
                $headings.Add(@{ level = $level; text = $text })
            } finally {
                Release-DesktopCom $range
                Release-DesktopCom $paragraph
            }
        }
        return @{ documentId = $arguments.documentId; headings = $headings.ToArray(); truncated = $truncated }
    } finally { Release-DesktopCom $paragraphs }
}

function New-OutlookDraft($arguments, $limits) {
    Assert-Fields $arguments @('subject', 'body') @('to')
    Assert-Text $arguments.subject $limits.maxTextChars $true
    Assert-Text $arguments.body $limits.maxTextChars $true
    if ($null -ne $arguments.PSObject.Properties['to']) { Assert-Text $arguments.to $limits.maxTextChars $true }
    $outlook = $null
    $draft = $null
    try {
        $outlook = Get-ActiveOffice 'outlook'
        $script:mutationStarted = $true
        $draft = $outlook.CreateItem(0)
        $draft.BodyFormat = 1 # olFormatPlain
        $draft.Subject = $arguments.subject
        $draft.Body = $arguments.body
        if ($null -ne $arguments.PSObject.Properties['to']) { $draft.To = $arguments.to }
        $draft.Save()
        return @{ entryId = [string]$draft.EntryID; saved = $true; sent = $false }
    } finally {
        Release-DesktopCom $draft
        Release-DesktopCom $outlook
    }
}

function Get-DesktopClipboardPath($path, $maxTextChars) {
    Assert-Text $path $maxTextChars
    if ($path -cnotmatch '\A[A-Za-z]:[\\/]' -or $path.Substring(2).Contains(':') -or $path -match '[\x00-\x1f*?]') {
        Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Clipboard files must use local absolute paths without UNC, device prefixes, or alternate data streams.'
    }
    $normalized = $path.Replace('/', '\')
    foreach ($segment in $normalized.Substring(3).Split([char]'\')) {
        if ($segment -in @('.', '..') -or $segment -match '[. ]\z' -or $segment -match '\A(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|\z)') {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Clipboard paths cannot contain dot segments, reserved names, or trailing dots or spaces.'
        }
    }
    $fullPath = [IO.Path]::GetFullPath($normalized)
    $drive = New-Object IO.DriveInfo($fullPath.Substring(0, 3))
    if ($drive.DriveType -in @([IO.DriveType]::Network, [IO.DriveType]::Unknown, [IO.DriveType]::NoRootDirectory)) {
        Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Clipboard file paths must use an available local drive.'
    }
    # Inspect each prefix before probing the final file, which could follow a network reparse point.
    $cursor = ''
    foreach ($segment in (@($fullPath.Substring(0, 3)) + $fullPath.Substring(3).Split([char]'\'))) {
        if ($segment.Length -eq 0) { continue }
        if ($cursor.Length -eq 0) { $cursor = $segment } else { $cursor = [IO.Path]::Combine($cursor, $segment) }
        try { $attributes = [IO.File]::GetAttributes($cursor) }
        catch { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'A clipboard path does not exist or cannot be inspected.' }
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Clipboard paths through symbolic links, junctions, or other reparse points are not supported.'
        }
    }
    if (![IO.File]::Exists($fullPath)) {
        Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Clipboard paths must refer to existing files.'
    }
    return $fullPath
}

function Set-DesktopClipboard($arguments, $limits) {
    if ($arguments.format -ceq 'html') {
        Assert-Fields $arguments @('format', 'html', 'text')
        # The host adds 169 ASCII framing characters to the bounded fragment.
        Assert-Text $arguments.html ([long]$limits.maxTextChars + 169)
        Assert-Text $arguments.text $limits.maxTextChars $true
        $header = [regex]::Match($arguments.html, '\AVersion:1\.0\r\nStartHTML:([0-9]{10})\r\nEndHTML:([0-9]{10})\r\nStartFragment:([0-9]{10})\r\nEndFragment:([0-9]{10})\r\n')
        $before = '<html><body><!--StartFragment-->'
        $after = '<!--EndFragment--></body></html>'
        if (!$header.Success -or !$arguments.html.Substring($header.Length).StartsWith($before) -or !$arguments.html.EndsWith($after)) {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected a complete CF_HTML payload.'
        }
        $endHtml = [Text.Encoding]::UTF8.GetByteCount($arguments.html)
        if ([long]$header.Groups[1].Value -ne $header.Length -or [long]$header.Groups[2].Value -ne $endHtml -or [long]$header.Groups[3].Value -ne ($header.Length + $before.Length) -or [long]$header.Groups[4].Value -ne ($endHtml - $after.Length)) {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'CF_HTML offsets must describe the UTF-8 byte positions.'
        }
        $itemCount = 1
    } elseif ($arguments.format -ceq 'files') {
        Assert-Fields $arguments @('format', 'paths')
        if ($arguments.paths -isnot [array] -or $arguments.paths.Length -lt 1 -or $arguments.paths.Length -gt $limits.maxItems) {
            Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected a bounded nonempty file path list.'
        }
        $files = New-Object System.Collections.Specialized.StringCollection
        foreach ($path in $arguments.paths) { [void]$files.Add((Get-DesktopClipboardPath $path $limits.maxTextChars)) }
        $itemCount = $files.Count
    } else { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Unsupported clipboard format.' }
    Add-Type -AssemblyName System.Windows.Forms
    $data = New-Object System.Windows.Forms.DataObject
    if ($arguments.format -ceq 'html') {
        $data.SetData([Windows.Forms.DataFormats]::Html, $false, $arguments.html)
        $data.SetData([Windows.Forms.DataFormats]::UnicodeText, $false, $arguments.text)
    } else {
        $data.SetFileDropList($files)
    }
    $script:mutationStarted = $true
    [Windows.Forms.Clipboard]::SetDataObject($data, $true, 3, 50)
    return @{ format = $arguments.format; itemCount = $itemCount }
}

function Get-DesktopSystem($arguments, $limits) {
    Assert-Fields $arguments @('query')
    if ($arguments.query -ceq 'foreground') {
        Initialize-DesktopInterop
        $item = [DshWindowsDesktopNative]::Foreground($limits.maxTextChars)
        return @{ query = $arguments.query; items = @($item); truncated = $item['titleTruncated'] }
    }
    $items = New-Object 'System.Collections.Generic.List[object]'
    $truncated = $false
    switch -CaseSensitive ($arguments.query) {
        'processes' {
            Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,ParentProcessId,WorkingSetSize | ForEach-Object {
                if ($items.Count -ge $limits.maxItems) { $truncated = $true }
                else { $items.Add(@{ name = [string]$_.Name; processId = $_.ProcessId; parentProcessId = $_.ParentProcessId; workingSetBytes = $_.WorkingSetSize }) }
            }
        }
        'hardware' {
            Get-CimInstance -ClassName Win32_ComputerSystem -Property Manufacturer,Model,TotalPhysicalMemory,NumberOfLogicalProcessors | ForEach-Object {
                if ($items.Count -ge $limits.maxItems) { $truncated = $true }
                else { $items.Add(@{ manufacturer = [string]$_.Manufacturer; model = [string]$_.Model; totalMemoryBytes = $_.TotalPhysicalMemory; logicalProcessors = $_.NumberOfLogicalProcessors }) }
            }
        }
        'network' {
            Get-CimInstance -ClassName Win32_NetworkAdapterConfiguration -Filter 'IPEnabled = True' -Property Description,IPAddress,IPSubnet,DefaultIPGateway,DHCPEnabled | ForEach-Object {
                if ($items.Count -ge $limits.maxItems) { $truncated = $true }
                else { $items.Add(@{ description = [string]$_.Description; addresses = @($_.IPAddress); subnets = @($_.IPSubnet); gateways = @($_.DefaultIPGateway); dhcp = [bool]$_.DHCPEnabled }) }
            }
        }
        default { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Unsupported system query.' }
    }
    return @{ query = $arguments.query; items = $items.ToArray(); truncated = $truncated }
}

function Invoke-DesktopOperation($request) {
    $arguments = $request.args
    $limits = $request.limits
    switch -CaseSensitive ($request.operation) {
        'capabilities' {
            Assert-Fields $arguments @()
            return @{ excel = $null -ne (Get-OfficeClsid 'excel'); word = $null -ne (Get-OfficeClsid 'word'); outlook = $null -ne (Get-OfficeClsid 'outlook') }
        }
        'office_list' { return Get-DesktopDocuments $arguments $limits }
        'excel_read' { return Invoke-ExcelRange $arguments $limits $false }
        'excel_write' { return Invoke-ExcelRange $arguments $limits $true }
        'word_outline' { return Get-WordOutline $arguments $limits }
        'outlook_draft' { return New-OutlookDraft $arguments $limits }
        'clipboard_write' { return Set-DesktopClipboard $arguments $limits }
        'system_query' { return Get-DesktopSystem $arguments $limits }
        default { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Unsupported desktop operation.' }
    }
}

function Write-DesktopEnvelope($envelope, $maxBytes) {
    $encoded = ConvertTo-Json -InputObject $envelope -Depth 16 -Compress
    $newlineBytes = [Text.Encoding]::UTF8.GetByteCount([Environment]::NewLine)
    if (([Text.Encoding]::UTF8.GetByteCount($encoded) + $newlineBytes) -gt $maxBytes) {
        $message = 'The result exceeds the configured output limit.'
        if ($script:mutationStarted) { $message += ' The operation may have completed; inspect the application before another write.' }
        $encoded = ConvertTo-Json -InputObject @{ id = $envelope.id; ok = $false; error = @{ code = 'WINDOWS_DESKTOP_OUTPUT_LIMIT'; message = $message } } -Compress
        if (([Text.Encoding]::UTF8.GetByteCount($encoded) + $newlineBytes) -gt $maxBytes) {
            [Console]::Error.WriteLine('WINDOWS_DESKTOP_OUTPUT_LIMIT: the response envelope exceeds the output limit.')
            return $false
        }
    }
    [Console]::Out.WriteLine($encoded)
    [Console]::Out.Flush()
    return $true
}

$script:jsonStringDates = (Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')
if (!$script:jsonStringDates) { Initialize-DesktopInterop }

# JSONL request loop.
try {
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        $requestId = $null
        $maxBytes = 4096
        $script:mutationStarted = $false
        try {
            try { $request = ConvertFrom-DesktopJson $line }
            catch { Fail-Desktop 'WINDOWS_DESKTOP_INVALID_ARGS' 'Expected one JSON request per line.' }
            Assert-Fields $request @('id', 'operation', 'args', 'limits')
            Assert-Text $request.id 128
            $requestId = $request.id
            Assert-Text $request.operation 64
            Assert-Limits $request.limits
            $maxBytes = $request.limits.maxResultBytes
            $value = Invoke-DesktopOperation $request
            $envelope = @{ id = $requestId; ok = $true; value = $value }
        } catch {
            $code = $_.Exception.Data['desktopCode']
            if ($null -eq $code) { $code = 'WINDOWS_DESKTOP_OPERATION_FAILED'; $message = 'The desktop operation failed. Check that the application is available and not blocked by a dialog.' }
            else { $message = $_.Exception.Message }
            if ($script:mutationStarted) { $message += ' Changes may be partial or complete; inspect the application before another write. This operation was not retried.' }
            $envelope = @{ id = $requestId; ok = $false; error = @{ code = $code; message = $message } }
        }
        if (!(Write-DesktopEnvelope $envelope $maxBytes)) { break }
    }
} finally { Clear-DesktopDocuments $null }
`
