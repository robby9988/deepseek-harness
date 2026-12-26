// @vitest-environment jsdom
/** Click capture preserves draft edits and Session ownership without composer banners. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SpeechPreparationState, SpeechProviderId, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { VoiceInput, type VoiceInputProps } from '../src/client/VoiceInput.tsx'
import { RecordingError, Recording } from '../src/client/audio.ts'
import type { DesktopMultimodalApi, DesktopSnapLifecycleEvent, DesktopVoiceCommand } from '../src/client/desktop-bridge.ts'
import type { SpeechReadiness } from '../src/client/readiness.ts'
import { DEFAULT_VOICE_PREFERENCES, type VoicePreferences } from '../src/client/voice-preferences.ts'
import { zh } from '../src/client/locales.ts'
import { captureFixture } from './audio-fixture.client.ts'

beforeEach(() => { vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1)); vi.stubGlobal('cancelAnimationFrame', vi.fn()) })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete (window as { dshDesktop?: unknown }).dshDesktop
})
const id = 'sensevoice-local' as SpeechProviderId
const transcript: Transcript = { text: '检查 TypeScript 类型', audioSeconds: 2, inferenceSeconds: 0.4 }
function fixture(recording?: Recording, navigable = true, prefs: VoicePreferences = DEFAULT_VOICE_PREFERENCES) {
  const capture = Object.assign(new Recording(() => {}), {
    start: vi.fn<Recording['start']>(async () => {}),
    stop: vi.fn(async () => new Uint8Array(48)),
    snapshotWave: vi.fn(() => new Uint8Array(48) as Uint8Array<ArrayBuffer> | undefined),
    amplitude: vi.fn(() => 0),
    dispose: vi.fn(async () => {}),
  })
  const inputActions = { notify: vi.fn(), insertQuote: () => false,
    captureInsertion: vi.fn(() => ({ start: 3, end: 3, draftRev: 1 })), insertText: vi.fn(() => true),
    setDraft: vi.fn(), persistDraft: vi.fn(), addAttachments: vi.fn(() => true), removeAttachment: vi.fn(),
    pruneAttachments: vi.fn(), submit: vi.fn() }
  const readiness = createSnapshotStore<SpeechReadiness>({ connected: true, error: null, catalog: {
    providers: [{ id, name: 'SenseVoiceSmall', location: 'host-local', languages: ['auto', 'zh', 'en', 'ja'], preparation: { phase: 'ready' } }],
    selection: { mode: 'explicit', providerId: id, language: 'auto' }, maxAudioBytes: 100, maxDurationSeconds: 120,
  } })
  const voicePreferences = createSnapshotStore<VoicePreferences>(prefs)
  const transcribe = vi.fn<(request: unknown, signal: AbortSignal) => Promise<RemoteResult<Transcript>>>(
    async () => ({ ok: true, value: transcript }))
  const props: VoiceInputProps = { sessionId: 'one' as SessionId, inputActions, transcribe, locked: false, onActiveChange: vi.fn(),
    openSettings: vi.fn(), prepare: vi.fn(async () => {}), cancelPreparation: vi.fn(async () => {}), configure: vi.fn(async () => {}),
    selectMicrophone: vi.fn(), updatePreferences: vi.fn(),
    useMicrophoneDevice: bindSnapshotSelector(createSnapshotStore({ id: '', label: '' })),
    useVoicePreferences: bindSnapshotSelector(voicePreferences),
    useThemeScheme: bindSnapshotSelector(createSnapshotStore<'light' | 'dark'>('light')),
    useSpeechReadiness: bindSnapshotSelector(readiness), createRecording: () => recording ?? capture,
    usePluginNavigation: bindSnapshotSelector(createSnapshotStore(navigable)),
    useAccountSignIn: bindSnapshotSelector(createSnapshotStore(false)), signIn: vi.fn(),
    t: makeTranslate(zh, commonZh) }
  const view = render(<VoiceInput {...props} />)
  return { props, capture, inputActions, readiness, voicePreferences, transcribe, view }
}
async function start(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await screen.findByRole('button', { name: zh.stop })
}
function stop(): void { fireEvent.click(screen.getByRole('button', { name: zh.stop })) }

it('clicks to record, shows measured audio, and stops to insert without sending or a popup', async () => {
  const b = fixture()
  fireEvent.pointerEnter(screen.getByRole('button', { name: zh.start }).parentElement!)
  expect((await screen.findByRole('tooltip')).textContent).toBe('听写')
  fireEvent.mouseDown(screen.getByRole('button', { name: zh.start }))
  await start()
  expect(b.props.onActiveChange).toHaveBeenLastCalledWith(true)
  expect(screen.getByRole('img', { name: zh.recording })).toBeTruthy()
  expect(b.transcribe).not.toHaveBeenCalled()
  stop()
  await waitFor(() => { expect(b.inputActions.insertText).toHaveBeenCalledWith(transcript.text, { start: 3, end: 3, draftRev: 1 }) })
  expect(b.inputActions.submit).not.toHaveBeenCalled()
  expect(b.inputActions.notify).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(b.props.onActiveChange).toHaveBeenLastCalledWith(false)
})

it.each(['cancel', 'escape'])('releases a recording without transcription on %s', async (how) => {
  const b = fixture(); await start()
  if (how === 'cancel') fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  if (how === 'escape') fireEvent.keyDown(document, { key: 'Escape' })
  await screen.findByRole('button', { name: zh.start })
  expect(b.capture.dispose).toHaveBeenCalled()
  expect(b.transcribe).not.toHaveBeenCalled()
})

it('keeps recording across window blur and document visibility changes', async () => {
  const b = fixture(); await start()
  fireEvent.blur(window)
  Object.defineProperty(document, 'hidden', { configurable: true, value: true })
  try { fireEvent(document, new Event('visibilitychange')) } finally { delete (document as { hidden?: boolean }).hidden }
  expect(screen.getByRole('button', { name: zh.stop })).toBeTruthy()
  expect(b.capture.dispose).not.toHaveBeenCalled()
  stop()
  await waitFor(() => { expect(b.inputActions.insertText).toHaveBeenCalledOnce() })
})

it.each([false, true])('invalidates permission settlement after cancel (failure=%s)', async (failure) => {
  const b = fixture(), permission = Promise.withResolvers<undefined>()
  b.capture.start.mockReturnValueOnce(permission.promise)
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  expect(screen.getByRole('status').textContent).toBe(zh.requesting)
  fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  if (failure) permission.reject(new Error('permission closed'))
  else permission.resolve(undefined)
  await act(async () => {})
  expect(b.capture.dispose).toHaveBeenCalled()
  expect(b.inputActions.notify).not.toHaveBeenCalled()
  expect(screen.queryByText('permission closed')).toBeNull()
})

it('keeps provider and language fixed and preserves conflicting text for explicit insertion', async () => {
  const b = fixture(); b.inputActions.insertText.mockReturnValue(false)
  await start()
  const state = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ ...state, catalog: { ...state.catalog!, selection: { mode: 'explicit', providerId: id, language: 'en' } } }) })
  stop()
  const insert = await screen.findByRole('button', { name: zh.insert })
  expect(b.transcribe).toHaveBeenCalledWith(expect.objectContaining({ language: 'auto' }), expect.any(AbortSignal))
  fireEvent.click(insert)
  expect(screen.getByRole('button', { name: zh.insert })).toBeTruthy()
  b.inputActions.insertText.mockReturnValue(true)
  fireEvent.click(insert)
  expect(screen.getByRole('button', { name: zh.start })).toBeTruthy()
  b.inputActions.insertText.mockReturnValue(false)
  await start(); stop()
  fireEvent.click(await screen.findByRole('button', { name: zh.discard }))
  expect(screen.queryByRole('button', { name: zh.insert })).toBeNull()
})

it.each(['transcription', 'conversion', 'failed conversion'])('discards late %s after switching Sessions', async (phase) => {
  const b = fixture(), result = Promise.withResolvers<RemoteResult<Transcript>>()
  const conversion = Promise.withResolvers<Uint8Array<ArrayBuffer>>()
  if (phase === 'transcription') b.transcribe.mockReturnValueOnce(result.promise)
  else b.capture.stop.mockReturnValueOnce(conversion.promise)
  await start(); stop()
  await act(async () => {})
  b.view.rerender(<VoiceInput {...b.props} sessionId={'two' as SessionId} />)
  if (phase === 'transcription') result.resolve({ ok: true, value: transcript })
  else if (phase === 'conversion') conversion.resolve(new Uint8Array(48))
  else conversion.reject(new Error('cancelled'))
  await act(async () => {})
  expect(b.inputActions.insertText).not.toHaveBeenCalled()
  expect(b.inputActions.notify).not.toHaveBeenCalled()
})

it('keeps empty-speech and service errors inside the toolbar with retry and dismissal', async () => {
  const b = fixture()
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { ...transcript, text: '' } })
  await start(); stop()
  expect((await screen.findByRole('status')).textContent).toBe(zh.empty)
  expect(b.inputActions.notify).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: zh.retryRecording }))
  await screen.findByRole('button', { name: zh.stop })
  b.transcribe.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
  stop()
  await screen.findByText('语音识别失败：offline')
  fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  expect(screen.getByRole('button', { name: zh.start })).toBeTruthy()
})

it.each([new RecordingError('permission'), new Error('device lost'), 'device lost'])('handles capture failure locally (%s)', async (failure) => {
  const b = fixture(); b.capture.start.mockRejectedValueOnce(failure)
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await screen.findByText(failure instanceof RecordingError ? zh.permission : '语音识别失败：device lost')
  expect(b.inputActions.notify).not.toHaveBeenCalled()
})

it.each([new RecordingError('empty'), new Error('decode failed'), 'decode failed'])('handles conversion failure locally (%s)', async (failure) => {
  const b = fixture(); b.capture.stop.mockRejectedValueOnce(failure)
  await start(); stop()
  await screen.findByText(failure instanceof RecordingError ? zh.empty : '语音识别失败：decode failed')
  expect(b.capture.dispose).toHaveBeenCalledOnce()
  expect(b.inputActions.insertText).not.toHaveBeenCalled()
})

it('bounds recordings, indicates idle wake-up, and cancels an in-flight transcription', async () => {
  const b = fixture(), result = Promise.withResolvers<RemoteResult<Transcript>>()
  b.transcribe.mockReturnValueOnce(result.promise)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  fireEvent.click(screen.getByRole('button', { name: zh.start })); await act(async () => {})
  await act(async () => { await vi.advanceTimersByTimeAsync(120000) })
  expect(b.capture.stop).toHaveBeenCalledWith(120)
  fireEvent.blur(window)
  const state = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ ...state, catalog: { ...state.catalog!, providers: [
    { ...state.catalog!.providers[0]!, preparation: { phase: 'waking', startedAt: Date.now() } },
  ] } }) })
  expect(screen.getByRole('status').textContent).toBe(zh.wakingShort)
  expect(b.transcribe.mock.calls[0]?.[1].aborted).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  expect(b.transcribe.mock.calls[0]?.[1].aborted).toBe(true)
  result.resolve({ ok: true, value: transcript }); await act(async () => {})
  expect(b.inputActions.insertText).not.toHaveBeenCalled()
})

it('rejects excessive audio and keeps locked recognition disabled', async () => {
  const b = fixture(); b.capture.stop.mockResolvedValueOnce(new Uint8Array(101))
  await start(); stop(); await screen.findByText(zh.tooLarge)
  expect(b.transcribe).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  act(() => { b.readiness.set({ catalog: null, connected: false, error: null }) })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: zh['setupPrompt.trigger'] }).disabled).toBe(false)
  b.view.rerender(<VoiceInput {...b.props} locked />)
  const locked = screen.getByRole<HTMLButtonElement>('button', { name: zh['setupPrompt.trigger'] })
  expect(locked.disabled).toBe(true)
  fireEvent.click(locked)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(b.capture.start).toHaveBeenCalledOnce()
})

it('releases expansion and contains cleanup failures on unmount', async () => {
  const b = fixture()
  fireEvent.keyDown(document, { key: 'x' }); fireEvent.blur(window); fireEvent(document, new Event('visibilitychange'))
  await start()
  b.capture.dispose.mockRejectedValueOnce(new Error('already closed'))
  b.view.unmount(); await act(async () => {})
  expect(b.props.onActiveChange).toHaveBeenLastCalledWith(false)
  expect(b.capture.dispose).toHaveBeenCalledOnce()
})

it('coalesces repeated capture and stop clicks before the toolbar rerenders', async () => {
  const b = fixture(), microphone = screen.getByRole<HTMLButtonElement>('button', { name: zh.start })
  act(() => { microphone.click(); microphone.click() })
  const stopButton = await screen.findByRole<HTMLButtonElement>('button', { name: zh.stop })
  act(() => { stopButton.click(); stopButton.click() })
  await waitFor(() => { expect(b.inputActions.insertText).toHaveBeenCalledOnce() })
  expect(b.capture.start).toHaveBeenCalledOnce()
  expect(b.capture.stop).toHaveBeenCalledOnce()
})

it('ends the recording UI immediately on a device failure and clears automatic transcription', async () => {
  const devices = captureFixture(), b = fixture(devices.recording), closing = Promise.withResolvers<undefined>()
  devices.close.mockReturnValueOnce(closing.promise)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    fireEvent.click(screen.getByRole('button', { name: zh.start }))
    await act(async () => {})
    expect(screen.getByRole('button', { name: zh.stop })).toBeTruthy()
    act(() => { devices.failRecorder() })
    expect(screen.queryByRole('button', { name: zh.stop })).toBeNull()
    expect(screen.queryByRole('img', { name: zh.recording })).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(zh.interrupted)
    expect(devices.disposed).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(120000) })
    expect(b.transcribe).not.toHaveBeenCalled()
    expect(b.inputActions.notify).not.toHaveBeenCalled()
  } finally { closing.resolve(undefined); await devices.recording.dispose() }
})

it.each(['cancel', 'session', 'unmount', 'finishing', 'finished'])('ignores interruption notifications after %s', async (action) => {
  const b = fixture()
  await start()
  const failed = b.capture.start.mock.calls[0]![0]!
  if (action === 'cancel') fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  if (action === 'session') b.view.rerender(<VoiceInput {...b.props} sessionId={'two' as SessionId} />)
  if (action === 'unmount') b.view.unmount()
  const pending = Promise.withResolvers<RemoteResult<Transcript>>()
  if (action === 'finishing') b.transcribe.mockReturnValueOnce(pending.promise)
  if (action === 'finishing' || action === 'finished') { stop(); await act(async () => {}) }
  try {
    act(() => { failed(new RecordingError('interrupted')) })
    expect(screen.queryByText(zh.interrupted)).toBeNull()
    expect(b.inputActions.notify).not.toHaveBeenCalled()
  } finally { pending.resolve({ ok: true, value: transcript }); await act(async () => {}) }
})

it('does not restore recording when capture reports failure before start settles', async () => {
  const b = fixture()
  b.capture.start.mockImplementationOnce(async (failed) => { failed!(new RecordingError('interrupted')) })
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await act(async () => {})
  expect(screen.getByRole('status').textContent).toBe(zh.interrupted)
  expect(screen.queryByRole('button', { name: zh.stop })).toBeNull()
  expect(b.transcribe).not.toHaveBeenCalled()
})

it('allows recording while verified local resources are waking', async () => {
  const b = fixture(), state = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ ...state, catalog: { ...state.catalog!, providers: [
    { ...state.catalog!.providers[0]!, preparation: { phase: 'waking', startedAt: 0 } },
  ] } }) })
  await start()
  stop()
  await waitFor(() => { expect(b.inputActions.insertText).toHaveBeenCalledWith(transcript.text, expect.anything()) })
})

it('keeps the first recording after the permission prompt causes window blur', async () => {
  const b = fixture(), permission = Promise.withResolvers<undefined>()
  b.capture.start.mockReturnValueOnce(permission.promise)
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  fireEvent.blur(window)
  expect(screen.getByRole('status').textContent).toBe(zh.requesting)
  expect(b.capture.dispose).not.toHaveBeenCalled()
  permission.resolve(undefined)
  await screen.findByRole('button', { name: zh.stop })
  stop()
  await waitFor(() => { expect(b.inputActions.insertText).toHaveBeenCalledOnce() })
})

it.each(['escape', 'session'])('discards pending permission after %s', async (action) => {
  const b = fixture(), permission = Promise.withResolvers<undefined>()
  b.capture.start.mockReturnValueOnce(permission.promise)
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  if (action === 'escape') fireEvent.keyDown(document, { key: 'Escape' })
  if (action === 'session') b.view.rerender(<VoiceInput {...b.props} sessionId={'two' as SessionId} />)
  permission.resolve(undefined)
  await act(async () => {})
  expect(b.capture.dispose).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: zh.start })).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.stop })).toBeNull()
  expect(b.transcribe).not.toHaveBeenCalled()
})

it('offers installation on click without a preparation tooltip', () => {
  const b = fixture(), state = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ ...state, catalog: { ...state.catalog!, providers: [
    { ...state.catalog!.providers[0]!, preparation: { phase: 'unprepared' } },
  ] } }) })
  const mic = screen.getByRole<HTMLButtonElement>('button', { name: zh['setupPrompt.trigger'] })
  expect(mic.disabled).toBe(false)
  expect(mic.getAttribute('aria-haspopup')).toBe('dialog')
  fireEvent.pointerEnter(mic.parentElement!)
  expect(screen.queryByRole('tooltip')).toBeNull()
  fireEvent.click(mic)
  expect(screen.getByRole('dialog').textContent).toContain(zh['setupPrompt.body'])
  expect(b.capture.start).not.toHaveBeenCalled()
  expect(b.props.prepare).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.open'] }))
  expect(b.props.openSettings).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it.each<SpeechPreparationState>([
  { phase: 'checking', step: 'check', startedAt: 0 },
  { phase: 'downloading', resource: 'model', completedBytes: 0 },
  { phase: 'failed', message: 'download failed' },
  { phase: 'cancelled' },
])('guides $phase recognition to its status page without starting recording or preparation', (preparation) => {
  const b = fixture(), state = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ ...state, catalog: { ...state.catalog!, providers: [
    { ...state.catalog!.providers[0]!, preparation },
  ] } }) })
  fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
  expect(screen.getByRole('dialog').textContent).toContain(zh['setupPrompt.unavailableBody'])
  expect(screen.queryByText(zh['setupPrompt.body'])).toBeNull()
  expect(b.capture.start).not.toHaveBeenCalled()
  expect(b.props.prepare).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: zh['setupPrompt.details'] }))
  expect(b.props.openSettings).toHaveBeenCalledOnce()
})

it('offers no plugin details from setup guidance while the Plugins page navigation is absent', () => {
  const b = fixture(undefined, false), state = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ ...state, catalog: { ...state.catalog!, providers: [
    { ...state.catalog!.providers[0]!, preparation: { phase: 'unprepared' } },
  ] } }) })
  fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.queryByRole('button', { name: zh['setupPrompt.open'] })).toBeNull()
  expect(dialog.getByRole('button', { name: zh['setupPrompt.later'] })).toBeTruthy()
  expect(b.props.openSettings).not.toHaveBeenCalled()
})

it('moves focus into setup guidance, contains Tab traversal, and restores the draft focus on dismissal', () => {
  const b = fixture()
  render(<textarea aria-label="draft" defaultValue="Keep this draft" />)
  const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'draft' })
  act(() => { b.readiness.set({ catalog: null, connected: false, error: 'offline' }) })
  draft.focus()
  const mic = screen.getByRole('button', { name: zh['setupPrompt.trigger'] })
  fireEvent.mouseDown(mic)
  fireEvent.click(mic)
  const dialog = screen.getByRole('dialog')
  const details = within(dialog).getByRole('button', { name: zh['setupPrompt.details'] })
  const close = within(dialog).getByRole('button', { name: zh.cancel })
  expect(document.activeElement).toBe(details)
  fireEvent.keyDown(details, { key: 'Tab' })
  expect(document.activeElement).toBe(close)
  fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(details)
  fireEvent.keyDown(details, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(draft)
  expect(draft.value).toBe('Keep this draft')
  expect(b.inputActions.submit).not.toHaveBeenCalled()
  expect(b.props.openSettings).not.toHaveBeenCalled()
})

it.each(['later', 'escape', 'ready', 'session'])('dismisses unavailable recognition guidance on %s without changing the draft', (reason) => {
  const b = fixture(), ready = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ catalog: null, connected: false, error: 'offline' }) })
  const open = () => { fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.trigger'] })) }
  open()
  expect(screen.getByRole('dialog').textContent).toContain(zh['setupPrompt.unavailableTitle'])
  if (reason === 'later') fireEvent.click(screen.getByRole('button', { name: zh['setupPrompt.later'] }))
  if (reason === 'escape') fireEvent.keyDown(document, { key: 'Escape' })
  if (reason === 'ready') act(() => { b.readiness.set(ready) })
  if (reason === 'session') b.view.rerender(<VoiceInput {...b.props} sessionId={'two' as SessionId} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(b.props.openSettings).not.toHaveBeenCalled()
  expect(b.capture.start).not.toHaveBeenCalled()
  expect(b.inputActions.setDraft).not.toHaveBeenCalled()
  expect(b.inputActions.insertText).not.toHaveBeenCalled()
  if (reason === 'ready') {
    act(() => { b.readiness.set({ ...ready, connected: false }) })
    expect(screen.queryByRole('dialog')).toBeNull()
  } else {
    open()
    expect(screen.getByRole('dialog')).toBeTruthy()
  }
})

it('shows live streaming gray preview, adopts preview on Tab, and submits on Enter or Send button', async () => {
  vi.useFakeTimers()
  const b = fixture()
  render(<textarea aria-label="composer" />)
  const composer = screen.getByRole('textbox', { name: 'composer' })
  b.capture.amplitude.mockReturnValue(0.2)
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '实时预览文本', audioSeconds: 1, inferenceSeconds: 0.1 } })
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await act(async () => {})
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(b.transcribe).toHaveBeenCalledWith(expect.objectContaining({ preview: true }), expect.any(AbortSignal))
  expect(screen.getByText('实时预览文本')).toBeTruthy()

  // Tab adopts preview text, cancels capture, and focuses composer
  fireEvent.keyDown(document, { key: 'Tab' })
  await act(async () => {})
  expect(b.inputActions.insertText).toHaveBeenCalledWith('实时预览文本', { start: 3, end: 3, draftRev: 1 })
  expect(document.activeElement).toBe(composer)
  expect(b.capture.dispose).toHaveBeenCalledOnce()

  // Enter submits after final transcription inserts cleanly
  b.inputActions.insertText.mockClear()
  b.inputActions.submit.mockClear()
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await act(async () => {})
  fireEvent.keyDown(document, { key: 'Enter', shiftKey: true })
  expect(b.capture.stop).not.toHaveBeenCalled()
  fireEvent.keyDown(document, { key: 'Enter' })
  await act(async () => {})
  expect(b.inputActions.insertText).toHaveBeenCalledWith(transcript.text, { start: 3, end: 3, draftRev: 1 })
  expect(b.inputActions.submit).toHaveBeenCalledOnce()

  // Compact Send button submits cleanly
  b.inputActions.submit.mockClear()
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: zh.send }))
  await act(async () => {})
  expect(b.inputActions.submit).toHaveBeenCalledOnce()

  // Browser-mode Alt+Space toggles recording on/off and opens setup when unprepared
  b.inputActions.insertText.mockClear()
  fireEvent.keyDown(document, { code: 'Space', altKey: true })
  await act(async () => {})
  expect(screen.getByRole('button', { name: zh.stop })).toBeTruthy()
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  fireEvent.keyDown(document, { code: 'Space', altKey: true })
  await act(async () => {})
  expect(b.inputActions.insertText).toHaveBeenCalledWith(transcript.text, { start: 3, end: 3, draftRev: 1 })

  const readySnap = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ catalog: null, connected: false, error: 'offline' }) })
  fireEvent.keyDown(document, { code: 'Space', altKey: true })
  expect(screen.getByRole('dialog')).toBeTruthy()
  act(() => { b.readiness.set(readySnap) })
})

it('ignores preview failures and skips previews when silent, oversized, or empty', async () => {
  vi.useFakeTimers()
  const b = fixture()
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await act(async () => {})
  // Silent: amplitude 0 -> no preview fired
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(b.transcribe).not.toHaveBeenCalled()

  // Speech present but snapshotWave returns undefined
  b.capture.amplitude.mockReturnValue(0.2)
  b.capture.snapshotWave.mockReturnValueOnce(undefined)
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(b.transcribe).not.toHaveBeenCalled()

  // Preview throws -> silently ignored
  b.transcribe.mockRejectedValueOnce(new Error('preview transient'))
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(screen.getByRole('button', { name: zh.stop })).toBeTruthy()

  // Preview returns empty -> ignored
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '', audioSeconds: 1, inferenceSeconds: 0.1 } })
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(screen.queryByLabelText(zh.adoptPreview)).toBeNull()

  // Preview returns filler-only text with cleanFillers enabled -> ignored
  act(() => { b.voicePreferences.set({ autoSend: false, cleanFillers: true, streamingPreview: true, customHotwords: '' }) })
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '嗯，呃，', audioSeconds: 1, inferenceSeconds: 0.1 } })
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(screen.queryByLabelText(zh.adoptPreview)).toBeNull()

  // Toggle streamingPreview off while recording -> skips polling
  act(() => { b.voicePreferences.set({ autoSend: false, cleanFillers: true, streamingPreview: false, customHotwords: '' }) })
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  act(() => { b.voicePreferences.set({ autoSend: false, cleanFillers: true, streamingPreview: true, customHotwords: '' }) })

  // Preview resolves after stop/cancel -> ignored safely
  const latePreview = Promise.withResolvers<RemoteResult<Transcript>>()
  b.transcribe.mockReturnValueOnce(latePreview.promise)
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  latePreview.resolve({ ok: true, value: { text: 'late preview', audioSeconds: 1, inferenceSeconds: 0.1 } })
  await act(async () => {})
  expect(screen.queryByText('late preview')).toBeNull()
})

it('handles Desktop global commands, capsule updates, and Snap dictation lifecycle', async () => {
  vi.useFakeTimers()
  let emitCommand!: (command: DesktopVoiceCommand) => void
  let emitSnap!: (event: DesktopSnapLifecycleEvent) => void
  const updateVoiceCapsule = vi.fn()
  const sendSnapTranscript = vi.fn()
  const bridge: DesktopMultimodalApi = {
    getStatus: vi.fn(),
    updatePreferences: vi.fn(),
    startSnap: async () => true,
    updateVoiceCapsule,
    onVoiceCommand: (listener) => { emitCommand = listener; return () => {} },
    onSnapLifecycle: (listener) => { emitSnap = listener; return () => {} },
    sendSnapTranscript,
  }
  Object.defineProperty(window, 'dshDesktop', { configurable: true, value: { multimodal: bridge } })
  const b = fixture()
  b.capture.amplitude.mockReturnValue(0.25)

  // Toggle starts recording; quiet capsule tick; short ptt-up keeps recording; long ptt-up finishes
  b.capture.amplitude.mockReturnValue(0)
  act(() => { emitCommand({ kind: 'toggle' }) })
  await act(async () => {})
  expect(screen.getByRole('button', { name: zh.stop })).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(100) })
  b.capture.amplitude.mockReturnValue(0.25)
  await act(async () => { await vi.advanceTimersByTimeAsync(100) })
  expect(updateVoiceCapsule).toHaveBeenCalledWith(expect.objectContaining({ phase: 'recording', target: 'composer' }))
  act(() => { emitCommand({ kind: 'ptt-up', key: 'right_alt', durationMs: 120 }) })
  expect(screen.getByRole('button', { name: zh.stop })).toBeTruthy()
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  act(() => { emitCommand({ kind: 'ptt-up', key: 'right_alt', durationMs: 500 }) })
  await act(async () => {})
  expect(b.inputActions.insertText).toHaveBeenCalledWith(transcript.text, { start: 3, end: 3, draftRev: 1 })

  // toggle when recording stops and inserts cleanly
  b.inputActions.insertText.mockClear()
  act(() => { emitCommand({ kind: 'toggle' }) })
  await act(async () => {})
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  act(() => { emitCommand({ kind: 'toggle' }) })
  await act(async () => {})
  expect(b.inputActions.insertText).toHaveBeenCalledWith(transcript.text, { start: 3, end: 3, draftRev: 1 })

  // ptt-down + ptt-cancel
  act(() => { emitCommand({ kind: 'ptt-down', key: 'right_ctrl' }) })
  await act(async () => {})
  act(() => { emitCommand({ kind: 'ptt-cancel' }) })
  expect(updateVoiceCapsule).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'idle' }))

  // toggle when recording stops; send submits; stop inserts without submitting
  b.inputActions.submit.mockClear()
  act(() => { emitCommand({ kind: 'toggle' }) })
  await act(async () => {})
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  act(() => { emitCommand({ kind: 'send' }) })
  await act(async () => {})
  expect(b.inputActions.submit).toHaveBeenCalledOnce()

  b.inputActions.submit.mockClear()
  act(() => { emitCommand({ kind: 'toggle' }) })
  await act(async () => {})
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  act(() => { emitCommand({ kind: 'stop' }) })
  await act(async () => {})
  expect(b.inputActions.submit).not.toHaveBeenCalled()

  // toggle while unprepared opens setup dialog
  const ready = b.readiness.getSnapshot()
  act(() => { b.readiness.set({ catalog: null, connected: false, error: 'offline' }) })
  act(() => { emitCommand({ kind: 'toggle' }) })
  expect(screen.getByRole('dialog')).toBeTruthy()
  act(() => { b.readiness.set(ready) })

  // Snap dictation streams to sendSnapTranscript without touching composer draft
  document.documentElement.lang = 'en'
  b.inputActions.insertText.mockClear()
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '截图备注预览', audioSeconds: 1, inferenceSeconds: 0.1 } })
  act(() => { emitSnap({ phase: 'annotating' }) })
  await act(async () => {})
  // Duplicate annotating / non-composer keydown are ignored safely
  act(() => { emitSnap({ phase: 'annotating' }) })
  fireEvent.keyDown(document, { key: 'Enter' })
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(sendSnapTranscript).toHaveBeenCalledWith(expect.objectContaining({ partialText: '截图备注预览', recording: true }))
  // Explicit stop during open Snap finalizes finalText into Snap note bar without touching composer
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '截图最终备注', audioSeconds: 1, inferenceSeconds: 0.1 } })
  act(() => { emitCommand({ kind: 'stop' }) })
  await act(async () => {})
  expect(sendSnapTranscript).toHaveBeenCalledWith(expect.objectContaining({ finalText: '截图最终备注', recording: false }))
  expect(b.inputActions.insertText).not.toHaveBeenCalled()

  // Snap empty transcript on explicit stop routes feedback to capsule without touching composer
  act(() => { emitSnap({ phase: 'annotating' }) })
  await act(async () => {})
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '', audioSeconds: 1, inferenceSeconds: 0.1 } })
  act(() => { emitCommand({ kind: 'stop' }) })
  await act(async () => {})
  expect(updateVoiceCapsule).toHaveBeenCalledWith(expect.objectContaining({ phase: 'feedback', target: 'snap' }))

  // Snap closed releases mic immediately without burning post-close transcription
  b.transcribe.mockClear()
  act(() => { emitSnap({ phase: 'annotating' }) })
  await act(async () => {})
  act(() => { emitSnap({ phase: 'closed' }) })
  await act(async () => {})
  expect(b.transcribe).not.toHaveBeenCalled()
  expect(sendSnapTranscript).toHaveBeenLastCalledWith({ partialText: '', recording: false, level: 0 })

  // Idle commands are harmless no-ops
  act(() => { emitCommand({ kind: 'ptt-up', key: 'right_alt', durationMs: 500 }) })
  act(() => { emitCommand({ kind: 'stop' }) })
  act(() => { emitCommand({ kind: 'send' }) })
  act(() => { emitSnap({ phase: 'closed' }) })

  // Snap closed while still requesting cancels cleanly
  const perm = Promise.withResolvers<undefined>()
  b.capture.start.mockReturnValueOnce(perm.promise)
  act(() => { emitSnap({ phase: 'annotating' }) })
  act(() => { emitCommand({ kind: 'ptt-down', key: 'right_alt' }) })
  act(() => { emitCommand({ kind: 'toggle' }) })
  act(() => { emitSnap({ phase: 'closed' }) })
  perm.resolve(undefined)
  await act(async () => {})
  expect(b.capture.dispose).toHaveBeenCalled()

  // Unmount while snap recording is active sends idle snap transcript
  act(() => { emitSnap({ phase: 'annotating' }) })
  await act(async () => {})
  b.view.unmount()
  expect(sendSnapTranscript).toHaveBeenLastCalledWith({ partialText: '', recording: false, level: 0 })
  document.documentElement.lang = ''
})

it('forwards custom and draft context hotwords on preview and final transcription', async () => {
  vi.useFakeTimers()
  const b = fixture(undefined, true, { ...DEFAULT_VOICE_PREFERENCES, customHotwords: 'Cordis, DeepSeek' })
  Object.assign(b.inputActions, { getDraftText: () => 'Check VoiceInput.tsx and ONNX' })
  b.capture.amplitude.mockReturnValue(0.2)
  b.transcribe.mockResolvedValueOnce({ ok: true, value: { text: '预览', audioSeconds: 1, inferenceSeconds: 0.1 } })
  fireEvent.click(screen.getByRole('button', { name: zh.start }))
  await act(async () => {})
  await act(async () => { await vi.advanceTimersByTimeAsync(1150) })
  expect(b.transcribe).toHaveBeenCalledWith(
    expect.objectContaining({ preview: true, hotwords: ['Cordis', 'DeepSeek', 'VoiceInput.tsx', 'ONNX'] }),
    expect.any(AbortSignal),
  )
  b.transcribe.mockResolvedValueOnce({ ok: true, value: transcript })
  fireEvent.click(screen.getByRole('button', { name: zh.stop }))
  await act(async () => {})
  expect(b.transcribe).toHaveBeenLastCalledWith(
    expect.objectContaining({ hotwords: ['Cordis', 'DeepSeek', 'VoiceInput.tsx', 'ONNX'] }),
    expect.any(AbortSignal),
  )
})
