import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENTS_HOME_DIR_NAME,
  DEFAULT_AGENTS_HOME_DISPLAY,
  DEFAULT_DSH_HOME_DISPLAY,
  DEFAULT_MISI_HOME_DISPLAY,
  DSH_HOME_DIR_NAME,
  MISI_HOME_DIR_NAME,
  MISI_HOME_ENV,
  agentsHomeDisplay,
  canonicalizeWatchPath,
  defaultAgentsHome,
  defaultDshHome,
  dshCachePath,
  dshHomeDisplay,
  dshHomePath,
  dshPath,
  expandHomePath,
  resolveAgentsHome,
  resolveDshHome,
} from '@deepseek-ai/dsh-home-paths'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('misi home path helpers', () => {
  it('owns the shared default Misi home directory name (~/.misi) and never defaults to ~/.dsh', () => {
    expect(MISI_HOME_DIR_NAME).toBe('.misi')
    expect(DSH_HOME_DIR_NAME).toBe('.misi')
    expect(MISI_HOME_ENV).toBe('MISI_HOME')
    expect(DEFAULT_MISI_HOME_DISPLAY).toBe('~/.misi')
    expect(DEFAULT_DSH_HOME_DISPLAY).toBe('~/.misi')
    expect(defaultDshHome()).toBe(join(homedir(), '.misi'))
  })

  it('expands tilde paths without changing non-tilde paths', () => {
    expect(expandHomePath('~')).toBe(homedir())
    expect(expandHomePath('~/.misi')).toBe(join(homedir(), '.misi'))
    expect(expandHomePath('~\\.misi')).toBe(join(homedir(), '.misi'))
    expect(expandHomePath('/tmp/.misi')).toBe('/tmp/.misi')
    expect(expandHomePath('~other/.misi')).toBe('~other/.misi')
  })

  it('resolves explicit path before MISI_HOME, DSH_HOME, and the default', () => {
    const misiEnvHome = join(homedir(), 'env-misi')
    const dshEnvHome = join(homedir(), 'env-dsh')

    expect(resolveDshHome('/tmp/explicit-misi', { MISI_HOME: '~/env-misi', DSH_HOME: '~/env-dsh' })).toBe(resolve('/tmp/explicit-misi'))
    expect(resolveDshHome(undefined, { MISI_HOME: '~/env-misi', DSH_HOME: '~/env-dsh' })).toBe(misiEnvHome)
    expect(resolveDshHome(undefined, { MISI_HOME: '   ', DSH_HOME: '~/env-dsh' })).toBe(dshEnvHome)
    expect(resolveDshHome(undefined, { DSH_HOME: '~/env-dsh' })).toBe(dshEnvHome)
    expect(resolveDshHome(undefined, {})).toBe(defaultDshHome())
  })

  it('treats empty or whitespace-only MISI_HOME and DSH_HOME as unset', () => {
    expect(resolveDshHome(undefined, { MISI_HOME: '', DSH_HOME: '' })).toBe(defaultDshHome())
    expect(resolveDshHome(undefined, { MISI_HOME: '   ', DSH_HOME: '   ' })).toBe(defaultDshHome())
  })

  it('joins child segments onto the resolved home', () => {
    vi.stubEnv('MISI_HOME', '~/env-misi')
    expect(dshHomePath()).toBe(join(homedir(), 'env-misi'))
    expect(dshHomePath('storages', 'cache')).toBe(join(homedir(), 'env-misi', 'storages', 'cache'))
  })

  it('labels a resolved home by whether it is the default root', () => {
    expect(dshHomeDisplay(resolve(defaultDshHome()))).toBe('~/.misi')
    expect(dshHomeDisplay('/some/other/root')).toBe('$DSH_HOME')
  })

  it('owns the shared default agents home directory name', () => {
    expect(AGENTS_HOME_DIR_NAME).toBe('.agents')
    expect(DEFAULT_AGENTS_HOME_DISPLAY).toBe('~/.agents')
    expect(defaultAgentsHome()).toBe(join(homedir(), '.agents'))
  })

  it('resolves an explicit agents home before DSH_AGENTS_HOME and the default', () => {
    const envHome = join(homedir(), 'env-agents')

    expect(resolveAgentsHome('/tmp/explicit-agents', { DSH_AGENTS_HOME: '~/env-agents' })).toBe(resolve('/tmp/explicit-agents'))
    expect(resolveAgentsHome(undefined, { DSH_AGENTS_HOME: '~/env-agents' })).toBe(envHome)
    expect(resolveAgentsHome(undefined, {})).toBe(defaultAgentsHome())
  })

  it('treats an empty or whitespace-only DSH_AGENTS_HOME as unset', () => {
    expect(resolveAgentsHome(undefined, { DSH_AGENTS_HOME: '' })).toBe(defaultAgentsHome())
    expect(resolveAgentsHome(undefined, { DSH_AGENTS_HOME: '   ' })).toBe(defaultAgentsHome())
  })

  it('labels a resolved agents home by whether it is the default root', () => {
    expect(agentsHomeDisplay(resolve(defaultAgentsHome()))).toBe('~/.agents')
    expect(agentsHomeDisplay('/some/other/root')).toBe('$DSH_AGENTS_HOME')
  })

  it.each([
    [undefined, join(homedir(), '.misi')],
    ['', join(homedir(), '.misi')],
    ['   ', join(homedir(), '.misi')],
    ['~/env-dsh', join(homedir(), 'env-dsh')],
    ['./relative-dsh', resolve('./relative-dsh')],
  ] as const)('resolves cache paths with DSH_HOME=%j', (home, expectedHome) => {
    vi.stubEnv('MISI_HOME', undefined)
    vi.stubEnv('DSH_HOME', home)
    try {
      expect(dshCachePath()).toBe(join(expectedHome, 'cache'))
      expect(dshCachePath('models', 'index.json')).toBe(join(expectedHome, 'cache', 'models', 'index.json'))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('resolves configured cache homes before the environment', () => {
    vi.stubEnv('MISI_HOME', undefined)
    vi.stubEnv('DSH_HOME', '~/env-dsh')
    try {
      expect(dshCachePath({ dshHome: '~/explicit-dsh' })).toBe(join(homedir(), 'explicit-dsh', 'cache'))
      expect(dshCachePath({ dshHome: './explicit-dsh' }, 'attachments', 'request-images'))
        .toBe(resolve('./explicit-dsh/cache/attachments/request-images'))
      expect(dshCachePath({}, 'attachments')).toBe(join(homedir(), 'env-dsh', 'cache', 'attachments'))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([
    [undefined, join(homedir(), '.misi')],
    ['', join(homedir(), '.misi')],
    ['~/env-dsh', join(homedir(), 'env-dsh')],
    ['./relative-dsh', resolve('./relative-dsh')],
  ] as const)('resolves category paths with DSH_HOME=%j', (home, expectedHome) => {
    vi.stubEnv('MISI_HOME', undefined)
    vi.stubEnv('DSH_HOME', home)
    for (const category of ['config', 'data', 'state', 'cache', 'backup'] as const) {
      expect(dshPath(category)).toBe(join(expectedHome, category))
      expect(dshPath(category, 'owner', 'file.json')).toBe(join(expectedHome, category, 'owner', 'file.json'))
    }
  })

  it('resolves a configured category home before the environment', () => {
    vi.stubEnv('MISI_HOME', undefined)
    vi.stubEnv('DSH_HOME', '~/env-dsh')
    expect(dshPath({ category: 'state', dshHome: '~/explicit-dsh' }, 'logs')).toBe(join(homedir(), 'explicit-dsh', 'state', 'logs'))
    expect(dshPath({ category: 'data', dshHome: undefined })).toBe(join(homedir(), 'env-dsh', 'data'))
  })

  it('canonicalizes a watcher ancestor while preserving a missing suffix', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-watch-path-'))
    const target = join(root, 'target')
    const alias = join(root, 'alias')
    try {
      await mkdir(target)
      await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
      await expect(canonicalizeWatchPath(alias)).resolves.toBe(await realpath(target))
      await expect(canonicalizeWatchPath(join(alias, 'later', 'config.yml'))).resolves.toBe(
        join(await realpath(target), 'later', 'config.yml'),
      )
      const file = join(root, 'file')
      await writeFile(file, 'not a directory')
      await expect(canonicalizeWatchPath(join(file, 'child'))).rejects.toMatchObject({ code: 'ENOTDIR' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
