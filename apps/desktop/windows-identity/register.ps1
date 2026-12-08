# Registers only this signed package for the current Windows user; consent is a separate user action.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet('Register', 'Unregister', 'RequestPermission')][string]$Action,
    [Parameter(Mandatory = $true)][string]$InstallRoot
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$packageStream = $null
try {
    if ([Environment]::OSVersion.Version.Build -lt 19041) { throw 'Package identity requires Windows build 19041 or later.' }
    $root = [IO.Path]::GetFullPath($InstallRoot)
    if (-not [IO.Path]::IsPathRooted($InstallRoot) -or -not [IO.Directory]::Exists($root)) { throw 'The installation directory must be absolute and exist.' }
    $directory = [IO.Path]::Combine($root, 'resources', 'windows-identity')
    $configPath = [IO.Path]::Combine($directory, 'registration.json')
    $packagePath = [IO.Path]::Combine($directory, 'identity.msix')
    $policyPath = [IO.Path]::Combine($directory, 'registration-policy.ps1')
    foreach ($path in @($root, [IO.Path]::Combine($root, 'resources'), $directory, $configPath, $packagePath, $policyPath)) {
        if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked identity package paths are not supported.' }
    }
    if ((Get-Item -LiteralPath $configPath).Length -gt 16384) { throw 'Identity registration settings exceed 16 KiB.' }
    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $keys = @($config.PSObject.Properties.Name)
    if ($keys.Count -ne 6 -or @($keys | Where-Object { $_ -notin @('name', 'publisher', 'version', 'architecture', 'sha256', 'consent') }).Count -ne 0) { throw 'Identity registration settings have unexpected fields.' }
    if ($config.name -isnot [string] -or $config.name -cnotmatch '^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$' -or $config.publisher -isnot [string] -or $config.publisher -cnotmatch '^CN=[^\x00-\x1f]{1,8190}$' -or $config.version -isnot [string] -or $config.version -cnotmatch '^\d{1,5}(\.\d{1,5}){3}$' -or $config.architecture -isnot [string] -or $config.architecture -cnotmatch '^(x64|arm64)$' -or $config.sha256 -isnot [string] -or $config.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $config.consent -isnot [bool]) { throw 'Identity registration settings are invalid.' }
    $version = [Version]$config.version
    if ($version.Major -lt 1 -or $version.Major -gt 65535 -or $version.Minor -gt 65535 -or $version.Build -gt 65535 -or $version.Revision -gt 65535) { throw 'Identity version is outside the MSIX version range.' }
    . $policyPath
    # Hold a read-only sharing lock through registration, signature verification, and manifest inspection.
    $packageStream = [IO.File]::Open($packagePath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    if ($packageStream.Length -gt 67108864) { throw 'The identity package exceeds 64 MiB.' }
    if ((Get-FileHash -LiteralPath $packagePath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $config.sha256) { throw 'The identity package digest does not match this installer.' }
    $signature = Get-AuthenticodeSignature -LiteralPath $packagePath
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate -or $null -eq $signature.TimeStamperCertificate -or $signature.SignerCertificate.Subject -cne $config.publisher) { throw 'The identity package must have a trusted, timestamped signature from its declared publisher.' }
    Assert-DshIdentityManifest -PackageStream $packageStream -Config $config
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class DshIdentityLocation {
    [DllImport("kernelbase.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetPackagePathByFullName2(string fullName, int pathType, ref uint length, StringBuilder path);
    public static string UserExternalPath(string fullName) {
        uint length = 0;
        int result = GetPackagePathByFullName2(fullName, 4, ref length, null);
        if (result != 122) throw new Win32Exception(result, "Cannot inspect the package's per-user external location.");
        if (length < 2 || length > 32768) throw new InvalidOperationException("Invalid external location length.");
        var path = new StringBuilder((int)length);
        result = GetPackagePathByFullName2(fullName, 4, ref length, path);
        if (result != 0) throw new Win32Exception(result);
        return path.ToString();
    }
}
'@
    $packages = @(Get-AppxPackage -Name $config.name | Where-Object { $_.Name -ceq $config.name -and $_.Publisher -ceq $config.publisher })
    if ($packages.Count -gt 1) { throw 'More than one matching identity is registered; ownership is ambiguous.' }
    switch ($Action) {
        'Register' {
            foreach ($package in $packages) { Assert-DshIdentityOwnership -Package $package -Config $config -ExternalLocation ([DshIdentityLocation]::UserExternalPath($package.PackageFullName)) -InstallRoot $root -VersionMode Older }
            Add-AppxPackage -Path $packagePath -ExternalLocation $root -ErrorAction Stop
            $installed = @(Get-AppxPackage -Name $config.name | Where-Object { $_.Name -ceq $config.name -and $_.Publisher -ceq $config.publisher -and [Version]$_.Version -eq $version })
            if ($installed.Count -ne 1) { throw 'Windows did not confirm the expected identity registration.' }
            Assert-DshIdentityOwnership -Package $installed[0] -Config $config -ExternalLocation ([DshIdentityLocation]::UserExternalPath($installed[0].PackageFullName)) -InstallRoot $root
            Write-Output 'Windows package identity registered. Notification access has not been requested.'
        }
        'Unregister' {
            foreach ($package in $packages) {
                Assert-DshIdentityOwnership -Package $package -Config $config -ExternalLocation ([DshIdentityLocation]::UserExternalPath($package.PackageFullName)) -InstallRoot $root
                Remove-AppxPackage -Package $package.PackageFullName -ErrorAction Stop
            }
            Write-Output 'Windows package identity unregistered for the current user.'
        }
        'RequestPermission' {
            if (-not $config.consent -or $packages.Count -ne 1) { throw 'The notification permission application is not registered.' }
            Assert-DshIdentityOwnership -Package $packages[0] -Config $config -ExternalLocation ([DshIdentityLocation]::UserExternalPath($packages[0].PackageFullName)) -InstallRoot $root
            # Explorer activates the packaged UWP entry; direct execution would lack a CoreWindow.
            Start-Process -FilePath 'explorer.exe' -ArgumentList ('shell:AppsFolder\' + $packages[0].PackageFamilyName + '!NotificationConsent') -ErrorAction Stop
            Write-Output 'Opened the Windows notification permission application. No access was granted by this script.'
        }
    }
} catch {
    Write-Error -ErrorRecord $_ -ErrorAction Continue
    exit 1
} finally {
    if ($null -ne $packageStream) { $packageStream.Dispose() }
}
