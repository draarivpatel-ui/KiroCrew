import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithProviders } from '../../test/helpers'

const mocks = vi.hoisted(() => ({
  chatHistorySearch: vi.fn(),
  chatHistoryAround: vi.fn(),
}))

vi.mock('../../api/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../api/client')>()
  return {
    ...real,
    api: new Proxy(real.api, {
      get(target, prop, receiver) {
        if (prop === 'chatHistorySearch') return mocks.chatHistorySearch
        if (prop === 'chatHistoryAround') return mocks.chatHistoryAround
        return Reflect.get(target, prop, receiver)
      },
    }),
  }
})

import { fmtDate } from '../../i18n/format'
import { installHighlightApiStub, registeredRanges } from '../../test/highlightApiStub'
import { SEARCH_HL_MATCH } from '../../utils/domHighlight'
import ChatHistorySearch, { dayEpoch, hitTimeLabel } from './ChatHistorySearch'
import { dayKey } from './MonthCalendar'

const HITS = {
  hits: [
    { index: 40, role: 'assistant', ts: '2026-11-20T10:00:05Z', mid: 'm-40', snippet: 'the plum report is ready', image_count: 1, images: ['/tmp/chart.png'] },
    { index: 12, role: 'user', ts: '2026-11-18T09:00:00Z', mid: 'm-12', snippet: 'where is the plum report', file_count: 2 },
  ],
  next_before: null,
  total: 50,
}

// One fixed day, so the calendar and the expected label always agree.
const NOW = new Date(2026, 10, 23, 15, 0)

const AROUND = {
  messages: [
    { role: 'user', content: 'before it', cls: 'msg msg-u', ts: '2026-11-20T10:00:00Z', meta: { mid: 'm-39' } },
    { role: 'assistant', content: 'the plum report is ready', cls: 'msg msg-a', ts: '2026-11-20T10:00:05Z', meta: { mid: 'm-40' } },
  ],
  start: 39,
  end: 41,
  total: 50,
  has_earlier: true,
}

installHighlightApiStub()

beforeEach(() => {
  // Only Date is faked: the debounce and the request timers stay real.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mocks.chatHistorySearch.mockReset().mockResolvedValue(HITS)
  mocks.chatHistoryAround.mockReset().mockResolvedValue(AROUND)
})

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

function open(onClose = vi.fn()) {
  renderWithProviders(<ChatHistorySearch slotKey="chat-7" bot={{ name: 'Scout', seed: 'scout' }} onClose={onClose} />)
  return { onClose, input: screen.getByRole('textbox', { name: 'Search this chat' }) }
}

describe('ChatHistorySearch', () => {
  it('starts on the quick entries and searches nothing', () => {
    open()
    for (const name of ['Date', 'Images', 'Files', 'Links']) expect(screen.getByRole('button', { name })).toBeInTheDocument()
    expect(mocks.chatHistorySearch).not.toHaveBeenCalled()
  })

  it('searches on the server and lists hits with speaker, badges and the match in the accent colour', async () => {
    const { input } = open()
    fireEvent.change(input, { target: { value: 'plum' } })

    const options = await screen.findAllByRole('option')
    expect(options).toHaveLength(2)
    expect(options[0]).toHaveTextContent('Scout')
    expect(options[0]).toHaveTextContent('1 image')
    expect(options[1]).toHaveTextContent('You')
    expect(options[1]).toHaveTextContent('2 files')
    expect(options[0].querySelector('.text-accent.font-medium')).toHaveTextContent('plum')
    // A bot chat marks the bot's messages with its small avatar on the sender
    // line, beside its name, and the person's with none.
    const avatar = options[0].querySelector('[data-testid="chat-history-bot-avatar"]')
    expect(avatar).not.toBeNull()
    expect(avatar?.parentElement).toHaveTextContent('Scout')
    expect(options[1].querySelector('[data-testid="chat-history-bot-avatar"]')).toBeNull()
    expect(screen.queryByText('Searched back to the first message')).toBeNull()
    expect(screen.getByRole('tab', { name: 'All', selected: true })).toBeInTheDocument()
    expect(mocks.chatHistorySearch).toHaveBeenCalledWith('chat-7', expect.objectContaining({ q: 'plum' }), expect.anything())
  })

  it('lists one type from its entry, under that tab', async () => {
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Images' }))

    expect(await screen.findByRole('tab', { name: 'Images', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(mocks.chatHistorySearch).toHaveBeenLastCalledWith('chat-7', expect.objectContaining({ kind: 'images', q: undefined }), expect.anything()))
    fireEvent.click(screen.getByRole('tab', { name: 'Links' }))
    await waitFor(() => expect(mocks.chatHistorySearch).toHaveBeenLastCalledWith('chat-7', expect.objectContaining({ kind: 'links' }), expect.anything()))
  })

  it.each(['Images', 'Files', 'Links'])('returns to quick entries when All removes the last %s filter', async (kind) => {
    open()
    fireEvent.click(screen.getByRole('button', { name: kind }))
    await screen.findAllByRole('option')
    expect(mocks.chatHistorySearch).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('tab', { name: 'All' }))

    expect(await screen.findByTestId('chat-history-entries')).toBeVisible()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(mocks.chatHistorySearch).toHaveBeenCalledTimes(1)
  })

  it('keeps searching the query when All removes only the type filter', async () => {
    const { input } = open()
    fireEvent.click(screen.getByRole('button', { name: 'Images' }))
    await screen.findAllByRole('option')
    fireEvent.change(input, { target: { value: 'plum' } })
    await waitFor(() => expect(mocks.chatHistorySearch).toHaveBeenLastCalledWith(
      'chat-7', expect.objectContaining({ q: 'plum', kind: 'images' }), expect.anything(),
    ))

    fireEvent.click(screen.getByRole('tab', { name: 'All' }))

    await waitFor(() => expect(mocks.chatHistorySearch).toHaveBeenLastCalledWith(
      'chat-7', expect.objectContaining({ q: 'plum', kind: undefined }), expect.anything(),
    ))
    expect(screen.getByRole('listbox')).toBeVisible()
    expect(screen.queryByTestId('chat-history-entries')).not.toBeInTheDocument()
  })

  it('picks one day on the calendar and lists only that day', async () => {
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Date' }))
    const today = NOW
    const label = today.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
    fireEvent.click(await screen.findByRole('gridcell', { name: label }))

    const day = dayKey(today)
    await waitFor(() => expect(mocks.chatHistorySearch).toHaveBeenLastCalledWith(
      'chat-7',
      expect.objectContaining({ since: dayEpoch(day), until: dayEpoch(day, 1) }),
      expect.anything(),
    ))
    fireEvent.click(screen.getByRole('button', { name: 'Show every day' }))
    expect(await screen.findByTestId('chat-history-entries')).toBeInTheDocument()
  })

  it('previews a hit in the panel with the rows around it and reads more on request', async () => {
    const { input } = open()
    fireEvent.change(input, { target: { value: 'plum' } })
    fireEvent.click((await screen.findAllByRole('option'))[0])

    expect(await screen.findByText('before it')).toBeInTheDocument()
    expect(mocks.chatHistoryAround).toHaveBeenCalledWith('chat-7', 32, 49, expect.anything(), 'm-40')
    expect(screen.queryByRole('button', { name: 'Show in chat' })).toBeNull()
    // The preview names the hit's day and marks the query inside the hit's own row.
    expect(screen.getByRole('heading', { name: `Around ${fmtDate(HITS.hits[0].ts)}` })).toBeVisible()
    const target = screen.getByTestId('chat-history-preview').querySelector('[data-jump-target]')
    await waitFor(() => expect(registeredRanges(SEARCH_HL_MATCH).filter(r => target?.contains(r.startContainer)).map(r => r.toString())).toEqual(['plum']))

    mocks.chatHistoryAround.mockResolvedValueOnce({ messages: [{ role: 'user', content: 'much earlier', cls: 'msg msg-u', ts: '2026-11-20T09:00:00Z', meta: { mid: 'm-19' } }], start: 19, end: 39, total: 50, has_earlier: false })
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }))
    expect(await screen.findByText('much earlier')).toBeInTheDocument()
    expect(mocks.chatHistoryAround).toHaveBeenLastCalledWith('chat-7', 19, 39, expect.anything(), undefined)
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Back to results' }))
    expect(screen.getAllByRole('option')).toHaveLength(2)
  })

  it('uses the hit id after rotation and pages from the relocated range', async () => {
    mocks.chatHistoryAround.mockResolvedValueOnce({ ...AROUND, start: 19, end: 21, total: 30 })
    const { input } = open()
    fireEvent.change(input, { target: { value: 'plum' } })
    fireEvent.click((await screen.findAllByRole('option'))[0])
    expect(await screen.findByText('before it')).toBeInTheDocument()
    expect(mocks.chatHistoryAround).toHaveBeenLastCalledWith('chat-7', 32, 49, expect.anything(), 'm-40')
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier messages' }))
    await waitFor(() => expect(mocks.chatHistoryAround).toHaveBeenLastCalledWith('chat-7', 0, 19, expect.anything(), undefined))
  })

  it('shows the preview error when a saved hit no longer exists', async () => {
    mocks.chatHistoryAround.mockRejectedValueOnce(new Error('message_not_found'))
    const { input } = open()
    fireEvent.change(input, { target: { value: 'plum' } })
    fireEvent.click((await screen.findAllByRole('option'))[0])
    expect(await screen.findByTestId('chat-history-preview-error')).toBeVisible()
    expect(screen.queryByText('before it')).not.toBeInTheDocument()
  })

  it('closes on Cancel and on Escape', () => {
    const { onClose, input } = open()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('owns Escape unless its host carries the mark', () => {
    const view = renderWithProviders(<ChatHistorySearch slotKey="chat-7" onClose={vi.fn()} />)
    expect(screen.getByTestId('chat-history-search')).toHaveAttribute('data-escape-owner')
    view.unmount()
    renderWithProviders(<ChatHistorySearch slotKey="chat-7" onClose={vi.fn()} escapeOwner={false} />)
    expect(screen.getByTestId('chat-history-search')).not.toHaveAttribute('data-escape-owner')
  })

  it('does not open a hit on the Enter that commits an IME composition', async () => {
    const { input } = open()
    fireEvent.change(input, { target: { value: 'plum' } })
    await screen.findAllByRole('option')
    fireEvent.compositionStart(input)
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mocks.chatHistoryAround).not.toHaveBeenCalled()
  })
})

describe('ChatHistorySearch in a session chat', () => {
  it('draws no avatar on any row', async () => {
    renderWithProviders(<ChatHistorySearch slotKey="chat-7" onClose={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search this chat' }), { target: { value: 'plum' } })
    await screen.findAllByRole('option')
    expect(screen.queryByTestId('chat-history-bot-avatar')).toBeNull()
  })
})

describe('ChatHistorySearch, older history with no recent hit', () => {
  it('stops automatic paging after an error and retries only on request', async () => {
    let rejectPage!: (error: Error) => void
    const failedPage = new Promise<never>((_, reject) => { rejectPage = reject })
    // A stray automatic retry remains pending, so the regression cannot spin.
    mocks.chatHistorySearch
      .mockResolvedValueOnce({ hits: [], next_before: 5, total: 50 })
      .mockReturnValueOnce(failedPage)
      .mockImplementation(() => new Promise(() => {}))
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Images' }))
    await waitFor(() => expect(mocks.chatHistorySearch).toHaveBeenCalledTimes(2))
    await act(async () => { rejectPage(new Error('page unavailable')) })

    expect(await screen.findByTestId('chat-history-search-error')).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Search older messages' })
    expect(mocks.chatHistorySearch).toHaveBeenCalledTimes(2)
    mocks.chatHistorySearch.mockResolvedValue(HITS)
    fireEvent.click(retry)
    expect(await screen.findAllByRole('option')).toHaveLength(2)
    expect(mocks.chatHistorySearch).toHaveBeenCalledTimes(3)
    expect(screen.queryByTestId('chat-history-search-error')).toBeNull()
  })

  it('offers to search older messages when the steps it runs alone found nothing', async () => {
    mocks.chatHistorySearch.mockResolvedValue({ hits: [], next_before: 5, total: 50000 })
    const { input } = open()
    fireEvent.change(input, { target: { value: 'plum' } })

    expect(await screen.findByRole('button', { name: 'Search older messages' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('No recent messages match')
    expect(mocks.chatHistorySearch).toHaveBeenCalledTimes(8)
  })

  it('ignores the arrow keys while there is no hit', async () => {
    const { input } = open()
    fireEvent.change(input, { target: { value: 'pl' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.change(input, { target: { value: 'plum' } })
    await screen.findAllByRole('option')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText('before it')).toBeInTheDocument()
  })
})

describe('hitTimeLabel', () => {
  const now = new Date(2026, 10, 23, 15, 0)
  it('is the time today, the weekday this week and the date before that', () => {
    expect(hitTimeLabel(new Date(2026, 10, 23, 9, 5).toISOString(), now)).toBe('9:05 AM')
    expect(hitTimeLabel(new Date(2026, 10, 21, 9, 5).toISOString(), now)).toBe('Saturday')
    expect(hitTimeLabel(new Date(2026, 10, 3, 9, 5).toISOString(), now)).toBe('11/3/2026')
  })
})

describe('dayEpoch', () => {
  it('is local midnight, and the next day for an exclusive end', () => {
    expect(dayEpoch('2026-11-18')).toBe(new Date(2026, 10, 18).getTime() / 1000)
    expect(dayEpoch('2026-11-18', 1)).toBe(new Date(2026, 10, 19).getTime() / 1000)
    expect(dayEpoch('bad')).toBeUndefined()
  })
})
