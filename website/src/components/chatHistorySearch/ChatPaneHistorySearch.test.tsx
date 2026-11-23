import { useState } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useCrewHistorySearchTab } from '../../pages/members/useCrewHistorySearchTab'
import { historySearchHostMarks, useMessageSearch } from '../../hooks/useMessageSearch'
import { anotherEscapeOwnerIsOpen } from '../chat-input/escapeOwners'
import ChatPaneHistorySearch from './ChatPaneHistorySearch'

const viewport = vi.hoisted(() => ({ isMobile: true }))
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => viewport.isMobile }))
vi.mock('./ChatHistorySearch', () => ({ default: () => <div data-testid="search-body" /> }))

const noop = () => {}
function Host({ isOpen = true }: { isOpen?: boolean }) {
  const [activeTabId, setActive] = useState<string | null>('crew-sessions')
  const search = useCrewHistorySearchTab({
    activeTabId, setActive, fallbackTabId: 'crew-dashboard', isMobile: viewport.isMobile,
    beside: true, setDockedOpen: noop, setOverlayOpen: noop, closeReplyThread: noop, panelShown: true,
  })
  return <>
    <div data-testid="active-tab">{activeTabId}</div>
    {search.historySearchOpen && <div data-testid="search-host" ref={search.setHistorySearchHost} />}
    <ChatPaneHistorySearch slotKey="bot-chat" isOpen={isOpen} focusNonce={1} onClose={noop}
      host={search.historySearchHost} onOpenChange={search.onHistorySearchOpenChange} />
  </>
}

beforeEach(() => { viewport.isMobile = true })

describe('ChatPaneHistorySearch viewport changes', () => {
  it('moves an open phone search into the desktop tab and back', async () => {
    const view = render(<Host />)
    // Wait for ChatPaneHistorySearch's lazy ChatHistorySearch chunk.
    expect(await screen.findByTestId('search-body', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByTestId('search-host')).toBeNull()

    viewport.isMobile = false
    view.rerender(<Host />)
    expect(within(screen.getByTestId('search-host')).getByTestId('search-body')).toBeInTheDocument()
    expect(screen.getByTestId('active-tab')).toHaveTextContent('crew-history-search')

    viewport.isMobile = true
    view.rerender(<Host />)
    expect(screen.getByTestId('search-body')).toBeInTheDocument()
    expect(screen.queryByTestId('search-host')).toBeNull()
    expect(screen.getByTestId('active-tab')).toHaveTextContent('crew-sessions')

    view.rerender(<Host isOpen={false} />)
    viewport.isMobile = false
    view.rerender(<Host isOpen={false} />)
    expect(screen.queryByTestId('search-body')).toBeNull()
    expect(screen.queryByTestId('search-host')).toBeNull()
    expect(screen.getByTestId('active-tab')).toHaveTextContent('crew-sessions')
  })
})

// The Bots page wiring: ChatPane's find state, the side panel's Search tab
// (its body kept mounted and `hidden` behind another tab, as SidePanel does).
function DeskHost() {
  const [activeTabId, setActive] = useState<string | null>('crew-sessions')
  const find = useMessageSearch('bot-chat')
  const tab = useCrewHistorySearchTab({
    activeTabId, setActive, fallbackTabId: 'crew-dashboard', isMobile: false,
    beside: true, setDockedOpen: noop, setOverlayOpen: noop, closeReplyThread: noop, panelShown: true,
  })
  return <>
    <button type="button" onClick={find.open}>find</button>
    <button type="button" onClick={() => setActive('crew-dashboard')}>dashboard</button>
    <button type="button" onClick={() => setActive('crew-history-search')}>search tab</button>
    {tab.historySearchOpen && (
      <div hidden={activeTabId !== 'crew-history-search'}>
        <div data-testid="search-host" ref={tab.setHistorySearchHost} {...historySearchHostMarks(tab.historySearchOnScreen)} />
      </div>
    )}
    <ChatPaneHistorySearch slotKey="bot-chat" isOpen={find.isOpen} focusNonce={find.focusNonce} onClose={find.close}
      host={tab.historySearchHost} onOpenChange={tab.onHistorySearchOpenChange} />
  </>
}

describe('ChatPaneHistorySearch in a side panel tab', () => {
  it('owns Escape only while its tab is on screen', async () => {
    viewport.isMobile = false
    render(<DeskHost />)
    fireEvent.click(screen.getByRole('button', { name: 'find' }))
    expect(await screen.findByTestId('search-body', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(anotherEscapeOwnerIsOpen()).toBe(true)

    // Another tab in front: the search stays mounted but owns no Escape, so
    // the composer's Escape-to-stop runs and Escape leaves the search open.
    fireEvent.click(screen.getByRole('button', { name: 'dashboard' }))
    expect(anotherEscapeOwnerIsOpen()).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('search-body')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'search tab' }))
    expect(anotherEscapeOwnerIsOpen()).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('search-body')).toBeNull()
  })
})
