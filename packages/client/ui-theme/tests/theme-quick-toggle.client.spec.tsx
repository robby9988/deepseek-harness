// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { allowAllAccess, bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { ThemeQuickToggle } from '../src/client/ThemeQuickToggle.tsx'
import type { ThemeQuickToggleComponentProps } from '../src/client/ThemeQuickToggle.tsx'
import { en } from '../src/client/locales.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(cleanup)

function emptySessions() {
  const store = createSnapshotStore<SessionListState>(
    { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
  return bindSnapshotSelector(store)
}

function emptyWorkspaces() {
  const store = createSnapshotStore<WorkspaceSnapshot>({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  })
  return bindSnapshotSelector(store)
}

type AttentionSnapshot = Parameters<Parameters<ThemeQuickToggleComponentProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: ThemeQuickToggleComponentProps['useSessionStatus'] = selector => selector(noAttention)

function mount(wide: boolean, colorScheme: 'light' | 'dark' = 'light') {
  const setTheme = vi.fn()
  const props: ThemeQuickToggleComponentProps = {
    wide,
    useSessions: emptySessions(),
    useSessionStatus,
    usePanelInfo, useSessionRetainInfo: () => undefined, useResource,
    useWorkspaces: emptyWorkspaces(),
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(), ...themeHooks({ colorScheme }),
    t: key => (en as Record<string, string>)[key] ?? key,
    setTheme,
  }
  render(<ThemeQuickToggle {...props} />)
  return { setTheme }
}

describe('ThemeQuickToggle', () => {
  it('offers both palettes in the wide column and writes the pressed one', () => {
    const { setTheme } = mount(true, 'light')
    const group = screen.getByRole('group', { name: en['quickToggle.label'] })
    expect(group).toBeDefined()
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
    const button = screen.getByRole('button', { name: en['quickToggle.label'] })
    fireEvent.click(button)
    expect(light.setTheme).toHaveBeenCalledExactlyOnceWith('dark')
  })

  it('switches back from the dark scheme in the collapsed rail', () => {
    const dark = mount(false, 'dark')
    fireEvent.click(screen.getByRole('button', { name: en['quickToggle.label'] }))
    expect(dark.setTheme).toHaveBeenCalledExactlyOnceWith('light')
  })
})
