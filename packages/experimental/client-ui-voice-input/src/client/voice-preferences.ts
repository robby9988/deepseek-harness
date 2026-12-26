/** Browser-local voice input interaction preferences stored safely in localStorage. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Storage key for client-owned voice input preferences. */
export const VOICE_PREFERENCES_STORAGE_KEY = 'dsh:voice-preferences:v1'

/** Client-owned voice capture and transcript insertion preferences. */
export interface VoicePreferences {
  /** Submit the composer automatically after a manual stop finishes transcribing. */
  readonly autoSend: boolean
  /** Strip isolated filler words and stray spacing before inserting transcripts. */
  readonly cleanFillers: boolean
  /** Poll local providers during recording to show live gray preview text. */
  readonly streamingPreview: boolean
  /** User-supplied hotwords separated by commas, semicolons, or newlines. */
  readonly customHotwords: string
}

/** Default voice preferences applied when storage is absent or corrupted. */
export const DEFAULT_VOICE_PREFERENCES: VoicePreferences = {
  autoSend: false,
  cleanFillers: false,
  streamingPreview: true,
  customHotwords: '',
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

function resolveStorage(explicit?: StorageLike): StorageLike | undefined {
  if (explicit) return explicit
  try {
    return globalThis.localStorage
  } catch (_err) {
    // Restricted browser contexts throw when reading localStorage.
    return undefined
  }
}

function readPreferences(storage: StorageLike | undefined): VoicePreferences {
  if (!storage) return DEFAULT_VOICE_PREFERENCES
  try {
    const raw = storage.getItem(VOICE_PREFERENCES_STORAGE_KEY)
    if (!raw) return DEFAULT_VOICE_PREFERENCES
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return DEFAULT_VOICE_PREFERENCES
    const record = parsed as Partial<Record<keyof VoicePreferences, unknown>>
    return {
      autoSend: typeof record.autoSend === 'boolean' ? record.autoSend : DEFAULT_VOICE_PREFERENCES.autoSend,
      cleanFillers: typeof record.cleanFillers === 'boolean' ? record.cleanFillers : DEFAULT_VOICE_PREFERENCES.cleanFillers,
      streamingPreview: typeof record.streamingPreview === 'boolean'
        ? record.streamingPreview
        : DEFAULT_VOICE_PREFERENCES.streamingPreview,
      customHotwords: typeof record.customHotwords === 'string'
        ? record.customHotwords
        : DEFAULT_VOICE_PREFERENCES.customHotwords,
    }
  } catch (_err) {
    // Corrupted JSON or blocked storage falls back to defaults without breaking voice input.
    return DEFAULT_VOICE_PREFERENCES
  }
}

function writePreferences(storage: StorageLike | undefined, value: VoicePreferences): void {
  if (!storage) return
  try {
    storage.setItem(VOICE_PREFERENCES_STORAGE_KEY, JSON.stringify(value))
  } catch (_err) {
    // Quota or privacy restrictions must not break live preference toggles.
  }
}

/**
 * Create a reactive voice preferences store backed by `localStorage`.
 * @param storage - optional storage implementation for isolated tests.
 * @returns snapshot store that validates on read and persists on update.
 */
export function createVoicePreferencesStore(storage?: StorageLike): SnapshotStore<VoicePreferences> {
  const target = resolveStorage(storage)
  const store = createSnapshotStore<VoicePreferences>(readPreferences(target))
  store.subscribe(() => { writePreferences(target, store.getSnapshot()) })
  return store
}
