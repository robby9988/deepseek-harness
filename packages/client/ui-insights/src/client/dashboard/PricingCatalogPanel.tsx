/** Editable three-tier reference pricing catalog with first-party source metadata and timeliness notices. */

import { useCallback, useEffect, useId, useMemo, useState, type ReactElement } from 'react'
import type {
  ModelPricingEntry, PricingCatalogListingOptions, TokenRates, UserPricingOverride,
} from '@deepseek-ai/dsh-session-insights/client'
import { Checkbox, Input, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { StatsTranslate } from '../locales.ts'
import { entryToOverride, formatRate, parseRateInput } from './chart-math.ts'
import css from './UsageDashboardPage.module.css'

/** Inputs for the editable Pricing Catalog sub-panel. */
export interface PricingCatalogPanelProps {
  readonly loadPricingCatalog: (options?: PricingCatalogListingOptions) => Promise<readonly ModelPricingEntry[]>
  readonly savePricingOverrides: ((overrides: readonly UserPricingOverride[]) => Promise<void>) | undefined
  readonly canEdit: boolean
  readonly unpricedModels: readonly string[]
  readonly onPricingChanged: () => void
  readonly t: StatsTranslate
}

interface EditorDraft {
  readonly isNew: boolean
  readonly key: string
  readonly input: string
  readonly output: string
  readonly cacheRead: string
  readonly cacheWrite: string
  readonly cacheWriteLong: string
  readonly enableOffPeak: boolean
  readonly offPeakInput: string
  readonly offPeakOutput: string
  readonly offPeakCacheRead: string
  readonly offPeakCacheWrite: string
  readonly offPeakCacheWriteLong: string
  readonly knownFree: boolean
  readonly note: string
}

function emptyDraft(key = ''): EditorDraft {
  return {
    isNew: true,
    key,
    input: '0',
    output: '0',
    cacheRead: '0',
    cacheWrite: '0',
    cacheWriteLong: '',
    enableOffPeak: false,
    offPeakInput: '0',
    offPeakOutput: '0',
    offPeakCacheRead: '0',
    offPeakCacheWrite: '0',
    offPeakCacheWriteLong: '',
    knownFree: false,
    note: '',
  }
}

function draftFromEntry(entry: ModelPricingEntry): EditorDraft {
  const off = entry.offPeakRates
  return {
    isNew: false,
    key: entry.key,
    input: String(entry.rates.input),
    output: String(entry.rates.output),
    cacheRead: String(entry.rates.cacheRead),
    cacheWrite: String(entry.rates.cacheWrite),
    cacheWriteLong: entry.rates.cacheWriteLong === undefined ? '' : String(entry.rates.cacheWriteLong),
    enableOffPeak: off !== undefined,
    offPeakInput: String(off?.input ?? entry.rates.input),
    offPeakOutput: String(off?.output ?? entry.rates.output),
    offPeakCacheRead: String(off?.cacheRead ?? entry.rates.cacheRead),
    offPeakCacheWrite: String(off?.cacheWrite ?? entry.rates.cacheWrite),
    offPeakCacheWriteLong: off?.cacheWriteLong === undefined ? '' : String(off.cacheWriteLong),
    knownFree: entry.knownFree === true,
    note: entry.notes ?? '',
  }
}

function sourceBadgeClass(kind: ModelPricingEntry['sourceKind']): string | undefined {
  if (kind === 'user-override') return `${css.badge} ${css.badgeOverride}`
  if (kind === 'official-verified') return `${css.badge} ${css.badgeVerified}`
  return css.badge
}

function parseRateGroup(
  inputRaw: string,
  outputRaw: string,
  cacheReadRaw: string,
  cacheWriteRaw: string,
  cacheWriteLongRaw: string,
): TokenRates | null {
  const input = parseRateInput(inputRaw)
  const output = parseRateInput(outputRaw)
  const cacheRead = parseRateInput(cacheReadRaw)
  const cacheWrite = parseRateInput(cacheWriteRaw)
  if (input === null || output === null || cacheRead === null || cacheWrite === null) return null
  if (cacheWriteLongRaw.trim() === '') return { input, output, cacheRead, cacheWrite }
  const cacheWriteLong = parseRateInput(cacheWriteLongRaw)
  if (cacheWriteLong === null) return null
  return { input, output, cacheRead, cacheWrite, cacheWriteLong }
}

/**
 * Render the reference pricing table with source links, upcoming price-change notices, and live override editing.
 * @param props - catalog loader, Settings writer, write permission flag, unpriced route hints, refresh callback, and translator.
 * @returns pricing catalog card with inline editor.
 */
export function PricingCatalogPanel({
  loadPricingCatalog, savePricingOverrides, canEdit, unpricedModels, onPricingChanged, t,
}: PricingCatalogPanelProps): ReactElement {
  const [showFallback, setShowFallback] = useState(false)
  const [query, setQuery] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  const [entries, setEntries] = useState<readonly ModelPricingEntry[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [draft, setDraft] = useState<EditorDraft | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const baseId = useId()

  const writable = canEdit && savePricingOverrides !== undefined
  const catalogReady = entries !== null && !loadFailed

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadFailed(false)
    loadPricingCatalog({ includeCatalogFallback: showFallback }).then((rows) => {
      if (cancelled) return
      setEntries(rows)
      setLoading(false)
    }, () => {
      if (cancelled) return
      setLoadFailed(true)
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [loadPricingCatalog, reloadTick, showFallback])

  const filtered = useMemo(() => {
    if (entries === null) return []
    const needle = query.trim().toLowerCase()
    if (needle === '') return entries
    return entries.filter(row => (
      row.key.toLowerCase().includes(needle)
      || (row.displayName?.toLowerCase().includes(needle) === true)
      || (row.notes?.toLowerCase().includes(needle) === true)
    ))
  }, [entries, query])

  const currentOverrides = useCallback((loaded: readonly ModelPricingEntry[]): UserPricingOverride[] => (
    loaded.filter(row => row.sourceKind === 'user-override').map(entryToOverride)
  ), [])

  const commitOverrides = useCallback(async (
    writer: (overrides: readonly UserPricingOverride[]) => Promise<void>,
    next: readonly UserPricingOverride[],
  ) => {
    setSaving(true)
    setFormError(null)
    try {
      await writer(next)
      setDraft(null)
      setReloadTick(tick => tick + 1)
      onPricingChanged()
    } catch {
      setFormError(t('pricing.saveFailed'))
    } finally {
      setSaving(false)
    }
  }, [onPricingChanged, t])

  const handleSaveDraft = useCallback(async (
    activeDraft: EditorDraft,
    writer: (overrides: readonly UserPricingOverride[]) => Promise<void>,
  ) => {
    /* v8 ignore next -- defense-in-depth; editor Save button is disabled until catalogReady */
    if (entries === null || loadFailed) return
    const key = activeDraft.key.trim()
    if (key === '') {
      setFormError(t('pricing.invalidKey'))
      return
    }
    const rates = parseRateGroup(
      activeDraft.input, activeDraft.output, activeDraft.cacheRead, activeDraft.cacheWrite, activeDraft.cacheWriteLong,
    )
    if (rates === null) {
      setFormError(t('pricing.invalidRates'))
      return
    }
    let offPeakRates: TokenRates | undefined
    if (activeDraft.enableOffPeak) {
      const parsedOff = parseRateGroup(
        activeDraft.offPeakInput,
        activeDraft.offPeakOutput,
        activeDraft.offPeakCacheRead,
        activeDraft.offPeakCacheWrite,
        activeDraft.offPeakCacheWriteLong,
      )
      if (parsedOff === null) {
        setFormError(t('pricing.invalidRates'))
        return
      }
      offPeakRates = parsedOff
    }
    const note = activeDraft.note.trim()
    const today = new Date().toISOString().slice(0, 10)
    const nextOverride: UserPricingOverride = {
      key,
      rates,
      ...(offPeakRates === undefined ? {} : { offPeakRates }),
      ...(activeDraft.knownFree ? { knownFree: true } : {}),
      ...(note === '' ? {} : { note }),
      updatedAt: today,
    }
    const remaining = currentOverrides(entries).filter(item => item.key !== key)
    await commitOverrides(writer, [nextOverride, ...remaining])
  }, [commitOverrides, currentOverrides, entries, loadFailed, t])

  const handleReset = useCallback(async (
    key: string,
    writer: (overrides: readonly UserPricingOverride[]) => Promise<void>,
  ) => {
    /* v8 ignore next -- defense-in-depth; Reset button only renders once entries are loaded */
    if (entries === null || loadFailed) return
    const remaining = currentOverrides(entries).filter(item => item.key !== key)
    await commitOverrides(writer, remaining)
  }, [commitOverrides, currentOverrides, entries, loadFailed])

  return (
    <section className={css.card}>
      <div className={css.cardHeader}>
        <div>
          <h3>{t('pricing.title')}</h3>
          <div className={css.kpiMeta}>{t('pricing.subtitle')}</div>
        </div>
        {writable && (
          <button
            type="button"
            className={css.primaryButton}
            disabled={!catalogReady || saving}
            onClick={() => {
              setFormError(null)
              setDraft(emptyDraft())
            }}
          >
            {t('pricing.addOverride')}
          </button>
        )}
      </div>

      {!writable && (
        <div className={css.inlineNotice} role="status">{t('pricing.readOnly')}</div>
      )}

      {unpricedModels.length > 0 && writable && (
        <div className={css.unpricedBanner}>
          <span>{t('pricing.unpricedBanner')}</span>
          {unpricedModels.map(key => (
            <button
              key={key}
              type="button"
              className={css.secondaryButton}
              disabled={!catalogReady || saving}
              onClick={() => {
                setFormError(null)
                setDraft(emptyDraft(key))
              }}
            >
              {key}
            </button>
          ))}
        </div>
      )}

      {draft !== null && savePricingOverrides !== undefined && (
        <div className={css.editorCard}>
          <h4>{draft.isNew ? t('pricing.editor.titleNew') : t('pricing.editor.titleEdit', { key: draft.key })}</h4>
          <div className={css.formGrid}>
            <div className={`${css.formField} ${css.formFieldWide}`}>
              <label htmlFor={`${baseId}-key`}>{t('pricing.field.key')}</label>
              <input
                id={`${baseId}-key`}
                className={css.textInput}
                type="text"
                value={draft.key}
                disabled={!draft.isNew || saving}
                onChange={(event) => { setDraft({ ...draft, key: event.target.value }) }}
              />
            </div>
            <div className={`${css.formField} ${css.formFieldWide}`}>
              <label htmlFor={`${baseId}-note`}>{t('pricing.field.note')}</label>
              <input
                id={`${baseId}-note`}
                className={css.textInput}
                type="text"
                value={draft.note}
                disabled={saving}
                onChange={(event) => { setDraft({ ...draft, note: event.target.value }) }}
              />
            </div>
            <div className={css.formField}>
              <label htmlFor={`${baseId}-input`}>{t('pricing.field.input')}</label>
              <input
                id={`${baseId}-input`}
                className={css.textInput}
                type="text"
                inputMode="decimal"
                value={draft.input}
                disabled={saving}
                onChange={(event) => { setDraft({ ...draft, input: event.target.value }) }}
              />
            </div>
            <div className={css.formField}>
              <label htmlFor={`${baseId}-output`}>{t('pricing.field.output')}</label>
              <input
                id={`${baseId}-output`}
                className={css.textInput}
                type="text"
                inputMode="decimal"
                value={draft.output}
                disabled={saving}
                onChange={(event) => { setDraft({ ...draft, output: event.target.value }) }}
              />
            </div>
            <div className={css.formField}>
              <label htmlFor={`${baseId}-cacheRead`}>{t('pricing.field.cacheRead')}</label>
              <input
                id={`${baseId}-cacheRead`}
                className={css.textInput}
                type="text"
                inputMode="decimal"
                value={draft.cacheRead}
                disabled={saving}
                onChange={(event) => { setDraft({ ...draft, cacheRead: event.target.value }) }}
              />
            </div>
            <div className={css.formField}>
              <label htmlFor={`${baseId}-cacheWrite`}>{t('pricing.field.cacheWrite')}</label>
              <input
                id={`${baseId}-cacheWrite`}
                className={css.textInput}
                type="text"
                inputMode="decimal"
                value={draft.cacheWrite}
                disabled={saving}
                onChange={(event) => { setDraft({ ...draft, cacheWrite: event.target.value }) }}
              />
            </div>
            <div className={css.formField}>
              <label htmlFor={`${baseId}-cacheWriteLong`}>{t('pricing.field.cacheWriteLong')}</label>
              <input
                id={`${baseId}-cacheWriteLong`}
                className={css.textInput}
                type="text"
                inputMode="decimal"
                value={draft.cacheWriteLong}
                disabled={saving}
                onChange={(event) => { setDraft({ ...draft, cacheWriteLong: event.target.value }) }}
              />
            </div>
          </div>

          <div className={css.editorChecks}>
            <Checkbox
              className={css.checkLabel}
              checked={draft.enableOffPeak}
              disabled={saving}
              label={t('pricing.field.enableOffPeak')}
              onChange={(checked) => { setDraft({ ...draft, enableOffPeak: checked }) }}
            />
            <Checkbox
              className={css.checkLabel}
              checked={draft.knownFree}
              disabled={saving}
              label={t('pricing.field.knownFree')}
              onChange={(checked) => { setDraft({ ...draft, knownFree: checked }) }}
            />
          </div>

          {draft.enableOffPeak && (
            <div className={css.formGrid} style={{ marginTop: 10 }}>
              <div className={css.formField}>
                <label htmlFor={`${baseId}-offInput`}>{t('pricing.field.offPeakInput')}</label>
                <input
                  id={`${baseId}-offInput`}
                  className={css.textInput}
                  type="text"
                  inputMode="decimal"
                  value={draft.offPeakInput}
                  disabled={saving}
                  onChange={(event) => { setDraft({ ...draft, offPeakInput: event.target.value }) }}
                />
              </div>
              <div className={css.formField}>
                <label htmlFor={`${baseId}-offOutput`}>{t('pricing.field.offPeakOutput')}</label>
                <input
                  id={`${baseId}-offOutput`}
                  className={css.textInput}
                  type="text"
                  inputMode="decimal"
                  value={draft.offPeakOutput}
                  disabled={saving}
                  onChange={(event) => { setDraft({ ...draft, offPeakOutput: event.target.value }) }}
                />
              </div>
              <div className={css.formField}>
                <label htmlFor={`${baseId}-offRead`}>{t('pricing.field.offPeakCacheRead')}</label>
                <input
                  id={`${baseId}-offRead`}
                  className={css.textInput}
                  type="text"
                  inputMode="decimal"
                  value={draft.offPeakCacheRead}
                  disabled={saving}
                  onChange={(event) => { setDraft({ ...draft, offPeakCacheRead: event.target.value }) }}
                />
              </div>
              <div className={css.formField}>
                <label htmlFor={`${baseId}-offWrite`}>{t('pricing.field.offPeakCacheWrite')}</label>
                <input
                  id={`${baseId}-offWrite`}
                  className={css.textInput}
                  type="text"
                  inputMode="decimal"
                  value={draft.offPeakCacheWrite}
                  disabled={saving}
                  onChange={(event) => { setDraft({ ...draft, offPeakCacheWrite: event.target.value }) }}
                />
              </div>
              <div className={css.formField}>
                <label htmlFor={`${baseId}-offWriteLong`}>{t('pricing.field.offPeakCacheWriteLong')}</label>
                <input
                  id={`${baseId}-offWriteLong`}
                  className={css.textInput}
                  type="text"
                  inputMode="decimal"
                  value={draft.offPeakCacheWriteLong}
                  disabled={saving}
                  onChange={(event) => { setDraft({ ...draft, offPeakCacheWriteLong: event.target.value }) }}
                />
              </div>
            </div>
          )}

          {formError !== null && (
            <div className={css.inlineNotice} role="alert">{formError}</div>
          )}

          <div className={css.editorActions}>
            <button
              type="button"
              className={css.secondaryButton}
              disabled={saving}
              onClick={() => {
                setFormError(null)
                setDraft(null)
              }}
            >
              {t('pricing.cancel')}
            </button>
            <button
              type="button"
              className={css.primaryButton}
              disabled={!catalogReady || saving}
              onClick={() => { void handleSaveDraft(draft, savePricingOverrides) }}
            >
              {saving ? t('pricing.saving') : t('pricing.save')}
            </button>
          </div>
        </div>
      )}

      <div className={css.catalogControls}>
        <div className={css.searchWrap}>
          <Input
            value={query}
            placeholder={t('pricing.searchPlaceholder')}
            aria-label={t('pricing.searchPlaceholder')}
            onChange={(event) => { setQuery(event.target.value) }}
          />
        </div>
        <Checkbox
          className={css.checkLabel}
          checked={showFallback}
          label={t('pricing.showFallback')}
          onChange={setShowFallback}
        />
      </div>

      {loading && entries === null && (
        <div className={css.inlineStatus} role="status">
          <StateDot state="ongoing" />
          <span>{t('insights.loading')}</span>
        </div>
      )}

      {loadFailed && (
        <div className={css.inlineNotice} role="alert">
          <span>{t('pricing.loadFailed')}</span>
          <button
            type="button"
            className={css.secondaryButton}
            onClick={() => { setReloadTick(tick => tick + 1) }}
          >
            {t('insights.retry')}
          </button>
        </div>
      )}

      {!loadFailed && entries !== null && (
        filtered.length === 0 ? (
          <p className={css.empty}>{t('pricing.emptySearch')}</p>
        ) : (
          <div className={css.tableWrap}>
            <table className={css.table}>
              <thead>
                <tr>
                  <th>{t('pricing.col.route')}</th>
                  <th className={css.num}>{t('pricing.col.input')}</th>
                  <th className={css.num}>{t('pricing.col.output')}</th>
                  <th className={css.num}>{t('pricing.col.cacheRead')}</th>
                  <th className={css.num}>{t('pricing.col.cacheWrite')}</th>
                  {writable && <th>{t('pricing.col.actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {filtered.map(row => (
                  <tr key={row.key}>
                    <td>
                      <div>{row.displayName ?? row.key}</div>
                      {row.displayName !== undefined && <div className={css.kpiMeta}>{row.key}</div>}
                      <div className={css.sourceMeta}>
                        <span className={sourceBadgeClass(row.sourceKind)}>
                          {t(`pricing.source.${row.sourceKind}`)}
                        </span>
                        {row.verifiedAt !== undefined && (
                          <span className={css.badge}>{t('pricing.verifiedAt', { date: row.verifiedAt })}</span>
                        )}
                        {row.updatedAt !== undefined && (
                          <span className={css.badge}>{t('pricing.updatedAt', { date: row.updatedAt })}</span>
                        )}
                        {row.offPeakRates !== undefined && (
                          <span className={css.badge}>{t('pricing.offPeakBadge')}</span>
                        )}
                        {row.knownFree === true && (
                          <span className={css.badge}>{t('pricing.freeBadge')}</span>
                        )}
                        {row.sourceUrl !== undefined && (
                          <a
                            className={css.sourceLink}
                            href={row.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t('pricing.sourceLink')}
                          </a>
                        )}
                      </div>
                      {row.scheduledChanges?.map(change => (
                        <div key={change.effectiveFrom} className={css.alertNote}>
                          {t('pricing.upcomingChange', { date: change.effectiveFrom, note: change.note })}
                        </div>
                      ))}
                      {row.notes !== undefined && row.notes !== '' && (
                        <div className={css.kpiMeta}>{row.notes}</div>
                      )}
                    </td>
                    <td className={css.num}>{formatRate(row.rates.input)}</td>
                    <td className={css.num}>{formatRate(row.rates.output)}</td>
                    <td className={css.num}>{formatRate(row.rates.cacheRead)}</td>
                    <td className={css.num}>{formatRate(row.rates.cacheWrite)}</td>
                    {writable && (
                      <td>
                        <div className={css.rowActions}>
                          <button
                            type="button"
                            className={css.secondaryButton}
                            disabled={saving}
                            onClick={() => {
                              setFormError(null)
                              setDraft(draftFromEntry(row))
                            }}
                          >
                            {t('pricing.edit')}
                          </button>
                          {row.sourceKind === 'user-override' && (
                            <button
                              type="button"
                              className={css.dangerButton}
                              disabled={saving}
                              onClick={() => { void handleReset(row.key, savePricingOverrides) }}
                            >
                              {t('pricing.reset')}
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}
    </section>
  )
}
