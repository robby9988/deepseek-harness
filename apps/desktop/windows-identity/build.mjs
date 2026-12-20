/** Optional sparse MSIX identity assembly for an existing signed Desktop installation tree. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const identityKeys = ['name', 'publisher', 'version', 'architecture', 'displayName', 'publisherDisplayName', 'executables', 'mt', 'makeAppx', 'assets', 'consentExecutable', 'consentDisplayName', 'commandTimeoutMs']
const identityContent = 'resources/windows-identity/payload'
const identityContentWindows = identityContent.replaceAll('/', '\\')

function object(value, keys, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error(`Windows identity: invalid ${field}`)
  }
  return value
}

function string(value, field, pattern = /^[^\u0000-\u001f]{1,256}$/u) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Windows identity: invalid ${field}`)
  return value
}

function absolute(value, field) {
  const path = string(value, field, /^[^\u0000-\u001f]{1,32767}$/u)
  if (!isAbsolute(path) && !win32.isAbsolute(path)) throw new Error(`Windows identity: ${field} must be absolute`)
  return path
}

/**
 * Validate public identity and SDK inputs; this file never contains signing credentials.
 * @param {unknown} value Parsed operator-owned JSON.
 * @returns {import('./build.mjs').WindowsIdentityConfig} Explicit package settings.
 */
export function parseWindowsIdentityConfig(value) {
  const input = object(value, identityKeys, 'configuration')
  const name = string(input.name, 'name', /^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$/u)
  const publisher = string(input.publisher, 'publisher', /^CN=[^\u0000-\u001f]{1,8190}$/u)
  const version = string(input.version, 'version', /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){3}$/u)
  if (version.split('.').some(part => Number(part) > 65535) || version.startsWith('0.')) throw new Error('Windows identity: version components must be 0..65535 with nonzero major')
  const architecture = string(input.architecture, 'architecture', /^(?:x64|arm64)$/u)
  if (!Array.isArray(input.executables) || input.executables.length < 1 || input.executables.length > 16) throw new Error('Windows identity: executables must contain 1..16 entries')
  const ids = new Set(['notificationconsent'])
  const paths = new Set()
  const executables = input.executables.map(item => {
    const executable = object(item, ['id', 'path'], 'executable')
    const id = string(executable.id, 'application id', /^[A-Za-z][A-Za-z0-9.]{0,63}$/u)
    const path = string(executable.path, 'executable path', /^[A-Za-z0-9 _./-]{1,240}\.exe$/iu)
    if (path.split('/').some(segment => segment === '' || segment === '.' || segment === '..' || /[ .]$/u.test(segment))
      || path.toLowerCase().includes('app.asar') || ids.has(id.toLowerCase()) || paths.has(path.toLowerCase())) {
      throw new Error('Windows identity: executable paths and application ids must be unique, relative and outside ASAR')
    }
    ids.add(id.toLowerCase()); paths.add(path.toLowerCase())
    return { id, path }
  })
  const assets = object(input.assets, ['logo', 'square44', 'square150'], 'assets')
  const consentExecutable = input.consentExecutable === undefined ? undefined : absolute(input.consentExecutable, 'consentExecutable')
  const consentDisplayName = consentExecutable === undefined ? undefined : string(input.consentDisplayName, 'consentDisplayName')
  if (consentExecutable === undefined && input.consentDisplayName !== undefined) throw new Error('Windows identity: consentDisplayName requires consentExecutable')
  const commandTimeoutMs = input.commandTimeoutMs ?? 60_000
  if (!Number.isSafeInteger(commandTimeoutMs) || commandTimeoutMs < 1_000 || commandTimeoutMs > 300_000) throw new Error('Windows identity: commandTimeoutMs must be 1000..300000')
  return {
    name, publisher, version, architecture,
    displayName: string(input.displayName, 'displayName'), publisherDisplayName: string(input.publisherDisplayName, 'publisherDisplayName'),
    executables, mt: absolute(input.mt, 'mt'), makeAppx: absolute(input.makeAppx, 'makeAppx'),
    assets: { logo: absolute(assets.logo, 'logo'), square44: absolute(assets.square44, 'square44'), square150: absolute(assets.square150, 'square150') },
    consentExecutable, consentDisplayName, commandTimeoutMs,
  }
}

function xml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

/**
 * Render matching package applications and an optional foreground UWP permission owner.
 * @param {import('./build.mjs').WindowsIdentityConfig} config Validated public identity.
 * @returns {string} UTF-8 AppxManifest.xml contents.
 */
export function renderWindowsIdentityManifest(config) {
  const visual = (title, hidden) => `<uap:VisualElements ${hidden ? 'AppListEntry="none" ' : ''}DisplayName="${xml(title)}" Description="${xml(title)}" BackgroundColor="transparent" Square150x150Logo="${identityContentWindows}\\Assets\\square150.png" Square44x44Logo="${identityContentWindows}\\Assets\\square44.png" />`
  const applications = config.executables.map(executable => `    <Application Id="${xml(executable.id)}" Executable="${xml(executable.path.replaceAll('/', '\\'))}" uap10:TrustLevel="mediumIL" uap10:RuntimeBehavior="win32App">${visual(config.displayName, true)}</Application>`)
  if (config.consentExecutable !== undefined) applications.push(`    <Application Id="NotificationConsent" Executable="${identityContentWindows}\\DshNotificationConsent.exe" EntryPoint="Dsh.NotificationConsent" uap10:TrustLevel="appContainer" uap10:RuntimeBehavior="windowsApp">${visual(config.consentDisplayName, false)}</Application>`)
  return `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10" xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10" xmlns:uap3="http://schemas.microsoft.com/appx/manifest/uap/windows10/3" xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10" xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities" IgnorableNamespaces="uap uap3 uap10 rescap">
  <Identity Name="${xml(config.name)}" Publisher="${xml(config.publisher)}" Version="${config.version}" ProcessorArchitecture="${config.architecture}" />
  <Properties><DisplayName>${xml(config.displayName)}</DisplayName><PublisherDisplayName>${xml(config.publisherDisplayName)}</PublisherDisplayName><Logo>${identityContentWindows}\\Assets\\logo.png</Logo><uap10:AllowExternalContent>true</uap10:AllowExternalContent></Properties>
  <Resources><Resource Language="en-us" /><Resource Language="zh-cn" /></Resources>
  <Dependencies><TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.19041.0" MaxVersionTested="10.0.26100.0" /></Dependencies>
  <Applications>
${applications.join('\n')}
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" /><rescap:Capability Name="unvirtualizedResources" />${config.consentExecutable === undefined ? '' : '<uap3:Capability Name="userNotificationListener" />'}</Capabilities>
</Package>
`
}

/**
 * Render the metadata merged into a copied executable before its final signature.
 * @param {import('./build.mjs').WindowsIdentityConfig} config Package identity.
 * @param {string} id Application id from the validated executable list.
 * @returns {string} Side-by-side manifest fragment.
 */
export function renderWindowsExecutableIdentity(config, id) {
  return `<?xml version="1.0" encoding="utf-8"?>\n<assembly manifestVersion="1.0" xmlns="urn:schemas-microsoft-com:asm.v1"><msix xmlns="urn:schemas-microsoft-com:msix.v1" publisher="${xml(config.publisher)}" packageName="${xml(config.name)}" applicationId="${xml(id)}" /></assembly>\n`
}

async function regular(path) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Windows identity: expected a regular file: ${path}`)
  return path
}

/**
 * Embed identity into copied executables, re-sign changed bytes and create the signed identity payload.
 * @param {string} configFile Absolute operator-owned public configuration file.
 * @param {string} appDirectory Materialized Electron directory, before installer assembly.
 * @param {{ architecture: string, environment: NodeJS.ProcessEnv, sign: (task: { path: string, hash: string, isNest: boolean }) => Promise<void>, modified: Set<string> }} options Existing supervised signer and paths excluded from signature preservation.
 * @returns {Promise<void>} Resolves after signed MSIX and registration assets are published in resources.
 */
export async function buildWindowsIdentity(configFile, appDirectory, options) {
  if (process.platform !== 'win32') throw new Error('Windows identity packaging requires a Windows SDK host')
  const raw = await readFile(await regular(absolute(configFile, 'config file')))
  if (raw.length > 65_536) throw new Error('Windows identity: configuration exceeds 64 KiB')
  const config = parseWindowsIdentityConfig(JSON.parse(raw.toString('utf8')))
  if (config.architecture !== options.architecture) throw new Error('Windows identity: architecture does not match the Desktop target')
  const root = await realpath(appDirectory)
  const workspace = await mkdtemp(join(dirname(root), '.identity-'))
  const payload = join(workspace, 'payload')
  const content = join(payload, ...identityContent.split('/'))
  await mkdir(join(content, 'Assets'), { recursive: true })
  let completed = false
  const run = async (file, args) => {
    await regular(file)
    await exec(file, args, { env: options.environment, timeout: config.commandTimeoutMs, maxBuffer: 1_048_576, windowsHide: true })
  }
  try {
    for (const executable of config.executables) {
      const path = await regular(resolve(root, ...executable.path.split('/')))
      const canonical = await realpath(path)
      if (!canonical.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`)) throw new Error('Windows identity: executable escapes the installation directory')
      const original = join(workspace, `${executable.id}.original.manifest`)
      const fragment = join(workspace, `${executable.id}.identity.manifest`)
      await writeFile(fragment, renderWindowsExecutableIdentity(config, executable.id), { flag: 'wx' })
      await run(config.mt, ['-nologo', `-inputresource:${path};#1`, `-out:${original}`])
      await run(config.mt, ['-nologo', '-manifest', original, fragment, `-outputresource:${path};#1`])
      options.modified.add(path.toLowerCase())
      await options.sign({ path, hash: 'sha256', isNest: false })
    }
    for (const [name, source] of Object.entries(config.assets)) await copyFile(await regular(source), join(content, 'Assets', `${name}.png`))
    if (config.consentExecutable !== undefined) {
      const consent = join(content, 'DshNotificationConsent.exe')
      await copyFile(await regular(config.consentExecutable), consent)
      await options.sign({ path: consent, hash: 'sha256', isNest: false })
    }
    await writeFile(join(payload, 'AppxManifest.xml'), renderWindowsIdentityManifest(config), { flag: 'wx' })
    const packageFile = join(workspace, 'identity.msix')
    // External Win32 paths are absent from the small package. MakeAppx /nv is required for sparse packages.
    await run(config.makeAppx, ['pack', '/d', payload, '/nv', '/p', packageFile, '/h', 'SHA256'])
    await options.sign({ path: packageFile, hash: 'sha256', isNest: false })
    if ((await lstat(packageFile)).size > 67_108_864) throw new Error('Windows identity: signed package exceeds the 64 MiB registration limit')
    const destination = join(root, 'resources', 'windows-identity')
    await mkdir(destination)
    // Sparse applications resolve content relative to the external root. Publish identical signed bytes there.
    await cp(content, join(destination, 'payload'), { recursive: true, force: false, errorOnExist: true })
    await copyFile(packageFile, join(destination, 'identity.msix'))
    await copyFile(fileURLToPath(new URL('./register.ps1', import.meta.url)), join(destination, 'register.ps1'))
    await copyFile(fileURLToPath(new URL('./registration-policy.ps1', import.meta.url)), join(destination, 'registration-policy.ps1'))
    await writeFile(join(destination, 'registration.json'), `${JSON.stringify({
      name: config.name, publisher: config.publisher, version: config.version, architecture: config.architecture,
      sha256: createHash('sha256').update(await readFile(packageFile)).digest('hex'),
      consent: config.consentExecutable !== undefined,
    }, null, 2)}\n`, { flag: 'wx' })
    completed = true
  } finally {
    if (completed) await rm(workspace, { recursive: true, force: true })
  }
}
