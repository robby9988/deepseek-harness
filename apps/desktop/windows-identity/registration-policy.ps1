# Pure registration policy shared by the Windows installer and portable verification.
Set-StrictMode -Version Latest

function Assert-DshIdentityManifest {
    param([Parameter(Mandatory = $true)][IO.Stream]$PackageStream, [Parameter(Mandatory = $true)]$Config)
    Add-Type -AssemblyName System.IO.Compression
    $archive = [IO.Compression.ZipArchive]::new($PackageStream, [IO.Compression.ZipArchiveMode]::Read, $true)
    try {
        if ($archive.Entries.Count -gt 4096) { throw 'The identity package contains too many entries.' }
        $manifests = @($archive.Entries | Where-Object { $_.FullName -ieq 'AppxManifest.xml' })
        if ($manifests.Count -ne 1 -or $manifests[0].FullName -cne 'AppxManifest.xml' -or $manifests[0].Length -lt 1 -or $manifests[0].Length -gt 65536) { throw 'The identity package must contain one bounded AppxManifest.xml.' }
        $settings = [Xml.XmlReaderSettings]::new()
        $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
        $settings.XmlResolver = $null
        $settings.MaxCharactersInDocument = 65536
        $stream = $manifests[0].Open()
        try {
            $reader = [Xml.XmlReader]::Create($stream, $settings)
            try {
                $document = [Xml.XmlDocument]::new()
                $document.XmlResolver = $null
                $document.Load($reader)
            } finally { $reader.Dispose() }
        } finally { $stream.Dispose() }
        $namespaces = [Xml.XmlNamespaceManager]::new($document.NameTable)
        $namespaces.AddNamespace('f', 'http://schemas.microsoft.com/appx/manifest/foundation/windows10')
        $namespaces.AddNamespace('uap3', 'http://schemas.microsoft.com/appx/manifest/uap/windows10/3')
        $namespaces.AddNamespace('uap10', 'http://schemas.microsoft.com/appx/manifest/uap/windows10/10')
        $identities = $document.SelectNodes('/f:Package/f:Identity', $namespaces)
        if ($identities.Count -ne 1) { throw 'The signed package does not declare exactly one identity.' }
        $identity = $identities[0]
        if ($identity.GetAttribute('Name') -cne $Config.name -or $identity.GetAttribute('Publisher') -cne $Config.publisher -or $identity.GetAttribute('Version') -cne $Config.version -or $identity.GetAttribute('ProcessorArchitecture') -cne $Config.architecture -or $identity.GetAttribute('ResourceId') -cne '') { throw 'The signed package identity does not match this installer.' }
        $external = $document.SelectNodes('/f:Package/f:Properties/uap10:AllowExternalContent', $namespaces)
        if ($external.Count -ne 1 -or $external[0].InnerText -cne 'true') { throw 'The signed identity package must allow external content.' }
        $capabilities = $document.SelectNodes('/f:Package/f:Capabilities/uap3:Capability[@Name="userNotificationListener"]', $namespaces)
        $consent = $document.SelectNodes('/f:Package/f:Applications/f:Application[@Id="NotificationConsent"]', $namespaces)
        if ($Config.consent) {
            if ($capabilities.Count -ne 1 -or $consent.Count -ne 1 -or $consent[0].GetAttribute('Executable') -cne 'resources\windows-identity\payload\DshNotificationConsent.exe' -or $consent[0].GetAttribute('EntryPoint') -cne 'Dsh.NotificationConsent') { throw 'The signed package does not contain the declared consent application.' }
        } elseif ($capabilities.Count -ne 0 -or $consent.Count -ne 0) { throw 'The signed package declares unexpected notification access.' }
    } finally { $archive.Dispose() }
}

function Assert-DshIdentityOwnership {
    param(
        [Parameter(Mandatory = $true)]$Package,
        [Parameter(Mandatory = $true)]$Config,
        [Parameter(Mandatory = $true)][string]$ExternalLocation,
        [Parameter(Mandatory = $true)][string]$InstallRoot,
        [ValidateSet('Exact', 'Older')][string]$VersionMode = 'Exact'
    )
    if ($Package.Name -cne $Config.name -or $Package.Publisher -cne $Config.publisher -or $Package.Architecture.ToString().ToLowerInvariant() -cne $Config.architecture -or $Package.ResourceId -cne '') { throw 'The registered identity is not owned by this installer.' }
    $version = [Version]$Package.Version
    $expected = [Version]$Config.version
    if (($VersionMode -eq 'Exact' -and $version -ne $expected) -or ($VersionMode -eq 'Older' -and $version -ge $expected)) { throw 'The registered identity version is not owned by this operation.' }
    if (-not [IO.Path]::IsPathRooted($ExternalLocation)) { throw 'The registered identity has no absolute external location.' }
    $separators = [char[]]@([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
    $actual = [IO.Path]::GetFullPath($ExternalLocation).TrimEnd($separators)
    $root = [IO.Path]::GetFullPath($InstallRoot).TrimEnd($separators)
    if (-not [string]::Equals($actual, $root, [StringComparison]::OrdinalIgnoreCase)) { throw 'The registered identity belongs to another installation directory.' }
}
