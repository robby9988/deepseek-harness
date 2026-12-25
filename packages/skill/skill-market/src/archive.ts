/** Bounded reads of one gzip tarball: kept regular files, path checks, and size limits. */

import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { isWindowsReservedDeviceName } from '@deepseek-ai/dsh-skill-audit'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** Entry types read as regular files. */
const FILE_TYPES: ReadonlySet<string> = new Set(['File', 'OldFile', 'ContiguousFile'])

/** A path segment that names a Windows drive. */
const DRIVE_SEGMENT = /^[A-Za-z]:$/u

/** Bounds one archive read obeys. */
export interface ArchiveLimits {
  /** Most regular files one archive may hold. */
  readonly maxFiles: number
  /** Most bytes those files may hold together. */
  readonly maxBytes: number
}

/** Message of one failure, whatever was thrown. */
function messageOf(error: unknown): string {
  /* v8 ignore next -- gunzip and node-tar reject with Error instances; no stream here emits a bare value. */
  return error instanceof Error ? error.message : String(error)
}

/**
 * Split one archive entry path into safe segments.
 * @param raw - the path node-tar reports for the entry.
 * @returns the segments, or `null` for an absolute path, a path with a backslash or NUL byte, an empty path, or a
 *   path holding a `.`, `..`, drive, or Windows device segment.
 */
function archiveSegments(raw: string): string[] | null {
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('\u0000')) return null
  const segments = raw.split('/').filter(segment => segment !== '')
  if (segments.length === 0) return null
  const unsafe = segments.some(segment =>
    segment === '.' || segment === '..' || DRIVE_SEGMENT.test(segment) || isWindowsReservedDeviceName(segment))
  return unsafe ? null : segments
}

/**
 * Whether one slash-separated relative path names files inside an archive root.
 * @param path - path relative to that root.
 * @returns whether every segment of the path is safe.
 */
export function isSafeRelativePath(path: string): boolean {
  return archiveSegments(path) !== null
}

/**
 * Read every regular file of a gzip tarball whose entries all sit under one top-level directory.
 * @param url - the URL the archive was fetched from, named in failures.
 * @param bytes - the gzip tarball.
 * @param limits - file-count and byte bounds.
 * @returns the files keyed by their path relative to that top-level directory.
 * @throws {RemoteError} `skill-market/invalid-archive` when an entry path is unsafe, entries span more than one
 *   top-level directory, a path appears twice, the archive holds more than `limits.maxFiles` files or more than
 *   `limits.maxBytes` bytes, or the stream is malformed.
 */
export async function readArchive(url: string, bytes: Uint8Array, limits: ArchiveLimits): Promise<Map<string, Uint8Array>> {
  const { list } = await import('tar')
  const invalid = (reason: string, cause?: unknown): RemoteError<'skill-market/invalid-archive'> =>
    new RemoteError('skill-market/invalid-archive', `${url}: ${reason}`, { url, reason }, { cause })
  const files = new Map<string, Uint8Array>()
  const seen = new Set<string>()
  const kept: Promise<void>[] = []
  let root: string | undefined
  let decompressedBytes = 0
  let totalActualBytes = 0
  let refusal: string | undefined
  let aborted = false
  const source = Readable.from([bytes])
  const gunzip = createGunzip()
  const abortStreams = (reason: string): void => {
    refusal = reason
    aborted = true
    source.unpipe(gunzip)
    source.destroy()
    gunzip.destroy()
    parser.abort(new Error(reason))
  }
  const parser = list({
    strict: true,
    onReadEntry: (entry) => {
      // Archivers differ on the leading `./`; the tree below one top-level directory is the same either way.
      const raw = entry.path.replace(/^(?:\.\/)+/u, '')
      if (raw === '') return
      const segments = archiveSegments(raw)
      if (segments === null) {
        abortStreams(`unsafe entry path ${JSON.stringify(raw)}`)
        entry.resume()
        return
      }
      const [first, ...rest] = segments
      root ??= first
      if (first !== root) {
        abortStreams('entries span more than one top-level directory')
        entry.resume()
        return
      }
      if (rest.length === 0 || !FILE_TYPES.has(entry.type)) return
      const path = rest.join('/')
      if (seen.has(path)) {
        abortStreams(`entry ${path} appears twice`)
        entry.resume()
        return
      }
      if (seen.size >= limits.maxFiles) {
        abortStreams(`more than ${String(limits.maxFiles)} files`)
        entry.resume()
        return
      }
      seen.add(path)
      const chunks: Buffer[] = []
      kept.push(new Promise<void>((resolve, reject) => {
        entry.on('data', (chunk: Buffer) => {
          totalActualBytes += chunk.byteLength
          /* v8 ignore next -- decompressed stream guard rejects first for standard tarballs */
          if (totalActualBytes > limits.maxBytes) {
            abortStreams(`files exceed ${String(limits.maxBytes)} bytes`)
            return
          }
          chunks.push(chunk)
        })
        entry.on('end', () => {
          files.set(path, new Uint8Array(Buffer.concat(chunks)))
          resolve()
        })
        entry.on('error', reject)
      }))
    },
  })
  // node-tar's parser is not a Node stream, so the gunzip output is handed to it by hand.
  const broken = new Promise<never>((_resolve, reject) => {
    source.on('error', reject)
    gunzip.on('error', reject)
  })
  const parsed = new Promise<void>((resolve, reject) => {
    parser.on('error', (error) => {
      /* v8 ignore next -- stream abort resolves via refusal check below */
      if (aborted) resolve()
      else reject(error)
    })
    parser.on('end', () => {
      resolve()
    })
  })
  gunzip.on('data', (chunk: Buffer) => {
    decompressedBytes += chunk.byteLength
    if (decompressedBytes > limits.maxBytes) {
      abortStreams(`files exceed ${String(limits.maxBytes)} bytes`)
      return
    }
    parser.write(chunk)
  })
  gunzip.on('end', () => {
    parser.end()
  })
  source.pipe(gunzip)
  try {
    await Promise.race([parsed, broken])
    if (!aborted) await Promise.all(kept)
  } catch (error) {
    throw invalid(`the archive could not be read: ${messageOf(error)}`, error)
  }
  if (refusal !== undefined) throw invalid(refusal)
  return files
}
