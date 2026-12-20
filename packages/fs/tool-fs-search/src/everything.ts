/** Optional, bounded Everything IPC queries through an explicitly configured ES executable. */

import { lstat, realpath } from 'node:fs/promises'
import { win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { GlobInput, GlobToolCaps } from './glob.ts'
import { GLOB_VCS_EXCLUDES } from './glob.ts'
import { SearchError } from './search-core.ts'

/** Deployment-owned Everything executable and per-query limits. */
export interface EverythingOptions {
  /** Absolute path to ES 1.1.0.37 or newer; no PATH lookup is performed. */
  executable: string
  /** Maximum index candidates inspected before falling back to a live traversal. */
  maxCandidates: number
  /** Query deadline including candidate validation; confirmed managed-process cleanup has its own bound. */
  timeoutMs: number
}

/** Local filesystem observations used to reject stale entries and links. */
export interface EverythingHost {
  /** Only a local Windows execution world supports the index. */
  platform: NodeJS.Platform
  /** Host working directory used when the caller has no owning Agent. */
  cwd(): string
  /** Resolve an existing path without trusting the index's spelling. */
  realpath(path: string): Promise<string>
  /** Observe a candidate without following its final component. */
  inspect(path: string): Promise<{ file: boolean; symlink: boolean; modified: number }>
}

function localHost(): EverythingHost {
  return {
    platform: process.platform,
    cwd: () => process.cwd(),
    realpath,
    async inspect(path) {
      const info = await lstat(path)
      return { file: info.isFile(), symlink: info.isSymbolicLink(), modified: info.mtimeMs }
    },
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Translate the supported literal, star, question-mark, and whole-segment globstar subset.
 * Braces, brackets, escapes, negation, leading/trailing slashes and dot segments use ripgrep.
 * @param pattern - model-supplied glob, after ordinary argument validation.
 * @returns a relative-path regular expression, or undefined when ripgrep must interpret it.
 */
export function indexedGlobExpression(pattern: string): string | undefined {
  if (!/^[\p{L}\p{N}\p{M}_ .\-/*?]+$/u.test(pattern)) return undefined
  const parts = pattern.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..' || (part.includes('**') && part !== '**'))) return undefined
  const translated = parts.map((part, index) => {
    if (part === '**') return index === parts.length - 1 ? '.*' : '(?:[^/]+/)*'
    const segment = Array.from(part).map(char => char === '*' ? '[^/]*' : char === '?' ? '[^/]' : escapeRegex(char)).join('')
    return segment + (index === parts.length - 1 ? '' : '/')
  }).join('')
  return `^${parts.length === 1 ? '(?:[^/]+/)*' : ''}${translated}$`
}

/**
 * Parse ES CSV output containing exactly the full-path column; unexpected settings force fallback.
 * @param text - complete UTF-8 output retained within the configured byte cap.
 * @param maximum - maximum candidate count; a sentinel extra row detects truncation.
 * @returns canonical candidate spellings, or undefined for malformed or excessive output.
 */
export function parseEverythingPaths(text: string, maximum: number): string[] | undefined {
  const paths: string[] = []
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (raw === '') continue
    const match = /^"((?:[^"]|"")*)"$/.exec(raw)
    const captured = match?.[1]
    const path = captured === undefined ? raw : captured.replaceAll('""', '"')
    if (match === null && /[,\r\n"\t]/.test(raw)) return undefined
    if (!/^[A-Za-z]:\\/.test(path) || /[\u0000-\u001f"\uFFFD]/.test(path) || path.slice(2).includes(':')) return undefined
    paths.push(path)
    if (paths.length > maximum) return undefined
  }
  return paths
}

/**
 * Query the local Everything index, then validate returned files against the live filesystem.
 * Empty, stale, malformed, over-budget, unavailable and unsupported queries return undefined for
 * ripgrep fallback. A successful result remains an index view and can omit newly created files.
 * Caller cancellation always rejects instead of starting a second search.
 * @param ctx - context providing the managed subprocess and working-directory services.
 * @param exec - owning tool execution and cancellation signal.
 * @param input - validated glob arguments; explicit search roots currently use ripgrep.
 * @param caps - shared raw-output and process-cleanup limits.
 * @param options - configured executable, count limit and deadline.
 * @param host - local filesystem operations; omission selects the real host.
 * @returns live-validated paths relative to workdir, or undefined to request a fresh traversal.
 */
export async function tryEverythingGlob(
  ctx: Context,
  exec: ToolExecution,
  input: GlobInput,
  caps: GlobToolCaps,
  options: EverythingOptions,
  host: EverythingHost = localHost(),
): Promise<string[] | undefined> {
  if (host.platform !== 'win32' || !ctx.subprocess.supportsHostNodeWorkers || input.fresh === true || input.path !== undefined) return undefined
  const expression = indexedGlobExpression(input.pattern)
  if (expression === undefined) return undefined
  const cancelled = (): void => {
    if (exec.signal.aborted) throw new SearchError('glob was aborted before completion (tool timeout or caller cancellation)', 'SEARCH_ABORTED')
  }
  cancelled()
  const workdir = exec.agent === undefined ? host.cwd() : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  if (!/^[A-Za-z]:[\\/]/.test(workdir) || /[\u0000-\u001f"]/.test(workdir)) return undefined
  const root = win32.normalize(workdir).replace(/[\\/]+$/, '')
  const deadline = new AbortController()
  const timer = setTimeout(() => { deadline.abort() }, options.timeoutMs)
  const signal = AbortSignal.any([exec.signal, deadline.signal])
  const expired = (): boolean => signal.aborted
  let handle: SubprocessHandle | undefined
  try {
    if (win32.normalize(await host.realpath(workdir)).replace(/[\\/]+$/, '').toLowerCase() !== root.toLowerCase()) return undefined
    cancelled()
    if (expired()) return undefined
    const rootPattern = root.split('\\').map(escapeRegex).join('[\\\\/]')
    const relativePattern = expression.slice(1).replace(/\[\^\/\]|\//g, token => token === '/' ? '[\\\\/]' : '[^\\\\/]')
    const query = `^${rootPattern}[\\\\/]${relativePattern}`
    handle = ctx.subprocess.spawn({
      argv: [options.executable, '-argv', '-cp', '65001', '-csv', '-no-header', '-no-footer', '-no-highlight',
        '-no-name', '-no-path-column', '-no-size', '-no-date-created', '-no-date-modified', '-no-date-accessed',
        '-no-attributes', '-no-filelist-filename', '-no-run-count', '-no-date-run', '-no-date-recently-changed',
        '-full-path', '-no-pause', '-no-whole-word', '-no-case', '-match-path', '/a-d',
        '-count', String(options.maxCandidates + 1), '-regex', query],
      cwd: workdir,
      stdio: { stdin: 'ignore', stdout: { maxBytes: caps.rawOutputMaxBytes }, stderr: { maxBytes: caps.stderrMaxBytes } },
      graceMs: caps.graceMs,
      signal,
    })
    const outcome = await handle.done
    cancelled()
    if (expired() || outcome.exitCode !== 0 || outcome.signal !== null) return undefined
    const stdout = handle.collected.stdout?.readFrom(0)
    if (stdout === undefined || stdout.lossy || Buffer.byteLength(stdout.text, 'utf8') > caps.rawOutputMaxBytes) return undefined
    const candidates = parseEverythingPaths(stdout.text, options.maxCandidates)
    if (candidates === undefined || candidates.length === 0) return undefined
    const matcher = new RegExp(expression, 'u')
    const files: { path: string; modified: number }[] = []
    const seen = new Set<string>()
    for (const candidate of candidates) {
      cancelled()
      if (expired()) return undefined
      const path = win32.normalize(candidate)
      const relative = win32.relative(workdir, path)
      if (win32.isAbsolute(relative) || relative === '..' || relative.startsWith('..\\') || relative === '') return undefined
      const parts = relative.split('\\')
      if (parts.some(part => GLOB_VCS_EXCLUDES.includes(part.toLowerCase())) || !matcher.test(parts.join('/'))) continue
      const info = await host.inspect(path)
      if (!info.file || info.symlink) return undefined
      if (win32.normalize(await host.realpath(path)).toLowerCase() !== path.toLowerCase()) return undefined
      const key = path.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      files.push({ path: relative, modified: info.modified })
    }
    cancelled()
    if (expired() || files.length === 0) return undefined
    files.sort((a, b) => a.modified - b.modified || a.path.localeCompare(b.path))
    return files.map(file => file.path)
  } catch (_indexUnavailable) {
    // Index entries are advisory; live traversal owns I/O diagnostics and absence.
    cancelled()
    return undefined
  } finally {
    clearTimeout(timer)
    if (handle !== undefined) {
      const failures: unknown[] = []
      try { handle.terminate() } catch (error) { failures.push(error) }
      const cleanup = new AbortController()
      const cleanupTimer = setTimeout(() => { cleanup.abort() }, Math.min(MAX_TIMER_DELAY_MS, Math.max(1000, caps.graceMs + 1000)))
      try {
        if (!await handle.waitForExit(cleanup.signal)) failures.push(new Error('Everything subprocess range did not exit'))
      } catch (error) { failures.push(error) } finally { clearTimeout(cleanupTimer) }
      if (failures.length > 0) {
        throw new SearchError('Everything subprocess cleanup failed; live fallback was not started', 'SEARCH_FAILED', { cause: new AggregateError(failures) })
      }
    }
  }
}
