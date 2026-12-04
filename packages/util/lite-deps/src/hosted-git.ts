export type HostedGitType = 'github' | 'gitlab' | 'bitbucket' | 'gist'

export interface HostedGitInfo {
  readonly type: HostedGitType
  readonly domain: string
  readonly user: string
  readonly project: string
  browse(path?: string): string
}

const HOST_MAP: Readonly<Record<string, HostedGitType>> = {
  'github.com': 'github',
  'www.github.com': 'github',
  'gitlab.com': 'gitlab',
  'www.gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
  'www.bitbucket.org': 'bitbucket',
  'gist.github.com': 'gist',
}

const DOMAIN_BY_TYPE: Readonly<Record<HostedGitType, string>> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
  gist: 'gist.github.com',
}

function makeInfo(type: HostedGitType, user: string, project: string): HostedGitInfo {
  const domain = DOMAIN_BY_TYPE[type]
  return {
    type,
    domain,
    user,
    project,
    browse(subpath?: string): string {
      const base = type === 'gist'
        ? (user ? `https://${domain}/${user}/${project}` : `https://${domain}/${project}`)
        : `https://${domain}/${user}/${project}`
      if (!subpath) return base
      const clean = subpath.replace(/^\/+/u, '')
      return `${base}/${clean}`
    },
  }
}

function stripGitSuffix(segment: string): string {
  return segment.endsWith('.git') ? segment.slice(0, -4) : segment
}

/**
 * Zero-dependency parser for GitHub, GitLab, Bitbucket, and Gist repository URLs and shorthands.
 * Covers the subset of `hosted-git-info` used across DeepSeek Harness.
 */
export function fromUrl(rawInput: string | undefined): HostedGitInfo | undefined {
  if (!rawInput || typeof rawInput !== 'string') return undefined
  const input = rawInput.trim().replace(/#.*$/u, '')
  if (!input) return undefined

  // 1. Shorthand with explicit provider prefix: github:user/repo, gitlab:user/repo, bitbucket:user/repo, gist:id
  const prefixMatch = /^(github|gitlab|bitbucket|gist):(.+)$/iu.exec(input)
  if (prefixMatch) {
    const type = prefixMatch[1]!.toLowerCase() as HostedGitType
    const rest = prefixMatch[2]!.replace(/^\/+|\/+$/gu, '')
    if (type === 'gist') {
      const parts = rest.split('/').filter(Boolean)
      if (parts.length === 1) return makeInfo('gist', '', stripGitSuffix(parts[0]!))
      if (parts.length === 2) return makeInfo('gist', parts[0]!, stripGitSuffix(parts[1]!))
      return undefined
    }
    const parts = rest.split('/').filter(Boolean)
    if (parts.length === 2) {
      const user = parts[0]!
      const project = stripGitSuffix(parts[1]!)
      if (user && project) return makeInfo(type, user, project)
    }
    return undefined
  }

  // 2. Bare GitHub shorthand: user/repo (no protocol, no colon, no leading dot/slash)
  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u.test(input) && !input.startsWith('.')) {
    const [user, rawProj] = input.split('/')
    const project = stripGitSuffix(rawProj!)
    if (user && project) return makeInfo('github', user, project)
  }

  // 3. SCP-like SSH syntax: git@github.com:user/repo.git
  const scpMatch = /^(?:git\+)?(?:[^@]+@)?([a-zA-Z0-9.-]+):([^/].+)$/u.exec(input)
  if (scpMatch && !input.includes('://')) {
    const host = scpMatch[1]!.toLowerCase()
    const type = HOST_MAP[host]
    if (!type) return undefined
    const parts = scpMatch[2]!.replace(/^\/+|\/+$/gu, '').split('/').filter(Boolean)
    if (type === 'gist') {
      if (parts.length === 1) return makeInfo('gist', '', stripGitSuffix(parts[0]!))
      if (parts.length === 2) return makeInfo('gist', parts[0]!, stripGitSuffix(parts[1]!))
      return undefined
    }
    if (parts.length >= 2) {
      const user = parts[0]!
      const project = stripGitSuffix(parts[1]!)
      if (user && project) return makeInfo(type, user, project)
    }
    return undefined
  }

  // 4. Standard URLs: https://, http://, git://, ssh://, git+https://, git+ssh://
  const normalized = input.replace(/^git\+(https?|ssh):/iu, '$1:')
  let url: URL
  try {
    url = new URL(normalized)
  } catch {
    return undefined
  }
  if (!['https:', 'http:', 'git:', 'ssh:'].includes(url.protocol)) return undefined
  const type = HOST_MAP[url.hostname.toLowerCase()]
  if (!type) return undefined

  const parts = url.pathname.replace(/^\/+|\/+$/gu, '').split('/').filter(Boolean)
  if (type === 'gist') {
    if (parts.length === 1) return makeInfo('gist', '', stripGitSuffix(parts[0]!))
    if (parts.length >= 2) return makeInfo('gist', parts[0]!, stripGitSuffix(parts[1]!))
    return undefined
  }

  if (parts.length < 2) return undefined
  const user = parts[0]!
  const project = stripGitSuffix(parts[1]!)
  if (!user || !project) return undefined
  return makeInfo(type, user, project)
}

export default { fromUrl }
