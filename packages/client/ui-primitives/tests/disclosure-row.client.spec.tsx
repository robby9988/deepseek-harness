// @vitest-environment jsdom
/**
 * DisclosureRow's leading slot, disclosure target, and expanded body across the
 * controlled open state. The chevron is one mounted element, so a toggle keeps
 * the same node and the idle icon beside it; expanded content sits in its own
 * wrapper, and collapsed content follows `keepContentWhenOpen`.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DisclosureRow } from '../src/client/DisclosureRow.tsx'

afterEach(cleanup)

const CHEVRON = '[data-icon="dsw-icon-chevron-down-outline-regular"]'

function row(props: {
  open?: boolean
  expandable?: boolean
  expandOnRowClick?: boolean
  previewChevron?: boolean
  keepContentWhenOpen?: boolean
  running?: boolean
  collapsedContent?: ReactNode
  headerAccessory?: ReactNode
  children?: ReactNode
  onToggle?: () => void
}) {
  const { open = false, expandable = true, onToggle = () => {}, ...rest } = props
  return (
    <DisclosureRow
      icon={<i data-testid="row-icon" />}
      title="Run command"
      open={open}
      expandable={expandable}
      onToggle={onToggle}
      {...rest}
    />
  )
}

describe('DisclosureRow leading slot', () => {
  it('keeps the icon and one chevron mounted while the row opens and closes', () => {
    const onToggle = vi.fn<() => void>()
    const view = render(row({ onToggle }))
    const chevron = view.container.querySelector(CHEVRON)
    expect(view.getByTestId('row-icon')).toBeTruthy()
    expect(chevron).not.toBeNull()
    expect(view.container.firstElementChild?.hasAttribute('data-open')).toBe(false)

    view.rerender(row({ open: true, onToggle }))
    expect(view.container.querySelector(CHEVRON)).toBe(chevron)
    expect(view.getByTestId('row-icon')).toBeTruthy()
    expect(view.container.firstElementChild?.hasAttribute('data-open')).toBe(true)
  })

  it('swaps the icon for the chevron only while open when the row previews nothing', () => {
    const view = render(row({ previewChevron: false }))
    expect(view.getByTestId('row-icon')).toBeTruthy()
    expect(view.container.querySelector(CHEVRON)).toBeNull()

    view.rerender(row({ open: true, previewChevron: false }))
    expect(view.queryByTestId('row-icon')).toBeNull()
    expect(view.container.querySelector(CHEVRON)).not.toBeNull()
  })

  it('previews a chevron on a non-expandable row when the caller asks for one', () => {
    const view = render(row({ expandable: false, previewChevron: true }))
    expect(view.getByTestId('row-icon')).toBeTruthy()
    expect(view.container.querySelector(CHEVRON)).not.toBeNull()
  })
})

describe('DisclosureRow disclosure target', () => {
  it('toggles from the leading button when the row itself is not the target', () => {
    const onToggle = vi.fn<() => void>()
    const view = render(row({ onToggle }))
    const leading = view.getByRole('button', { name: 'Run command' })
    expect(leading.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-disclosure-row]')?.getAttribute('role')).toBeNull()
    fireEvent.click(leading)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('toggles from the row and its keyboard keys when the row is the target', () => {
    const onToggle = vi.fn<() => void>()
    const view = render(row({ expandOnRowClick: true, onToggle }))
    const header = view.container.querySelector('[data-disclosure-row]') as HTMLElement
    expect(header.getAttribute('role')).toBe('button')
    expect(header.tabIndex).toBe(0)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(header.hasAttribute('data-expandable')).toBe(true)

    fireEvent.click(header)
    expect(fireEvent.keyDown(header, { key: 'Enter' })).toBe(false)
    expect(fireEvent.keyDown(header, { key: ' ' })).toBe(false)
    expect(fireEvent.keyDown(header, { key: 'a' })).toBe(true)
    expect(onToggle).toHaveBeenCalledTimes(3)
  })

  it('renders a passive leading slot and no disclosure target for a non-expandable row', () => {
    const onToggle = vi.fn<() => void>()
    const view = render(row({ expandable: false, onToggle }))
    expect(view.queryByRole('button')).toBeNull()
    expect(view.container.querySelector('[aria-expanded]')).toBeNull()
    expect(view.container.querySelector('[data-expandable]')).toBeNull()
    expect(view.getByTestId('row-icon')).toBeTruthy()
  })

  it('keeps the header accessory outside the disclosure target', () => {
    const view = render(row({
      expandOnRowClick: true,
      headerAccessory: <button type="button">Inspect</button>,
    }))
    const header = view.container.querySelector('[data-disclosure-header]') as HTMLElement
    const accessory = screen.getByRole('button', { name: 'Inspect' })
    expect(header.hasAttribute('data-has-accessory')).toBe(true)
    expect(header.querySelector('[data-disclosure-row]')?.contains(accessory)).toBe(false)
  })

  it('animates the header text only while the operation runs', () => {
    const view = render(row({}))
    expect(view.container.querySelector('[data-shimmer]')).toBeNull()
    view.rerender(row({ running: true }))
    expect(view.container.querySelector('[data-shimmer]')).not.toBeNull()
  })
})

describe('DisclosureRow content', () => {
  it('wraps expanded content and keeps collapsed content only while collapsed', () => {
    const view = render(row({ collapsedContent: <span>summary</span>, children: <p>details</p> }))
    expect(screen.getByText('summary')).toBeTruthy()
    expect(screen.queryByText('details')).toBeNull()

    view.rerender(row({ open: true, collapsedContent: <span>summary</span>, children: <p>details</p> }))
    expect(screen.queryByText('summary')).toBeNull()
    const root = view.container.firstElementChild as HTMLElement
    const body = root.children[1] as HTMLElement
    expect(root.children).toHaveLength(2)
    expect(body.contains(screen.getByText('details'))).toBe(true)
  })

  it('keeps collapsed content inline while open when asked', () => {
    render(row({ open: true, keepContentWhenOpen: true, collapsedContent: <span>summary</span>, children: <p>details</p> }))
    expect(screen.getByText('summary')).toBeTruthy()
    expect(screen.getByText('details')).toBeTruthy()
  })

  it('renders no expanded wrapper for an open row without renderable children', () => {
    for (const children of [null, false, undefined] as const) {
      const view = render(row({ open: true, children }))
      const root = view.container.firstElementChild as HTMLElement
      expect(root.children).toHaveLength(1)
      view.unmount()
    }
  })
})
