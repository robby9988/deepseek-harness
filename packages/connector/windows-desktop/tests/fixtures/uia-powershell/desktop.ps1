# The production traversal, serialization, argument checks, and pattern dispatch run unchanged.
Add-Type -TypeDefinition @'
namespace System.Windows.Automation {
    public static class AutomationElement {
        public static string IsInvokePatternAvailableProperty = "invoke";
        public static string IsValuePatternAvailableProperty = "value";
    }
    public static class InvokePattern { public static string Pattern = "invoke"; }
    public static class ValuePattern { public static string Pattern = "value"; }
}
'@
$script:uiaSessionId = 'fixture'
$script:rootReads = 0
$script:validated = 0
$script:expectedValue = $null

function New-FakeUiaElement($name, $controlType, $patterns = @()) {
    $rect = [pscustomobject]@{ IsEmpty = $false; Left = 10.0; Top = -20.0; Right = 90.0; Bottom = 30.0 }
    $info = [pscustomobject]@{
        Name = $name; AutomationId = ''; ClassName = 'FakeControl'; ControlType = [pscustomobject]@{ Id = $controlType }
        IsEnabled = $true; IsOffscreen = $false; IsPassword = $false; BoundingRectangle = $rect; ProcessId = 7
    }
    $info | Add-Member -MemberType ScriptProperty -Name Value -Value { throw 'Values must never be read.' }
    $element = [pscustomobject]@{
        Cached = $info; Current = $info; Children = [object[]]@(); Next = $null; Parent = $null
        SupportsInvoke = 'invoke' -cin $patterns; SupportsValue = 'value' -cin $patterns; Invoked = 0
        ThrowDuringAction = $false; InvokePattern = $null; ValuePattern = $null
    }
    $valueInfo = [pscustomobject]@{ IsReadOnly = $false }
    $valueInfo | Add-Member -MemberType ScriptProperty -Name Value -Value { throw 'Pattern values must never be read.' }
    $pattern = [pscustomobject]@{ Owner = $element; Current = $valueInfo }
    $pattern | Add-Member -MemberType ScriptMethod -Name Invoke -Value {
        if ($null -ne $script:uiaSnapshot) { throw 'Action did not consume the snapshot.' }
        $this.Owner.Invoked++
        if ($this.Owner.ThrowDuringAction) { throw [Runtime.InteropServices.COMException]::new('Provider action failed.', -2147220991) }
    }
    $pattern | Add-Member -MemberType ScriptMethod -Name SetValue -Value {
        param($value)
        if ($value -isnot [string]) { throw 'Expected literal string input.' }
        if ($null -ne $script:expectedValue -and $value -cne $script:expectedValue) { throw 'Input text was modified.' }
        if ($null -ne $script:uiaSnapshot) { throw 'Action did not consume the snapshot.' }
        $this.Owner.Invoked++
        if ($this.Owner.ThrowDuringAction) { throw [Runtime.InteropServices.COMException]::new('Provider action failed.', -2147220991) }
    }
    $element.InvokePattern = $pattern
    $element.ValuePattern = $pattern
    $element | Add-Member -MemberType ScriptMethod -Name GetCachedPropertyValue -Value {
        param($property)
        if ($property -ceq 'invoke') { return $this.SupportsInvoke }
        if ($property -ceq 'value') { return $this.SupportsValue }
        throw 'An unapproved property was requested.'
    }
    $element | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value {
        param($patternId, [ref]$result)
        if ($patternId -ceq 'invoke' -and $this.SupportsInvoke) { $result.Value = $this.InvokePattern; return $true }
        if ($patternId -ceq 'value' -and $this.SupportsValue) { $result.Value = $this.ValuePattern; return $true }
        return $false
    }
    return $element
}

$script:root = New-FakeUiaElement 'Window' 50032
$script:decorative = New-FakeUiaElement '' 50033
$script:button = New-FakeUiaElement 'Submit' 50000 @('invoke')
$script:edit = New-FakeUiaElement 'Editor' 50004 @('value')
$script:password = New-FakeUiaElement 'Password' 50004 @('value')
$script:password.Current.IsPassword = $true
$script:readonly = New-FakeUiaElement 'Read only' 50004 @('value')
$script:readonly.ValuePattern.Current.IsReadOnly = $true
$script:disabled = New-FakeUiaElement 'Disabled' 50000 @('invoke')
$script:disabled.Current.IsEnabled = $false
$script:broken = New-FakeUiaElement 'Broken' 50000 @('invoke')
$script:broken.ThrowDuringAction = $true
$script:text = New-FakeUiaElement '' 50020
$script:decorative.Children = @($script:button)
$script:button.Parent = $script:decorative
$script:root.Children = @($script:decorative, $script:edit, $script:password, $script:readonly, $script:disabled, $script:broken, $script:text)
for ($index = 0; $index -lt $script:root.Children.Count; $index++) {
    $element = $script:root.Children[$index]
    $element.Parent = $script:root
    if ($index + 1 -lt $script:root.Children.Count) { $element.Next = $script:root.Children[$index + 1] }
}
function Initialize-UiaDesktop {}
function Get-UiaRoot($handle) {
    $script:rootReads++
    if ($null -eq $handle) { $handle = '0x2a' }
    return @{ element = $script:root; handle = [DshWindowsUiaInterop]::FormatHandle([DshWindowsUiaInterop]::ParseHandle($handle)); processId = 7 }
}
function Get-UiaFirstChild($element) {
    if ($element.Children.Count -gt 0) { return $element.Children[0] }
    return $null
}
function Get-UiaNextSibling($element) { return $element.Next }
function Assert-UiaTarget($snapshot, $target) {
    if ($null -ne $script:uiaSnapshot) { throw 'Revalidation did not consume the snapshot.' }
    if ($target.processId -ne $target.element.Current.ProcessId) {
        Fail-Uia 'WINDOWS_DESKTOP_STALE_ELEMENT' 'The fake target process changed.'
    }
    $script:validated++
}
