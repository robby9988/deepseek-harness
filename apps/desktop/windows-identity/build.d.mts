/** Public, credential-free inputs for optional sparse identity packaging. */
export interface WindowsIdentityConfig {
  name: string
  publisher: string
  version: string
  architecture: 'x64' | 'arm64'
  displayName: string
  publisherDisplayName: string
  executables: { id: string, path: string }[]
  mt: string
  makeAppx: string
  assets: { logo: string, square44: string, square150: string }
  consentExecutable: string | undefined
  consentDisplayName: string | undefined
  commandTimeoutMs: number
}
/** Validate operator-owned public JSON.
 * @param value - Parsed public package configuration.
 * @returns Validated identity and Windows SDK inputs.
 */
export function parseWindowsIdentityConfig(value: unknown): WindowsIdentityConfig
/** Render the package manifest from validated settings.
 * @param config - Validated package configuration.
 * @returns XML describing external applications and optional notification consent.
 */
export function renderWindowsIdentityManifest(config: WindowsIdentityConfig): string
/** Render the matching executable metadata.
 * @param config - Validated package identity.
 * @param id - Application identifier from the configured executable list.
 * @returns XML merged into the copied executable before final signing.
 */
export function renderWindowsExecutableIdentity(config: WindowsIdentityConfig, id: string): string
/** Embed identity before final signing and publish the signed sparse package.
 * @param configFile - Absolute public configuration path.
 * @param appDirectory - Materialized application directory owned by this build.
 * @param options - Architecture, bounded SDK environment, supervised signer, and changed-file tracking.
 * @returns Resolves after all package and registration files are published.
 */
export function buildWindowsIdentity(configFile: string, appDirectory: string, options: {
  architecture: string
  environment: NodeJS.ProcessEnv
  sign: (task: { path: string, hash: string, isNest: boolean }) => Promise<void>
  modified: Set<string>
}): Promise<void>
