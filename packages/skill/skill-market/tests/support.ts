/** Shared fixtures for the skill market suites: tarballs, fetch stubs, and responses. */

import { gzipSync } from 'node:zlib'
import { vi } from 'vitest'

/** One entry the tarball writer emits. */
export interface TarEntry {
  readonly path: string
  readonly content?: string | Uint8Array
  /** `0` regular file, `5` directory, `2` symbolic link. */
  readonly type?: string
  /** Declared size; defaults to the content length. */
  readonly size?: number
  /** Target of a symbolic link entry. */
  readonly linkpath?: string
}

/** Octal field of one tar header. */
function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width, '0')}\u0000`
}

/**
 * Build one gzip tarball holding exactly the given entries, including paths and types a real archiver would refuse.
 * @param entries - the entries to write, in order.
 * @returns the gzip tarball.
 */
export function tarball(entries: readonly TarEntry[]): Uint8Array {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? new Uint8Array())
    const header = Buffer.alloc(512)
    Buffer.from(entry.path, 'utf8').copy(header, 0)
    header.write(octal(0o644, 8), 100, 'ascii')
    header.write(octal(0, 8), 108, 'ascii')
    header.write(octal(0, 8), 116, 'ascii')
    header.write(octal(entry.size ?? content.length, 12), 124, 'ascii')
    header.write(octal(0, 12), 136, 'ascii')
    header.write('        ', 148, 'ascii')
    header.write(entry.type ?? '0', 156, 'ascii')
    if (entry.linkpath !== undefined) Buffer.from(entry.linkpath, 'utf8').copy(header, 157)
    header.write('ustar\u0000', 257, 'ascii')
    header.write('00', 263, 'ascii')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148, 'ascii')
    blocks.push(header, content)
    const padding = (512 - (content.length % 512)) % 512
    if (padding > 0) blocks.push(Buffer.alloc(padding))
  }
  blocks.push(Buffer.alloc(1024))
  return new Uint8Array(gzipSync(Buffer.concat(blocks)))
}

/** One `SKILL.md` document with the given frontmatter fields. */
export function skillDocument(name: string, description = 'Does one thing'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`
}

/** Stub global fetch with one handler; an unmapped URL answers 404. */
export function serve(handler: (url: string) => Response | Error | undefined): ReturnType<typeof vi.fn> {
  const fetch = vi.fn((url: string) => {
    const answer = handler(url)
    if (answer === undefined) return Promise.resolve(new Response('missing', { status: 404 }))
    if (answer instanceof Error) return Promise.reject(answer)
    return Promise.resolve(answer)
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

/** Answer a URL table; an unmapped URL answers `undefined`. */
export function routes(table: Record<string, Response | Error>): (url: string) => Response | Error | undefined {
  return url => table[url]
}

/** One JSON response. */
export function json(value: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(value), init)
}

/** One byte response. */
export function bytes(value: Uint8Array, init?: ResponseInit): Response {
  return new Response(new Uint8Array(value), init)
}

/** A `SKILL.md` document with a name and description every source can list. */
export const ALPHA = skillDocument('alpha')
