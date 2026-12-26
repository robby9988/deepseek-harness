// @vitest-environment jsdom
/** Unit coverage for spoken-text polish, voice preferences, desktop bridge, and audio file action. */
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { DraftAttachmentId } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SpeechProviderId, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { polishSpokenText } from '../src/client/text-polish.ts'
import {
  createVoicePreferencesStore, DEFAULT_VOICE_PREFERENCES, VOICE_PREFERENCES_STORAGE_KEY,
} from '../src/client/voice-preferences.ts'
import { getDesktopMultimodal } from '../src/client/desktop-bridge.ts'
import { AudioFileTranscribeAction, isAudioFile } from '../src/client/AudioFileTranscribeAction.tsx'
import type { SpeechReadiness } from '../src/client/readiness.ts'
import { zh } from '../src/client/locales.ts'
import { encodeWave } from '../src/client/audio.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete (window as { dshDesktop?: unknown }).dshDesktop
})

const t = makeTranslate(zh, commonZh)
const id = 'sensevoice-local' as SpeechProviderId

it('cleans isolated fillers while leaving code spans, paths, URLs, and disabled text intact', () => {
  expect(polishSpokenText('嗯，帮我查一下', false)).toBe('嗯，帮我查一下')
  expect(polishSpokenText('嗯，呃、那个，帮我查一下  `um, foo_bar`  和  /src/app.ts  https://example.com 。', true))
    .toBe('帮我查一下 `um, foo_bar` 和 /src/app.ts https://example.com。')
  expect(polishSpokenText('um, check snake_case and camelCase', true)).toBe('check snake_case and camelCase')
  expect(polishSpokenText('那个文件需要改一下', true)).toBe('那个文件需要改一下')
  expect(polishSpokenText('嗯 帮我改一下', true)).toBe('帮我改一下')
  expect(polishSpokenText('好的，呃，再加个测试', true)).toBe('好的，再加个测试')
  expect(polishSpokenText('嗯，呃，', true)).toBe('')
})

it('persists and validates voice preferences safely across corrupted and blocked storage', () => {
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
  }
  const store = createVoicePreferencesStore(storage)
  expect(store.getSnapshot()).toEqual(DEFAULT_VOICE_PREFERENCES)
  store.set({ autoSend: true, cleanFillers: true, streamingPreview: false, customHotwords: 'DeepSeek, ONNX' })
  expect(JSON.parse(data.get(VOICE_PREFERENCES_STORAGE_KEY)!)).toEqual({
    autoSend: true, cleanFillers: true, streamingPreview: false, customHotwords: 'DeepSeek, ONNX',
  })
  expect(createVoicePreferencesStore(storage).getSnapshot()).toEqual({
    autoSend: true, cleanFillers: true, streamingPreview: false, customHotwords: 'DeepSeek, ONNX',
  })

  data.set(VOICE_PREFERENCES_STORAGE_KEY, '{bad-json')
  expect(createVoicePreferencesStore(storage).getSnapshot()).toEqual(DEFAULT_VOICE_PREFERENCES)
  data.set(VOICE_PREFERENCES_STORAGE_KEY, '123')
  expect(createVoicePreferencesStore(storage).getSnapshot()).toEqual(DEFAULT_VOICE_PREFERENCES)
  data.set(VOICE_PREFERENCES_STORAGE_KEY, JSON.stringify({ autoSend: 'yes', cleanFillers: true, streamingPreview: 'nope', customHotwords: 42 }))
  expect(createVoicePreferencesStore(storage).getSnapshot()).toEqual({
    autoSend: false, cleanFillers: true, streamingPreview: true, customHotwords: '',
  })
  data.set(VOICE_PREFERENCES_STORAGE_KEY, JSON.stringify({ autoSend: true, cleanFillers: 'nope', streamingPreview: false, customHotwords: 'Cordis' }))
  expect(createVoicePreferencesStore(storage).getSnapshot()).toEqual({
    autoSend: true, cleanFillers: false, streamingPreview: false, customHotwords: 'Cordis',
  })

  const throwingStorage = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota') },
  }
  const fallback = createVoicePreferencesStore(throwingStorage)
  expect(fallback.getSnapshot()).toEqual(DEFAULT_VOICE_PREFERENCES)
  expect(() => { fallback.set({ autoSend: true, cleanFillers: false, streamingPreview: true, customHotwords: '' }) }).not.toThrow()

  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new Error('denied') } })
  try {
    expect(createVoicePreferencesStore().getSnapshot()).toEqual(DEFAULT_VOICE_PREFERENCES)
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
  }
})

it('reads the optional desktop multimodal bridge defensively', () => {
  expect(getDesktopMultimodal()).toBeUndefined()
  const originalWindow = globalThis.window
  vi.stubGlobal('window', undefined)
  expect(getDesktopMultimodal()).toBeUndefined()
  vi.stubGlobal('window', originalWindow)
  const bridge = {
    getStatus: vi.fn(),
    updatePreferences: vi.fn(),
    startSnap: vi.fn(),
    updateVoiceCapsule: vi.fn(),
    onVoiceCommand: vi.fn(() => () => {}),
    onSnapLifecycle: vi.fn(() => () => {}),
    sendSnapTranscript: vi.fn(),
  }
  Object.defineProperty(window, 'dshDesktop', { configurable: true, value: { multimodal: bridge } })
  expect(getDesktopMultimodal()).toBe(bridge)
})

function stubAudioDecoder(samples = new Float32Array([0.1, -0.1])) {
  vi.stubGlobal('AudioContext', function Audio() {
    return { state: 'running', close: vi.fn(async () => {}), decodeAudioData: vi.fn(async () => ({ duration: 1 })) }
  })
  vi.stubGlobal('OfflineAudioContext', function Offline() {
    return { destination: {}, createBufferSource: () => ({ buffer: null, connect() {}, start() {} }),
      startRendering: vi.fn(async () => ({ getChannelData: () => samples })) }
  })
}

it('recognizes audio files and transcribes them into the composer draft', async () => {
  expect(isAudioFile({ name: 'note.wav', type: '' })).toBe(true)
  expect(isAudioFile({ name: 'clip.bin', type: 'audio/mpeg' })).toBe(true)
  expect(isAudioFile({ name: 'doc.pdf', type: 'application/pdf' })).toBe(false)

  stubAudioDecoder()
  const inputActions = {
    notify: vi.fn(), insertQuote: () => false,
    captureInsertion: vi.fn(() => ({ start: 0, end: 0, draftRev: 1 })),
    insertText: vi.fn(() => true), setDraft: vi.fn(), persistDraft: vi.fn(),
    addAttachments: vi.fn(() => true), removeAttachment: vi.fn(), pruneAttachments: vi.fn(), submit: vi.fn(),
  }
  const readiness = createSnapshotStore<SpeechReadiness>({
    connected: true, error: null,
    catalog: {
      providers: [{ id, name: 'SenseVoiceSmall', location: 'host-local', languages: ['auto'], preparation: { phase: 'ready' } }],
      selection: { mode: 'explicit', providerId: id, language: 'auto' },
      maxAudioBytes: 1000, maxDurationSeconds: 120,
    },
  })
  const prefs = createSnapshotStore({ autoSend: false, cleanFillers: true, streamingPreview: true, customHotwords: '' })
  const transcribe = vi.fn<(request: unknown, signal: AbortSignal) => Promise<RemoteResult<Transcript>>>(
    async () => ({ ok: true, value: { text: '嗯，你好世界', audioSeconds: 1, inferenceSeconds: 0.1 } }),
  )
  const file = new File(['audio-bytes'], 'voice.mp3', { type: 'audio/mpeg' })
  const view = render(
    <AudioFileTranscribeAction
      file={file}
      attachmentId={'att-1' as DraftAttachmentId}
      sessionId={'s1' as SessionId}
      inputActions={inputActions}
      locked={false}
      transcribe={transcribe}
      useSpeechReadiness={bindSnapshotSelector(readiness)}
      useVoicePreferences={bindSnapshotSelector(prefs)}
      t={t}
    />,
  )

  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await waitFor(() => { expect(inputActions.insertText).toHaveBeenCalledWith('你好世界', { start: 0, end: 0, draftRev: 1 }) })
  expect(transcribe).toHaveBeenCalledWith(expect.objectContaining({ hotwords: ['voice.mp3'] }), expect.any(AbortSignal))

  // Cloud providers never receive local filename or custom hotwords from the client.
  const cloudId = 'deepseek-asr' as SpeechProviderId
  act(() => {
    readiness.set({
      connected: true, error: null,
      catalog: {
        providers: [{ id: cloudId, name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation: { phase: 'ready' } }],
        selection: { mode: 'explicit', providerId: cloudId, language: 'auto' },
        maxAudioBytes: 1000, maxDurationSeconds: 120,
      },
    })
    prefs.set({ autoSend: false, cleanFillers: true, streamingPreview: true, customHotwords: 'SecretProject' })
  })
  transcribe.mockClear()
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await waitFor(() => { expect(transcribe).toHaveBeenCalledOnce() })
  expect(transcribe.mock.calls[0]?.[0]).not.toHaveProperty('hotwords')
  act(() => {
    readiness.set({
      connected: true, error: null,
      catalog: {
        providers: [{ id, name: 'SenseVoiceSmall', location: 'host-local', languages: ['auto'], preparation: { phase: 'ready' } }],
        selection: { mode: 'explicit', providerId: id, language: 'auto' },
        maxAudioBytes: 1000, maxDurationSeconds: 120,
      },
    })
    prefs.set({ autoSend: false, cleanFillers: true, streamingPreview: true, customHotwords: '' })
  })

  // Empty transcript
  transcribe.mockResolvedValueOnce({ ok: true, value: { text: '嗯，', audioSeconds: 1, inferenceSeconds: 0.1 } })
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await screen.findByText(zh.empty)

  // Draft conflict
  inputActions.insertText.mockReturnValueOnce(false)
  transcribe.mockResolvedValueOnce({ ok: true, value: { text: '保留文字', audioSeconds: 1, inferenceSeconds: 0.1 } })
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await screen.findByText(zh.conflict)

  // Classified and unclassified remote failures
  transcribe.mockResolvedValueOnce({ ok: false, error: new RemoteError('speech/transcription-failed', 'limit', { reason: 'limit', code: 'rate-limited' }) })
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await screen.findByText(zh['failure.rate-limited'])

  transcribe.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'boom', {}) })
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await screen.findByText('语音识别失败：boom')

  // Decode failure
  vi.stubGlobal('AudioContext', function FailAudio() { throw new Error('decode broken') })
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await screen.findByText('语音识别失败：decode broken')

  // Oversized decoded WAV
  stubAudioDecoder(new Float32Array(600))
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await screen.findByText(zh.tooLarge)

  // In-flight request cancelled on session change
  stubAudioDecoder()
  const pending = Promise.withResolvers<RemoteResult<Transcript>>()
  transcribe.mockReturnValueOnce(pending.promise)
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: zh['fileAction.transcribe'] }).disabled).toBe(true) })
  // Re-click while busy is ignored
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  view.rerender(
    <AudioFileTranscribeAction
      file={file}
      attachmentId={'att-1' as DraftAttachmentId}
      sessionId={'s2' as SessionId}
      inputActions={inputActions}
      locked={false}
      transcribe={transcribe}
      useSpeechReadiness={bindSnapshotSelector(readiness)}
      useVoicePreferences={bindSnapshotSelector(prefs)}
      t={t}
    />,
  )
  act(() => { pending.resolve({ ok: true, value: { text: 'late', audioSeconds: 1, inferenceSeconds: 0.1 } }) })
  await act(async () => {})

  // Decode settles after session change and decode failure after session change
  const slowDecode = Promise.withResolvers<{ duration: number }>()
  vi.stubGlobal('AudioContext', function SlowAudio() {
    return { state: 'running', close: vi.fn(async () => {}), decodeAudioData: () => slowDecode.promise }
  })
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  view.rerender(
    <AudioFileTranscribeAction
      file={file}
      attachmentId={'att-1' as DraftAttachmentId}
      sessionId={'s3' as SessionId}
      inputActions={inputActions}
      locked={false}
      transcribe={transcribe}
      useSpeechReadiness={bindSnapshotSelector(readiness)}
      useVoicePreferences={bindSnapshotSelector(prefs)}
      t={t}
    />,
  )
  slowDecode.resolve({ duration: 1 })
  await act(async () => {})

  const failingDecode = Promise.withResolvers<{ duration: number }>()
  vi.stubGlobal('AudioContext', function SlowFailAudio() {
    return { state: 'running', close: vi.fn(async () => {}), decodeAudioData: () => failingDecode.promise }
  })
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  view.rerender(
    <AudioFileTranscribeAction
      file={file}
      attachmentId={'att-1' as DraftAttachmentId}
      sessionId={'s4' as SessionId}
      inputActions={inputActions}
      locked={false}
      transcribe={transcribe}
      useSpeechReadiness={bindSnapshotSelector(readiness)}
      useVoicePreferences={bindSnapshotSelector(prefs)}
      t={t}
    />,
  )
  failingDecode.reject(new Error('late decode error'))
  await act(async () => {})

  // Non-audio file renders nothing
  view.rerender(
    <AudioFileTranscribeAction
      file={new File(['x'], 'doc.txt', { type: 'text/plain' })}
      attachmentId={'att-1' as DraftAttachmentId}
      sessionId={'s2' as SessionId}
      inputActions={inputActions}
      locked={false}
      transcribe={transcribe}
      useSpeechReadiness={bindSnapshotSelector(readiness)}
      useVoicePreferences={bindSnapshotSelector(prefs)}
      t={t}
    />,
  )
  expect(screen.queryByRole('button', { name: zh['fileAction.transcribe'] })).toBeNull()

  // Audio filename with no extracted context tokens and no custom hotwords omits hotwords key.
  transcribe.mockClear()
  stubAudioDecoder()
  transcribe.mockResolvedValueOnce({ ok: true, value: { text: 'ok', audioSeconds: 1, inferenceSeconds: 0.1 } })
  view.rerender(
    <AudioFileTranscribeAction
      file={new File(['audio-bytes'], 'clip', { type: 'audio/wav' })}
      attachmentId={'att-2' as DraftAttachmentId}
      sessionId={'s5' as SessionId}
      inputActions={inputActions}
      locked={false}
      transcribe={transcribe}
      useSpeechReadiness={bindSnapshotSelector(readiness)}
      useVoicePreferences={bindSnapshotSelector(prefs)}
      t={t}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: zh['fileAction.transcribe'] }))
  await waitFor(() => { expect(transcribe).toHaveBeenCalledOnce() })
  expect(Object.keys(transcribe.mock.calls[0]?.[0] as object)).not.toContain('hotwords')
  expect(encodeWave(new Float32Array(1)).byteLength).toBe(46)
})
