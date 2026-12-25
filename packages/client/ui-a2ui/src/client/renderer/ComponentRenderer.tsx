/** Renderers for every built-in A2UI component type of the default catalog. */
import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Button, Checkbox, CodeBlock, DiffBlock, DisclosureRow, IconChevronRightOutlineRegular, Input, JsonTree,
  MarkdownText, Modal, Pill, SegmentedControl, StateDot, Switch, Tag,
  type ButtonVariant, type StateDotState, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  evaluateChecks, evaluateDynamicValue, resolveActionContext,
  type A2UICheckFailure, type A2UIComponentId, type A2UIDataPatch, type A2UIFlatComponent,
} from '@deepseek-ai/dsh-util-a2ui-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { A2UIChart } from './A2UIChart.tsx'
import { A2UITable } from './A2UITable.tsx'
import {
  bindPointer, isTruthy, mergePatches, prop, propArray, propBoolean, propNumber, propText,
  readBound, readPointer, scopeOptions, textOf, writeBound, type A2UIRenderContext,
} from './context.ts'
import { codeToolbarLabels, diffLabels, jsonLabels, markdownLabels } from './labels.ts'
import css from './ComponentRenderer.module.css'

/** Props every component renderer receives. */
interface NodeProps {
  /** The component being rendered. */
  readonly component: A2UIFlatComponent
  /** The render context. */
  readonly ctx: A2UIRenderContext
}

/** Semantic tones a surface may name on a text, badge, or callout. */
type SemanticTone = 'default' | 'secondary' | 'muted' | 'brand' | 'success' | 'warning' | 'error'

/**
 * Read one semantic tone prop.
 * @param component - component whose `tone` prop is read.
 * @param ctx - render context.
 * @returns the declared tone, or `default`.
 */
function toneOf(component: A2UIFlatComponent, ctx: A2UIRenderContext): SemanticTone {
  const tone = propText(component, 'tone', ctx)
  return tone === 'secondary' || tone === 'muted' || tone === 'brand'
    || tone === 'success' || tone === 'warning' || tone === 'error' ? tone : 'default'
}

/**
 * Map one semantic tone onto the shared badge palette.
 * @param tone - semantic tone.
 * @returns the badge tone.
 */
function badgeTone(tone: SemanticTone): TagTone {
  switch (tone) {
    case 'secondary': return 'neutral'
    case 'muted': return 'quiet'
    case 'brand': return 'info'
    case 'success': return 'success'
    case 'warning': return 'warning'
    case 'error': return 'danger'
    default: return 'outline'
  }
}

/** One option of a Tabs or ChoicePicker component. */
interface PickerOption {
  /** Value the option writes. */
  readonly value: string
  /** Visible label. */
  readonly label: string
}

/**
 * Read one `{ value, label }` option.
 * @param value - one declared option.
 * @returns the option, or null when it declares no usable value.
 */
function readOption(value: JsonValue | undefined): PickerOption | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const optionValue = value['value']
  if (typeof optionValue !== 'string' || optionValue === '') return null
  const label = value['label']
  return { value: optionValue, label: typeof label === 'string' && label !== '' ? label : optionValue }
}

/**
 * Read one `{ key, label }` tab declaration.
 * @param value - one declared tab.
 * @returns the tab, or null when it declares no usable key.
 */
function readTab(value: JsonValue | undefined): PickerOption | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const key = value['key']
  if (typeof key !== 'string' || key === '') return null
  const label = value['label']
  return { value: key, label: typeof label === 'string' && label !== '' ? label : key }
}

/**
 * Read one option list prop.
 * @param component - component whose options are read.
 * @param key - prop name.
 * @param ctx - render context.
 * @returns every usable option, in declaration order.
 */
function optionsOf(component: A2UIFlatComponent, key: string, ctx: A2UIRenderContext): readonly PickerOption[] {
  const declared = propArray(component, key, ctx) ?? []
  const options: PickerOption[] = []
  for (const entry of declared) {
    const option = readOption(entry)
    if (option !== null) options.push(option)
  }
  return options
}

/**
 * Read one tab list prop.
 * @param component - component whose tabs are read.
 * @param ctx - render context.
 * @returns every usable tab, in declaration order.
 */
function tabsOf(component: A2UIFlatComponent, ctx: A2UIRenderContext): readonly PickerOption[] {
  const declared = propArray(component, 'tabs', ctx) ?? []
  const tabs: PickerOption[] = []
  for (const entry of declared) {
    const tab = readTab(entry)
    if (tab !== null) tabs.push(tab)
  }
  return tabs
}

/** Render the children of one component in declaration order. */
function Children({ component, ctx }: NodeProps) {
  return (
    <>
      {(component.children ?? []).map(childId => (
        <A2UIComponentNode key={childId} id={childId} ctx={ctx} />
      ))}
    </>
  )
}

/** The failing validation rules of one component. */
function CheckMessages({ failures }: { readonly failures: readonly A2UICheckFailure[] }) {
  if (failures.length === 0) return null
  return (
    <ul className={css.checks}>
      {failures.map((failure, index) => (
        <li key={`${String(index)}:${failure.severity}:${failure.message}`} data-severity={failure.severity}>{failure.message}</li>
      ))}
    </ul>
  )
}

/**
 * Render one component node of a compiled surface.
 * @param props - the node id and the render context.
 * @returns the component and its validation messages, or nothing when the
 *   component is absent or its `visible` expression is falsy.
 */
export function A2UIComponentNode({ id, ctx }: {
  readonly id: A2UIComponentId
  readonly ctx: A2UIRenderContext
}) {
  if (ctx.ancestors?.has(id) === true) return null
  const component = ctx.byId.get(id)
  if (component === undefined) return null
  if (component.visible !== undefined
    && !isTruthy(evaluateDynamicValue(component.visible, ctx.dataModel, scopeOptions(ctx)))) {
    return null
  }
  const failures = evaluateChecks(component.checks, ctx.dataModel, scopeOptions(ctx))
  const nextAncestors = new Set(ctx.ancestors)
  nextAncestors.add(id)
  const nodeCtx: A2UIRenderContext = {
    ...ctx,
    ancestors: nextAncestors,
    ...(failures.some(failure => failure.severity === 'error') ? { blocked: true } : {}),
  }
  return (
    <>
      <A2UIComponent component={component} ctx={nodeCtx} />
      <CheckMessages failures={failures} />
    </>
  )
}

/** Dispatch one compiled component to its renderer. */
function A2UIComponent({ component, ctx }: NodeProps) {
  switch (component.type) {
    case 'Column': return <Column component={component} ctx={ctx} />
    case 'Row': return <Row component={component} ctx={ctx} />
    case 'Grid': return <Grid component={component} ctx={ctx} />
    case 'Card': return <Card component={component} ctx={ctx} />
    case 'Section': return <Section component={component} ctx={ctx} />
    case 'Divider': return <Divider component={component} ctx={ctx} />
    case 'Tabs': return <Tabs component={component} ctx={ctx} />
    case 'Modal': return <SurfaceModal component={component} ctx={ctx} />
    case 'List': return <List component={component} ctx={ctx} />
    case 'Text': return <Text component={component} ctx={ctx} />
    case 'Markdown': return <Markdown component={component} ctx={ctx} />
    case 'Badge': return <Badge component={component} ctx={ctx} />
    case 'Metric': return <Metric component={component} ctx={ctx} />
    case 'Progress': return <Progress component={component} ctx={ctx} />
    case 'Status': return <Status component={component} ctx={ctx} />
    case 'Table': return <A2UITable component={component} ctx={ctx} />
    case 'Chart': return <A2UIChart component={component} ctx={ctx} />
    case 'Code': return <Code component={component} ctx={ctx} />
    case 'Diff': return <Diff component={component} ctx={ctx} />
    case 'Json': return <Json component={component} ctx={ctx} />
    case 'Callout': return <Callout component={component} ctx={ctx} />
    case 'Button': return <ActionButton component={component} ctx={ctx} />
    case 'TextField': return <TextField component={component} ctx={ctx} />
    case 'NumberField': return <NumberField component={component} ctx={ctx} />
    case 'Slider': return <Slider component={component} ctx={ctx} />
    case 'CheckBox': return <CheckBox component={component} ctx={ctx} />
    case 'Switch': return <ToggleSwitch component={component} ctx={ctx} />
    case 'ChoicePicker': return <ChoicePicker component={component} ctx={ctx} />
    case 'DateTimeInput': return <DateTimeInput component={component} ctx={ctx} />
    default: return <UnknownComponent component={component} ctx={ctx} />
  }
}

/** Vertical flex stack. */
function Column({ component, ctx }: NodeProps) {
  const gap = propNumber(component, 'gap', ctx) ?? 8
  const align = propText(component, 'align', ctx)
  const alignItems = align === 'start' ? 'flex-start' : align === 'center' ? 'center' : align === 'end' ? 'flex-end' : 'stretch'
  return (
    <div className={css.column} style={{ gap: `${String(gap)}px`, alignItems }}>
      <Children component={component} ctx={ctx} />
    </div>
  )
}

/** Horizontal flex row. */
function Row({ component, ctx }: NodeProps) {
  const gap = propNumber(component, 'gap', ctx) ?? 8
  const align = propText(component, 'align', ctx)
  const justify = propText(component, 'justify', ctx)
  const alignItems = align === 'start' ? 'flex-start' : align === 'center' ? 'center' : align === 'end' ? 'flex-end' : 'center'
  const justifyContent = justify === 'center' ? 'center' : justify === 'end' ? 'flex-end'
    : justify === 'between' ? 'space-between' : 'flex-start'
  const wrap = propBoolean(component, 'wrap', ctx) === true
  return (
    <div
      className={css.row}
      style={{ gap: `${String(gap)}px`, alignItems, justifyContent, flexWrap: wrap ? 'wrap' : 'nowrap' }}
    >
      <Children component={component} ctx={ctx} />
    </div>
  )
}

/** Bounded CSS grid. */
function Grid({ component, ctx }: NodeProps) {
  const declared = propNumber(component, 'columns', ctx) ?? 2
  const columns = Math.min(6, Math.max(1, Math.trunc(declared)))
  const gap = propNumber(component, 'gap', ctx) ?? 8
  return (
    <div
      className={css.grid}
      style={{ gridTemplateColumns: `repeat(${String(columns)}, minmax(0, 1fr))`, gap: `${String(gap)}px` }}
    >
      <Children component={component} ctx={ctx} />
    </div>
  )
}

/** Bordered sub-card with an optional title and subtitle. */
function Card({ component, ctx }: NodeProps) {
  const title = propText(component, 'title', ctx)
  const subtitle = propText(component, 'subtitle', ctx)
  return (
    <section className={css.card}>
      {title !== undefined && <h4 className={css.cardTitle}>{title}</h4>}
      {subtitle !== undefined && <p className={css.cardSubtitle}>{subtitle}</p>}
      <Children component={component} ctx={ctx} />
    </section>
  )
}

/** Collapsible section drawn over the shared disclosure row. */
function Section({ component, ctx }: NodeProps) {
  const [open, setOpen] = useState(propBoolean(component, 'open', ctx) ?? true)
  const title = propText(component, 'title', ctx) ?? ctx.t('tab.title')
  return (
    <DisclosureRow
      className={css.section}
      icon={<IconChevronRightOutlineRegular />}
      title={title}
      open={open}
      expandable
      expandOnRowClick
      onToggle={() => { setOpen(value => !value) }}
    >
      <Children component={component} ctx={ctx} />
    </DisclosureRow>
  )
}

/** Hairline separator with an optional label. */
function Divider({ component, ctx }: NodeProps) {
  const label = propText(component, 'label', ctx)
  return (
    <div className={css.divider} role="separator">
      {label !== undefined && <span className={css.dividerLabel}>{label}</span>}
    </div>
  )
}

/** Tab list with one child panel per declared tab. */
function Tabs({ component, ctx }: NodeProps) {
  const tabs = tabsOf(component, ctx)
  const children = component.children ?? []
  const base = `a2ui-${String(ctx.surfaceId)}-${String(component.id)}`
  const selected = ctx.activeTabs[component.id] ?? tabs[0]?.value ?? ''
  const index = Math.max(0, tabs.findIndex(tab => tab.value === selected))
  const panel = children[index]
  const title = propText(component, 'title', ctx) ?? ctx.t('tab.title')
  return (
    <div className={css.tabs}>
      {tabs.length > 0 && (
        <SegmentedControl
          id={base}
          value={selected}
          options={tabs.map(tab => ({ value: tab.value, label: tab.label }))}
          label={title}
          disabled={ctx.disabled}
          onChange={(next) => { ctx.onActiveTab(component.id, next) }}
        />
      )}
      <div className={css.tabPanel} id={`${base}-${selected}-panel`} aria-labelledby={`${base}-${selected}`}>
        {panel !== undefined && <A2UIComponentNode id={panel} ctx={ctx} />}
      </div>
    </div>
  )
}

/** Dialog whose visibility follows an `open` prop or a boolean binding. */
function SurfaceModal({ component, ctx }: NodeProps) {
  const [dismissed, setDismissed] = useState(false)
  const declared = propBoolean(component, 'open', ctx)
  const bind = propText(component, 'bind', ctx)
  const pointer = bindPointer(bind, ctx)
  const open = (declared ?? (pointer === null ? false : readBound(ctx, pointer) === true)) && !dismissed
  const title = propText(component, 'title', ctx) ?? ctx.t('tab.title')
  return (
    <Modal
      open={open}
      title={title}
      closeLabel={ctx.t('action.dismiss')}
      onClose={() => {
        if (pointer !== null) writeBound(ctx, pointer, false)
        else setDismissed(true)
      }}
    >
      <Children component={component} ctx={ctx} />
    </Modal>
  )
}

/** Template children repeated once per item of a data-model array. */
function List({ component, ctx }: NodeProps) {
  const itemsPath = propText(component, 'itemsPath', ctx)
  const pointer = bindPointer(itemsPath, ctx)
  const declared = propNumber(component, 'maxItems', ctx) ?? 200
  const maxItems = Math.min(200, Math.max(1, Math.trunc(declared)))
  const items = pointer === null ? undefined : readBound(ctx, pointer)
  const list = Array.isArray(items) ? items.slice(0, maxItems) : []
  if (list.length === 0) return <p className={css.empty}>{ctx.t('list.empty')}</p>
  return (
    <div className={css.list}>
      {list.map((_item, index) => (
        <div key={String(index)} className={css.listItem}>
          {(component.children ?? []).map(childId => (
            <A2UIComponentNode
              key={childId}
              id={childId}
              ctx={{ ...ctx, scopePrefix: `${String(pointer)}/${String(index)}` }}
            />
          ))}
        </div>
      ))}
    </div>
  )
}

/** One text run with a size and tone. */
function Text({ component, ctx }: NodeProps) {
  const variant = propText(component, 'variant', ctx) ?? 'body'
  const content = propText(component, 'text', ctx) ?? ''
  const tone = toneOf(component, ctx)
  switch (variant) {
    case 'h1': return <h1 className={css.text} data-variant="h1" data-tone={tone}>{content}</h1>
    case 'h2': return <h2 className={css.text} data-variant="h2" data-tone={tone}>{content}</h2>
    case 'h3': return <h3 className={css.text} data-variant="h3" data-tone={tone}>{content}</h3>
    case 'h4': return <h4 className={css.text} data-variant="h4" data-tone={tone}>{content}</h4>
    case 'caption': return <span className={css.text} data-variant="caption" data-tone={tone}>{content}</span>
    case 'mono': return <code className={css.text} data-variant="mono" data-tone={tone}>{content}</code>
    default: return <p className={css.text} data-variant="body" data-tone={tone}>{content}</p>
  }
}

/** Untrusted GFM with TeX. */
function Markdown({ component, ctx }: NodeProps) {
  const labels = useMemo(() => markdownLabels(ctx.t), [ctx.t])
  return <MarkdownText text={propText(component, 'content', ctx) ?? ''} labels={labels} variant="compact" />
}

/** Read-only capsule badge. */
function Badge({ component, ctx }: NodeProps) {
  const label = propText(component, 'label', ctx) ?? ''
  return <Tag tone={badgeTone(toneOf(component, ctx))}>{label}</Tag>
}

/** KPI tile with an optional delta badge. */
function Metric({ component, ctx }: NodeProps) {
  const label = propText(component, 'label', ctx) ?? ''
  const value = textOf(prop(component, 'value', ctx))
  const delta = propText(component, 'delta', ctx)
  return (
    <div className={css.metric}>
      <span className={css.metricLabel}>{label}</span>
      <span className={css.metricValue}>{value}</span>
      {delta !== undefined && <Tag tone={badgeTone(toneOf(component, ctx))}>{delta}</Tag>}
    </div>
  )
}

/** Linear progress bar, deterministic or indeterminate. */
function Progress({ component, ctx }: NodeProps) {
  const value = propNumber(component, 'value', ctx)
  const max = propNumber(component, 'max', ctx) ?? 100
  const label = propText(component, 'label', ctx)
  const percent = value === undefined
    ? undefined
    : Math.min(100, Math.max(0, (value / (max === 0 ? 1 : max)) * 100))
  return (
    <div className={css.progress}>
      {label !== undefined && <span className={css.progressLabel}>{label}</span>}
      <div
        className={css.progressTrack}
        role="progressbar"
        aria-label={label ?? ctx.t('input.unnamed')}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
      >
        {percent === undefined
          ? <span className={css.progressIndeterminate} />
          : <span className={css.progressFill} style={{ width: `${String(percent)}%` }} />}
      </div>
      {percent !== undefined && (
        <span className={css.progressValue}>{`${String(Math.round(percent))}%`}</span>
      )}
    </div>
  )
}

/** Status dot with a label. */
function Status({ component, ctx }: NodeProps) {
  const declared = propText(component, 'state', ctx)
  const state: StateDotState = declared === 'done' || declared === 'warning' || declared === 'ongoing' || declared === 'error'
    ? declared
    : 'idle'
  return (
    <span className={css.status}>
      <StateDot state={state} />
      <span>{propText(component, 'label', ctx) ?? ''}</span>
    </span>
  )
}

/** Highlighted source code. */
function Code({ component, ctx }: NodeProps) {
  const toolbar = useMemo(() => codeToolbarLabels(ctx.t), [ctx.t])
  return (
    <CodeBlock
      code={propText(component, 'code', ctx) ?? ''}
      lang={propText(component, 'language', ctx)}
      copyLabel={ctx.t('markdown.copy')}
      copiedLabel={ctx.t('markdown.copied')}
      toolbarLabels={toolbar}
    />
  )
}

/** One file mutation rendered as an inline diff. */
function Diff({ component, ctx }: NodeProps) {
  const labels = useMemo(() => diffLabels(ctx.t), [ctx.t])
  const oldText = propText(component, 'oldText', ctx)
  return (
    <DiffBlock
      diffs={[{
        path: propText(component, 'path', ctx) ?? '',
        oldText: oldText ?? null,
        newText: propText(component, 'newText', ctx) ?? '',
      }]}
      labels={labels}
    />
  )
}

/**
 * Narrow one resolved JSON value to what the inspector tree renders.
 * @param raw - resolved value, possibly absent or a scalar.
 * @returns the value itself when it is an object or array, otherwise a
 *   single-member record that keeps the scalar visible.
 */
function jsonDataOf(raw: JsonValue | undefined): object | unknown[] {
  if (raw === undefined) return {}
  if (typeof raw === 'object' && raw !== null) return raw
  return { value: raw }
}

/** Read-only JSON inspector. */
function Json({ component, ctx }: NodeProps) {
  const labels = useMemo(() => jsonLabels(ctx.t), [ctx.t])
  const path = propText(component, 'dataPath', ctx)
  const data = prop(component, 'value', ctx) ?? (path === undefined ? undefined : readPointer(path, ctx))
  return <JsonTree data={jsonDataOf(data)} label={ctx.t('json.label')} labels={labels} />
}

/** Bordered status callout. */
function Callout({ component, ctx }: NodeProps) {
  const title = propText(component, 'title', ctx)
  return (
    <div className={css.callout} data-tone={toneOf(component, ctx)}>
      {title !== undefined && <p className={css.calloutTitle}>{title}</p>}
      <p className={css.calloutMessage}>{propText(component, 'message', ctx) ?? ''}</p>
    </div>
  )
}

/** Action button: local data writes, or a named event with optional confirmation. */
function ActionButton({ component, ctx }: NodeProps) {
  const [confirming, setConfirming] = useState(false)
  const action = component.action
  const declaredVariant = propText(component, 'variant', ctx)
  const variant: ButtonVariant = declaredVariant === 'primary' || declaredVariant === 'outline' ? declaredVariant : 'ghost'
  const blocksAction = action?.kind !== 'setData' && (ctx.blocked || ctx.surfaceBlocked)
  const inFlight = action?.kind === 'event' && ctx.dispatching === true
  const disabled = ctx.disabled || blocksAction || inFlight
    || propBoolean(component, 'disabled', ctx) === true
  const label = propText(component, 'label', ctx) ?? ''
  const commit = (): void => {
    if (action === undefined || (action.kind === 'event' && ctx.dispatching === true)) return
    if (action.kind === 'setData') {
      const patches: A2UIDataPatch[] = []
      for (const patch of action.patches) {
        const pointer = bindPointer(patch.path, ctx)
        if (pointer === null) continue
        const value = evaluateDynamicValue(patch.value, ctx.dataModel, scopeOptions(ctx))
        if (value === undefined) continue
        patches.push({ path: pointer, value })
      }
      ctx.onPatches(mergePatches(ctx.patches, patches))
      return
    }
    ctx.onDispatch({
      surfaceId: ctx.surfaceId,
      actionName: action.name,
      sourceComponentId: String(component.id),
      context: resolveActionContext(action, ctx.dataModel, scopeOptions(ctx)),
    })
  }
  const confirm = action?.kind === 'event' ? action.confirm : undefined
  return (
    <>
      <Button
        variant={variant}
        disabled={disabled}
        onClick={() => { if (confirm === undefined) commit(); else setConfirming(true) }}
      >
        {label}
      </Button>
      {confirm !== undefined && (
        <Modal
          open={confirming}
          title={confirm.title}
          tone="warning"
          closeLabel={ctx.t('action.dismiss')}
          onClose={() => { setConfirming(false) }}
          footer={(
            <>
              <Button variant="ghost" onClick={() => { setConfirming(false) }}>{ctx.t('confirm.cancel')}</Button>
              <Button
                variant="primary"
                data-modal-autofocus
                onClick={() => { setConfirming(false); commit() }}
              >
                {ctx.t('confirm.confirm')}
              </Button>
            </>
          )}
        >
          {confirm.message}
        </Modal>
      )}
    </>
  )
}

/** Single- or multi-line text field bound to one JSON Pointer. */
function TextField({ component, ctx }: NodeProps) {
  const pointer = bindPointer(propText(component, 'bind', ctx), ctx)
  const value = pointer === null ? undefined : readBound(ctx, pointer)
  const label = propText(component, 'label', ctx) ?? ctx.t('input.unnamed')
  const placeholder = propText(component, 'placeholder', ctx) ?? ctx.t('input.placeholder')
  const disabled = ctx.disabled || propBoolean(component, 'disabled', ctx) === true
  const onChange = (next: string): void => {
    if (pointer !== null) writeBound(ctx, pointer, next)
  }
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      {propBoolean(component, 'multiline', ctx) === true
        ? (
          <textarea
            className={css.textarea}
            value={textOf(value)}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(event) => { onChange(event.currentTarget.value) }}
          />
        )
        : (
          <Input
            value={textOf(value)}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(event) => { onChange(event.currentTarget.value) }}
          />
        )}
    </label>
  )
}

/** Numeric field bound to one JSON Pointer, clamped to its declared range. */
function NumberField({ component, ctx }: NodeProps) {
  const pointer = bindPointer(propText(component, 'bind', ctx), ctx)
  const value = pointer === null ? undefined : readBound(ctx, pointer)
  const label = propText(component, 'label', ctx) ?? ctx.t('input.unnamed')
  const min = propNumber(component, 'min', ctx)
  const max = propNumber(component, 'max', ctx)
  const step = propNumber(component, 'step', ctx)
  const disabled = ctx.disabled || propBoolean(component, 'disabled', ctx) === true
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <Input
        type="number"
        value={textOf(value)}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(event) => {
          if (pointer === null) return
          const raw = event.currentTarget.value
          if (raw === '') { writeBound(ctx, pointer, null); return }
          const parsed = Number(raw)
          /* v8 ignore next -- a number input sanitizes away every value that does not parse to a finite number. */
          if (!Number.isFinite(parsed)) return
          const clamped = Math.min(max ?? parsed, Math.max(min ?? parsed, parsed))
          writeBound(ctx, pointer, clamped)
        }}
      />
    </label>
  )
}

/** Native range slider with a live readout. */
function Slider({ component, ctx }: NodeProps) {
  const pointer = bindPointer(propText(component, 'bind', ctx), ctx)
  const value = pointer === null ? undefined : readBound(ctx, pointer)
  const label = propText(component, 'label', ctx) ?? ctx.t('input.slider')
  const min = propNumber(component, 'min', ctx) ?? 0
  const max = propNumber(component, 'max', ctx) ?? 100
  const step = propNumber(component, 'step', ctx) ?? 1
  const unit = propText(component, 'unit', ctx) ?? ''
  const numeric = typeof value === 'number' && Number.isFinite(value) ? value : min
  const disabled = ctx.disabled || propBoolean(component, 'disabled', ctx) === true
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <span className={css.sliderRow}>
        <input
          className={css.slider}
          type="range"
          min={min}
          max={max}
          step={step}
          value={numeric}
          disabled={disabled}
          onChange={(event) => {
            if (pointer !== null) writeBound(ctx, pointer, Number(event.currentTarget.value))
          }}
        />
        <span className={css.sliderValue}>{`${textOf(value)}${unit}`}</span>
      </span>
    </label>
  )
}

/** Boolean checkbox bound to one JSON Pointer. */
function CheckBox({ component, ctx }: NodeProps) {
  const pointer = bindPointer(propText(component, 'bind', ctx), ctx)
  const value = pointer === null ? undefined : readBound(ctx, pointer)
  const disabled = ctx.disabled || propBoolean(component, 'disabled', ctx) === true
  return (
    <Checkbox
      checked={value === true}
      label={propText(component, 'label', ctx) ?? ctx.t('input.unnamed')}
      disabled={disabled}
      onChange={(next) => { if (pointer !== null) writeBound(ctx, pointer, next) }}
    />
  )
}

/** Two-state switch bound to one JSON Pointer. */
function ToggleSwitch({ component, ctx }: NodeProps) {
  const pointer = bindPointer(propText(component, 'bind', ctx), ctx)
  const value = pointer === null ? undefined : readBound(ctx, pointer)
  const label = propText(component, 'label', ctx) ?? ctx.t('input.unnamed')
  const disabled = ctx.disabled || propBoolean(component, 'disabled', ctx) === true
  return (
    <div className={css.switchField}>
      <Switch
        checked={value === true}
        label={label}
        disabled={disabled}
        onChange={(next) => { if (pointer !== null) writeBound(ctx, pointer, next) }}
      />
      <span className={css.switchLabel}>{label}</span>
    </div>
  )
}

/** One or many choices bound to one JSON Pointer. */
function ChoicePicker({ component, ctx }: NodeProps) {
  const pointer = bindPointer(propText(component, 'bind', ctx), ctx)
  const value = pointer === null ? undefined : readBound(ctx, pointer)
  const options = optionsOf(component, 'options', ctx)
  const label = propText(component, 'label', ctx) ?? ctx.t('input.select')
  const multiple = propBoolean(component, 'multiple', ctx) === true
  const disabled = ctx.disabled || propBoolean(component, 'disabled', ctx) === true
  if (options.length === 0) return <p className={css.empty}>{ctx.t('input.noOptions')}</p>

  if (multiple) {
    const selected = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
    return (
      <div className={css.picker}>
        <span className={css.fieldLabel}>{label}</span>
        <span className={css.chips}>
          {options.map(option => (
            <Pill
              key={option.value}
              active={selected.includes(option.value)}
              disabled={disabled}
              onClick={() => {
                if (pointer === null) return
                const next = selected.includes(option.value)
                  ? selected.filter(entry => entry !== option.value)
                  : [...selected, option.value]
                writeBound(ctx, pointer, next)
              }}
            >
              {option.label}
            </Pill>
          ))}
        </span>
      </div>
    )
  }

  const current = typeof value === 'string' ? value : ''
  if (options.length <= 4) {
    const base = `a2ui-${String(ctx.surfaceId)}-${String(component.id)}`
    return (
      <div className={css.picker}>
        <span className={css.fieldLabel}>{label}</span>
        <SegmentedControl
          id={base}
          value={current}
          options={options.map(option => ({ value: option.value, label: option.label }))}
          label={label}
          disabled={disabled}
          onChange={(next) => { if (pointer !== null) writeBound(ctx, pointer, next) }}
        />
      </div>
    )
  }

  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{label}</span>
      <select
        className={css.select}
        value={current}
        disabled={disabled}
        onChange={(event) => {
          if (pointer !== null) writeBound(ctx, pointer, event.currentTarget.value)
        }}
      >
        {options.map(option => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </label>
  )
}

/** Native date, time, or datetime field bound to one JSON Pointer. */
function DateTimeInput({ component, ctx }: NodeProps) {
  const pointer = bindPointer(propText(component, 'bind', ctx), ctx)
  const value = pointer === null ? undefined : readBound(ctx, pointer)
  const mode = propText(component, 'mode', ctx)
  const type = mode === 'time' || mode === 'datetime-local' ? mode : 'date'
  const disabled = ctx.disabled || propBoolean(component, 'disabled', ctx) === true
  return (
    <label className={css.field}>
      <span className={css.fieldLabel}>{propText(component, 'label', ctx) ?? ctx.t('input.unnamed')}</span>
      <input
        className={css.dateTime}
        type={type}
        value={textOf(value)}
        disabled={disabled}
        onChange={(event) => {
          if (pointer !== null) writeBound(ctx, pointer, event.currentTarget.value)
        }}
      />
    </label>
  )
}

/** Graceful fallback for a component type this client does not render. */
function UnknownComponent({ component, ctx }: NodeProps): ReactNode {
  if ((component.children ?? []).length > 0) return <Children component={component} ctx={ctx} />
  return <p className={css.unknown}>{ctx.t('component.unknown', { type: component.type })}</p>
}
