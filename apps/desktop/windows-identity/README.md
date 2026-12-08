---
description: "Build an optional signed identity package for Windows local OCR and notification consent while retaining the desktop installer."
---

# Windows package identity

English | [中文](README.zh.md)

## Scope

This reference defines the optional identity package used by [Windows desktop automation](../../../packages/connector/windows-desktop/README.md). Ordinary NSIS builds remain unpackaged. `DSH_DESKTOP_WINDOWS_IDENTITY_CONFIG` opts a signed Windows build into a sparse MSIX package, final executable identity metadata, and current-user installer registration. No driver, developer-mode setting, certificate trust, notification permission, or elevation is installed or granted automatically.

`Windows.Media.Ocr` needs package identity but no NPU. Notification access also needs the `userNotificationListener` manifest capability and a user decision. The packaged permission application owns a real UWP `CoreWindow`; it invokes `RequestAccessAsync` asynchronously from that UI thread. Electron, background workers, and the installer never request consent. See Microsoft's [external-location identity procedure](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps), [desktop WinRT restrictions](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/desktop-to-uwp-supported-api), and [notification listener guidance](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/app-notifications/notification-listener).

## Build inputs

Use an existing Windows packaging machine with the Windows SDK's `mt.exe` and `MakeAppx.exe`, the pinned Rust toolchain, and MSVC. All existing [signing requirements](../windows-signing/README.md) apply, including the supervised hardware-attempt interlock. Build the optional consent executable before the desktop package; omit `consentExecutable` and `consentDisplayName` for an OCR-only identity package.

```powershell
node apps/desktop/windows-identity/build-consent.mjs --arch x64 --out C:\build\dsh-notification-consent.exe
```

Put this public JSON outside the checkout, replace the example identity with the release certificate's exact Subject, supply existing PNG assets at their declared sizes, and list every executable that needs identity. In particular, include the actual host Node/Electron executable used for desktop helper workers. Paths in `executables` are relative to the materialized application directory, use `/`, and cannot point inside ASAR. Configuration does not contain a key, password, or signing command.

The normal desktop host and its native helper workers use the main Electron executable with `ELECTRON_RUN_AS_NODE=1`, so the `Desktop` entry below is essential. The `Runtime` entry covers direct use of the bundled Node executable. Verify both against the actual target application tree.

```json
{
  "name": "Example.Harness",
  "publisher": "CN=Example",
  "version": "1.0.0.0",
  "architecture": "x64",
  "displayName": "DeepSeek Harness",
  "publisherDisplayName": "Example",
  "executables": [
    { "id": "Desktop", "path": "DeepSeek Harness.exe" },
    { "id": "Runtime", "path": "resources/runtime/primary-runtime/dependencies/node/bin/node.exe" }
  ],
  "mt": "C:\\SDK\\mt.exe",
  "makeAppx": "C:\\SDK\\MakeAppx.exe",
  "assets": {
    "logo": "C:\\assets\\logo.png",
    "square44": "C:\\assets\\44.png",
    "square150": "C:\\assets\\150.png"
  },
  "consentExecutable": "C:\\build\\dsh-notification-consent.exe",
  "consentDisplayName": "DeepSeek Harness notification access",
  "commandTimeoutMs": 60000
}
```

Set `DSH_DESKTOP_WINDOWS_IDENTITY_CONFIG` to this JSON's absolute path in `.env.windows` or the selected machine preset. The normal packaging entry carries that public setting to electron-builder. Unsigned and non-Windows builds reject it. `architecture` accepts `x64` or `arm64` and must match the selected target; the ordinary desktop packaging target matrix still determines which artifacts can be built.

## Assembly and signing

After the application tree is materialized, the identity builder extracts each executable's existing manifest, merges the matching `msix` element with `mt.exe`, then re-signs the changed copied bytes using the existing supervised signer. It preserves the original build inputs and prevents an old runtime signature from being restored over the new identity. It packages the optional consent executable and assets with `AllowExternalContent`, `runFullTrust`, and `unvirtualizedResources`; the notification capability appears only with the consent application.

Assets and the signed consent executable use the unique relative directory `resources/windows-identity/payload` both inside the MSIX and in the external application tree. The builder publishes identical bytes at those paths so external-location activation and visual asset resolution can find them without changing existing application resources.

MSIX requires its timestamp during signing; Microsoft's [package signing documentation](https://learn.microsoft.com/en-us/windows/win32/appxpkg/how-to-sign-a-package-using-signtool) excludes a later `timestamp` operation. The MSIX branch therefore performs one sign-and-timestamp operation, verifies publisher trust, timestamp and configured certificate, and atomically publishes the signed file. Any hardware, timestamp, or verification failure stops the signer queue and retains evidence; it never retries the private-key operation. PE signatures retain their existing timestamp-completion procedure.

The final installer includes `resources/windows-identity/identity.msix`, its SHA-256 registration descriptor, and the current-user registration script and policy. The package Publisher must exactly match the trusted signing certificate's Subject. Before any deployment action, the script verifies the signature and digest, then compares the signed package's bounded `AppxManifest.xml` identity, version, architecture, and notification capability with the descriptor. It rejects identity packages larger than 64 MiB. The code never imports certificates or changes machine trust.

## Installation and consent

The per-user NSIS hook registers the signed package against the exact application installation directory. Registration failures stop completion and appear in the installer details. Windows build 19041 or later is required. Increment the four-part identity version for each release: registration deliberately rejects the same or a newer installed identity instead of automatically deleting or downgrading it. Reinstalling an identical version requires explicit unregistration first. Manual uninstallation checks the exact package name, publisher, version, architecture, and current per-user external location before removing the returned full package name. A newer registration or another installation directory is refused. Updates accept only an older matching identity at the same location and retain it until the new version registers. Changing the identity name, switching back to an unpackaged build, or abandoning a failed installation requires explicit removal of the old identity.

AppX registration and the installer's file rollback are separate transactions. If registration times out or its postcondition cannot be confirmed, the package may already be registered even though installation reports failure. Check the current-user package identity, version, and external location before recovery; restore the matching installation or explicitly remove that exact owned registration. The installer does not guess, retry by deletion, or remove another release's registration.

To request notification access after installing, open the installed notification-access application from Start, or invoke its packaged entry through the shipped script:

```powershell
powershell.exe -NoProfile -File "C:\Apps\DeepSeek Harness\resources\windows-identity\register.ps1" -Action RequestPermission -InstallRoot "C:\Apps\DeepSeek Harness"
```

The foreground application explains the access and offers Continue or Cancel before displaying Windows' permission prompt. Allowed, Denied, Unspecified, and request errors are shown locally. It never reads notifications, changes the connector's configuration, or forwards messages. After granting access, enable the connector's notification settings and restart/reload the connector. OS revocation stops native reading; a denied decision must be changed in Windows Settings. The connector cannot bypass that decision.

## Verification limits

Portable tests validate public configuration, manifest escaping and capability selection, signed-manifest descriptor binding, version and location ownership, atomic publication, and a single retained signing attempt on failure. The registration policy tests execute the actual PowerShell policy. Windows-target Rust checks cover the native APIs and consent application's types. They do not establish Windows SDK manifest acceptance, CoreWindow activation, sparse-package consent sharing, trusted signing, installation, or performance. Qualify those behaviors on a signed Windows x64/arm64 artifact with its actual helper executable paths before distributing an identity-enabled build.
