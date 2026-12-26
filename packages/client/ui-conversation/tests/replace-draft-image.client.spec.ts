// @vitest-environment jsdom
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { FileUploadValue } from '@deepseek-ai/dsh-client-file-upload/client'
import { makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { ConversationController, UnsupportedImageMediaTypeError } from '../src/client/service.ts'
import { zh } from '../src/client/locales.ts'

const SID = brandString<SessionId>('s-replace')
const OTHER = brandString<SessionId>('s-other')

async function bench() {
  const runtime = await SlotTestRuntime.create()
  const abortSignals: AbortSignal[] = []
  runtime.fileUpload.uploadImage = vi.fn((_id: SessionId, ...args: unknown[]) => {
    const signal = args[3] as AbortSignal
    abortSignals.push(signal)
    return new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        resolve({ ok: false, error: new Error('aborted') })
      })
      if (abortSignals.length >= 2) {
        resolve({
          ok: true as const,
          value: {
            receiptId: brandString<FileUploadValue['receiptId']>('receipt-replaced'),
            image: { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 2, width: 1, height: 1 },
          },
        })
      }
    })
  })
  runtime.fileUpload.upload = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: {
      receiptId: brandString<FileUploadValue['receiptId']>('receipt-file'),
      file: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'doc.txt', bytes: 1 },
    },
  }))
  await runtime.sessions.add({ id: SID })
  await runtime.sessions.add({ id: OTHER })
  const ref1 = runtime.sessions.retain(SID)
  const ref2 = runtime.sessions.retain(OTHER)
  await Promise.all([ref1.ready, ref2.ready])
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}))
  await runtime.ctx.plugin(ConversationController, {
    input: hub,
    blocks: new ComposerBlockRegistry(),
    maxConcurrentFileUploads: createSnapshotStore(2),
  }).await()
  const controller = runtime.ctx.get('conversation') as ConversationController
  const shell = hub.shellFor(runtime.sessions.binding(SID)!)
  return { runtime, controller, shell, abortSignals }
}

afterEach(() => { vi.restoreAllMocks() })

describe('ConversationController.replaceDraftImage', () => {
  it('replaces an image draft in place, aborts the old upload, revokes the old URL, and keeps rail order', async () => {
    const b = await bench()
    const revoked = vi.spyOn(URL, 'revokeObjectURL')
    try {
      const first = new File([Uint8Array.of(1)], 'one.png', { type: 'image/png' })
      const doc = new File([Uint8Array.of(2)], 'doc.txt', { type: 'text/plain' })
      const last = new File([Uint8Array.of(3)], 'two.png', { type: 'image/png' })
      const drafts = b.controller.createDrafts(SID, [first, doc, last], true)
      const firstDraft = drafts[0]!
      const docDraft = drafts[1]!
      expect(firstDraft.kind).toBe('image')
      const oldUrl = firstDraft.kind === 'image' ? firstDraft.previewUrl : ''
      b.shell.addAttachments(drafts.map(d => d.id))

      // Unsupported media type throws.
      expect(() => b.controller.replaceDraftImage(SID, firstDraft.id, new File([Uint8Array.of(9)], 'bad.svg', { type: 'image/svg+xml' }), true))
        .toThrow(UnsupportedImageMediaTypeError)

      // Non-image, missing id, missing session, and wrong session return null.
      const replacement = new File([Uint8Array.of(4, 5)], 'edited.png', { type: 'image/png' })
      expect(b.controller.replaceDraftImage(SID, docDraft.id, replacement, true)).toBeNull()
      expect(b.controller.replaceDraftImage(SID, 'missing' as never, replacement, true)).toBeNull()
      expect(b.controller.replaceDraftImage('unknown' as SessionId, firstDraft.id, replacement, true)).toBeNull()
      expect(b.controller.replaceDraftImage(OTHER, firstDraft.id, replacement, true)).toBeNull()

      // Valid in-place replacement keeps the exact same id and rail order.
      const replaced = b.controller.replaceDraftImage(SID, firstDraft.id, replacement, true)
      expect(replaced).not.toBeNull()
      expect(replaced?.id).toBe(firstDraft.id)
      expect(replaced?.file).toBe(replacement)
      expect(revoked).toHaveBeenCalledWith(oldUrl)
      expect(b.abortSignals[0]?.aborted).toBe(true)
      expect(b.shell.snapshot.attachmentIds).toEqual(drafts.map(d => d.id))

      // Subagent-style inline replacement skips upload staging.
      const inline = b.controller.replaceDraftImage(SID, firstDraft.id, replacement, false)
      expect(inline?.id).toBe(firstDraft.id)
      expect(b.controller.fileUploads.getSnapshot()[firstDraft.id]).toBeUndefined()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('refuses replacement while the session input phase is busy', async () => {
    const b = await bench()
    try {
      const [draft] = b.controller.createDrafts(SID, [new File([Uint8Array.of(1)], 'one.png', { type: 'image/png' })], false)
      b.shell.addAttachments([draft!.id])
      b.shell.setDraft('/pending')
      const adjudicate = vi.fn(() => new Promise<never>(() => undefined))
      const triggers = { adjudicate, lexicon: { getSnapshot: () => new Map(), subscribe: () => () => undefined }, track: vi.fn() }
      b.runtime.ctx.provide('inputTriggers', { sessionOf: () => triggers } as never)
      b.shell.submit('queue')
      expect(b.shell.snapshot.phase).toBe('adjudicating')
      expect(b.controller.replaceDraftImage(SID, draft!.id, new File([Uint8Array.of(2)], 'two.png', { type: 'image/png' }), false))
        .toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })
})
