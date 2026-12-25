/** Keyed toolview renderer for `device_list`, `device_inspect`, `device_capture`, and `device_act`. */
import { useMemo, type KeyboardEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconEyeOutlineRegular,
  IconFullscreenOutlineRegular,
  IconLayersOutlineRegular,
  IconShieldOutlineRegular,
  InspectButton,
  Tag,
  TextShimmer,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import {
  deviceToolModel,
  type ControlMode,
  type DeviceRowModel,
  type DeviceRowState,
  type DeviceToolName,
  type FeedbackTier,
} from './device-model.ts'
import type { DeviceControlLocaleKey } from './locales.ts'
import css from './DeviceToolRow.module.css'

/** Composed props for the keyed device-control tool rows. */
export type DeviceToolRowProps =
  ToolCallViewProps
  & PropsRenderFactories
  & PropsLocale<'deviceControl'>

const TOOL_TITLE_KEY: Readonly<Record<DeviceToolName, DeviceControlLocaleKey>> = {
  device_list: 'tool.list',
  device_inspect: 'tool.inspect',
  device_capture: 'tool.capture',
  device_act: 'tool.act',
}

const TIER_KEY: Readonly<Record<FeedbackTier, DeviceControlLocaleKey>> = {
  L0: 'tier.L0',
  L1: 'tier.L1',
  L2: 'tier.L2',
  L3: 'tier.L3',
}

const TIER_TONE: Readonly<Record<FeedbackTier, TagTone>> = {
  L0: 'neutral',
  L1: 'info',
  L2: 'info',
  L3: 'warning',
}

const MODE_KEY: Readonly<Record<ControlMode, DeviceControlLocaleKey>> = {
  'background-semantic': 'mode.backgroundSemantic',
  'background-message': 'mode.backgroundMessage',
  'foreground-input': 'mode.foregroundInput',
  'mobile-virtual': 'mode.mobileVirtual',
  'mobile-primary': 'mode.mobilePrimary',
}

function asDeviceToolName(name: string): DeviceToolName {
  switch (name) {
    case 'device_list':
    case 'device_inspect':
    case 'device_capture':
    case 'device_act':
      return name
    default:
      return 'device_act'
  }
}

function toolGlyph(toolName: DeviceToolName): ReactNode {
  switch (toolName) {
    case 'device_list':
      return <IconLayersOutlineRegular size={14} />
    case 'device_inspect':
      return <IconEyeOutlineRegular size={14} />
    case 'device_capture':
      return <IconFullscreenOutlineRegular size={14} />
    case 'device_act':
      return <IconShieldOutlineRegular size={14} />
  }
}

function disclosureLeading(toolName: DeviceToolName, open: boolean, expandable: boolean): ReactNode {
  if (open) return <IconChevronUpOutlineRegular className={css.chevron} />
  const icon = toolGlyph(toolName)
  if (!expandable) return icon
  return (
    <>
      <span className={css.iconIdle}>{icon}</span>
      <IconChevronDownOutlineRegular className={clsx(css.chevron, css.chevronHover)} />
    </>
  )
}

function stateAnnouncement(state: DeviceRowState, t: DeviceToolRowProps['t']): string | null {
  switch (state) {
    case 'running':
      return t('row.running')
    case 'error':
      return t('row.failed')
    default:
      return null
  }
}

interface RowBadge {
  readonly id: string
  readonly tone: TagTone
  readonly text: string
}

function rowBadges(model: DeviceRowModel, t: DeviceToolRowProps['t']): RowBadge[] {
  const badges: RowBadge[] = []
  if (model.tier !== null) {
    badges.push({ id: 'tier', tone: TIER_TONE[model.tier], text: t(TIER_KEY[model.tier]) })
  }
  if (model.riskLevel === 'L2-high-risk') {
    badges.push({ id: 'risk', tone: 'warning', text: t('risk.high') })
  }
  if (model.seamContinuity === 'external_drift_detected') {
    badges.push({ id: 'seam', tone: 'warning', text: t('seam.drift') })
  }
  if (model.maskedCount !== null && model.maskedCount > 0) {
    badges.push({ id: 'masked', tone: 'info', text: t('meta.masked', { count: model.maskedCount }) })
  }
  if (model.nodeCount !== null) {
    badges.push({ id: 'nodes', tone: 'outline', text: t('meta.nodes', { count: model.nodeCount }) })
  }
  return badges
}

interface MetaField {
  readonly id: string
  readonly label: string
  readonly value: string
}

function metadataFields(model: DeviceRowModel, t: DeviceToolRowProps['t']): MetaField[] {
  const fields: MetaField[] = []
  const targetValue = model.displayAppName !== null && model.windowTitle !== null
    ? `${model.displayAppName} — ${model.windowTitle}`
    : model.displayAppName ?? model.windowTitle
  if (targetValue !== null) {
    fields.push({ id: 'target', label: t('meta.target'), value: targetValue })
  }
  if (model.controlMode !== null) {
    fields.push({ id: 'mode', label: t('meta.mode'), value: t(MODE_KEY[model.controlMode]) })
  }
  if (model.riskRuleId !== null) {
    fields.push({ id: 'rule', label: t('meta.rule'), value: model.riskRuleId })
  }
  if (model.dimensions !== null) {
    fields.push({
      id: 'dimensions',
      label: t('tool.capture'),
      value: t('meta.dimensions', { width: model.dimensions.width, height: model.dimensions.height }),
    })
  }
  if (model.changedCount !== null) {
    fields.push({ id: 'changes', label: t('tool.act'), value: t('meta.changes', { count: model.changedCount }) })
  }
  if (model.truncated) {
    fields.push({ id: 'truncated', label: t('tool.inspect'), value: t('meta.truncated') })
  }
  return fields
}

/**
 * Render one device-control tool call (`device_list`, `device_inspect`, `device_capture`, `device_act`).
 * @param props - keyed toolview owner props, Factory renderer, and locale seat.
 * @returns compact expandable tool row with redacted gallery and structured metadata.
 */
export function DeviceToolRow(props: DeviceToolRowProps) {
  const toolName = asDeviceToolName(props.toolName)
  if (props.phase === 'preparing') {
    return (
      <div className={css.card} data-tool={toolName} data-state="preparing">
        <div className={css.row}>
          <span className={css.leading}>{toolGlyph(toolName)}</span>
          <span className={css.visuallyHidden}>{props.t('row.preparing')}</span>
          <TextShimmer active className={css.title}>{props.t(TOOL_TITLE_KEY[toolName])}</TextShimmer>
        </div>
      </div>
    )
  }
  return <StartedDeviceToolRow {...props} toolName={toolName} />
}

function StartedDeviceToolRow(
  props: Exclude<DeviceToolRowProps, { readonly phase: 'preparing' }> & { readonly toolName: DeviceToolName },
) {
  const { toolName, block, loadImage, inspect, useDisclosure, renderFactorySlot, t } = props
  const model = useMemo(() => deviceToolModel(toolName, block), [toolName, block])
  const { expanded, toggle: toggleExpand } = useDisclosure()
  const fields = useMemo(() => metadataFields(model, t), [model, t])
  const badges = useMemo(() => rowBadges(model, t), [model, t])
  const expandable = model.outputText !== null || model.images.length > 0 || fields.length > 0
  const open = expanded && expandable
  const status = stateAnnouncement(model.state, t)
  const running = model.state === 'running'
  const summaryText = model.state === 'stopped'
    ? t('row.stopped')
    : model.errorSummary ?? model.summary ?? (toolName === 'device_list' ? t('row.allDevices') : block.callId)
  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!expandable || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    toggleExpand()
  }
  const disclosureProps = expandable
    ? {
      role: 'button' as const,
      tabIndex: 0,
      'aria-expanded': open,
      onClick: toggleExpand,
      onKeyDown: toggleFromKeyboard,
    }
    : {}
  return (
    <div className={css.card} data-inspect-scope data-tool={toolName} data-state={model.state}>
      <div className={css.row} data-expandable={expandable || undefined} {...disclosureProps}>
        <span className={css.leading}>{disclosureLeading(toolName, open, expandable)}</span>
        {status !== null ? <span className={css.visuallyHidden}>{status}</span> : null}
        <TextShimmer active={running}>
          <span className={css.title}><TextShimmer>{t(TOOL_TITLE_KEY[toolName])}</TextShimmer></span>
          <span className={css.separator} data-shimmer-decoration aria-hidden />
          <span className={clsx(
            css.summary,
            model.state === 'error' && css.errorSummary,
            model.state === 'stopped' && css.stoppedSummary,
          )}>
            <TextShimmer>{summaryText}</TextShimmer>
          </span>
        </TextShimmer>
        {badges.length > 0 ? (
          <span className={css.badges}>
            {badges.map(badge => (
              <Tag key={badge.id} tone={badge.tone}>{badge.text}</Tag>
            ))}
          </span>
        ) : null}
      </div>
      {open ? (
        <div className={css.bodyWrap}>
          {fields.length > 0 ? (
            <div className={css.metaStrip}>
              {fields.map(field => (
                <span key={field.id} className={css.metaItem}>
                  <span className={css.metaLabel}>{field.label}</span>
                  <span className={css.metaValue}>{field.value}</span>
                </span>
              ))}
            </div>
          ) : null}
          {model.images.length > 0 ? (
            <section className={css.sectionCard} aria-label={t('body.capture')}>
              <div className={css.sectionHeader}>{t('body.capture')}</div>
              <div className={css.galleryBody}>
                {renderFactorySlot('conversation.images.content', {
                  images: model.images,
                  loadImage,
                  align: 'start',
                  compact: true,
                })}
              </div>
            </section>
          ) : null}
          {model.outputText !== null ? (
            <section className={css.sectionCard} aria-label={t(model.state === 'error' ? 'body.error' : 'body.payload')}>
              <div className={css.sectionHeader}>{t(model.state === 'error' ? 'body.error' : 'body.payload')}</div>
              <pre className={css.payload} data-error={model.state === 'error' || undefined}>{model.outputText}</pre>
            </section>
          ) : null}
          {inspect !== undefined ? (
            <InspectButton label={t('row.inspect')} onClick={inspect} />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
