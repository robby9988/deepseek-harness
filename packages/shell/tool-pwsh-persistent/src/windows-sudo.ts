/** Opt-in Windows inline sudo with an audited one-shot approval for each command. */

import { Buffer } from 'node:buffer'
import { win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-subprocess'
import { ENCODING_PREAMBLE, resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

const PROBE_BYTES = 8192
const MAX_COMMAND_CHARS = 8000

// Both registry keys use the DWORD value "Enabled" in Microsoft's sudo
// implementation. EnableSudo is the policy's CSP name, not this value name.
const PROBE = ENCODING_PREAMBLE + String.raw`
$ErrorActionPreference = 'Stop'
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
$setting = $null
$policy = $null
try {
  $setting = $base.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Sudo', $false)
  $policy = $base.OpenSubKey('SOFTWARE\Policies\Microsoft\Windows\Sudo', $false)
  $mode = if ($null -eq $setting) { $null } else { $setting.GetValue('Enabled', $null) }
  $maximum = if ($null -eq $policy) { $null } else { $policy.GetValue('Enabled', $null) }
  $sudo = [System.IO.Path]::Combine([Environment]::SystemDirectory, 'sudo.exe')
  $pwsh = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  @{ path = $sudo; pwsh = $pwsh; exists = [System.IO.File]::Exists($sudo); mode = $mode; policy = $maximum } | ConvertTo-Json -Compress
} finally {
  if ($null -ne $setting) { $setting.Dispose() }
  if ($null -ne $policy) { $policy.Dispose() }
  $base.Dispose()
}`

/** Read-only, validated machine capability snapshot from an isolated PowerShell probe. */
export interface WindowsSudoCapability {
  path: string
  pwsh: string
  exists: boolean
  mode: number | null
  policy: number | null
}

function executablePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !value.includes('\0')
    && win32.isAbsolute(value) && win32.extname(value).toLowerCase() === '.exe'
}

/**
 * Parse the complete bounded output; corrupted or new unsupported modes fail closed.
 * @param text - private probe stdout, never model-provided PowerShell output.
 * @returns exact native executable paths and policy facts.
 */
export function parseWindowsSudoCapability(text: string): WindowsSudoCapability {
  if (Buffer.byteLength(text) > PROBE_BYTES) throw new Error('Windows sudo probe exceeded its output budget')
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || !('path' in value) || !executablePath(value.path)
    || !('pwsh' in value) || !executablePath(value.pwsh)
    || !('exists' in value) || typeof value.exists !== 'boolean'
    || !('mode' in value) || !validMode(value.mode)
    || !('policy' in value) || !validMode(value.policy)
    || Object.keys(value).length !== 5) {
    throw new Error('Windows sudo returned an invalid capability snapshot')
  }
  return { path: value.path, pwsh: value.pwsh, exists: value.exists, mode: value.mode, policy: value.policy }
}

function validMode(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3)
}

/**
 * Detect sudo without enabling it, opening UAC, or trusting mutable persistent-shell state.
 * @param ctx - current subprocess provider.
 * @param signal - tool and provider lifetime.
 * @returns a read-only machine snapshot; an unsuccessful probe rejects.
 */
export async function probeWindowsSudo(ctx: Context, signal: AbortSignal): Promise<WindowsSudoCapability> {
  using budget = deadline(signal, 5000, 'PWSH_SUDO_PROBE_TIMEOUT')
  const pwsh = await ctx.subprocess.resolveExecutable(resolvePwshPath(), {}, budget.signal)
  budget.signal.throwIfAborted()
  const process = ctx.subprocess.spawn({
    argv: [pwsh, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PROBE, 'utf16le').toString('base64')],
    cwd: win32.dirname(pwsh), signal: budget.signal, graceMs: 1000,
    stdio: { stdin: 'ignore', stdout: { maxBytes: PROBE_BYTES }, stderr: { maxBytes: PROBE_BYTES } },
  })
  const result = await process.done
  budget.signal.throwIfAborted()
  const output = process.collected.stdout?.readFrom(0)
  if (result.exitCode !== 0 || result.signal !== null || output === undefined || output.lossy) {
    throw new ToolContextUnavailableError('Windows sudo capability probe failed; no elevated command was started')
  }
  return parseWindowsSudoCapability(output.text)
}

function quoted(value: string): string { return `'${value.replaceAll("'", "''")}'` }

/**
 * Build the approved invocation; the body is one encoded PowerShell argument.
 * @param capability - private probe result with absolute executables.
 * @param command - exact user-reviewed command.
 * @returns inline native sudo invocation preserving the terminal's current directory.
 */
export function windowsSudoCommand(capability: WindowsSudoCapability, command: string): string {
  const body = ENCODING_PREAMBLE + `$LASTEXITCODE = $null; try { & {\n${command}\n}; $__dsh_ok = $? } catch { Write-Error $_; exit 1 }; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $__dsh_ok) { exit 1 }`
  return `& ${quoted(capability.path)} --inline ${quoted(capability.pwsh)} -NoLogo -NoProfile -NonInteractive -EncodedCommand ${quoted(Buffer.from(body, 'utf16le').toString('base64'))}`
}

/**
 * Register only on Windows and only while the required approval, policy, and
 * subprocess services are present. Grants expire with that exact service scope.
 * @param ctx - persistent-tool plugin context.
 * @param run - owner-serialized terminal command execution with fallback disabled.
 * @param serialize - the same owner queue used by ordinary persistent commands.
 */
export function registerWindowsSudo(
  ctx: Context,
  run: (owner: Agent, command: string, exec: ToolRunContext) => Promise<string>,
  serialize: <T>(owner: Agent, operation: () => Promise<T>) => Promise<T>,
): void {
  if (process.platform !== 'win32') return
  ctx.inject(['approval', 'subprocess', 'sandboxPolicy'], (scope) => {
    const lifetime = new AbortController()
    scope.effect(() => () => { lifetime.abort(new Error('Windows sudo services were disposed')) }, 'Windows sudo command lifetime')
    scope.tools.register(createWindowsSudoTool(scope, run, serialize, lifetime.signal))
  })
}

/**
 * Build the static tool definition without probing the host. The live plugin
 * owns platform and service gates; documentation can harvest this schema on any host.
 * @param scope - exact service scope captured by the live registration.
 * @param run - command executor, called only after one-shot approval.
 * @param serialize - shared owner queue used by the persistent shell.
 * @param lifetime - registration lifetime, fused with every call.
 * @returns the complete definition; constructing it executes no command or probe.
 */
export function createWindowsSudoTool(
  scope: Context,
  run: (owner: Agent, command: string, exec: ToolRunContext) => Promise<string>,
  serialize: <T>(owner: Agent, operation: () => Promise<T>) => Promise<T>,
  lifetime: AbortSignal,
): ToolDefinition {
  return defineTool({
    name: 'pwsh_sudo',
    description: 'Run a reviewed PowerShell command elevated using Windows native sudo inline. Requires explicit approval for each call and Windows normal (inline) sudo mode. Windows UAC still applies. Output stays in this agent\'s terminal; the elevated child starts with fresh PowerShell state.',
    parameters: {
      command: { type: 'string', required: true, description: 'The exact elevated PowerShell command to review and execute; at most 8000 characters.' },
      justification: { type: 'string', required: true, description: 'Explain the specific system change and why administrator rights are needed.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      if (args.command.trim().length === 0 || args.command.length > MAX_COMMAND_CHARS || args.command.includes('\0')) {
        throw new ToolArgsError(['command must contain 1–8000 characters and no NUL bytes'])
      }
      if (args.justification.trim().length === 0 || args.justification.length > 1000) {
        throw new ToolArgsError(['justification must contain 1–1000 characters'])
      }
      const owner = exec.agent
      if (owner === undefined) throw new ToolContextUnavailableError('pwsh_sudo requires an owning agent session')
      const signal = AbortSignal.any([exec.signal, lifetime])
      return serialize(owner, async () => {
        signal.throwIfAborted()
        if (scope.sandboxPolicy.resolve({ session: owner.session }).mode !== 'danger-full-access') {
          throw new ToolContextUnavailableError('pwsh_sudo requires an explicitly selected danger-full-access session policy')
        }
        const capability = await probeWindowsSudo(scope, signal)
        if (!capability.exists || capability.mode !== 3 || (capability.policy !== null && capability.policy !== 3)) {
          throw new ToolContextUnavailableError('Windows sudo inline mode is unavailable or disabled by policy; no system setting was changed')
        }
        const outcome = await scope.approval.request({
          agent: owner, toolName: 'pwsh_sudo', callId: exec.callId, signal,
          reason: `Run one elevated PowerShell command in Windows sudo inline mode: ${args.justification}`,
        })
        signal.throwIfAborted()
        if (outcome !== 'allowed-once') throw new ToolContextUnavailableError(`Windows sudo approval was ${outcome}; the command was not started`)
        // A policy switch while the user reviews the request cannot widen the
        // currently selected session policy through an earlier grant.
        if (scope.sandboxPolicy.resolve({ session: owner.session }).mode !== 'danger-full-access') {
          throw new ToolContextUnavailableError('The session policy changed while Windows sudo awaited approval')
        }
        const output = await run(owner, windowsSudoCommand(capability, args.command), { ...exec, signal })
        return output + '\n[Windows sudo: UAC brokers the elevated process. If the command was interrupted, inspect system state before retrying; the unelevated Job cannot prove all elevated effects stopped.]'
      })
    },
    presentCall: args => ({ card: 'terminal', title: `sudo: ${args.command}` }),
  })
}
