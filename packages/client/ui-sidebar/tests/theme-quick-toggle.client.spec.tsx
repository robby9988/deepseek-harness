// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { allowAllAccess, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { ThemeQuickToggle } from '../src/client/ThemeQuickToggle.tsx'
import type { ThemeQuickToggleComponentProps } from '../src/client/ThemeQuickToggle.tsx'
import { en } from '../src/client/locales.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
const neverHook = (() => { throw new Error('the switcher must not read global hooks') }) as never
type AttentionSnapshot = Parameters<Parameters<ThemeQuickToggleComponentProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: ThemeQuickToggleComponentProps['useSessionStatus'] = selector => selector(noAttention)

const t: ThemeQuickToggleComponentProps['t'] = makeTranslate({ ...commonEn, ...en })

afterEach(cleanup)

function mount(wide: boolean, colorScheme: 'light' | 'dark' = 'light') {
  const setTheme = vi.fn()
  const props: ThemeQuickToggleComponentProps = {
    wide,
    useSessions: neverHook, useSessionStatus, useSessionRetainInfo: neverHook,
    usePanelInfo, useResource, useWorkspaces: neverHook,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(), ...themeHooks({ colorScheme }),
    t, setTheme,
  }
  render(<ThemeQuickToggle {...props} />)
  return { setTheme }
}

describe('ThemeQuickToggle', () => {
  it('offers both palettes in the wide column and writes the pressed one', () => {
    const { setTheme } = mount(true, 'light')
    expect(screen.getByRole('group', { name: en['quickToggle.label'] })).toBeDefined()
    expect(screen.getByRole('button', { name: en['quickToggle.light'] }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: en['quickToggle.dark'] }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: en['quickToggle.dark'] }))
    expect(setTheme).toHaveBeenCalledExactlyOnceWith('dark')
  })

  it('presses the palette the resolved scheme already is', () => {
    mount(true, 'dark')
    expect(screen.getByRole('button', { name: en['quickToggle.dark'] }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: en['quickToggle.light'] }).getAttribute('aria-pressed')).toBe('false')
  })

  it('re-pressing the active palette still writes that scheme', () => {
    const { setTheme } = mount(true, 'light')
    fireEvent.click(screen.getByRole('button', { name: en['quickToggle.light'] }))
    expect(setTheme).toHaveBeenCalledExactlyOnceWith('light')
  })

  it('collapses to one icon button that switches to the other scheme', () => {
    const light = mount(false, 'light')
    expect(screen.queryByRole('group')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['quickToggle.label'] }))
    expect(light.setTheme).toHaveBeenCalledExactlyOnceWith('dark')
  })

  it('switches back from the dark scheme in the collapsed rail', () => {
    const dark = mount(false, 'dark')
    fireEvent.click(screen.getByRole('button', { name: en['quickToggle.label'] }))
    expect(dark.setTheme).toHaveBeenCalledExactlyOnceWith('light')
  })
})
