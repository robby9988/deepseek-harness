import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { gzipSync, gunzipSync } from 'node:zlib'
import {
  postBuffer,
  pLimit,
  hostedGitInfo,
  selectEncoding,
  getStdoutColorLevel,
  EventSourceParserStream,
} from '../src/index.ts'

// --- 1. http-post tests (real local HTTP server) ---
test('http-post: sends gzip POST, retries 503 with Retry-After, does not follow 302, enforces 4MiB cap & AbortSignal', async () => {
  let attempts = 0
  let receivedPayload = ''
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      if (req.url === '/retry') {
        attempts += 1
        if (attempts < 3) {
          res.writeHead(503, { 'retry-after': '0' })
          res.end('temporary overload')
          return
        }
        receivedPayload = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, attempts }))
        return
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/retry' })
        res.end('redirected')
        return
      }
      if (req.url === '/large') {
        res.writeHead(200)
        res.end(Buffer.alloc(1024 * 64, 0x61))
        return
      }
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200)
            res.end('late')
          }
        }, 2000)
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const base = `http://127.0.0.1:${port}`

  try {
    const res1 = await postBuffer(`${base}/retry`, {
      body: gzipSync(Buffer.from('{"logs":[]}')),
      headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' },
      retry: { limit: 3, statusCodes: [429, 502, 503, 504], backoffLimitMs: 100 },
    })
    assert.equal(res1.statusCode, 200)
    assert.equal(attempts, 3)
    assert.equal(receivedPayload, '{"logs":[]}')

    const res2 = await postBuffer(`${base}/redirect`)
    assert.equal(res2.statusCode, 302)

    await assert.rejects(
      () => postBuffer(`${base}/large`, { maxResponseBytes: 1024 }),
      /exceeded limit/,
    )

    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('cancelled by test')), 50)
    await assert.rejects(
      () => postBuffer(`${base}/slow`, { signal: ac.signal }),
      /cancelled by test/,
    )
  } finally {
    server.close()
  }
})

// --- 2. p-limit tests ---
test('p-limit: bounds concurrency, preserves FIFO order, and propagates rejections', async () => {
  const limit = pLimit(2)
  let running = 0
  let maxRunning = 0
  const order: number[] = []

  const tasks = [1, 2, 3, 4, 5].map((n) =>
    limit(async () => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      order.push(n)
      await new Promise((r) => setTimeout(r, 15))
      running -= 1
      return n * 10
    }),
  )

  assert.equal(limit.activeCount, 2)
  assert.equal(limit.pendingCount, 3)
  const results = await Promise.all(tasks)
  assert.deepEqual(results, [10, 20, 30, 40, 50])
  assert.deepEqual(order, [1, 2, 3, 4, 5])
  assert.equal(maxRunning, 2)
  assert.equal(limit.activeCount, 0)
  assert.equal(limit.pendingCount, 0)

  await assert.rejects(
    () => limit(async () => { throw new Error('boom') }),
    /boom/,
  )
  assert.throws(() => pLimit(0), TypeError)
})

// --- 3. hosted-git tests ---
test('hosted-git: parses GitHub/GitLab/Bitbucket/Gist URLs and shorthands', () => {
  const gh = hostedGitInfo.fromUrl('git+https://github.com/deepseek-ai/deepseek-harness.git#master')
  if (!gh) assert.fail('expected gh')
  assert.equal(gh.type, 'github')
  assert.equal(gh.domain, 'github.com')
  assert.equal(gh.user, 'deepseek-ai')
  assert.equal(gh.project, 'deepseek-harness')
  assert.equal(gh.browse(), 'https://github.com/deepseek-ai/deepseek-harness')

  const gl = hostedGitInfo.fromUrl('gitlab:group/proj')
  if (!gl) assert.fail('expected gl')
  assert.equal(gl.type, 'gitlab')
  assert.equal(gl.browse(), 'https://gitlab.com/group/proj')

  const ssh = hostedGitInfo.fromUrl('git@bitbucket.org:org/repo.git')
  if (!ssh) assert.fail('expected ssh')
  assert.equal(ssh.type, 'bitbucket')
  assert.equal(ssh.browse(), 'https://bitbucket.org/org/repo')

  const gist = hostedGitInfo.fromUrl('https://gist.github.com/user/abcdef123456')
  if (!gist) assert.fail('expected gist')
  assert.equal(gist.type, 'gist')

  assert.equal(hostedGitInfo.fromUrl('https://git.internal.corp/team/repo.git'), undefined)
})

// --- 4. accept-encoding tests ---
test('accept-encoding: negotiates gzip vs identity per RFC 9110', () => {
  assert.equal(selectEncoding('gzip, deflate, br', ['gzip', 'identity']), 'gzip')
  assert.equal(selectEncoding('gzip;q=0, identity;q=1', ['gzip', 'identity']), 'identity')
  assert.equal(selectEncoding('br;q=1.0, gzip;q=0.5, *;q=0', ['gzip', 'identity']), 'gzip')
  assert.equal(selectEncoding('br', ['gzip', 'identity']), 'identity')
  assert.equal(selectEncoding('*;q=0', ['gzip', 'identity']), undefined)
  assert.equal(selectEncoding(undefined, ['gzip', 'identity']), 'gzip')
})

// --- 5. color-level tests ---
test('color-level: respects flags, FORCE_COLOR, NO_COLOR, and TTY depth', () => {
  assert.equal(getStdoutColorLevel({ env: { FORCE_COLOR: '3' }, argv: [], isTTY: false }), 3)
  assert.equal(getStdoutColorLevel({ env: { NO_COLOR: '1' }, argv: [], isTTY: true, getColorDepth: () => 24 }), 0)
  assert.equal(getStdoutColorLevel({ env: {}, argv: ['--no-color'], isTTY: true, getColorDepth: () => 24 }), 0)
  assert.equal(getStdoutColorLevel({ env: {}, argv: [], isTTY: true, getColorDepth: () => 8 }), 2)
  assert.equal(getStdoutColorLevel({ env: {}, argv: [], isTTY: false }), 0)
})

// --- 6. sse-parser tests ---
test('sse-parser: decodes chunked SSE frames, comments, CRLF, BOM, and ignores unterminated tail', async () => {
  const comments: string[] = []
  const chunks = [
    '\uFEFF: heartbeat\r\n',
    'event: message_start\r',
    '\ndata: {"type":"message_start"}\r\n\r\n',
    'data: line1\n',
    'data: line2\n\n',
    'data: unterminated-tail',
  ]
  const source = new ReadableStream<string>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      controller.close()
    },
  })

  const frames = []
  for await (const frame of source.pipeThrough(new EventSourceParserStream({ onComment: (c) => comments.push(c) }))) {
    frames.push(frame)
  }

  assert.deepEqual(comments, ['heartbeat'])
  assert.deepEqual(frames, [
    { event: 'message_start', data: '{"type":"message_start"}' },
    { data: 'line1\nline2' },
  ])
})
