// @vitest-environment jsdom
/**
 * Tests for PricingCatalogPanel: read-only mode, fallback toggle, search,
 * unpriced quick-add banner, validation errors, off-peak rates, create/edit/reset,
 * save failure, retry, and unmount cancellation.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ModelPricingEntry, PricingCatalogListingOptions } from '@deepseek-ai/dsh-session-insights/client'
import { PricingCatalogPanel } from '../src/client/dashboard/PricingCatalogPanel.tsx'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh)

const CATALOG_ROWS: ModelPricingEntry[] = [
  {
    key: 'deepseek/deepseek-v4',
    provider: 'deepseek',
    model: 'deepseek-v4',
    displayName: 'DeepSeek V4',
    sourceKind: 'official-verified',
    rates: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
    offPeakRates: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
    verifiedAt: '2026-12-01',
    sourceUrl: 'https://example.com/pricing',
    scheduledChanges: [{ effectiveFrom: '2027-01-01', note: 'Peak rate update' }],
    notes: 'Official docs',
  },
  {
    key: 'custom/local-model',
    provider: 'custom',
    model: 'local-model',
    sourceKind: 'user-override',
    rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    knownFree: true,
    updatedAt: '2026-12-10',
    notes: 'Self-hosted',
  },
  {
    key: 'vendor/fallback-model',
    provider: 'vendor',
    model: 'fallback-model',
    sourceKind: 'pi-ai-catalog',
    rates: { input: 3, output: 9, cacheRead: 0.3, cacheWrite: 0.3 },
  },
]

afterEach(() => {
  cleanup()
})

describe('PricingCatalogPanel', () => {
  it('supports read-only rendering, fallback toggle, search filtering, load error retry', async () => {
    let call = 0
    const loadPricingCatalog = vi.fn((options?: PricingCatalogListingOptions) => {
      call += 1
      if (call === 1) return Promise.reject(new Error('network'))
      if (options?.includeCatalogFallback === true) return Promise.resolve(CATALOG_ROWS)
      return Promise.resolve(CATALOG_ROWS.slice(0, 2))
    })

    render(
      <PricingCatalogPanel
        loadPricingCatalog={loadPricingCatalog}
        savePricingOverrides={undefined}
        canEdit={false}
        unpricedModels={['custom/unpriced']}
        onPricingChanged={vi.fn()}
        t={t}
      />,
    )

    expect(screen.getByText('当前连接无写入权限，定价目录仅可读')).toBeTruthy()
    expect(await screen.findByText('定价目录加载失败')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('DeepSeek V4')).toBeTruthy()
    expect(screen.getByText('计划调价（2027-01-01）：Peak rate update')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '新增覆盖价格' })).toBeNull()
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull()

    // Search filters by displayName, note, key, and handles empty results.
    const search = screen.getByPlaceholderText('搜索模型路由或备注…')
    fireEvent.change(search, { target: { value: 'DeepSeek' } })
    expect(screen.getByText('DeepSeek V4')).toBeTruthy()
    expect(screen.queryByText('custom/local-model')).toBeNull()

    fireEvent.change(search, { target: { value: 'self-hosted' } })
    expect(screen.getByText('custom/local-model')).toBeTruthy()

    fireEvent.change(search, { target: { value: 'custom/local' } })
    expect(screen.getByText('custom/local-model')).toBeTruthy()

    fireEvent.change(search, { target: { value: 'no-such-model' } })
    expect(screen.getByText('没有匹配的定价条目')).toBeTruthy()

    fireEvent.change(search, { target: { value: '' } })
    fireEvent.click(screen.getByLabelText('显示目录回退项'))
    expect(await screen.findByText('vendor/fallback-model')).toBeTruthy()
  })

  it('validates drafts, saves new and edited overrides with off-peak rates, resets overrides, and reports failures', async () => {
    const loadPricingCatalog = vi.fn(async () => CATALOG_ROWS.slice(0, 2))
    let failSave = true
    const savePricingOverrides = vi.fn(async () => {
      if (failSave) throw new Error('write error')
    })
    const onPricingChanged = vi.fn()

    render(
      <PricingCatalogPanel
        loadPricingCatalog={loadPricingCatalog}
        savePricingOverrides={savePricingOverrides}
        canEdit
        unpricedModels={['acme/unpriced-1']}
        onPricingChanged={onPricingChanged}
        t={t}
      />,
    )

    expect(await screen.findByText('DeepSeek V4')).toBeTruthy()

    // 1. Open new override editor and verify key / rate / off-peak validation + cancel.
    fireEvent.click(screen.getByRole('button', { name: '新增覆盖价格' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByText('路由键不能为空')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('路由键（provider/model 或 model）'), { target: { value: 'acme/new' } })
    fireEvent.change(screen.getByLabelText('输入 ($/1M)'), { target: { value: '-5' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByText('单价必须为非负数字')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('输入 ($/1M)'), { target: { value: '1.5' } })
    fireEvent.change(screen.getByLabelText('输出 ($/1M)'), { target: { value: '3' } })
    fireEvent.change(screen.getByLabelText('缓存读 ($/1M)'), { target: { value: '0.2' } })
    fireEvent.change(screen.getByLabelText('缓存写 ($/1M)'), { target: { value: '0.4' } })
    fireEvent.change(screen.getByLabelText('备注'), { target: { value: 'team override' } })
    fireEvent.click(screen.getByLabelText('启用错峰价格'))
    fireEvent.change(screen.getByLabelText('错峰输入 ($/1M)'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByText('单价必须为非负数字')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('错峰输入 ($/1M)'), { target: { value: '0.8' } })
    fireEvent.change(screen.getByLabelText('错峰输出 ($/1M)'), { target: { value: '1.5' } })
    fireEvent.change(screen.getByLabelText('错峰缓存读 ($/1M)'), { target: { value: '0.1' } })
    fireEvent.change(screen.getByLabelText('错峰缓存写 ($/1M)'), { target: { value: '0.2' } })
    fireEvent.click(screen.getByLabelText('标记为免费'))

    // Save failure shows alert; switching failSave=false succeeds.
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText('定价保存失败，请重试')).toBeTruthy()

    failSave = false
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => { expect(onPricingChanged).toHaveBeenCalledTimes(1) })
    expect(savePricingOverrides).toHaveBeenLastCalledWith(expect.arrayContaining([
      expect.objectContaining({
        key: 'acme/new',
        note: 'team override',
        knownFree: true,
        rates: { input: 1.5, output: 3, cacheRead: 0.2, cacheWrite: 0.4 },
        offPeakRates: { input: 0.8, output: 1.5, cacheRead: 0.1, cacheWrite: 0.2 },
      }),
      expect.objectContaining({ key: 'custom/local-model' }),
    ]))

    // 2. Unpriced quick-add banner pre-fills key, then cancel closes editor.
    fireEvent.click(screen.getByRole('button', { name: 'acme/unpriced-1' }))
    expect(screen.getByLabelText<HTMLInputElement>('路由键（provider/model 或 model）').value).toBe('acme/unpriced-1')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()

    // 3. Edit official entry (with offPeakRates), fallback entry (no notes), and user-override entry (clear free + note).
    fireEvent.click(screen.getByLabelText('显示目录回退项'))
    await waitFor(() => { expect(loadPricingCatalog).toHaveBeenCalledWith({ includeCatalogFallback: true }) })
    loadPricingCatalog.mockResolvedValue(CATALOG_ROWS)
    fireEvent.click(screen.getByLabelText('显示目录回退项'))
    fireEvent.click(screen.getByLabelText('显示目录回退项'))
    expect(await screen.findByText('vendor/fallback-model')).toBeTruthy()

    const editButtons = screen.getAllByRole('button', { name: '编辑' })
    fireEvent.click(editButtons[0]!)
    expect(screen.getByText('编辑 deepseek/deepseek-v4 的价格')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    fireEvent.click(editButtons[2]!)
    expect(screen.getByText('编辑 vendor/fallback-model 的价格')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    fireEvent.click(editButtons[1]!)
    expect(screen.getByText('编辑 custom/local-model 的价格')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('标记为免费'))
    fireEvent.change(screen.getByLabelText('备注'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => { expect(onPricingChanged).toHaveBeenCalledTimes(2) })

    // 4. Reset user-override removes it from persisted overrides.
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    await waitFor(() => { expect(onPricingChanged).toHaveBeenCalledTimes(3) })
    expect(savePricingOverrides).toHaveBeenLastCalledWith([])
  })

  it('disables Add override and unpriced quick-add until the catalog finishes loading so existing overrides cannot be wiped', async () => {
    let resolveLoad!: (rows: ModelPricingEntry[]) => void
    const loadPricingCatalog = vi.fn(() => new Promise<ModelPricingEntry[]>((resolve) => { resolveLoad = resolve }))
    const savePricingOverrides = vi.fn(async () => {})
    const onPricingChanged = vi.fn()

    render(
      <PricingCatalogPanel
        loadPricingCatalog={loadPricingCatalog}
        savePricingOverrides={savePricingOverrides}
        canEdit
        unpricedModels={['acme/unpriced-early']}
        onPricingChanged={onPricingChanged}
        t={t}
      />,
    )

    expect(screen.getByRole<HTMLButtonElement>('button', { name: '新增覆盖价格' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'acme/unpriced-early' }).disabled).toBe(true)
    expect(savePricingOverrides).not.toHaveBeenCalled()

    await act(async () => { resolveLoad(CATALOG_ROWS.slice(0, 2)) })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '新增覆盖价格' }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'acme/unpriced-early' }).disabled).toBe(false)
  })

  it('preserves and validates cacheWriteLong and offPeakCacheWriteLong rates when editing an override', async () => {
    const existing: ModelPricingEntry = {
      key: 'openai:gpt-6-luna',
      provider: 'openai',
      model: 'gpt-6-luna',
      sourceKind: 'user-override',
      rates: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWriteLong: 0.25 },
      offPeakRates: { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0.06, cacheWriteLong: 0.12 },
    }
    const loadPricingCatalog = vi.fn(async () => [existing])
    const savePricingOverrides = vi.fn(async () => {})
    const onPricingChanged = vi.fn()

    render(
      <PricingCatalogPanel
        loadPricingCatalog={loadPricingCatalog}
        savePricingOverrides={savePricingOverrides}
        canEdit
        unpricedModels={[]}
        onPricingChanged={onPricingChanged}
        t={t}
      />,
    )

    expect(await screen.findByText('openai:gpt-6-luna')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(screen.getByLabelText<HTMLInputElement>('长缓存写 ($/1M)').value).toBe('0.25')
    expect(screen.getByLabelText<HTMLInputElement>('错峰长缓存写 ($/1M)').value).toBe('0.12')

    fireEvent.change(screen.getByLabelText('长缓存写 ($/1M)'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByText('单价必须为非负数字')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('长缓存写 ($/1M)'), { target: { value: '0.3' } })
    fireEvent.change(screen.getByLabelText('错峰长缓存写 ($/1M)'), { target: { value: '0.15' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => { expect(onPricingChanged).toHaveBeenCalledTimes(1) })
    expect(savePricingOverrides).toHaveBeenCalledWith([
      expect.objectContaining({
        key: 'openai:gpt-6-luna',
        rates: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWriteLong: 0.3 },
        offPeakRates: { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0.06, cacheWriteLong: 0.15 },
      }),
    ])
  })

  it('ignores load settlements after unmount', async () => {
    let resolveLoad!: (rows: ModelPricingEntry[]) => void
    let rejectLoad!: (err: unknown) => void
    let call = 0
    const loadPricingCatalog = vi.fn(() => {
      call += 1
      if (call === 1) return new Promise<ModelPricingEntry[]>((resolve) => { resolveLoad = resolve })
      return new Promise<ModelPricingEntry[]>((_r, reject) => { rejectLoad = reject })
    })

    const first = render(
      <PricingCatalogPanel
        loadPricingCatalog={loadPricingCatalog}
        savePricingOverrides={undefined}
        canEdit={false}
        unpricedModels={[]}
        onPricingChanged={vi.fn()}
        t={t}
      />,
    )
    first.unmount()
    await act(async () => { resolveLoad([]) })

    const second = render(
      <PricingCatalogPanel
        loadPricingCatalog={loadPricingCatalog}
        savePricingOverrides={undefined}
        canEdit={false}
        unpricedModels={[]}
        onPricingChanged={vi.fn()}
        t={t}
      />,
    )
    second.unmount()
    await act(async () => { rejectLoad(new Error('late')) })
  })
})
