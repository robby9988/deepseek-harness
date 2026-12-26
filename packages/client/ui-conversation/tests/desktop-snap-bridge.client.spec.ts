// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  installDesktopSnapBridge,
  type DesktopMultimodalBridge,
  type DesktopSnapResult,
  type DesktopSnapShell,
  type DesktopVoiceCommand,
} from '../src/client/desktop-snap-bridge.ts'
import type { DraftAttachmentId } from '../src/client/contract/input.ts'
import type { DraftFileUploads } from '../src/client/contract/slots.ts'
import { en } from '../src/client/locales.ts'

const SID = 's1' as SessionId
const DRAFT_ID = 'draft-1' as DraftAttachmentId

function createFakeBridge() {
  let snapListener: ((result: DesktopSnapResult) => void) | undefined
  let voiceListener: ((command: DesktopVoiceCommand) => void) | undefined
  const disposeSnap = vi.fn()
  const disposeVoice = vi.fn()
  const bridge: DesktopMultimodalBridge = {
    onSnapResult: (listener) => { snapListener = listener; return disposeSnap },
    onVoiceCommand: (listener) => { voiceListener = listener; return disposeVoice },
  }
  return {
    bridge,
    disposeSnap,
    disposeVoice,
    emitSnap: (result: DesktopSnapResult) => { snapListener?.(result) },
    emitVoice: (command: DesktopVoiceCommand) => { voiceListener?.(command) },
  }
}

function createFakeShell(initial: Partial<DesktopSnapShell['snapshot']> = {}) {
  const snapshot = {
    phase: initial.phase ?? 'plain',
    draft: initial.draft ?? '',
    attachmentIds: initial.attachmentIds ?? [],
  }
  const insertText = vi.fn(() => true)
  const shell: DesktopSnapShell = {
    snapshot,
    actions: {
      captureInsertion: vi.fn(() => ({ start: 0, end: 0, draftRev: 0 })),
      insertText,
    },
    setDraft: vi.fn((text: string) => { snapshot.draft = text }),
    notify: vi.fn(),
    focus: vi.fn(),
    submit: vi.fn(),
  }
  return { shell, snapshot, insertText }
}

describe('installDesktopSnapBridge', () => {
  it('is a no-op when no Desktop multimodal bridge exists', () => {
    const dispose = installDesktopSnapBridge({
      activeSessionId: () => undefined,
      hasSession: () => false,
      shellFor: () => { throw new Error('unused') },
      addFiles: () => null,
      fileUploads: createSnapshotStore<DraftFileUploads>({}),
      hasActivityEntry: () => false,
      openPlugins: vi.fn(),
      t: makeTranslate(en, {}),
    })
    expect(() => { dispose() }).not.toThrow()
  })

  it('handles missing session, rejected intake, note insertion, fallback append, and focus', () => {
    const fake = createFakeBridge()
    const { shell, snapshot, insertText } = createFakeShell({ draft: 'hello' })
    const onNoSession = vi.fn()
    const state: { active: SessionId | undefined } = { active: undefined }
    const addFiles = vi.fn((_id: SessionId, _files: readonly File[]) => null as string | null)
    const dispose = installDesktopSnapBridge({
      activeSessionId: () => state.active,
      hasSession: id => id === SID,
      shellFor: () => shell,
      addFiles: (id, files) => {
        const res = addFiles(id, files)
        if (res === null) snapshot.attachmentIds = [DRAFT_ID]
        return res
      },
      fileUploads: createSnapshotStore<DraftFileUploads>({}),
      hasActivityEntry: () => false,
      openPlugins: vi.fn(),
      t: makeTranslate(en, {}),
      onNoSession,
      readBridge: () => fake.bridge,
    })

    fake.emitSnap({ pngBytes: Uint8Array.of(1, 2), fileName: 'snap.png', note: 'note', submit: false })
    expect(onNoSession).toHaveBeenCalledWith(en['snap.noActiveSession'])

    state.active = SID
    addFiles.mockReturnValueOnce('blocked')
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'snap.png', note: 'note', submit: true })
    expect(shell.notify).toHaveBeenCalledWith('error', 'blocked')
    expect(shell.submit).not.toHaveBeenCalled()

    // Normal note insertion without submit.
    fake.emitSnap({ pngBytes: Uint8Array.of(1, 2, 3), fileName: 'snap.png', note: 'look here', submit: false })
    expect(insertText).toHaveBeenCalledWith('look here', { start: 0, end: 0, draftRev: 0 })
    expect(shell.focus).toHaveBeenCalled()

    // Fallback append when insertText fails (non-empty draft).
    insertText.mockReturnValueOnce(false)
    snapshot.attachmentIds = []
    fake.emitSnap({ pngBytes: Uint8Array.of(4), fileName: 'snap2.png', note: 'extra', submit: false })
    expect(shell.setDraft).toHaveBeenCalledWith('hello\nextra')

    // Fallback replace when draft is empty.
    insertText.mockReturnValueOnce(false)
    snapshot.draft = ''
    snapshot.attachmentIds = []
    fake.emitSnap({ pngBytes: Uint8Array.of(5), fileName: 'snap3.png', note: 'fresh', submit: false })
    expect(shell.setDraft).toHaveBeenLastCalledWith('fresh')

    // Fallback does not overwrite draft while phase is busy.
    insertText.mockReturnValueOnce(false)
    snapshot.phase = 'sending'
    snapshot.attachmentIds = []
    fake.emitSnap({ pngBytes: Uint8Array.of(6), fileName: 'snap4.png', note: 'ignored', submit: false })
    expect(shell.setDraft).toHaveBeenLastCalledWith('fresh')

    dispose()
    expect(fake.disposeSnap).toHaveBeenCalledOnce()
    expect(fake.disposeVoice).toHaveBeenCalledOnce()
  })

  it('waits for pending upload before submitting and handles inline, ready, error, removed, and disposed states', () => {
    const fake = createFakeBridge()
    const { shell, snapshot } = createFakeShell()
    const fileUploads = createSnapshotStore<DraftFileUploads>({})
    let hasSession = true
    const dispose = installDesktopSnapBridge({
      activeSessionId: () => SID,
      hasSession: () => hasSession,
      shellFor: () => shell,
      addFiles: () => {
        snapshot.attachmentIds = [DRAFT_ID]
        return null
      },
      fileUploads,
      hasActivityEntry: () => false,
      openPlugins: vi.fn(),
      t: makeTranslate(en, {}),
      readBridge: () => fake.bridge,
    })

    // Inline image (no upload entry) submits immediately.
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'a.png', note: '', submit: true })
    expect(shell.submit).toHaveBeenCalledTimes(1)

    // Already error does not submit and notifies.
    snapshot.attachmentIds = []
    fileUploads.set({ [DRAFT_ID]: { status: 'error', message: 'boom' } })
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'b.png', note: '', submit: true })
    expect(shell.submit).toHaveBeenCalledTimes(1)
    expect(shell.notify).toHaveBeenCalledWith('error', en['snap.uploadFailed'])

    // Uploading -> ready submits once settled.
    snapshot.attachmentIds = []
    fileUploads.set({ [DRAFT_ID]: { status: 'uploading', loaded: 0 } })
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'c.png', note: '', submit: true })
    expect(shell.submit).toHaveBeenCalledTimes(1)
    fileUploads.set({ [DRAFT_ID]: { status: 'uploading', loaded: 5, total: 10 } })
    expect(shell.submit).toHaveBeenCalledTimes(1)
    fileUploads.set({ [DRAFT_ID]: { status: 'ready', receiptId: 'r1' as never } })
    expect(shell.submit).toHaveBeenCalledTimes(2)

    // Uploading -> error notifies instead of submitting.
    snapshot.attachmentIds = []
    fileUploads.set({ [DRAFT_ID]: { status: 'uploading', loaded: 0 } })
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'd.png', note: '', submit: true })
    fileUploads.set({ [DRAFT_ID]: { status: 'error', message: 'fail' } })
    expect(shell.submit).toHaveBeenCalledTimes(2)
    expect(shell.notify).toHaveBeenCalledTimes(2)

    // Uploading -> removed cancels silently.
    snapshot.attachmentIds = []
    fileUploads.set({ [DRAFT_ID]: { status: 'uploading', loaded: 0 } })
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'e.png', note: '', submit: true })
    fileUploads.set({})
    expect(shell.submit).toHaveBeenCalledTimes(2)

    // Uploading -> session lost cancels silently.
    snapshot.attachmentIds = []
    fileUploads.set({ [DRAFT_ID]: { status: 'uploading', loaded: 0 } })
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'f.png', note: '', submit: true })
    hasSession = false
    fileUploads.set({ [DRAFT_ID]: { status: 'ready', receiptId: 'r2' as never } })
    expect(shell.submit).toHaveBeenCalledTimes(2)

    // Pending submit is cancelled cleanly on dispose.
    hasSession = true
    snapshot.attachmentIds = []
    fileUploads.set({ [DRAFT_ID]: { status: 'uploading', loaded: 0 } })
    fake.emitSnap({ pngBytes: Uint8Array.of(1), fileName: 'g.png', note: '', submit: true })
    dispose()
    fileUploads.set({ [DRAFT_ID]: { status: 'ready', receiptId: 'r3' as never } })
    expect(shell.submit).toHaveBeenCalledTimes(2)
  })

  it('opens Plugins and hints when a voice toggle arrives without an activity entry', () => {
    const fake = createFakeBridge()
    const { shell } = createFakeShell()
    const openPlugins = vi.fn()
    let activity = false
    let active: SessionId | undefined = SID
    const dispose = installDesktopSnapBridge({
      activeSessionId: () => active,
      hasSession: id => id === SID,
      shellFor: () => shell,
      addFiles: () => null,
      fileUploads: createSnapshotStore<DraftFileUploads>({}),
      hasActivityEntry: () => activity,
      openPlugins,
      t: makeTranslate(en, {}),
      readBridge: () => fake.bridge,
    })

    fake.emitVoice({ kind: 'stop' })
    expect(openPlugins).not.toHaveBeenCalled()

    activity = true
    fake.emitVoice({ kind: 'toggle' })
    expect(openPlugins).not.toHaveBeenCalled()

    activity = false
    fake.emitVoice({ kind: 'toggle' })
    expect(openPlugins).toHaveBeenCalledTimes(1)
    expect(shell.notify).toHaveBeenCalledWith('info', en['voice.enableHint'])

    active = undefined
    fake.emitVoice({ kind: 'toggle' })
    expect(openPlugins).toHaveBeenCalledTimes(2)
    expect(shell.notify).toHaveBeenCalledTimes(1)

    dispose()
  })
})
