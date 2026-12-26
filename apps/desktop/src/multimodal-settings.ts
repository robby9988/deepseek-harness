/** Atomic persistence and Zod validation for Desktop multimodal shortcut and PTT preferences. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { z } from 'zod'
import type { DesktopMultimodalPreferences } from './ipc.ts'

/** File name under Electron `userData` storing multimodal preferences. */
export const MULTIMODAL_SETTINGS_FILENAME = 'multimodal.json'

/** Zod schema validating full multimodal preferences on disk. */
export const multimodalPreferencesSchema = z.object({
  voiceToggleAccelerator: z.string().max(64),
  snapAccelerator: z.string().max(64),
  win32PttEnabled: z.boolean(),
  win32PttKey: z.enum(['right_alt', 'right_ctrl']),
})

/** Zod schema validating partial preference patches from the renderer IPC boundary. */
export const multimodalPreferencesPatchSchema = multimodalPreferencesSchema.partial()

/**
 * Compute default multimodal preferences for the current host platform.
 * @param platform - Node platform identifier; defaults to `process.platform`.
 * @returns default shortcut accelerators and Windows push-to-talk settings.
 */
export function defaultMultimodalPreferences(platform: NodeJS.Platform = process.platform): DesktopMultimodalPreferences {
  return {
    voiceToggleAccelerator: 'Alt+Space',
    snapAccelerator: 'Alt+Shift+A',
    win32PttEnabled: platform === 'win32',
    win32PttKey: 'right_alt',
  }
}

/**
 * Read and validate `multimodal.json` from `userData`, falling back to defaults when missing or invalid.
 * @param userData - Electron-owned userData directory.
 * @param platform - Host platform used to compute default values.
 * @returns validated multimodal preferences.
 */
export async function readMultimodalPreferences(
  userData: string,
  platform: NodeJS.Platform = process.platform,
): Promise<DesktopMultimodalPreferences> {
  const defaults = defaultMultimodalPreferences(platform)
  const filePath = join(userData, MULTIMODAL_SETTINGS_FILENAME)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults
    console.warn('desktop multimodal: failed to read preferences, using defaults', error)
    return defaults
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    console.warn('desktop multimodal: invalid JSON in multimodal.json, using defaults', error)
    return defaults
  }
  const result = multimodalPreferencesSchema.safeParse({ ...defaults, ...(isRecord(parsedJson) ? parsedJson : {}) })
  if (!result.success) {
    console.warn('desktop multimodal: invalid preferences schema, using defaults', result.error.issues)
    return defaults
  }
  return result.data
}

/**
 * Atomically persist validated multimodal preferences to `userData/multimodal.json`.
 * @param userData - Electron-owned userData directory.
 * @param preferences - Complete validated preference record to write.
 * @returns promise resolved once the replacement rename completes.
 */
export async function writeMultimodalPreferences(
  userData: string,
  preferences: DesktopMultimodalPreferences,
): Promise<void> {
  const validated = multimodalPreferencesSchema.parse(preferences)
  const filePath = join(userData, MULTIMODAL_SETTINGS_FILENAME)
  await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/**
 * Validate and merge a partial IPC preference patch onto the current preferences.
 * @param current - Active preference record.
 * @param patch - Raw untrusted patch received across IPC.
 * @returns merged and validated preference record.
 */
export function mergeMultimodalPreferences(
  current: DesktopMultimodalPreferences,
  patch: unknown,
): DesktopMultimodalPreferences {
  const parsed = multimodalPreferencesPatchSchema.parse(patch)
  return {
    voiceToggleAccelerator: parsed.voiceToggleAccelerator?.trim() ?? current.voiceToggleAccelerator,
    snapAccelerator: parsed.snapAccelerator?.trim() ?? current.snapAccelerator,
    win32PttEnabled: parsed.win32PttEnabled ?? current.win32PttEnabled,
    win32PttKey: parsed.win32PttKey ?? current.win32PttKey,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
