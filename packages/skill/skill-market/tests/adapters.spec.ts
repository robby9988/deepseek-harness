import { afterEach, expect, it, vi } from 'vitest'
import { builtInAdapters, parseGitHubAddress, type SkillSourceAdapter, type SkillSourceOptions } from '../src/adapters.ts'
import type { SkillMarketSourceConfig } from '../src/types.ts'
import { bytes, json, routes, serve, skillDocument, tarball } from './support.ts'

const COMMIT = 'a'.repeat(40)
const ALPHA_TREE = tarball([
  { path: 'alpha/SKILL.md', content: skillDocument('alpha') },
  { path: 'alpha/reference.md', content: 'notes' },
])
const REPOSITORY = tarball([
  { path: 'repo-abc/SKILL.md', content: skillDocument('root-skill') },
  { path: 'repo-abc/skills/alpha/SKILL.md', content: skillDocument('alpha') },
  { path: 'repo-abc/skills/alpha/reference.md', content: 'notes' },
  { path: 'repo-abc/skills/broken/SKILL.md', content: '# broken\n' },
  { path: 'repo-abc/README.md', content: 'readme' },
])

afterEach(() => {
  vi.unstubAllGlobals()
})

function options(fields: Partial<SkillSourceOptions> = {}): SkillSourceOptions {
  return {
    signal: new AbortController().signal,
    text: '',
    timeoutMs: 5_000,
    maxIndexBytes: 64 * 1024,
    maxArchiveBytes: 1024 * 1024,
    maxArchiveFiles: 100,
    blockedHosts: [],
    ...fields,
  }
}

function adapterOf(kind: string): SkillSourceAdapter {
  const adapter = builtInAdapters().find(candidate => candidate.kind === kind)
  if (adapter === undefined) throw new Error(`no adapter for ${kind}`)
  return adapter
}

function source(kind: string, url: string): SkillMarketSourceConfig {
  return { id: 'src', kind, url }
}

function githubTable(overrides: Record<string, Response | Error> = {}): Record<string, Response | Error> {
  return {
    'https://codeload.github.com/owner/repo/tar.gz/HEAD': bytes(REPOSITORY),
    'https://codeload.github.com/owner/repo/tar.gz/main': bytes(REPOSITORY),
    'https://api.github.com/repos/owner/repo/commits/HEAD': json({ sha: COMMIT }),
    'https://api.github.com/repos/owner/repo/commits/main': json({ sha: COMMIT }),
    ...overrides,
  }
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(() => {
    throw new Error('expected a failure')
  }, (error: unknown) => error)
}

it.each([
  ['owner/repo', { owner: 'owner', repo: 'repo', ref: undefined, path: undefined }],
  ['https://github.com/owner/repo', { owner: 'owner', repo: 'repo', ref: undefined, path: undefined }],
  ['https://github.com/owner/repo/', { owner: 'owner', repo: 'repo', ref: undefined, path: undefined }],
  ['https://github.com/o/r/tree/main', { owner: 'o', repo: 'r', ref: 'main', path: undefined }],
  ['https://github.com/o/r/tree/main/skills/alpha', { owner: 'o', repo: 'r', ref: 'main', path: 'skills/alpha' }],
  ['https://github.com/o/r/blob/main/skills/alpha/SKILL.md', { owner: 'o', repo: 'r', ref: 'main', path: 'skills/alpha' }],
  ['https://github.com/o/r/blob/main/SKILL.md', { owner: 'o', repo: 'r', ref: 'main', path: undefined }],
])('reads the GitHub address %s', (address, expected) => {
  expect(parseGitHubAddress(address)).toEqual(expected)
})

it.each([
  ['not a url'],
  ['a/b/c'],
  ['owner/..'],
  ['./x'],
  ['https://gitlab.com/a/b'],
  ['https://github.com/owner'],
  ['https://github.com/o/r/issues'],
  ['https://github.com/o/r/tree'],
  ['https://github.com/o/r/tree/main/C:/evil'],
  ['https://github.com/o/r/tree/..'],
  ['https://github.com/o/r/tree/main?x=1'],
  ['https://github.com/o/r/tree/%E0%A4%A'],
  ['https://github.com/o/r/tree/a%20b'],
  ['https://github.com/o/r/tree/a%2f..%2fb'],
  ['https://github.com/o/r/tree/%2Fmain'],
])('refuses the GitHub address %s', (address) => {
  expect(parseGitHubAddress(address)).toBeNull()
})

it.each([
  ['github', 'owner/repo', undefined],
  ['github', 'https://gitlab.com/a/b', 'not a GitHub repository address'],
  ['skills-sh', 'https://skills.sh', undefined],
  ['skills-sh', 'skills.sh', 'not an absolute http(s) URL'],
  ['well-known', 'https://x.example', undefined],
  ['well-known', 'not a url', 'not an absolute http(s) URL'],
  ['dsh-index', 'https://index.example/skills.json', undefined],
  ['dsh-index', '/skills.json', 'not an absolute http(s) URL'],
])('reports why a %s source at %s is unusable', (kind, url, reason) => {
  expect(adapterOf(kind).problem(source(kind, url), options())).toBe(reason)
})

it.each([
  ['skills-sh', 'https://skills.sh'],
  ['well-known', 'https://x.example'],
  ['dsh-index', 'https://index.example/skills.json'],
])('reports a blocked %s source', (kind, url) => {
  const host = new URL(url).hostname
  expect(adapterOf(kind).problem(source(kind, url), options({ blockedHosts: [host] }))).toBe(`${host} is a blocked skill host`)
})

it('lists the skills of a GitHub repository', async () => {
  serve(routes(githubTable()))
  const listing = await adapterOf('github').list(source('github', 'owner/repo'), options())
  expect(listing.entries).toEqual([
    {
      id: '.', name: 'root-skill', description: 'Does one thing', tags: [],
      sourceUrl: 'https://github.com/owner/repo/tree/HEAD', ref: 'HEAD',
    },
    {
      id: 'skills/alpha', name: 'alpha', description: 'Does one thing', tags: [],
      sourceUrl: 'https://github.com/owner/repo/tree/HEAD/skills/alpha', ref: 'HEAD', skillPath: 'skills/alpha',
    },
  ])
  expect(listing.warnings).toEqual(['skills/broken: SKILL.md declares no usable name and description'])
})

it('lists only the skills under a pinned GitHub path', async () => {
  serve(routes(githubTable()))
  const listing = await adapterOf('github').list(source('github', 'https://github.com/owner/repo/tree/main/skills'), options())
  expect(listing.entries.map(entry => [entry.id, entry.ref])).toEqual([['skills/alpha', 'main']])
  expect(listing.warnings).toEqual(['skills/broken: SKILL.md declares no usable name and description'])
})

it('names the repository root in a listing warning', async () => {
  const repository = tarball([{ path: 'repo-abc/SKILL.md', content: '# broken\n' }])
  serve(routes(githubTable({ 'https://codeload.github.com/owner/repo/tar.gz/HEAD': bytes(repository) })))
  const listing = await adapterOf('github').list(source('github', 'owner/repo'), options())
  expect(listing).toEqual({ entries: [], warnings: ['.: SKILL.md declares no usable name and description'] })
})

it.each([
  ['list', (adapter: SkillSourceAdapter, bad: SkillMarketSourceConfig) => adapter.list(bad, options())],
  ['fetch', (adapter: SkillSourceAdapter, bad: SkillMarketSourceConfig) => adapter.fetch(bad, 'x', options())],
])('refuses to %s an unusable GitHub source', async (_case, read) => {
  const error = await failure(read(adapterOf('github'), source('github', 'https://gitlab.com/a/b')))
  expect(error).toMatchObject({ code: 'skill-market/invalid-source', details: { sourceId: 'src', reason: 'not a GitHub repository address' } })
})

it('fetches one skill of a GitHub repository', async () => {
  serve(routes(githubTable()))
  const tree = await adapterOf('github').fetch(source('github', 'owner/repo'), 'skills/alpha', options())
  expect([...tree.files.keys()]).toEqual(['SKILL.md', 'reference.md'])
  expect(tree.entry).toEqual({
    id: 'skills/alpha', name: 'alpha', description: 'Does one thing', tags: [],
    sourceUrl: 'https://github.com/owner/repo/tree/HEAD/skills/alpha', ref: 'HEAD', commit: COMMIT, skillPath: 'skills/alpha',
  })
  expect(tree.origin).toEqual({
    source: 'https://github.com/owner/repo', sourceType: 'github',
    sourceUrl: 'https://github.com/owner/repo/tree/HEAD/skills/alpha', ref: 'HEAD', commit: COMMIT,
    skillPath: 'skills/alpha', skillName: 'alpha', via: 'src',
  })
})

it('fetches the skill at a repository root', async () => {
  serve(routes(githubTable()))
  const tree = await adapterOf('github').fetch(source('github', 'owner/repo'), '.', options())
  expect([...tree.files.keys()]).toEqual(['SKILL.md', 'skills/alpha/SKILL.md', 'skills/alpha/reference.md', 'skills/broken/SKILL.md', 'README.md'])
  expect(tree.entry.id).toBe('.')
  expect(tree.entry.skillPath).toBeUndefined()
})

it.each([
  ['a directory the repository does not hold', 'owner/repo', 'skills/missing'],
  ['an unsafe entry id', 'owner/repo', '../evil'],
  ['an entry outside the pinned path', 'https://github.com/owner/repo/tree/main/skills', '.'],
])('refuses to fetch %s', async (_case, url, entryId) => {
  serve(routes(githubTable()))
  const error = await failure(adapterOf('github').fetch(source('github', url), entryId, options()))
  expect(error).toMatchObject({ code: 'skill-market/unknown-entry', details: { sourceId: 'src', entryId } })
})

it.each([
  ['an HTTP failure', () => new Response('missing', { status: 500 })],
  ['a document of another shape', () => json({})],
])('reads a GitHub skill whose commit %s', async (_case, respond) => {
  serve(routes(githubTable({ 'https://api.github.com/repos/owner/repo/commits/HEAD': respond() })))
  const tree = await adapterOf('github').fetch(source('github', 'owner/repo'), 'skills/alpha', options())
  expect(tree.entry.commit).toBeUndefined()
  expect(tree.origin.commit).toBeUndefined()
})

it('refuses a GitHub skill whose commit host is blocked', async () => {
  serve(routes(githubTable()))
  const error = await failure(adapterOf('github').fetch(source('github', 'owner/repo'), 'skills/alpha', options({ blockedHosts: ['api.github.com'] })))
  expect(error).toMatchObject({ code: 'skill-market/blocked-host', details: { host: 'api.github.com' } })
})

it('lists the entries a skills.sh search returns', async () => {
  const fetch = serve(routes({
    'https://skills.sh/api/search?q=&limit=100': json({
      skills: [
        {
          source: 'owner/repo', name: 'alpha', description: 'Alpha', author: 'Ann',
          version: '1.0.0', homepage: 'https://owner.example', path: 'skills/alpha',
        },
        { source: 'owner/other', path: 'skills/beta' },
        { source: 'owner/third' },
        { source: 'not-a-repo' },
      ],
    }),
  }))
  const listing = await adapterOf('skills-sh').list(source('skills-sh', 'https://skills.sh'), options())
  expect(fetch).toHaveBeenCalledWith('https://skills.sh/api/search?q=&limit=100', expect.objectContaining({ redirect: 'manual' }))
  expect(listing.entries).toEqual([
    {
      id: 'owner/repo/skills/alpha', name: 'alpha', description: 'Alpha', tags: [],
      sourceUrl: 'https://github.com/owner/repo/tree/HEAD/skills/alpha',
      author: 'Ann', version: '1.0.0', homepage: 'https://owner.example', skillPath: 'skills/alpha',
    },
    {
      id: 'owner/other/skills/beta', name: 'beta', tags: [],
      sourceUrl: 'https://github.com/owner/other/tree/HEAD/skills/beta', skillPath: 'skills/beta',
    },
    {
      id: 'owner/third', name: 'owner/third', tags: [],
      sourceUrl: 'https://github.com/owner/third/tree/HEAD',
    },
  ])
  expect(listing.warnings).toEqual(['not-a-repo: not a repository directory'])
})

it('refuses a skills.sh document of another shape', async () => {
  serve(routes({ 'https://skills.sh/api/search?q=&limit=100': json({ results: [] }) }))
  const error = await failure(adapterOf('skills-sh').list(source('skills-sh', 'https://skills.sh'), options()))
  expect(error).toMatchObject({ code: 'skill-market/invalid-index', details: { url: 'https://skills.sh/api/search?q=&limit=100' } })
})

it('refuses to list an unusable skills.sh source', async () => {
  const error = await failure(adapterOf('skills-sh').list(source('skills-sh', 'skills.sh'), options()))
  expect(error).toMatchObject({ code: 'skill-market/invalid-source', details: { sourceId: 'src' } })
})

it('fetches one skills.sh entry', async () => {
  serve(routes(githubTable()))
  const tree = await adapterOf('skills-sh').fetch(source('skills-sh', 'https://skills.sh'), 'owner/repo/skills/alpha', options())
  expect([...tree.files.keys()]).toEqual(['SKILL.md', 'reference.md'])
  expect(tree.entry).toMatchObject({
    id: 'owner/repo/skills/alpha', name: 'alpha', commit: COMMIT, skillPath: 'skills/alpha',
    sourceUrl: 'https://github.com/owner/repo/tree/HEAD/skills/alpha',
  })
  expect(tree.origin).toEqual({
    source: 'https://github.com/owner/repo', sourceType: 'github',
    sourceUrl: 'https://github.com/owner/repo/tree/HEAD/skills/alpha', ref: 'HEAD', commit: COMMIT,
    skillPath: 'skills/alpha', skillName: 'alpha', via: 'src',
  })
})

it('fetches the skills.sh entry at a repository root whose commit is unknown', async () => {
  serve(routes(githubTable({ 'https://api.github.com/repos/owner/repo/commits/HEAD': json({}) })))
  const tree = await adapterOf('skills-sh').fetch(source('skills-sh', 'https://skills.sh'), 'owner/repo', options())
  expect(tree.entry).toEqual({
    id: 'owner/repo', name: 'root-skill', description: 'Does one thing', tags: [],
    sourceUrl: 'https://github.com/owner/repo/tree/HEAD', ref: 'HEAD',
  })
  expect(tree.origin).toEqual({
    source: 'https://github.com/owner/repo', sourceType: 'github',
    sourceUrl: 'https://github.com/owner/repo/tree/HEAD', ref: 'HEAD', skillName: 'root-skill', via: 'src',
  })
})

it.each([
  ['an id that names no repository', 'nope'],
  ['an id no repository can carry', 'owner/..'],
  ['a directory the repository does not hold', 'owner/repo/skills/missing'],
])('refuses to fetch a skills.sh entry with %s', async (_case, entryId) => {
  serve(routes(githubTable()))
  const error = await failure(adapterOf('skills-sh').fetch(source('skills-sh', 'https://skills.sh'), entryId, options()))
  expect(error).toMatchObject({ code: 'skill-market/unknown-entry', details: { sourceId: 'src', entryId } })
})

it('lists the entries a well-known index declares', async () => {
  serve(routes({
    'https://x.example/.well-known/skills': json({
      skills: [
        { name: 'alpha', description: 'Alpha', tags: ['pdf'] },
        {
          name: 'beta', description: 'Beta', url: 'https://cdn.example/beta.tar.gz',
          author: 'Bea', homepage: 'https://x.example/beta', version: '2.0.0',
        },
      ],
    }),
  }))
  const listing = await adapterOf('well-known').list(source('well-known', 'https://x.example'), options())
  expect(listing).toEqual({
    entries: [
      {
        id: 'alpha', name: 'alpha', description: 'Alpha', tags: ['pdf'],
        sourceUrl: 'https://x.example/.well-known/skills/alpha.tar.gz',
      },
      {
        id: 'beta', name: 'beta', description: 'Beta', tags: [], sourceUrl: 'https://cdn.example/beta.tar.gz',
        author: 'Bea', homepage: 'https://x.example/beta', version: '2.0.0',
      },
    ],
    warnings: [],
  })
})

it('reads a well-known index from its own URL', async () => {
  const fetch = serve(routes({ 'https://x.example/.well-known/skills': json({ skills: [] }) }))
  const listing = await adapterOf('well-known').list(source('well-known', 'https://x.example/.well-known/skills/'), options())
  expect(listing.entries).toEqual([])
  expect(fetch).toHaveBeenCalledOnce()
})

it('lists an index entry that declares no description', async () => {
  serve(routes({ 'https://x.example/.well-known/skills': json({ skills: [{ name: 'alpha', tags: ['pdf'] }] }) }))
  const listing = await adapterOf('well-known').list(source('well-known', 'https://x.example'), options())
  expect(listing.entries).toEqual([
    { id: 'alpha', name: 'alpha', tags: ['pdf'], sourceUrl: 'https://x.example/.well-known/skills/alpha.tar.gz' },
  ])
})

it('lists the entries a dsh index declares', async () => {
  serve(routes({
    'https://index.example/skills.json': json({
      skills: [
        { name: 'alpha', description: 'Alpha', url: 'https://cdn.example/alpha.tar.gz' },
        { name: 'beta', description: 'Beta' },
        { name: 'gamma', description: 'Gamma', url: '/gamma.tar.gz' },
      ],
    }),
  }))
  const listing = await adapterOf('dsh-index').list(source('dsh-index', 'https://index.example/skills.json'), options())
  expect(listing.entries.map(entry => entry.id)).toEqual(['alpha'])
  expect(listing.warnings).toEqual(['beta: no tarball URL', 'gamma: no tarball URL'])
})

it('warns and filters index items pointing to blocked or private hosts', async () => {
  serve(routes({
    'https://index.example/skills.json': json({
      skills: [
        { name: 'ok', url: 'https://cdn.example/ok.tar.gz' },
        { name: 'blocked', url: 'https://blocked.example/b.tar.gz' },
        { name: 'ssrf', url: 'http://127.0.0.1/internal.tar.gz' },
      ],
    }),
  }))
  const listing = await adapterOf('dsh-index').list(
    source('dsh-index', 'https://index.example/skills.json'),
    options({ blockedHosts: ['blocked.example'] }),
  )
  expect(listing.entries.map(entry => entry.id)).toEqual(['ok'])
  expect(listing.warnings).toEqual([
    'blocked: blocked.example is a blocked skill host',
    'ssrf: 127.0.0.1 is a blocked skill host',
  ])

  serve(routes({
    'https://index.example/skills.json': json({
      skills: [
        { name: 'ok', url: 'https://cdn.example/ok.tar.gz' },
        { name: 'blocked', url: 'https://blocked.example/b.tar.gz' },
        { name: 'ssrf', url: 'http://127.0.0.1/internal.tar.gz' },
      ],
    }),
  }))
  const allowed = await adapterOf('dsh-index').list(
    source('dsh-index', 'https://index.example/skills.json'),
    options({ blockedHosts: ['blocked.example'], allowPrivateHosts: true }),
  )
  expect(allowed.entries.map(entry => entry.id)).toEqual(['ok', 'ssrf'])
})

it('refuses an index fetch whose tarball host is blocked or private', async () => {
  serve(routes({
    'https://index.example/skills.json': json({
      skills: [{ name: 'ssrf', url: 'http://169.254.169.254/latest/meta-data' }],
    }),
  }))
  const error = await failure(
    adapterOf('dsh-index').fetch(source('dsh-index', 'https://index.example/skills.json'), 'ssrf', options()),
  )
  expect(error).toMatchObject({ code: 'skill-market/blocked-host', details: { host: '169.254.169.254' } })
})

it('encodes GitHub refs containing slashes when calling codeload and API endpoints', async () => {
  const fetch = serve(routes({
    'https://codeload.github.com/owner/repo/tar.gz/release%2Fv1': bytes(REPOSITORY),
    'https://api.github.com/repos/owner/repo/commits/release%2Fv1': json({ sha: COMMIT }),
  }))
  const tree = await adapterOf('github').fetch(
    source('github', 'https://github.com/owner/repo/tree/release%2Fv1/skills/alpha'),
    'skills/alpha',
    options(),
  )
  expect(tree.entry.commit).toBe(COMMIT)
  expect(fetch).toHaveBeenCalledWith(
    'https://codeload.github.com/owner/repo/tar.gz/release%2Fv1',
    expect.objectContaining({ redirect: 'manual' }),
  )
})

it('refuses an index document of another shape', async () => {
  serve(routes({ 'https://x.example/.well-known/skills': json({ entries: [] }) }))
  const error = await failure(adapterOf('well-known').list(source('well-known', 'https://x.example'), options()))
  expect(error).toMatchObject({ code: 'skill-market/invalid-index', details: { url: 'https://x.example/.well-known/skills' } })
})

it('refuses to read an index of an unusable source', async () => {
  const error = await failure(adapterOf('well-known').list(source('well-known', 'not a url'), options()))
  expect(error).toMatchObject({ code: 'skill-market/invalid-source', details: { sourceId: 'src', reason: 'not an absolute http(s) URL' } })
})

it('fetches a well-known entry from its default tarball', async () => {
  serve(routes({
    'https://x.example/.well-known/skills': json({ skills: [{ name: 'alpha', description: 'Alpha', version: '1.0.0', tags: ['pdf'] }] }),
    'https://x.example/.well-known/skills/alpha.tar.gz': bytes(ALPHA_TREE),
  }))
  const tree = await adapterOf('well-known').fetch(source('well-known', 'https://x.example'), 'alpha', options())
  expect([...tree.files.keys()]).toEqual(['SKILL.md', 'reference.md'])
  expect(tree.entry).toEqual({
    id: 'alpha', name: 'alpha', description: 'Does one thing', tags: ['pdf'],
    sourceUrl: 'https://x.example/.well-known/skills/alpha.tar.gz', version: '1.0.0',
  })
  expect(tree.origin).toMatchObject({
    source: 'https://x.example/.well-known/skills', sourceType: 'well-known',
    sourceUrl: 'https://x.example/.well-known/skills/alpha.tar.gz', skillName: 'alpha', version: '1.0.0', via: 'src',
  })
  expect(tree.origin.wellKnownDigest).toMatch(/^[0-9a-f]{64}$/u)
})

it('keeps the author and homepage an index entry names', async () => {
  serve(routes({
    'https://x.example/.well-known/skills': json({ skills: [{ name: 'alpha', description: 'Alpha', author: 'Ann', homepage: 'https://x.example/alpha' }] }),
    'https://x.example/.well-known/skills/alpha.tar.gz': bytes(ALPHA_TREE),
  }))
  const tree = await adapterOf('well-known').fetch(source('well-known', 'https://x.example'), 'alpha', options())
  expect(tree.entry).toEqual({
    id: 'alpha', name: 'alpha', description: 'Does one thing', tags: [],
    sourceUrl: 'https://x.example/.well-known/skills/alpha.tar.gz', author: 'Ann', homepage: 'https://x.example/alpha',
  })
})

it('fetches a dsh index entry from the tarball it names', async () => {
  serve(routes({
    'https://index.example/skills.json': json({ skills: [{ name: 'alpha', description: 'Alpha', url: 'https://cdn.example/alpha.tar.gz' }] }),
    'https://cdn.example/alpha.tar.gz': bytes(ALPHA_TREE),
  }))
  const tree = await adapterOf('dsh-index').fetch(source('dsh-index', 'https://index.example/skills.json'), 'alpha', options())
  expect(tree.entry).toEqual({ id: 'alpha', name: 'alpha', description: 'Does one thing', tags: [], sourceUrl: 'https://cdn.example/alpha.tar.gz' })
  expect(tree.origin).toEqual({
    source: 'https://index.example/skills.json', sourceType: 'dsh-index',
    sourceUrl: 'https://cdn.example/alpha.tar.gz', skillName: 'alpha', via: 'src',
  })
})

it.each([
  ['an entry the index does not list', 'https://index.example/skills.json', 'missing', undefined],
  ['an entry without a tarball URL', 'https://index.example/skills.json', 'beta', undefined],
])('refuses %s', async (_case, url, entryId) => {
  serve(routes({
    'https://index.example/skills.json': json({ skills: [{ name: 'beta', description: 'Beta' }] }),
  }))
  const error = await failure(adapterOf('dsh-index').fetch(source('dsh-index', url), entryId, options()))
  expect(error).toMatchObject({ code: 'skill-market/unknown-entry', details: { sourceId: 'src', entryId } })
})

it.each([
  ['holds no SKILL.md', tarball([{ path: 'alpha/reference.md', content: 'notes' }]), 'missing-skill-document'],
  ['holds an unusable SKILL.md', tarball([{ path: 'alpha/SKILL.md', content: '# alpha\n' }]), 'invalid-skill-document'],
])('refuses an index tarball that %s', async (_case, archive, reason) => {
  serve(routes({
    'https://index.example/skills.json': json({ skills: [{ name: 'alpha', description: 'Alpha', url: 'https://cdn.example/alpha.tar.gz' }] }),
    'https://cdn.example/alpha.tar.gz': bytes(archive),
  }))
  const error = await failure(adapterOf('dsh-index').fetch(source('dsh-index', 'https://index.example/skills.json'), 'alpha', options()))
  expect(error).toMatchObject({ code: 'skill-market/invalid-entry', details: { sourceId: 'src', entryId: 'alpha', reason } })
})
