/** Command-specific prompt readiness across terminal writes, replies, and cancellation. */
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Terminal as HeadlessTerminal } from '@xterm/headless'
import type {
  SubprocessOutcome,
  SubprocessTerminalForeground,
  SubprocessTerminalHandle,
  SubprocessTerminalSignal,
} from '@deepseek-ai/dsh-subprocess'
import type { TerminalSendOperation, TerminalSendRequest } from '@deepseek-ai/dsh-terminal'
import type { ResolvedConfig } from '@deepseek-ai/dsh-terminal-bash/src/config.ts'
import { LocalPtySession } from '@deepseek-ai/dsh-terminal-bash/src/session.ts'

const PROMPT = '\x1b]133;D;0\x07dsh> '
const ANCHOR = '__command_ready_current__'
const sessions: LocalPtySession[] = []
const releases: Array<() => void> = []

class PromptTerminal implements SubprocessTerminalHandle {
  readonly pid = 123
  readonly output = new PassThrough()
  readonly writes: string[] = []
  readonly signals: SubprocessTerminalSignal[] = []
  readonly completion = Promise.withResolvers<SubprocessOutcome>()
  readonly done = this.completion.promise
  foreground: SubprocessTerminalForeground | undefined = { processGroupId: this.pid, inputWaiting: false }

  emit(data: string): void { this.output.write(data) }

  exit(): void {
    this.output.end()
    this.completion.resolve({ exitCode: 0, signal: null })
  }

  async write(data: string): Promise<void> { this.writes.push(data) }
  async resize(_cols: number, _rows: number): Promise<void> {}
  async inspectActivity() { return { state: 'unknown' as const, revision: 0 } }
  async inspectForeground(): Promise<SubprocessTerminalForeground | undefined> {
    return this.foreground === undefined ? undefined : { ...this.foreground }
  }

  async signalForeground(signal: SubprocessTerminalSignal): Promise<number> {
    this.signals.push(signal)
    return this.foreground?.processGroupId ?? this.pid
  }

  async terminate(): Promise<void> {
    this.exit()
    await this.done
  }
}

function barrier() {
  const entered = Promise.withResolvers<undefined>()
  const released = Promise.withResolvers<undefined>()
  const release = (): void => { released.resolve(undefined) }
  releases.push(release)
  return {
    entered: { promise: entered.promise, resolve: (): void => { entered.resolve(undefined) } },
    released: { promise: released.promise, resolve: release },
  }
}

afterEach(async () => {
  try {
    for (const release of releases.splice(0)) release()
    await vi.advanceTimersByTimeAsync(0)
    for (const session of sessions.splice(0)) await session.close('prompt readiness test cleanup')
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

async function setup({ knownForeground = true, exactProbeAfterMs = 100 }: {
  knownForeground?: boolean
  exactProbeAfterMs?: number
} = {}) {
  vi.useFakeTimers()
  const terminal = new PromptTerminal()
  if (!knownForeground) terminal.foreground = undefined
  const config: ResolvedConfig = {
    backendType: 'shell', shellDialect: 'pwsh', shellPath: 'pwsh', shellArgs: [], rows: 24, cols: 80,
    scrollbackLines: 100, scrollbackMaxBytes: 8192, maxReadBytes: 4096,
    pollIntervalMs: 50, exactProbeAfterMs, idleSilenceMs: 200, handoffGraceMs: 50,
    promptTailGraceMs: 0, timeoutMs: 1000, disposeGraceMs: 50,
  }
  const session = new LocalPtySession(terminal, config)
  sessions.push(session)
  const initialized = session.initialize()
  terminal.emit(PROMPT)
  await vi.advanceTimersByTimeAsync(50)
  await initialized
  return { terminal, session }
}

function observe(operation: TerminalSendOperation) {
  let settled = false
  void operation.done.then(() => { settled = true })
  return { operation, settled: () => settled }
}

async function send(session: LocalPtySession, request: Partial<TerminalSendRequest> = {}) {
  const observed = observe(session.startSend({ text: 'wrapped command', submit: true, promptAfter: ANCHOR, ...request }))
  await vi.advanceTimersByTimeAsync(0)
  return observed
}

async function expectReady(observed: ReturnType<typeof observe>): Promise<void> {
  expect(observed.settled()).toBe(true)
  expect(await observed.operation.done).toMatchObject({ waitReason: 'stdin_read', sessionStatus: { kind: 'running' } })
}

describe('command-specific prompt readiness', () => {
  it.each(['\n', '\r\n', '   \n', '   \r\n'])('settles a complete literal line ending in %j before the idle fence', async (ending) => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    terminal.emit(`result\n${ANCHOR}${ending}${PROMPT}`)

    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
    expect(terminal.writes).toEqual(['wrapped command\r'])
  })

  it.each([
    ['Unicode and regular-expression punctuation', '[ready](雪)+?'],
    ['one character', 'r'],
    ['128 UTF-16 code units', '🚀'.repeat(64)],
  ])('matches an anchor containing %s literally', async (_name, anchor) => {
    const { session, terminal } = await setup()
    const observed = await send(session, { promptAfter: anchor })
    terminal.emit(`ready雪\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)

    terminal.emit(`\n${anchor}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
  })

  it('keeps sends without a hint on the existing 50 ms prompt fence', async () => {
    const { session, terminal } = await setup()
    const observed = observe(session.startSend({ text: 'wrapped command', submit: true }))
    await vi.advanceTimersByTimeAsync(0)
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(49)
    expect(observed.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expectReady(observed)
  })

  it('waits for fragmented anchor, newline, OSC marker, and complete printable prompt', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    for (const fragment of [ANCHOR.slice(0, 8), ANCHOR.slice(8), '  \r', '\n\x1b]133;', 'D;0\x07ds', 'h>']) {
      terminal.emit(fragment)
      await vi.advanceTimersByTimeAsync(1)
      expect(observed.settled()).toBe(false)
    }
    terminal.emit(' ')
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
  })

  it.each([
    ['echoed input', `Write-Output '${ANCHOR}'\r\n${PROMPT}`],
    ['an old nonce', `__command_ready_previous__\n${PROMPT}`],
    ['a line prefix', `prefix${ANCHOR}\n${PROMPT}`],
    ['a line suffix', `${ANCHOR}suffix\n${PROMPT}`],
    ['an incomplete anchor line', `${ANCHOR.slice(0, -1)}\n${PROMPT}`],
    ['a tab suffix', `${ANCHOR}\t\n${PROMPT}`],
    ['a nonbreaking-space suffix', `${ANCHOR}\u00a0\n${PROMPT}`],
    ['a missing anchor', `result\n${PROMPT}`],
  ])('uses the silence fallback for %s without the current anchor', async (_name, output) => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    terminal.emit(output)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(245)
    expect(await observed.operation.done).toMatchObject({ waitReason: 'inferred_idle' })
  })

  it('does not reuse a preceding send\'s anchor for the next nonce', async () => {
    const { session, terminal } = await setup()
    const first = await send(session)
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(first)

    const nextAnchor = '__command_ready_next__'
    const second = await send(session, { promptAfter: nextAnchor })
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(second.settled()).toBe(false)
    terminal.emit(`\n${nextAnchor}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(second)
  })

  it.each([
    ['a prompt before the anchor', `${PROMPT}\n${ANCHOR}\n`],
    ['text following the prompt tail', `${ANCHOR}\n${PROMPT}more output`],
    ['an anchor without a controlled marker', `${ANCHOR}\ndsh> `],
  ])('falls back to silence for %s', async (_name, output) => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    terminal.emit(output)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(245)
    expect(await observed.operation.done).toMatchObject({ waitReason: 'inferred_idle' })
  })

  it('does not accept a stale prompt tail when later text arrives before inspection completes', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    const inspection = barrier()
    vi.spyOn(terminal, 'inspectForeground').mockImplementationOnce(async () => {
      inspection.entered.resolve()
      await inspection.released.promise
      return { processGroupId: terminal.pid, inputWaiting: false }
    })
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    await inspection.entered.promise
    terminal.emit('late output')
    inspection.released.resolve()
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(250)
    expect(await observed.operation.done).toMatchObject({ waitReason: 'inferred_idle' })
  })

  it('waits for a partial cursor query and for the generated reply to finish', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    const reply = barrier()
    const write = terminal.write.bind(terminal)
    vi.spyOn(terminal, 'write').mockImplementation(async (data) => {
      await write(data)
      if (/^\x1b\[\d+;\d+R$/.test(data)) {
        reply.entered.resolve()
        await reply.released.promise
      }
    })
    terminal.emit(`${ANCHOR}\n${PROMPT}\x1b[`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    expect(terminal.writes).toEqual(['wrapped command\r'])

    terminal.emit('6n')
    await vi.advanceTimersByTimeAsync(5)
    await reply.entered.promise
    expect(observed.settled()).toBe(false)
    expect(terminal.writes[1]).toMatch(/^\x1b\[\d+;\d+R$/)
    reply.released.resolve()
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
  })

  it.each([
    ['OSC', `\x1b]0;${'x'.repeat(4096)}`, '\x07'],
    ['CSI', `\x1b[${'1'.repeat(4096)}`, 'm'],
  ])('waits for an over-limit %s terminator even after its buffered prefix is discarded', async (_name, control, terminator) => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    terminal.emit(`${ANCHOR}\n${PROMPT}${control}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    terminal.emit(terminator)
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
  })

  it('waits for the emulator callback before publishing prompt readiness', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    const parsed = barrier()
    // Aggregate checks consume declarations, which erase private member types.
    const emulator: Pick<HeadlessTerminal, 'write'> = session['emulator']
    const write = emulator.write.bind(emulator)
    vi.spyOn(emulator, 'write').mockImplementation((data: string | Uint8Array, callback?: () => void) => {
      write(data, () => {
        parsed.entered.resolve()
        void parsed.released.promise.then(() => { callback?.() })
      })
    })
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    await parsed.entered.promise
    expect(observed.settled()).toBe(false)
    parsed.released.resolve()
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
  })

  it('does not publish or admit another send before the input write completes', async () => {
    const { session, terminal } = await setup()
    const input = barrier()
    const write = terminal.write.bind(terminal)
    vi.spyOn(terminal, 'write').mockImplementationOnce(async (data) => {
      await write(data)
      input.entered.resolve()
      await input.released.promise
    })
    const observed = await send(session)
    await input.entered.promise
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    expect(() => session.startSend({ text: 'successor', submit: true })).toThrow('active send')
    input.released.resolve()
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
  })

  it('requires the controlled shell to own the foreground', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    terminal.foreground = { processGroupId: 456, inputWaiting: false }
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    terminal.foreground = { processGroupId: terminal.pid, inputWaiting: false }
    terminal.emit('\x1b[0m')
    await vi.advanceTimersByTimeAsync(5)
    await expectReady(observed)
  })

  it('uses the silence fallback when startup and current foreground remain unknown', async () => {
    const { session, terminal } = await setup({ knownForeground: false })
    const observed = await send(session)
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(45)
    expect(observed.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(await observed.operation.done).toMatchObject({ waitReason: 'inferred_idle' })
  })

  it('does not accept unknown foreground after learning the shell foreground at startup', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    terminal.foreground = undefined
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    terminal.foreground = { processGroupId: terminal.pid, inputWaiting: false }
    await vi.advanceTimersByTimeAsync(45)
    await expectReady(observed)
  })

  it.each([false, true])('distinguishes an input-wait observation from a delayed command marker (hint: %s)', async (hint) => {
    const { session, terminal } = await setup({ exactProbeAfterMs: 150 })
    const candidate = barrier()
    const tail = barrier()
    const startedAt = Date.now()
    const inspect = terminal.inspectForeground.bind(terminal)
    vi.spyOn(terminal, 'inspectForeground').mockImplementation(async () => {
      const foreground = await inspect()
      if (Date.now() - startedAt >= 150) {
        candidate.entered.resolve()
        await candidate.released.promise
      }
      return foreground
    })
    terminal.foreground = { processGroupId: terminal.pid, inputWaiting: true }
    const observed = observe(session.startSend({
      text: 'wrapped command', submit: true, ...hint ? { promptAfter: ANCHOR } : {},
    }))
    await vi.advanceTimersByTimeAsync(0)
    terminal.foreground = { processGroupId: terminal.pid, inputWaiting: false }
    terminal.emit('__command_start__\ncommand output\n')
    const deliverTail = (async () => {
      tail.entered.resolve()
      await tail.released.promise
      terminal.emit(`__command_end__:0\n${ANCHOR}\n${PROMPT}`)
    })()
    try {
      await tail.entered.promise
      await vi.advanceTimersByTimeAsync(50)
      expect(observed.settled()).toBe(false)
      // A thread can return to terminal input while END/READY is still undelivered.
      terminal.foreground = { processGroupId: terminal.pid, inputWaiting: true }
      await vi.advanceTimersByTimeAsync(100)
      await candidate.entered.promise
      expect(observed.settled()).toBe(false)
      candidate.released.resolve()
      await vi.advanceTimersByTimeAsync(0)

      if (hint) {
        expect(observed.settled(), 'stdin waiting must not consume a hinted command before its marker arrives').toBe(false)
        tail.released.resolve()
        await deliverTail
        await vi.advanceTimersByTimeAsync(5)
        await expectReady(observed)
      } else {
        await expectReady(observed)
        expect((await observed.operation.done).viewport).toBe('__command_start__\ncommand output\n')
      }
    } finally {
      candidate.released.resolve()
      tail.released.resolve()
      await deliverTail
    }
  })

  it('rechecks foreground after protocol work starts during the awaited inspection', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    const inspection = barrier()
    const inspect = vi.spyOn(terminal, 'inspectForeground').mockImplementationOnce(async () => {
      inspection.entered.resolve()
      await inspection.released.promise
      return { processGroupId: terminal.pid, inputWaiting: false }
    })
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    await inspection.entered.promise
    terminal.foreground = { processGroupId: 456, inputWaiting: false }
    terminal.emit('\x1b[6n')
    inspection.released.resolve()
    await vi.advanceTimersByTimeAsync(5)
    expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(terminal.writes[1]).toMatch(/^\x1b\[\d+;\d+R$/)
    expect(observed.settled()).toBe(false)
    terminal.exit()
    expect(await observed.operation.done).toMatchObject({ waitReason: 'session_exit' })
  })

  it.each(['cancel', 'abort', 'SIGINT'] as const)('disables early prompt readiness after %s', async (kind) => {
    const { session, terminal } = await setup()
    const controller = new AbortController()
    const observed = await send(session, { signal: controller.signal })
    const interrupt = barrier()
    const signal = terminal.signalForeground.bind(terminal)
    vi.spyOn(terminal, 'signalForeground').mockImplementationOnce(async (value) => {
      interrupt.entered.resolve()
      await interrupt.released.promise
      return signal(value)
    })
    const delivered = kind === 'SIGINT' ? session.signal('SIGINT') : undefined
    if (kind === 'cancel') expect(observed.operation.cancel()).toBe(true)
    if (kind === 'abort') controller.abort(new Error('test cancelled'))
    await interrupt.entered.promise
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    interrupt.released.resolve()
    await delivered
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    expect(terminal.signals).toEqual(['SIGINT'])
    await vi.advanceTimersByTimeAsync(100)
    await expectReady(observed)
  })

  it('does not restore the readiness hint after an external signal fails', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    vi.spyOn(terminal, 'signalForeground').mockRejectedValueOnce(new Error('signal delivery failed'))
    await expect(session.signal('SIGINT')).rejects.toThrow('signal delivery failed')
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    expect(observed.settled()).toBe(false)
    await vi.advanceTimersByTimeAsync(45)
    await expectReady(observed)
  })

  it('settles a closing session as exit while a readiness inspection is pending', async () => {
    const { session, terminal } = await setup()
    const observed = await send(session)
    const inspection = barrier()
    vi.spyOn(terminal, 'inspectForeground').mockImplementationOnce(async () => {
      inspection.entered.resolve()
      await inspection.released.promise
      return { processGroupId: terminal.pid, inputWaiting: false }
    })
    terminal.emit(`${ANCHOR}\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(5)
    await inspection.entered.promise
    await session.close('close during prompt inspection')
    expect(await observed.operation.done).toMatchObject({ waitReason: 'session_exit' })
    inspection.released.resolve()
    await vi.advanceTimersByTimeAsync(5)
    expect(() => session.startSend({ text: 'late successor', submit: true })).toThrow('closing')
  })

  it.each(['', 'x'.repeat(129), 'ready\n', 'ready\r', 'ready\t', 'ready\x00', 'ready\x1b', 'ready\x7f'])(
    'rejects invalid anchor %j before reserving a send', async (promptAfter) => {
      const { session, terminal } = await setup()
      expect(() => session.startSend({ text: 'invalid', submit: true, promptAfter })).toThrow(expect.objectContaining({ code: 'INVALID_PROMPT_ANCHOR' }))
      expect(terminal.writes).toEqual([])
      const observed = await send(session)
      terminal.emit(`${ANCHOR}\n${PROMPT}`)
      await vi.advanceTimersByTimeAsync(5)
      await expectReady(observed)
    },
  )
})
