/** One chat's history search, drawn in the panel docked beside the chat.
 *
 *  Shared by the session chat's find pane and a bot chat's pane. It searches the
 *  chat's whole transcript on the server (`GET /api/chat/slots/{slot}/history/
 *  search`, newest first, in bounded steps), never only the loaded rows. With
 *  nothing typed it offers quick entries (a day, images, files, links); with a
 *  query or an entry it lists hits under All / Images / Files / Links tabs. A
 *  hit opens a read-only preview with the messages around it in the same panel
 *  (`ChatHistoryPreview`). The chat itself never loads or scrolls to a hit,
 *  which can sit tens of thousands of rows back. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { CalendarDays, File, Image as ImageIcon, Link2, Search, X } from 'lucide-react'

import { api } from '../../api/client'
import type { ChatHistoryHit, ChatHistoryKind, ChatHistorySearchParams } from '../../api/client'
import { SEARCH_MIN_CHARS } from '../../api/client/sessions'
import { useDebouncedValue } from '../../hooks/useDebouncedValue'
import { useImeGuard } from '../../hooks/useImeGuard'
import { fmtDate, fmtDateNumeric, fmtTime, fmtWeekday } from '../../i18n/format'
import { i18nT } from '../../i18n/t'
import { pinnedImageUrl } from '../../utils/pinnedPrompt'
import { matchRanges } from '../globalChatSearch/highlight'
import CrewAvatar from '../CrewAvatar'
import ErrorNotice from '../ErrorNotice'
import { Btn } from '../ui'
import ChatHistoryPreview, { type PreviewActions } from './ChatHistoryPreview'
import MonthCalendar, { dayDate } from './MonthCalendar'

const DEBOUNCE_MS = 250
/** Steps searched on their own while the list is still short; past it, a button. */
const AUTO_STEPS = 8
const AUTO_HITS = 20
const DAY_S = 86_400
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Epoch seconds of local midnight starting *day* (`YYYY-MM-DD`), plus *addDays*. */
export function dayEpoch(day: string, addDays = 0): number | undefined {
  const m = DAY_RE.exec(day)
  if (!m) return undefined
  return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays).getTime() / 1000)
}

/** A hit's time as a chat list shows it: the time today, the weekday this
 *  week, the date before that. */
export function hitTimeLabel(ts: string | undefined, now: Date = new Date()): string {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const daysAgo = Math.round((dayStart(now) - dayStart(d)) / (DAY_S * 1000))
  if (daysAgo <= 0) return fmtTime(d)
  if (daysAgo < 7) return fmtWeekday(((d.getDay() + 6) % 7) + 1, 'long')
  return fmtDateNumeric(d)
}

/** *text* with *query*'s words drawn in the accent colour. */
function marked(text: string, query: string): ReactNode[] {
  const out: ReactNode[] = []
  let pos = 0
  for (const [start, end] of matchRanges(text, query)) {
    if (start > pos) out.push(text.slice(pos, start))
    out.push(<span key={start} className="text-accent font-medium">{text.slice(start, end)}</span>)
    pos = end
  }
  if (pos < text.length) out.push(text.slice(pos))
  return out
}

const TABS: ReadonlyArray<[ChatHistoryKind, string]> = [
  ['', 'components.chatHistorySearch.tab_all'],
  ['images', 'components.chatHistorySearch.tab_images'],
  ['files', 'components.chatHistorySearch.tab_files'],
  ['links', 'components.chatHistorySearch.tab_links'],
]

export interface ChatHistorySearchProps extends PreviewActions {
  slotKey: string
  /** In a bot chat: the bot, whose name and avatar mark its own messages.
   *  Absent in a session chat, whose rows carry no avatar. */
  bot?: { name: string; seed: string; avatar?: unknown }
  /** Close the panel (Cancel, Escape). */
  onClose: () => void
  /** Bumped each time the find shortcut fires, to focus the field again. */
  focusNonce?: number
  /** Mark the panel as the Escape owner. Off when the host element carries the
   *  mark instead, only while it is on screen (`historySearchHostMarks`). */
  escapeOwner?: boolean
}

export default function ChatHistorySearch({ slotKey, bot, onClose, focusNonce, escapeOwner = true, onQuoteMessage, onForkMessage }: ChatHistorySearchProps) {
  const ime = useImeGuard()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [q, setQ] = useState('')
  const [day, setDay] = useState('')
  const [kind, setKind] = useState<ChatHistoryKind>('')
  const [picking, setPicking] = useState(false)
  const [active, setActive] = useState(0)
  const [selected, setSelected] = useState<ChatHistoryHit | null>(null)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [focusNonce])

  const query = useDebouncedValue(q.trim(), DEBOUNCE_MS)
  const textOn = query.length >= SEARCH_MIN_CHARS
  const params: ChatHistorySearchParams = {
    q: textOn ? query : undefined,
    kind: kind || undefined,
    since: day ? dayEpoch(day) : undefined,
    until: day ? dayEpoch(day, 1) : undefined,
  }
  const enabled = textOn || !!kind || !!day
  const search = useInfiniteQuery({
    queryKey: ['chat-history-search', slotKey, params],
    queryFn: ({ pageParam, signal }) => api.chatHistorySearch(slotKey, { ...params, before: pageParam }, signal),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: last => last.next_before ?? undefined,
    enabled,
    staleTime: 15_000,
  })
  const hits = useMemo(() => (enabled ? (search.data?.pages ?? []).flatMap(p => p.hits) : []), [enabled, search.data])
  const pageCount = search.data?.pages.length ?? 0
  // A step can scan a stretch with no hit at all, so a short list keeps
  // searching older rows on its own, a few steps at most.
  useEffect(() => {
    if (enabled && search.hasNextPage && !search.isFetching && !search.isFetchNextPageError && hits.length < AUTO_HITS && pageCount < AUTO_STEPS) {
      void search.fetchNextPage()
    }
  }, [enabled, search, hits.length, pageCount])
  useEffect(() => { setActive(0) }, [query, kind, day])
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const reset = () => { setQ(''); setDay(''); setKind(''); setPicking(false); setSelected(null) }
  const openKind = (k: ChatHistoryKind) => { setKind(k); setPicking(false); setSelected(null) }
  const pickDay = (d: string) => { setDay(d); setPicking(false); setSelected(null) }
  const clearOrPickDay = () => {
    if (!day) { setPicking(true); return }
    setDay('')
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return }
    if (e.key === 'Enter') { if (ime.claimEnter(e) && hits[active]) setSelected(hits[active]); return }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    if (hits.length === 0) return
    if (!ime.claimKey(e)) return
    e.preventDefault()
    const down = e.key === 'ArrowDown'
    setActive(i => (down ? Math.min(i + 1, hits.length - 1) : Math.max(i - 1, 0)))
  }

  const speaker = (hit: ChatHistoryHit) => (hit.role === 'user'
    ? i18nT('components.chatHistorySearch.role_you')
    : bot?.name || i18nT('components.chatHistorySearch.role_bot'))

  let status: string | null = null
  if (enabled && !search.isError) {
    if (search.isFetching && hits.length === 0) status = i18nT('components.chatHistorySearch.searching')
    else if (search.data && hits.length === 0 && !search.hasNextPage) status = i18nT('components.chatHistorySearch.no_results')
    else if (search.data && hits.length === 0) status = i18nT('components.chatHistorySearch.no_recent_results')
  }

  return (
    // The panel answers Escape itself, so the composer's Escape-to-stop yields
    // to it (chat-input/escapeOwners.ts).
    <div {...(escapeOwner ? { 'data-escape-owner': '' } : {})} className="flex flex-col h-full min-h-0 bg-bg" data-testid="chat-history-search">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
        <div className="flex flex-1 min-w-0 items-center gap-2 rounded-lg bg-bg-hover px-2.5 py-1.5 focus-within:ring-1 focus-within:ring-accent">
          <Search size={15} className="shrink-0 text-muted" aria-hidden />
          <input
            ref={inputRef}
            value={q}
            onChange={e => { setQ(e.target.value); setSelected(null) }}
            onKeyDown={onKeyDown}
            {...ime.bindComposition()}
            placeholder={i18nT('components.chatHistorySearch.placeholder')}
            aria-label={i18nT('components.chatHistorySearch.title')}
            aria-controls="chat-history-search-results"
            /* focus-cue-ok: the cue is the wrapper's focus-within ring above. */
            className="flex-1 min-w-0 bg-transparent border-none outline-hidden text-sm text-text placeholder:text-muted"
          />
          {(q || kind || day) && (
            <button type="button" onClick={() => { reset(); inputRef.current?.focus() }} className="shrink-0 p-0.5 rounded-full text-muted hover:text-text cursor-pointer focus-ring" aria-label={i18nT('components.chatHistorySearch.clear')}>
              <X size={14} />
            </button>
          )}
        </div>
        <button type="button" onClick={onClose} className="shrink-0 px-1 text-sm text-accent hover:underline cursor-pointer focus-ring rounded">
          {i18nT('components.chatHistorySearch.cancel')}
        </button>
      </div>

      {selected && (
        <ChatHistoryPreview
          key={`${selected.index}:${selected.mid ?? ''}`}
          slotKey={slotKey}
          hit={selected}
          query={textOn ? query : ''}
          onBack={() => setSelected(null)}
          onHandoff={onClose}
          onQuoteMessage={onQuoteMessage}
          onForkMessage={onForkMessage}
        />
      )}

      <div className={`${selected ? 'hidden' : 'flex'} flex-1 min-h-0 flex-col`}>
        {picking ? (
          <MonthCalendar value={day} onPick={pickDay} />
        ) : !enabled ? (
          <div className="grid grid-cols-2 gap-y-5 px-6 pt-10 text-sm" data-testid="chat-history-entries">
            <Entry icon={<CalendarDays size={15} />} label={i18nT('components.chatHistorySearch.entry_date')} onClick={() => setPicking(true)} />
            <Entry icon={<ImageIcon size={15} />} label={i18nT('components.chatHistorySearch.tab_images')} onClick={() => openKind('images')} />
            <Entry icon={<File size={15} />} label={i18nT('components.chatHistorySearch.tab_files')} onClick={() => openKind('files')} />
            <Entry icon={<Link2 size={15} />} label={i18nT('components.chatHistorySearch.tab_links')} onClick={() => openKind('links')} />
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-x-1 gap-y-1 px-2 border-b border-border">
              <div role="tablist" aria-label={i18nT('components.chatHistorySearch.tabs_label')} className="flex flex-wrap">
                {TABS.map(([value, key]) => (
                  <button
                    key={value || 'all'}
                    type="button"
                    role="tab"
                    aria-selected={kind === value}
                    onClick={() => { setKind(value); setSelected(null) }}
                    className={`px-3 py-2 text-[13px] cursor-pointer border-b-2 -mb-px focus-ring ${kind === value ? 'border-accent text-text font-medium' : 'border-transparent text-muted hover:text-text'}`}
                  >
                    {i18nT(key)}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={clearOrPickDay}
                className="ms-auto mb-1.5 inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[12px] text-muted hover:text-text cursor-pointer focus-ring"
                aria-label={day ? i18nT('components.chatHistorySearch.every_day') : i18nT('components.chatHistorySearch.entry_date')}
              >
                <CalendarDays size={12} aria-hidden />
                {day ? <>{fmtDate(dayDate(day))}<X size={12} aria-hidden /></> : i18nT('components.chatHistorySearch.entry_date')}
              </button>
            </div>
            <div
              id="chat-history-search-results"
              ref={listRef}
              role="listbox"
              aria-label={i18nT('components.chatHistorySearch.results_label')}
              className="flex-1 min-h-0 overflow-y-auto"
            >
              {status && <p role="status" className="px-4 py-6 text-center text-[13px] text-muted">{status}</p>}
              {enabled && search.isError && (
                <div className="px-3 py-2">
                  {/* The hand-off loses nothing: the panel holds only a search. */}
                  <ErrorNotice variant="inline" message={i18nT('components.chatHistorySearch.error')} askAgent onHandoff={onClose} testId="chat-history-search-error" />
                </div>
              )}
              {hits.map((hit, i) => (
                <button
                  type="button"
                  key={`${hit.index}:${hit.mid ?? ''}`}
                  role="option"
                  aria-selected={i === active}
                  data-active={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => { setActive(i); setSelected(hit) }}
                  className={`w-full flex items-start text-left px-3 py-2.5 border-b border-border/60 cursor-pointer ${i === active ? 'bg-bg-hover' : 'hover:bg-bg-hover'}`}
                >
                  <span className="flex flex-1 min-w-0 flex-col gap-0.5">
                    <span className="flex items-center gap-2">
                      {/* A bot's messages carry its small avatar before its name, on
                          the sender line, so every row's text starts at one edge. */}
                      <span className="flex flex-1 min-w-0 items-center gap-1.5 text-[12px] text-muted">
                        {bot && hit.role === 'assistant' && <span className="shrink-0 inline-flex" data-testid="chat-history-bot-avatar" aria-hidden><CrewAvatar seed={bot.seed} avatar={bot.avatar} size={16} /></span>}
                        <span className="min-w-0 truncate">{speaker(hit)}</span>
                      </span>
                      {hit.ts && <time dateTime={hit.ts} className="shrink-0 text-[12px] text-muted tabular-nums">{hitTimeLabel(hit.ts)}</time>}
                    </span>
                    {hit.snippet && <span className="min-w-0 break-words line-clamp-2 text-[13px] text-text">{textOn ? marked(hit.snippet, query) : hit.snippet}</span>}
                    <HitBadges hit={hit} />
                  </span>
                </button>
              ))}
              {/* Offered with no hit too: the steps run on their own stop
                  short of the first message, and older rows may still match. */}
              {enabled && search.hasNextPage && !(search.isFetching && hits.length === 0) && (search.isFetchNextPageError || pageCount >= AUTO_STEPS || hits.length >= AUTO_HITS) && (
                <div className="flex justify-center py-2">
                  <Btn busy={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()}>
                    {i18nT('components.chatHistorySearch.search_older')}
                  </Btn>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function Entry({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex items-center justify-center gap-1.5 py-1 text-accent hover:underline cursor-pointer focus-ring rounded">
      <span aria-hidden>{icon}</span>
      {label}
    </button>
  )
}

/** An absolute local path, the only thumbnail the panel loads: a URL would
 *  fetch a remote image with no consent. The server sends only these too. */
const LOCAL_PATH_RE = /^(?:\/(?!\/)|[A-Za-z]:[\\/]|\\\\[^\\/])/

function HitBadges({ hit }: { hit: ChatHistoryHit }) {
  const files = hit.file_count ?? 0
  const images = (hit.images ?? []).filter(src => LOCAL_PATH_RE.test(src))
  if (!files && !images.length) return null
  return (
    <span className="flex flex-wrap items-center gap-1.5 pt-1 text-[12px] text-muted">
      {images.map(src => (
        <img key={src} src={pinnedImageUrl(src)} alt="" loading="lazy" className="h-12 w-12 rounded object-cover border border-border" />
      ))}
      {(hit.image_count ?? 0) > 0 && (
        <span className="inline-flex items-center gap-1">
          <ImageIcon size={12} aria-hidden />
          {i18nT('components.chatHistorySearch.image_count', { count: hit.image_count ?? 0 })}
        </span>
      )}
      {files > 0 && (
        <span className="inline-flex items-center gap-1">
          <File size={12} aria-hidden />
          {i18nT('components.chatHistorySearch.file_count', { count: files })}
        </span>
      )}
    </span>
  )
}
