import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopTransport } from '../src/transport.ts'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('serves shell and application assets before the Host is ready while rejecting API requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-transport-'))
  roots.push(root)
  for (const directory of ['renderer', 'lib/welcome', 'web/assets']) await mkdir(join(root, directory), { recursive: true })
  await writeFile(join(root, 'renderer/startup.html'), 'shell')
  await writeFile(join(root, 'lib/welcome/design-platform.css'), 'palette')
  await writeFile(join(root, 'web/index.html'), '<head></head>application')
  await writeFile(join(root, 'web/assets/entry.js'), 'entry')
  const transport = new DesktopTransport({ applicationDirectory: root, frontendDirectory: join(root, 'web'),
    available: () => false, rendererId: () => 42 })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(await (await transport.document(new Request('dsh-app://shell/startup.html'))).text()).toBe('shell')
  expect(await (await transport.document(new Request('dsh-app://shell/design-platform.css'))).text()).toBe('palette')
  expect(await (await transport.document(new Request('dsh-app://app/'))).text()).toContain('application')
  expect(await (await transport.document(new Request('dsh-app://app/assets/entry.js'))).text()).toBe('entry')
  expect((await transport.document(new Request('dsh-app://foreign/'))).status).toBe(404)
  expect((await transport.document(new Request('dsh-app://app/api/read'))).status).toBe(503)
  transport.connect('http://127.0.0.1:3080/', 'session=owned')
  expect((await transport.document(new Request('dsh-app://app/api/read'))).status).toBe(503)
  expect(fetch).not.toHaveBeenCalled()
})

it('owns credentials per Host attempt and cannot invalidate a replacement with an old release', async () => {
  let available = true
  const transport = new DesktopTransport({ applicationDirectory: '', frontendDirectory: '',
    available: () => available, rendererId: () => 42 })
  const fetch = vi.fn().mockImplementation(async () => new Response('ok'))
  vi.stubGlobal('fetch', fetch)
  const first = transport.connect('http://127.0.0.1:3080/', 'session=first')
  const second = transport.connect('http://127.0.0.1:3081/', 'session=second')
  first()
  expect(transport.url).toBe('http://127.0.0.1:3081/')
  const request = new Request('dsh-app://app/api/read')
  expect(await (await transport.document(request)).text()).toBe('ok')
  const [target, init] = fetch.mock.calls[0] as [URL, RequestInit]
  expect(target.href).toBe('http://127.0.0.1:3081/api/read')
  expect(new Headers(init.headers).get('cookie')).toBe('session=second')
  available = false
  expect((await transport.document(request)).status).toBe(503)
  available = true
  second()
  second()
  expect(transport.url).toBeUndefined()
  expect((await transport.document(request)).status).toBe(503)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it.each(['http:', 'https:'])('authenticates only a ready %s Host and the current renderer', (protocol) => {
  let available = false
  let rendererId: number | undefined = 42
  const transport = new DesktopTransport({ applicationDirectory: '', frontendDirectory: '',
    available: () => available, rendererId: () => rendererId })
  const socketProtocol = protocol === 'http:' ? 'ws:' : 'wss:'
  const details = { url: `${socketProtocol}//127.0.0.1:3080/api/remote.mux`, webContentsId: 42,
    requestHeaders: { Origin: 'dsh-app://app', Cookie: 'untrusted', 'Sec-Fetch-Site': 'cross-site' } }
  expect(transport.webSocketHeaders(details)).toEqual({})
  const release = transport.connect(`${protocol}//127.0.0.1:3080/`, 'session=owned')
  expect(transport.webSocketHeaders(details)).toEqual({})
  available = true
  expect(transport.webSocketHeaders(details)).toEqual({ requestHeaders: {
    origin: `${protocol}//127.0.0.1:3080`, cookie: 'session=owned', 'sec-fetch-site': 'same-origin',
  } })
  expect(transport.webSocketHeaders({ ...details, webContentsId: 43 })).toEqual({})
  expect(transport.webSocketHeaders({ ...details, url: `${socketProtocol}//127.0.0.1:3081/api/remote.mux` })).toEqual({})
  expect(transport.webSocketHeaders({ ...details, url: `${protocol}//127.0.0.1:3080/api/remote.mux` })).toEqual({})
  expect(transport.webSocketHeaders({ ...details, requestHeaders: { Origin: 'https://foreign.example' } })).toEqual({ cancel: true })
  expect(transport.webSocketHeaders({ ...details, requestHeaders: {} })).toEqual({ cancel: true })
  rendererId = undefined
  expect(transport.webSocketHeaders(details)).toEqual({})
  rendererId = 42
  release()
  expect(transport.webSocketHeaders(details)).toEqual({})
})
