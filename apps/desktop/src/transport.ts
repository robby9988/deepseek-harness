/** Owns Desktop-private Host credentials and the renderer's authenticated transport. */

import { join } from 'node:path'
import type { BeforeSendResponse, OnBeforeSendHeadersListenerDetails } from 'electron'
import { forwardWebRequest, serveWebDocument } from './web-document.ts'

/** Static product roots and live ownership checks for one Desktop transport. */
export interface DesktopTransportOptions {
  readonly applicationDirectory: string
  readonly frontendDirectory: string
  /** The backend controller is the authority for readiness. */
  readonly available: () => boolean
  /** Only the current primary renderer may authenticate a WebSocket. */
  readonly rendererId: () => number | undefined
}

interface HostConnection {
  readonly url: URL
  readonly cookie: string
}

/** Routes packaged documents and authenticates requests without exposing credentials to a renderer. */
export class DesktopTransport {
  private connection: HostConnection | undefined

  /** @param options - Product paths and lifecycle owners consulted for every request. */
  constructor(private readonly options: DesktopTransportOptions) {}

  /** Published Host address, without its Desktop-private authentication cookie. */
  get url(): string | undefined { return this.connection?.url.href }

  /**
   * Publish one Host attempt's credentials until that attempt stops.
   * @param url - Address from the authenticated Host startup handshake.
   * @param cookie - Credential kept in the Electron main process.
   * @returns Idempotent release belonging only to this attempt; an old release cannot clear a replacement.
   */
  connect(url: string, cookie: string): () => void {
    const connection: HostConnection = { url: new URL(url), cookie }
    this.connection = connection
    return () => { if (this.connection === connection) this.connection = undefined }
  }

  /**
   * Serve a product document or forward an application API request to the ready Host.
   * @param request - Request received by the privileged application protocol.
   * @returns The static, authenticated, or unavailable response.
   */
  document(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.hostname === 'shell') {
      return serveWebDocument(request, join(this.options.applicationDirectory,
        url.pathname === '/design-platform.css' ? 'lib/welcome' : 'renderer'))
    }
    if (url.hostname !== 'app') return Promise.resolve(new Response(null, { status: 404 }))
    if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname.startsWith('/assets/')
      || ['/favicon.svg', '/manifest.webmanifest'].includes(url.pathname)) {
      return serveWebDocument(request, this.options.frontendDirectory)
    }
    const connection = this.connection
    if (connection === undefined || !this.options.available()) return Promise.resolve(new Response(null, { status: 503 }))
    return forwardWebRequest(request, connection.url.href, connection.cookie)
  }

  /**
   * Authenticate only a current application renderer's WebSocket to the owned, ready Host.
   * @param details - Electron's observed request metadata; renderer-supplied cookies are replaced.
   * @returns Header modifications, cancellation for a foreign origin, or no modifications for other requests.
   */
  webSocketHeaders(details: Pick<OnBeforeSendHeadersListenerDetails, 'url' | 'webContentsId' | 'requestHeaders'>): BeforeSendResponse {
    const connection = this.connection
    const rendererId = this.options.rendererId()
    if (connection === undefined || !this.options.available() || rendererId === undefined || details.webContentsId !== rendererId) return {}
    const target = connection.url
    const requested = new URL(details.url)
    if (requested.host !== target.host || requested.protocol !== (target.protocol === 'https:' ? 'wss:' : 'ws:')) return {}
    const headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([name, value]) => [name.toLowerCase(), value]))
    if (headers.origin !== 'dsh-app://app') return { cancel: true }
    return { requestHeaders: { ...headers, origin: target.origin, cookie: connection.cookie, 'sec-fetch-site': 'same-origin' } }
  }
}
