/** Click-to-record toolbar activity; transcripts remain in the original Session draft. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TranscriptionRequest } from '@deepseek-ai/dsh-experimental-api-speech-to-text/types'
import type {
  SpeechPreparationOptions, SpeechProviderId, SpeechProviderView, SpeechSelection, SpeechSelectionPatch, Transcript,
} from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { audioBase64, type Recording } from './audio.ts'
import { getDesktopMultimodal, type DesktopVoiceCapsuleState } from './desktop-bridge.ts'
import { failureText } from './failure-text.ts'
import { canRecord, localProvider, selectedProvider, voiceGuidance } from './guidance.ts'
import { collectClientHotwords } from './hotwords.ts'
import type { MicrophoneDevice } from './microphone-device.ts'
import type { SpeechReadiness } from './readiness.ts'
import { polishSpokenText } from './text-polish.ts'
import type { VoicePreferences } from './voice-preferences.ts'
import { Waveform } from './Waveform.tsx'
import { VoiceSetupDialog } from './VoiceSetupDialog.tsx'
import { NS } from './locales.ts'
import {
  Button, IconCloseOutlineRegular, IconMicrophoneOutlineRegular, IconStopFillRegular, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './VoiceInput.module.css'

const PREVIEW_INTERVAL_MS = 1100
const PREVIEW_SPEECH_THRESHOLD = 0.01
const CAPSULE_INTERVAL_MS = 80
const PTT_MIN_HOLD_MS = 300

/** Host calls injected without exposing a Cordis Context to React. */
export interface VoiceInputActions {
  /** Open the voice bundle details without starting preparation. */
  openSettings: () => void
  /** @returns one microphone operation owned by the plugin lifecycle. */
  createRecording: () => Recording
  /** Remember the browser microphone used by previews and subsequent recordings. */
  selectMicrophone: (device: MicrophoneDevice) => void
  /** Persist browser-local voice interaction preferences. */
  updatePreferences: (patch: Partial<VoicePreferences>) => void
  transcribe: (request: TranscriptionRequest, signal: AbortSignal) => Promise<RemoteResult<Transcript>>
  prepare: (providerId: SpeechProviderId, options?: SpeechPreparationOptions) => Promise<void>
  cancelPreparation: (providerId: SpeechProviderId) => Promise<void>
  configure: (patch: SpeechSelectionPatch) => Promise<void>
  /** Open account sign-in from the current click; does nothing while the account UI offers no entry. */
  signIn: () => void
}

/** Entry-injected Host readiness and microphone operations. */
export interface VoiceInputInjected extends VoiceInputActions {
  hooks: {
    speechReadiness: HostObservable<SpeechReadiness>
    microphoneDevice: HostObservable<MicrophoneDevice>
    voicePreferences: HostObservable<VoicePreferences>
    themeScheme: HostObservable<'light' | 'dark'>
    /** Whether the Plugins page navigation service is present; the setup dialog offers the details only while it is. */
    pluginNavigation: HostObservable<boolean>
    /** Whether the account UI offers sign-in; sign-in actions appear only while it does. */
    accountSignIn: HostObservable<boolean>
  }
}

/** Composer-owned expansion and draft actions; preferences stay in plugin settings. */
export type VoiceInputProps = Pick<PropsRuntime<'conversation.input.activity'>, 'sessionId' | 'inputActions' | 'locked' | 'onActiveChange'>
  & PropsLocale<typeof NS> & InjectFace<VoiceInputInjected>

type Phase = 'idle' | 'requesting' | 'recording' | 'transcribing' | 'feedback'
type CaptureTarget = 'composer' | 'snap'
/** Recovery offered beside a classified failure; switching to local recognition names its target. */
type FeedbackAction = { readonly kind: 'sign-in' } | { readonly kind: 'use-local'; readonly provider: SpeechProviderView }
interface ActiveRecording {
  readonly capture: Recording
  readonly abort: AbortController
  readonly span: TokenSpan
  readonly selection: SpeechSelection
  /** Whether the provider this recording was sent to processes audio in the cloud, fixed when recording starts. */
  readonly cloud: boolean
  readonly target: CaptureTarget
  readonly maxDurationSeconds: number
  readonly maxAudioBytes: number
  phase: 'requesting' | 'recording' | 'transcribing'
  timer?: ReturnType<typeof setTimeout> | undefined
  previewTimer?: ReturnType<typeof setInterval> | undefined
  capsuleTimer?: ReturnType<typeof setInterval> | undefined
  previewAbort?: AbortController | undefined
  speechSincePreview: boolean
}

async function disposeRecording(capture: Recording): Promise<void> {
  try { await capture.dispose() } catch (_error) {
    // Tracks stop before AudioContext.close(); a close failure must not hide the recording result.
  }
}

function clearTimers(active: ActiveRecording): void {
  clearTimeout(active.timer)
  clearInterval(active.previewTimer)
  clearInterval(active.capsuleTimer)
  active.timer = undefined
  active.previewTimer = undefined
  active.capsuleTimer = undefined
  active.previewAbort?.abort()
  active.previewAbort = undefined
}

function currentLocale(): string {
  return typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'
}

function readDraftContext(inputActions: VoiceInputProps['inputActions']): string | undefined {
  const reader = (inputActions as { readonly getDraftText?: () => string }).getDraftText
  return typeof reader === 'function' ? reader() : undefined
}

/** Render a compact microphone or an expanded capture, live preview, transcription, or retry row. */
export function VoiceInput({ sessionId, inputActions, locked, onActiveChange, createRecording, transcribe, openSettings,
  configure, signIn, useSpeechReadiness, useVoicePreferences, useThemeScheme, usePluginNavigation, useAccountSignIn, t }: VoiceInputProps) {
  const readiness = useSpeechReadiness(value => value), catalog = readiness.catalog
  const preferences = useVoicePreferences(value => value)
  const themeScheme = useThemeScheme(value => value)
  const navigable = usePluginNavigation(present => present)
  const signInPresent = useAccountSignIn(present => present)
  const provider = selectedProvider(catalog), local = localProvider(catalog)
  // A provider switch blocks recording until the catalog shows the new selection, so no recording reaches the old one.
  const [switching, setSwitching] = useState<SpeechProviderId>()
  useEffect(() => {
    if (switching !== undefined && catalog?.selection.providerId === switching) setSwitching(undefined)
  }, [switching, catalog])
  const usable = readiness.connected && canRecord(provider) && switching === undefined
  const cloud = provider?.location === 'cloud'
  const [phase, setPhase] = useState<Phase>('idle'), [message, setMessage] = useState(''), [pending, setPending] = useState('')
  const [partialText, setPartialText] = useState('')
  const [action, setAction] = useState<FeedbackAction>()
  const [setupOpen, setSetupOpen] = useState(false)
  useEffect(() => { if (usable) setSetupOpen(false) }, [usable])
  const current = useRef<ActiveRecording>(undefined), generation = useRef(0)
  const partialRef = useRef(''), prefsRef = useRef(preferences), themeRef = useRef(themeScheme), usableRef = useRef(usable)
  partialRef.current = partialText
  prefsRef.current = preferences
  themeRef.current = themeScheme
  usableRef.current = usable
  const [activeTarget, setActiveTarget] = useState<CaptureTarget>('composer')
  const expanded = phase !== 'idle' && activeTarget === 'composer'
  useLayoutEffect(() => { onActiveChange(expanded); return () => { onActiveChange(false) } }, [expanded, onActiveChange])

  const pushCapsule = (nextPhase: DesktopVoiceCapsuleState['phase'], opts: { level?: number; partialText?: string; message?: string; target?: CaptureTarget } = {}): void => {
    const bridge = getDesktopMultimodal()
    if (!bridge) return
    bridge.updateVoiceCapsule({
      phase: nextPhase,
      level: opts.level ?? 0,
      partialText: opts.partialText ?? '',
      ...opts.message === undefined ? {} : { message: opts.message },
      theme: themeRef.current,
      locale: currentLocale(),
      target: opts.target ?? current.current?.target ?? 'composer',
    })
  }

  const cancel = (): void => {
    generation.current++
    const active = current.current
    current.current = undefined
    if (active) {
      clearTimers(active)
      active.abort.abort()
      void disposeRecording(active.capture)
      if (active.target === 'snap') {
        getDesktopMultimodal()?.sendSnapTranscript({ partialText: '', recording: false, level: 0 })
      }
    }
    setPending(''); setMessage(''); setPartialText(''); setAction(undefined); setPhase('idle'); setActiveTarget('composer'); setSetupOpen(false)
    pushCapsule('idle')
  }

  const feedback = (text: string, recovery?: FeedbackAction, target: CaptureTarget = 'composer'): void => {
    setPartialText('')
    if (target === 'snap') {
      getDesktopMultimodal()?.sendSnapTranscript({ partialText: '', recording: false, level: 0 })
      setPhase('idle'); setActiveTarget('composer')
      pushCapsule('feedback', { message: text, target: 'snap' })
      return
    }
    setMessage(text); setAction(recovery); setPhase('feedback')
    pushCapsule('feedback', { message: text, target: 'composer' })
  }

  const finish = async (autoSubmit = false): Promise<void> => {
    const active = current.current
    if (!active || active.phase !== 'recording') return
    active.phase = 'transcribing'
    const run = generation.current
    clearTimers(active)
    setPhase('transcribing')
    pushCapsule('transcribing', { partialText: partialRef.current, target: active.target })
    if (active.target === 'snap') {
      getDesktopMultimodal()?.sendSnapTranscript({ partialText: partialRef.current, recording: false, level: 0 })
    }
    try {
      const audio = await active.capture.stop(active.maxDurationSeconds)
      if (run !== generation.current) return
      if (audio.byteLength > active.maxAudioBytes) { feedback(t('tooLarge'), undefined, active.target); return }
      const hotwords = active.cloud
        ? []
        : collectClientHotwords(prefsRef.current.customHotwords, readDraftContext(inputActions))
      const result = await transcribe({
        audioBase64: audioBase64(audio),
        providerId: active.selection.providerId,
        language: active.selection.language,
        ...hotwords.length === 0 ? {} : { hotwords },
      }, active.abort.signal)
      if (run !== generation.current) return
      if (!result.ok) {
        const code = result.error.code === 'speech/transcription-failed' ? result.error.details.code : undefined
        if (code === undefined) { feedback(t('failed', { message: result.error.message }), undefined, active.target); return }
        feedback(t(`failure.${code}`), code === 'sign-in-required' && signInPresent ? { kind: 'sign-in' }
          : (code === 'service-unavailable' || code === 'quota-exceeded') && local !== undefined
            ? { kind: 'use-local', provider: local } : undefined, active.target)
        return
      }
      const finalText = polishSpokenText(result.value.text, prefsRef.current.cleanFillers)
      if (finalText === '') { feedback(t('empty'), undefined, active.target); return }
      if (active.target === 'snap') {
        getDesktopMultimodal()?.sendSnapTranscript({ partialText: '', finalText, recording: false, level: 0 })
        setPartialText(''); setPhase('idle'); setActiveTarget('composer')
        pushCapsule('idle', { target: 'snap' })
        return
      }
      if (!inputActions.insertText(finalText, active.span)) {
        setPending(finalText); feedback(t('conflict'))
        return
      }
      setPartialText(''); setPhase('idle'); setActiveTarget('composer')
      pushCapsule('idle', { target: 'composer' })
      if (autoSubmit) inputActions.submit()
    } catch (failure) {
      await disposeRecording(active.capture)
      if (run === generation.current) feedback(failureText(failure, t), undefined, active.target)
    } finally { if (run === generation.current) current.current = undefined }
  }

  const runPreview = (active: ActiveRecording, run: number): void => {
    if (!prefsRef.current.streamingPreview || active.previewAbort) return
    const level = active.capture.amplitude()
    if (level >= PREVIEW_SPEECH_THRESHOLD) active.speechSincePreview = true
    if (!active.speechSincePreview) return
    const wav = active.capture.snapshotWave(active.maxDurationSeconds)
    if (!wav || wav.byteLength > active.maxAudioBytes) return
    active.speechSincePreview = false
    const previewAbort = new AbortController()
    active.previewAbort = previewAbort
    const hotwords = collectClientHotwords(prefsRef.current.customHotwords, readDraftContext(inputActions))
    void transcribe({
      audioBase64: audioBase64(wav),
      providerId: active.selection.providerId,
      language: active.selection.language,
      preview: true,
      ...hotwords.length === 0 ? {} : { hotwords },
    }, previewAbort.signal).then((result) => {
      if (run !== generation.current || current.current !== active || active.phase !== 'recording') return
      if (!result.ok || result.value.text === '') return
      const polished = polishSpokenText(result.value.text, prefsRef.current.cleanFillers)
      if (polished === '') return
      setPartialText(polished)
      if (active.target === 'snap') {
        getDesktopMultimodal()?.sendSnapTranscript({
          partialText: polished,
          recording: true,
          level: active.capture.amplitude(),
        })
      }
      pushCapsule('recording', { level: active.capture.amplitude(), partialText: polished, target: active.target })
    }, (_err: unknown) => {
      // Intermediate previews are best-effort and must never interrupt continuous dictation.
    }).finally(() => {
      if (active.previewAbort === previewAbort) active.previewAbort = undefined
    })
  }

  const start = async (target: CaptureTarget = 'composer'): Promise<void> => {
    if (!catalog || !usable || locked || current.current) return
    const run = ++generation.current
    const active: ActiveRecording = {
      capture: createRecording(), abort: new AbortController(),
      span: inputActions.captureInsertion(), selection: catalog.selection, cloud, target,
      maxDurationSeconds: catalog.maxDurationSeconds, maxAudioBytes: catalog.maxAudioBytes,
      phase: 'requesting', speechSincePreview: false,
    }
    current.current = active
    setActiveTarget(target)
    setMessage(''); setPending(''); setPartialText(''); setAction(undefined); setPhase('requesting')
    pushCapsule('requesting', { target })
    try {
      await active.capture.start((failure) => {
        if (run !== generation.current || current.current !== active || active.phase === 'transcribing') return
        current.current = undefined
        clearTimers(active); active.abort.abort()
        feedback(failureText(failure, t), undefined, target)
      })
      if (run !== generation.current || current.current !== active) return
      active.phase = 'recording'
      setPhase('recording')
      pushCapsule('recording', { level: active.capture.amplitude(), target })
      active.timer = setTimeout(() => { void finish(prefsRef.current.autoSend) }, active.maxDurationSeconds * 1000)
      if (!active.cloud && prefsRef.current.streamingPreview) {
        active.previewTimer = setInterval(() => { runPreview(active, run) }, PREVIEW_INTERVAL_MS)
      }
      if (getDesktopMultimodal() || (!active.cloud && prefsRef.current.streamingPreview)) {
        active.capsuleTimer = setInterval(() => {
          const level = active.capture.amplitude()
          if (level >= PREVIEW_SPEECH_THRESHOLD) active.speechSincePreview = true
          if (getDesktopMultimodal()) {
            pushCapsule('recording', { level, partialText: partialRef.current, target })
            if (target === 'snap') {
              getDesktopMultimodal()?.sendSnapTranscript({ partialText: partialRef.current, recording: true, level })
            }
          }
        }, CAPSULE_INTERVAL_MS)
      }
    } catch (failure) {
      await disposeRecording(active.capture)
      if (run === generation.current) { current.current = undefined; feedback(failureText(failure, t), undefined, target) }
    }
  }

  const adoptPreview = (active: ActiveRecording, adopted: string): void => {
    const { span } = active
    cancel()
    inputActions.insertText(adopted, span)
    document.querySelector<HTMLElement>('[data-composer-input][contenteditable="true"], [contenteditable="true"], textarea')?.focus()
  }

  const handlersRef = useRef({ start, finish, cancel, adoptPreview, setSetupOpen })
  handlersRef.current = { start, finish, cancel, adoptPreview, setSetupOpen }

  useEffect(() => {
    setPending(''); setMessage(''); setPartialText(''); setAction(undefined); setPhase('idle'); setActiveTarget('composer'); setSetupOpen(false)
    const keydown = (event: KeyboardEvent): void => {
      const active = current.current
      if (!active) {
        if (!getDesktopMultimodal() && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
          && event.code === 'Space' && !event.repeat) {
          event.preventDefault()
          if (usableRef.current) void handlersRef.current.start('composer')
          else handlersRef.current.setSetupOpen(true)
        }
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        handlersRef.current.cancel()
        return
      }
      if (active.phase !== 'recording' || active.target !== 'composer') return
      if (!getDesktopMultimodal() && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
        && event.code === 'Space' && !event.repeat) {
        event.preventDefault()
        void handlersRef.current.finish(prefsRef.current.autoSend)
        return
      }
      if (event.key === 'Tab' && partialRef.current !== '') {
        event.preventDefault()
        handlersRef.current.adoptPreview(active, partialRef.current)
        return
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault()
        void handlersRef.current.finish(true)
      }
    }
    document.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('keydown', keydown)
      generation.current++
      const active = current.current
      current.current = undefined
      if (active) {
        clearTimers(active)
        active.abort.abort()
        void disposeRecording(active.capture)
        if (active.target === 'snap') {
          getDesktopMultimodal()?.sendSnapTranscript({ partialText: '', recording: false, level: 0 })
        }
      }
      pushCapsule('idle')
    }
  }, [sessionId])

  useEffect(() => {
    const bridge = getDesktopMultimodal()
    if (!bridge) return
    const offCommand = bridge.onVoiceCommand((command) => {
      switch (command.kind) {
        case 'toggle':
          if (current.current?.phase === 'recording') void handlersRef.current.finish(prefsRef.current.autoSend)
          else if (!current.current) {
            if (usableRef.current) void handlersRef.current.start('composer')
            else handlersRef.current.setSetupOpen(true)
          }
          break
        case 'ptt-down':
          if (!current.current && usableRef.current) void handlersRef.current.start('composer')
          break
        case 'ptt-up':
          if (current.current?.phase === 'recording' && command.durationMs >= PTT_MIN_HOLD_MS) {
            void handlersRef.current.finish(prefsRef.current.autoSend)
          }
          break
        case 'ptt-cancel':
        case 'cancel':
          handlersRef.current.cancel()
          break
        case 'stop':
          if (current.current?.phase === 'recording') void handlersRef.current.finish(false)
          break
        case 'send':
          if (current.current?.phase === 'recording') void handlersRef.current.finish(true)
          break
      }
    })
    const offSnap = bridge.onSnapLifecycle((event) => {
      if (event.phase === 'annotating') {
        if (!current.current && usableRef.current) void handlersRef.current.start('snap')
      } else if (event.phase === 'closed' && current.current?.target === 'snap') {
        handlersRef.current.cancel()
      }
    })
    return () => { offCommand(); offSnap() }
  }, [])

  const guidance = voiceGuidance(catalog, readiness.connected)
  const useLocal = (target: SpeechProviderView): void => {
    setSetupOpen(false); setAction(undefined); setPhase('idle'); setSwitching(target.id)
    void configure({ providerId: target.id }).then(() => {
      if (target.preparation.phase === 'unprepared' && navigable) openSettings()
    }, (failure: unknown) => { setSwitching(undefined); feedback(failureText(failure, t)) })
  }
  const requestSignIn = (): void => { setSetupOpen(false); setAction(undefined); setPhase('idle'); signIn() }
  if (!expanded) return <>
    <Tooltip label={t(cloud ? 'dictateCloud' : 'dictate')} disabled={!usable} side="top" portal>
      <span className={css.triggerAnchor}><Button className={css.trigger} size="sm" disabled={locked}
        aria-label={t(usable ? 'start' : 'setupPrompt.trigger')} aria-haspopup={usable ? undefined : 'dialog'}
        onMouseDown={(event) => { event.preventDefault() }}
        onClick={() => { if (usable) void start('composer'); else setSetupOpen(true) }}><IconMicrophoneOutlineRegular size={18} /></Button></span>
    </Tooltip>
    <VoiceSetupDialog open={setupOpen && guidance !== null} kind={guidance ?? 'unavailable'}
      onDismiss={() => { setSetupOpen(false) }}
      onOpenDetails={navigable ? () => { setSetupOpen(false); openSettings() } : undefined}
      onSignIn={signInPresent ? requestSignIn : undefined} onUseLocal={local === undefined ? undefined : () => { useLocal(local) }} t={t} />
  </>
  return <div className={css.captureRow} data-voice-activity={phase}>
    <Button type="button" className={css.roundButton} size="sm" aria-label={t(pending ? 'discard' : 'cancel')}
      onClick={cancel}><IconCloseOutlineRegular size={14} /></Button>
    {phase === 'recording' ? <>
      <Waveform recording={current.current?.capture} label={t('recording')} compact={partialText !== ''} />
      {partialText !== '' && <span className={css.previewText} title={partialText} aria-label={t('adoptPreview')}>{partialText}</span>}
    </>
      : <span className={css.activityMessage} role="status" title={pending || message}>
        {(phase === 'requesting' || phase === 'transcribing') && <StateDot state="ongoing" />}
        {phase === 'feedback' ? message : t(phase === 'requesting' ? 'requesting'
          : provider?.preparation.phase === 'waking' ? 'wakingShort' : current.current?.cloud === true ? 'transcribingCloud' : 'transcribingShort')}</span>}
    {phase === 'recording' && <>
      <Button type="button" className={css.roundButton} size="sm" aria-label={t('stop')}
        onClick={() => { void finish(preferences.autoSend) }}><IconStopFillRegular size={14} /></Button>
      <Button type="button" className={css.sendButton} size="sm" aria-label={t('send')}
        onClick={() => { void finish(true) }}>{t('send')}</Button>
    </>}
    {phase === 'feedback' && action !== undefined && <Button className={css.inlineAction} size="sm" type="button"
      onClick={action.kind === 'sign-in' ? requestSignIn : () => { useLocal(action.provider) }}>
      {t(action.kind === 'sign-in' ? 'signIn' : 'useLocal')}</Button>}
    {phase === 'feedback' && (pending
      ? <Button className={css.inlineAction} size="sm" type="button" onClick={() => {
        if (inputActions.insertText(pending, inputActions.captureInsertion())) { setPending(''); setPhase('idle') }
      }}>{t('insert')}</Button>
      : <Button className={css.roundButton} size="sm" type="button" aria-label={t('retryRecording')} disabled={!usable || locked}
        onClick={() => { void start('composer') }}><IconMicrophoneOutlineRegular size={18} /></Button>)}
  </div>
}
