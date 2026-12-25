/** Version 2 skill tree hashing: path normalization, digest layout, and directory reading. */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...actual, lstat: vi.fn(actual.lstat), stat: vi.fn(actual.stat) }
})

const actualFsp = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
import { SkillAuditError } from '../src/error.ts'
import {
  computeSkillFileHash,
  computeSkillFolderHash,
  computeSkillTreeHash,
  detectSkillPackGuides,
  isBinaryBytes,
  isWindowsReservedDeviceName,
  normalizeSkillRelativePath,
  readSkillDirectory,
} from '../src/hash.ts'

/** Digest one file the way the v2 algorithm defines it, independently of the package code. */
function referenceDigest(entries: ReadonlyArray<readonly [string, Uint8Array]>): string {
  const hash = createHash('sha256')
  for (const [path, content] of entries) {
    hash.update(Buffer.from(path, 'utf8'))
    hash.update('\0', 'utf8')
    hash.update(String(content.length), 'utf8')
    hash.update('\0', 'utf8')
    hash.update(content)
  }
  return hash.digest('hex')
}

it.each([
  ['SKILL.md', 'SKILL.md'],
  ['./SKILL.md', 'SKILL.md'],
  ['././notes/guide.md', 'notes/guide.md'],
  ['.\\notes\\guide.md', 'notes/guide.md'],
  ['notes\\nested\\note.md', 'notes/nested/note.md'],
  ['notes/my file.md', 'notes/my file.md'],
])('normalizes the safe relative path %s', (input, expected) => {
  expect(normalizeSkillRelativePath(input)).toBe(expected)
})

it.each([
  '/etc/passwd',
  'C:\\Windows\\system32\\cmd.exe',
  'C:/Windows',
  'notes/\0note.md',
  'notes//note.md',
  'notes/',
  '../escape.md',
  'notes/../../escape.md',
  'CON',
  'con.md',
  'notes/NUL.txt',
  'COM1.log',
  'aux',
  'LPT9',
  'SKILL.md:ads',
  'notes/file.',
  'notes/file ',
  'notes/./file.md',
])('rejects the unsafe relative path %s', (input) => {
  expect(() => normalizeSkillRelativePath(input)).toThrow(SkillAuditError)
  try {
    normalizeSkillRelativePath(input)
  } catch (error) {
    expect(error).toMatchObject({ code: 'SKILL_AUDIT_INVALID_PATH' })
  }
})

it.each([
  ['CON', true],
  ['con.txt', true],
  ['NUL', true],
  ['COM1.log', true],
  ['LPT9', true],
  ['console', false],
  ['notes.md', false],
  ['', false],
])('classifies the Windows device name %s', (name, reserved) => {
  expect(isWindowsReservedDeviceName(name)).toBe(reserved)
})

it('detects binary content by its NUL byte', () => {
  expect(isBinaryBytes(Buffer.from('plain text', 'utf8'))).toBe(false)
  expect(isBinaryBytes(new Uint8Array([0x61, 0x00, 0x62]))).toBe(true)
})

it('digests path, NUL, byte length, NUL, and content for every file', () => {
  const content = Buffer.from('hello\n', 'utf8')
  expect(computeSkillTreeHash({ 'SKILL.md': content })).toBe(referenceDigest([['SKILL.md', content]]))
})

it('hashes an empty tree as the SHA-256 of no bytes', () => {
  expect(computeSkillTreeHash({})).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

it('orders files by UTF-8 bytes, not by insertion or locale order', () => {
  const files = { 'b.md': '2', 'B.md': '1', 'a.md': '3', 'é.md': '4' }
  const reordered = { 'é.md': '4', 'a.md': '3', 'B.md': '1', 'b.md': '2' }
  expect(computeSkillTreeHash(files)).toBe(computeSkillTreeHash(reordered))
  expect(computeSkillTreeHash(files)).toBe(referenceDigest([
    ['B.md', Buffer.from('1', 'utf8')],
    ['a.md', Buffer.from('3', 'utf8')],
    ['b.md', Buffer.from('2', 'utf8')],
    ['é.md', Buffer.from('4', 'utf8')],
  ]))
})

it('normalizes CRLF to LF in text content', () => {
  const lf = computeSkillTreeHash({ 'SKILL.md': 'first\nsecond\n' })
  expect(computeSkillTreeHash({ 'SKILL.md': 'first\r\nsecond\r\n' })).toBe(lf)
  expect(computeSkillTreeHash({ 'SKILL.md': Buffer.from('first\r\nsecond\r\n', 'utf8') })).toBe(lf)
})

it('keeps a carriage return that does not end a line', () => {
  const lf = computeSkillTreeHash({ 'SKILL.md': 'first\nsecond' })
  expect(computeSkillTreeHash({ 'SKILL.md': 'first\rsecond' })).not.toBe(lf)
  expect(computeSkillTreeHash({ 'SKILL.md': 'first\r' })).not.toBe(computeSkillTreeHash({ 'SKILL.md': 'first' }))
})

it('hashes binary content unchanged', () => {
  const binary = new Uint8Array([0x61, 0x0d, 0x0a, 0x00, 0x62])
  expect(computeSkillTreeHash({ 'blob.bin': binary })).toBe(referenceDigest([['blob.bin', binary]]))
  expect(computeSkillTreeHash({ 'blob.bin': 'a\r\n\u0000b' })).toBe(referenceDigest([['blob.bin', binary]]))
})

it('excludes root metadata.json and the .git, __pycache__, and __pypackages__ directories', () => {
  const base = { 'SKILL.md': 'instructions' }
  const expected = computeSkillTreeHash(base)
  expect(computeSkillTreeHash({ ...base, 'metadata.json': '{}' })).toBe(expected)
  expect(computeSkillTreeHash({ ...base, '.git/config': 'x', 'notes/__pycache__/mod.pyc': 'x' })).toBe(expected)
  expect(computeSkillTreeHash({ ...base, '__pypackages__/pkg/mod.py': 'x' })).toBe(expected)
  expect(computeSkillTreeHash({ ...base, 'notes/metadata.json': '{}' })).not.toBe(expected)
})

it('hashes one file under its recorded path', () => {
  expect(computeSkillFileHash('instructions')).toBe(computeSkillTreeHash({ 'SKILL.md': 'instructions' }))
  expect(computeSkillFileHash('instructions', 'notes/guide.md')).toBe(computeSkillTreeHash({ 'notes/guide.md': 'instructions' }))
  expect(computeSkillFileHash('instructions', 'notes/guide.md')).not.toBe(computeSkillFileHash('instructions'))
  expect(() => computeSkillFileHash('instructions', '../escape.md')).toThrow(SkillAuditError)
})

let parent: string
let root: string

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'dsh-skill-audit-hash-'))
  root = join(parent, 'skill')
  mkdirSync(root)
})

afterEach(() => {
  rmSync(parent, { recursive: true, force: true })
})

/** Write one file below the skill root. */
function write(path: string, contents: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), contents)
}

it('reads every hashed file and leaves out excluded paths', async () => {
  write('SKILL.md', '# skill')
  write('notes/guide.md', 'guide')
  write('notes/metadata.json', '{}')
  write('metadata.json', '{}')
  write('.git/config', 'secret')
  write('notes/__pycache__/mod.pyc', 'cached')
  write('__pypackages__/pkg/mod.py', 'vendored')

  const files = await readSkillDirectory(root)

  expect(Object.keys(files).sort()).toEqual(['SKILL.md', 'notes/guide.md', 'notes/metadata.json'])
  expect(files['SKILL.md']).toEqual(Buffer.from('# skill', 'utf8'))
  expect(await computeSkillFolderHash(root)).toBe(computeSkillTreeHash(files))
  expect(await computeSkillFolderHash(root)).toBe(computeSkillTreeHash({
    'SKILL.md': '# skill',
    'notes/guide.md': 'guide',
    'notes/metadata.json': '{}',
  }))
})

it('follows a symlink to a file inside the skill directory', async () => {
  write('SKILL.md', '# skill')
  symlinkSync(join(root, 'SKILL.md'), join(root, 'alias.md'), 'file')

  const files = await readSkillDirectory(root)

  expect(Object.keys(files).sort()).toEqual(['SKILL.md', 'alias.md'])
  expect(files['alias.md']).toEqual(Buffer.from('# skill', 'utf8'))
})

it('leaves out a symlink named metadata.json', async () => {
  write('SKILL.md', '# skill')
  symlinkSync(join(root, 'SKILL.md'), join(root, 'metadata.json'), 'file')

  expect(Object.keys(await readSkillDirectory(root))).toEqual(['SKILL.md'])
})

it('follows a symlink to a directory that no plain path reaches', async () => {
  write('__pycache__/real/inner.md', 'inner')
  symlinkSync(join(root, '__pycache__', 'real'), join(root, 'linked'), 'dir')

  const files = await readSkillDirectory(root)

  expect(Object.keys(files)).toEqual(['linked/inner.md'])
})

it('leaves out a symlink named like an excluded directory', async () => {
  write('real/inner.md', 'inner')
  symlinkSync(join(root, 'real'), join(root, '.git'), 'dir')

  expect(Object.keys(await readSkillDirectory(root))).toEqual(['real/inner.md'])
})

it.each([
  ['a file outside the skill directory', (): void => {
    writeFileSync(join(parent, 'outside.md'), 'outside')
    symlinkSync(join(parent, 'outside.md'), join(root, 'escape.md'), 'file')
  }],
  ['a directory outside the skill directory', (): void => {
    mkdirSync(join(parent, 'outside'))
    symlinkSync(join(parent, 'outside'), join(root, 'escape'), 'dir')
  }],
  ['the skill directory itself', (): void => {
    symlinkSync(root, join(root, 'self'), 'dir')
  }],
  ['content inside .git', (): void => {
    write('.git/config', 'secret')
    symlinkSync(join(root, '.git', 'config'), join(root, 'secrets.md'), 'file')
  }],
  ['a directory already included through a plain path', (): void => {
    write('sub/inner.md', 'inner')
    symlinkSync(join(root, 'sub'), join(root, 'loop'), 'dir')
  }],
  ['an ancestor directory', (): void => {
    write('a/b/keep.md', 'keep')
    symlinkSync(join(root, 'a'), join(root, 'a', 'b', 'up'), 'dir')
  }],
  ['a target that does not exist', (): void => {
    symlinkSync(join(root, 'missing.md'), join(root, 'dangling.md'), 'file')
  }],
])('rejects a symlink to %s', async (_case, arrange) => {
  arrange()

  await expect(readSkillDirectory(root)).rejects.toBeInstanceOf(SkillAuditError)
  await expect(readSkillDirectory(root)).rejects.toMatchObject({ code: 'SKILL_AUDIT_SYMLINK_ESCAPE' })
  await expect(computeSkillFolderHash(root)).rejects.toMatchObject({ code: 'SKILL_AUDIT_SYMLINK_ESCAPE' })
})

it('rejects non-regular files and symlinks pointing to non-regular files', async () => {
  const fsp = await import('node:fs/promises')
  write('SKILL.md', '# skill')
  write('fifo', '')
  vi.mocked(fsp.lstat).mockImplementation(async (target) => {
    const stats = await actualFsp.lstat(target)
    if (String(target).endsWith('fifo')) {
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => false,
      })
    }
    return stats
  })
  await expect(readSkillDirectory(root)).rejects.toMatchObject({ code: 'SKILL_AUDIT_INVALID_PATH' })
  vi.mocked(fsp.lstat).mockImplementation(actualFsp.lstat)

  rmSync(join(root, 'fifo'))
  write('target-fifo', '')
  symlinkSync(join(root, 'target-fifo'), join(root, 'link-fifo'), 'file')
  vi.mocked(fsp.stat).mockImplementation(async (target) => {
    const stats = await actualFsp.stat(target)
    if (String(target).endsWith('target-fifo')) {
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
        isDirectory: () => false,
        isFile: () => false,
      })
    }
    return stats
  })
  await expect(readSkillDirectory(root)).rejects.toMatchObject({ code: 'SKILL_AUDIT_INVALID_PATH' })
  vi.mocked(fsp.stat).mockImplementation(actualFsp.stat)
})

it('detects, normalizes, deduplicates, and sorts Skill Pack guides while ignoring unsafe and non-guide paths', () => {
  expect(detectSkillPackGuides([])).toEqual([])
  expect(detectSkillPackGuides([
    'SKILL.md',
    'guides/SKILL.md',
    'guides\\zeta.MD',
    'GUIDES/Case.md',
    './guides/alpha.md',
    'guides/alpha.md',
    'guides/nested/beta.md',
    'guides/notes.txt',
    'notes/other.md',
    '../guides/escape.md',
    '/guides/abs.md',
    'guides/CON.md',
  ])).toEqual(['GUIDES/Case.md', 'guides/alpha.md', 'guides/nested/beta.md', 'guides/zeta.MD'])
})
