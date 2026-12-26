/** Optional attachment action that transcribes ready audio files into the composer draft. */
import { useEffect, useRef, useState } from 'react'
import { Button, IconLoadingOutlineRegular, IconMicrophoneOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { audioBase64, decodeAudioFileToWave } from './audio.ts'
import { failureText } from './failure-text.ts'
import { canRecord, selectedProvider } from './guidance.ts'
import { collectClientHotwords } from './hotwords.ts'
import { NS } from './locales.ts'
import { polishSpokenText } from './text-polish.ts'
import type { VoicePreferences } from './voice-preferences.ts'
import type { VoiceInputInjected } from './VoiceInput.tsx'
import css from './VoiceInput.module.css'

const AUDIO_FILE_EXT = /\.(?:wav|mp3|m4a|ogg|webm|flac)$/iu

/** Extra dependencies consumed by the audio-file transcription action. */
export type AudioFileTranscribeInjected = Pick<VoiceInputInjected, 'transcribe'> & {
  hooks: Pick<VoiceInputInjected['hooks'], 'speechReadiness'> & {
    voicePreferences: HostObservable<VoicePreferences>
  }
}

/** Full props for {@link AudioFileTranscribeAction}. */
export type AudioFileTranscribeActionProps = Pick<
  PropsRuntime<'conversation.input.file.action'>,
  'file' | 'attachmentId' | 'sessionId' | 'inputActions' | 'locked'
>
  & PropsLocale<typeof NS>
  & InjectFace<AudioFileTranscribeInjected>

/**
 * Determine whether a draft file can be offered for speech transcription.
 * @param file - browser file attached to the composer draft.
 * @returns true for `audio/*` MIME types or supported audio extensions.
 */
export function isAudioFile(file: Pick<File, 'name' | 'type'>): boolean {
  return file.type.startsWith('audio/') || AUDIO_FILE_EXT.test(file.name)
}

/**
 * Render a compact transcribe action on ready audio attachments when speech is usable.
 * @param props - attachment file, composer actions, speech readiness, and translator.
 * @returns action button with inline status/error, or null when inapplicable.
 */
export function AudioFileTranscribeAction({
  file, sessionId, inputActions, locked, transcribe, useSpeechReadiness, useVoicePreferences, t,
}: AudioFileTranscribeActionProps) {
  const readiness = useSpeechReadiness(value => value)
  const preferences = useVoicePreferences(value => value)
  const catalog = readiness.catalog
  const provider = selectedProvider(catalog)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const abortRef = useRef<AbortController>(undefined)
  const generation = useRef(0)

  useEffect(() => {
    setBusy(false)
    setError('')
    return () => {
      generation.current++
      abortRef.current?.abort()
      abortRef.current = undefined
    }
  }, [sessionId])

  if (!isAudioFile(file) || !readiness.connected || !catalog || provider === undefined || !canRecord(provider)) return null

  const run = async (): Promise<void> => {
    const runId = ++generation.current
    const abort = new AbortController()
    abortRef.current = abort
    setBusy(true)
    setError('')
    try {
      const audio = await decodeAudioFileToWave(file, catalog.maxDurationSeconds)
      if (runId !== generation.current) return
      if (audio.byteLength > catalog.maxAudioBytes) { setError(t('tooLarge')); return }
      const hotwords = provider.location === 'cloud'
        ? []
        : collectClientHotwords(preferences.customHotwords, file.name)
      const result = await transcribe({
        audioBase64: audioBase64(audio),
        providerId: catalog.selection.providerId,
        language: catalog.selection.language,
        ...hotwords.length === 0 ? {} : { hotwords },
      }, abort.signal)
      if (runId !== generation.current) return
      if (!result.ok) {
        const code = result.error.code === 'speech/transcription-failed' ? result.error.details.code : undefined
        setError(code === undefined ? t('failed', { message: result.error.message }) : t(`failure.${code}`))
        return
      }
      const text = polishSpokenText(result.value.text, preferences.cleanFillers)
      if (text === '') { setError(t('empty')); return }
      if (!inputActions.insertText(text, inputActions.captureInsertion())) {
        setError(t('conflict'))
      }
    } catch (failure) {
      if (runId === generation.current) setError(failureText(failure, t))
    } finally {
      if (runId === generation.current) {
        abortRef.current = undefined
        setBusy(false)
      }
    }
  }

  return <span className={css.fileAction}>
    <Tooltip label={t('fileAction.transcribe')} side="top" portal>
      <Button
        type="button"
        size="sm"
        className={css.fileActionButton}
        disabled={locked || busy}
        aria-label={t('fileAction.transcribe')}
        onClick={() => { void run() }}
      >
        {busy
          ? <IconLoadingOutlineRegular size={14} className={css.spin} />
          : <IconMicrophoneOutlineRegular size={14} />}
      </Button>
    </Tooltip>
    {error && <span className={css.fileActionError} role="alert">{error}</span>}
  </span>
}
