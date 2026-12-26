import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ComposerAttachment, ComposerAttachmentsProps, ComposerImageAttachment,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  IconCloseFillRegular, IconRefreshOutlineRegular, IconWarningOutlineRegular, ImageLightbox, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { AttachmentRail } from '../AttachmentRail.tsx'
import type { AttachmentRailItem } from '../AttachmentRail.tsx'
import { DropOverlay } from '../DropOverlay.tsx'
import { FileCard } from '../FileCard.tsx'
import { ImageAnnotateModal } from '../ImageAnnotateModal.tsx'
import {
  attachmentRailLabels, dropOverlayLabels, fileCardLabels, imageAnnotateLabels, lightboxLabels,
} from './labels.ts'
import { installDocumentDropEvents } from './drop-events.ts'
import type { InjectFace, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './ComposerAttachments.module.css'

/** Rail item retaining its browser-owned attachment for callbacks. */
interface ComposerRailItem extends AttachmentRailItem {
  attachment: ComposerAttachment
}

/** File transfer lookup injected by this attachment implementation. */
export interface ComposerAttachmentsInjected {
  readonly readFileDrag: (transfer: DataTransfer) => File | undefined
}

/** The owner share and locale seat the attachment rail reads from its slot props. */
type ComposerAttachmentsInput = Pick<ComposerAttachmentsProps,
  | 'attachments' | 'canAcceptDrop' | 'onAddFiles' | 'onRemoveAttachment' | 'uploads' | 'onRetryFile'
  | 'onReplaceImage' | 'locked'
  | 'uploadFailureText' | 'dropLimits' | 't' | 'useDocumentPortal'>
  & Partial<Pick<ComposerAttachmentsProps, 'sessionId' | 'inputActions'>>
  & Pick<PropsRenderSlots<'conversation.input.file.action'>, 'renderSlot'>

/** Draft image previews, pending-file cards, file-card actions, drop target, preview, and image annotator. */
export function ComposerAttachments({
  attachments, canAcceptDrop, onAddFiles, onRemoveAttachment, uploads, onRetryFile, onReplaceImage, locked,
  sessionId, inputActions, uploadFailureText, dropLimits, t, readFileDrag, useDocumentPortal, renderSlot,
}: ComposerAttachmentsInput & InjectFace<ComposerAttachmentsInjected>) {
  const Portal = useDocumentPortal()
  const [preview, setPreview] = useState<ComposerImageAttachment | null>(null)
  const [editing, setEditing] = useState<ComposerImageAttachment | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const dragDepth = useRef(0)
  const closePreview = useCallback(() => { setPreview(null) }, [])
  const closeEditing = useCallback(() => { setEditing(null) }, [])
  useEffect(() => {
    if (preview !== null && !attachments.some(attachment => attachment.id === preview.id)) setPreview(null)
  }, [attachments, preview])
  useEffect(() => {
    if (editing !== null && !attachments.some(attachment => attachment.id === editing.id)) setEditing(null)
  }, [attachments, editing])

  useEffect(() => {
    return installDocumentDropEvents(canAcceptDrop, onAddFiles, dragDepth, setDragActive, readFileDrag)
  }, [canAcceptDrop, onAddFiles, readFileDrag])

  const railItems = useMemo<ComposerRailItem[]>(() => attachments.map(attachment => ({
    id: attachment.id,
    attachment,
  })), [attachments])

  return (
    <>
      {dragActive && (
        <DropOverlay
          Portal={Portal}
          disabled={!canAcceptDrop}
          labels={dropOverlayLabels(t, canAcceptDrop, dropLimits)}
        />
      )}
      {railItems.length > 0 && (
        <div className={css.rail}>
          <AttachmentRail
            items={railItems}
            labels={attachmentRailLabels(t)}
            renderItem={(item) => {
              const attachment = item.attachment
              if (attachment.kind === 'file') {
                const upload = uploads[attachment.id]
                const state = upload === undefined || upload.status === 'uploading'
                  ? 'uploading'
                  : upload.status === 'ready' ? 'ready' : 'error'
                const actions = state === 'ready' && sessionId !== undefined && inputActions !== undefined
                  ? renderSlot('conversation.input.file.action', {
                    file: attachment.file,
                    attachmentId: attachment.id,
                    sessionId,
                    inputActions,
                    locked: locked === true,
                  })
                  : undefined
                return (
                  <FileCard
                    name={attachment.file.name || t('file.label')}
                    bytes={attachment.file.size}
                    state={state}
                    {...upload?.status === 'uploading' && upload.total !== undefined && upload.total > 0
                      ? { progress: upload.loaded / upload.total }
                      : {}}
                    labels={fileCardLabels(t, attachment.file.name)}
                    actions={actions}
                    onRemove={() => { onRemoveAttachment(attachment.id) }}
                    onRetry={() => { onRetryFile(attachment.id) }}
                  />
                )
              }
              // An uploading image shows its progress; a failed upload turns the thumbnail into its retry
              // control, except one the Host refused, which explains why and leaves removal as the way out.
              // The refusal is the only explanation of its warning, so a tap or click also pins it.
              const upload = uploads[attachment.id]
              const name = attachment.file.name || t('image.pending')
              const refusal = upload?.status === 'error' && upload.reason !== undefined
                ? uploadFailureText(upload.reason)
                : undefined
              return (
                <div className={css.imageItem}>
                  {refusal !== undefined
                    ? (
                      <Tooltip label={refusal} side="top" delayMs={300} portal openOnClick>
                        <button
                          type="button"
                          className={`${css.thumbnail} ${css.thumbnailFailed} ${css.thumbnailRefused}`}
                          aria-label={refusal}
                        >
                          <img src={attachment.previewUrl} alt="" />
                          <span className={css.failureGlyph} aria-hidden><IconWarningOutlineRegular size={16} /></span>
                        </button>
                      </Tooltip>
                    )
                    : upload?.status === 'error'
                      ? (
                        <Tooltip label={t('file.uploadFailed')} side="top" delayMs={300} portal>
                          <button
                            type="button"
                            className={`${css.thumbnail} ${css.thumbnailFailed}`}
                            aria-label={t('file.retry', { name })}
                            onClick={() => { onRetryFile(attachment.id) }}
                          >
                            <img src={attachment.previewUrl} alt="" />
                            <span className={css.failureGlyph} aria-hidden><IconRefreshOutlineRegular size={16} /></span>
                          </button>
                        </Tooltip>
                      )
                      : (
                        <button
                          type="button"
                          className={css.thumbnail}
                          title={t('image.openOriginal')}
                          aria-busy={upload?.status === 'uploading'}
                          onClick={() => { setPreview(attachment) }}
                        >
                          <img src={attachment.previewUrl} alt={name} />
                        </button>
                      )}
                  {upload?.status === 'uploading' && (
                    <span className={css.progressTrack} aria-hidden>
                      <span
                        className={css.progressBar}
                        style={upload.total === undefined || upload.total <= 0
                          ? undefined
                          : { width: `${String(Math.min(1, upload.loaded / upload.total) * 100)}%` }}
                      />
                    </span>
                  )}
                  {onReplaceImage !== undefined && upload?.status !== 'error' && (
                    <button
                      type="button"
                      className={css.edit}
                      disabled={locked === true}
                      title={t('image.edit')}
                      aria-label={t('image.editNamed', { name })}
                      onClick={() => { setEditing(attachment) }}
                    >
                      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden>
                        <path
                          d="M8.85 1.65a1.2 1.2 0 0 1 1.7 1.7L4.2 9.7 1.7 10.3l.6-2.5 6.55-6.15Z"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.2"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
                  <button
                    type="button"
                    className={css.remove}
                    aria-label={t('image.remove', { name })}
                    onClick={() => { onRemoveAttachment(attachment.id) }}
                  >
                    <IconCloseFillRegular size={12} />
                  </button>
                </div>
              )
            }}
          />
        </div>
      )}
      {preview !== null && (
        <ImageLightbox
          src={preview.previewUrl}
          alt={preview.file.name || t('image.original')}
          labels={lightboxLabels(t)}
          onClose={closePreview}
        />
      )}
      {editing !== null && onReplaceImage !== undefined && (
        <ImageAnnotateModal
          Portal={Portal}
          src={editing.previewUrl}
          fileName={editing.file.name}
          labels={imageAnnotateLabels(t)}
          onSave={file => onReplaceImage(editing.id, file)}
          onClose={closeEditing}
        />
      )}
    </>
  )
}
