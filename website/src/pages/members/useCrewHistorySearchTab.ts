/**
 * The bot chat's history search as a tab of the Bots page side panel.
 *
 * The bot's `ChatPane` owns the search (⌘F opens it, Escape and Cancel close
 * it) and reports each open and close here. While it is open the side panel
 * carries a Search tab whose body is the element the pane draws the search
 * into, so the search sits in the right-hand panel and never covers the
 * transcript. On a phone the pane keeps its own full-screen sheet and no tab
 * is added.
 */
import { useCallback, useRef, useState } from 'react'

/** The Search tab's id in the side panel strip. */
export const CREW_HISTORY_SEARCH_TAB_ID = 'crew-history-search'

interface Options {
  activeTabId: string | null
  setActive: (id: string | null) => void
  /** Focused on close when no tab was focused before the search opened. */
  fallbackTabId: string
  isMobile: boolean
  beside: boolean
  setDockedOpen: (open: boolean) => void
  setOverlayOpen: (open: boolean) => void
  closeReplyThread: () => void
  /** The side panel is shown and no reply thread covers its tabs. */
  panelShown: boolean
}

export function useCrewHistorySearchTab({ activeTabId, setActive, fallbackTabId, isMobile, beside, setDockedOpen, setOverlayOpen, closeReplyThread, panelShown }: Options) {
  const [open, setOpen] = useState(false)
  // The tab body the pane draws the search into; set by the body's ref.
  const [host, setHost] = useState<HTMLElement | null>(null)
  // The tab the person was on before the search opened, focused again on close.
  const returnToRef = useRef<string | null>(null)
  const activeRef = useRef(activeTabId)
  activeRef.current = activeTabId

  // Called on every ⌘F while the search is open too, so a hidden panel or
  // another focused tab gives the search back.
  const onOpenChange = useCallback((next: boolean) => {
    if (next) closeReplyThread()
    if (next && !isMobile) {
      if (activeRef.current !== CREW_HISTORY_SEARCH_TAB_ID) returnToRef.current = activeRef.current
      setOpen(true)
      setActive(CREW_HISTORY_SEARCH_TAB_ID)
      if (beside) setDockedOpen(true)
      else setOverlayOpen(true)
      return
    }
    setOpen(false)
    if (activeRef.current === CREW_HISTORY_SEARCH_TAB_ID) setActive(returnToRef.current ?? fallbackTabId)
    returnToRef.current = null
  }, [isMobile, setActive, fallbackTabId, beside, setDockedOpen, setOverlayOpen, closeReplyThread])

  return {
    historySearchOpen: open && !isMobile,
    // The tab body stays mounted behind another tab or a hidden panel; only
    // while it is on screen does the search own Escape.
    historySearchOnScreen: open && !isMobile && panelShown && activeTabId === CREW_HISTORY_SEARCH_TAB_ID,
    historySearchHost: isMobile ? null : host,
    setHistorySearchHost: setHost,
    onHistorySearchOpenChange: onOpenChange,
  }
}
