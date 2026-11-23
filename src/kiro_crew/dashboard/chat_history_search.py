"""One chat's history search window: find older messages without loading them.

``GET /api/chat/slots/{slot}/history/search`` walks the slot's transcript from the
newest row back, one indexed page at a time (``read_messages_chained_page``), and
lists the user and assistant messages that match the text query, the date range
and the attachment kind. Each reply scans at most ``SCAN_BUDGET_ROWS`` rows and
says where it stopped (``next_before``), so a long history is searched in steps
and never read whole by one request.

``GET /api/chat/slots/{slot}/history/around`` reads one bounded range of the same
rows, prepared for display the way the slot detail read prepares them, so the
dashboard can preview a hit with the messages around it without touching the
chat's own loaded window.

Both are per-slot routes: the slot-ownership checkpoint decides an app caller
(owner app only), and the dashboard's own auth admits the person.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Callable
from datetime import datetime
from typing import Any, TypeVar

from aiohttp import web

from kiro_crew import history_search
from kiro_crew.dashboard.chat_utils import slot_history_key
from kiro_crew.dashboard.chat_utils_display import _prepare_messages
from kiro_crew.dashboard.display_floor import clip_to_floor, read_display_floor
from kiro_crew.dashboard.handlers.sessions import message_hits, message_query
from kiro_crew.dashboard.slot_ownership import (
    deny_app_slot_access,
    is_member_thread,
    slot_not_found,
)
from kiro_crew.dashboard.state import DashboardState
from kiro_crew.dashboard.system_notices import is_speech_row
from kiro_crew.dashboard.transcript_snapshot import SNAPSHOT_ATTEMPTS
from kiro_crew.history import SEARCH_MIN_CHARS
from kiro_crew.history_projection import TranscriptRevisionChanged
from kiro_crew.messaging.outbound_files import (
    is_remote_destination,
    iter_local_refs,
    local_destination,
)
from kiro_crew.security import redact
from kiro_crew.validation import sanitize_string

logger = logging.getLogger(__name__)

#: Rows decoded per indexed page read while the search walks back.
SCAN_PAGE_ROWS = 200
#: Most rows one search reply looks at; ``next_before`` resumes the walk.
SCAN_BUDGET_ROWS = 4000
#: Hits per reply, by default and at most.
DEFAULT_HITS = 30
MAX_HITS = 50
#: Most rows one ``around`` read returns.
MAX_AROUND_ROWS = 80
#: Characters of a filter-only hit's excerpt (no text query to anchor on).
PLAIN_SNIPPET_MAX = 200
#: Thumbnail paths listed per hit; ``image_count`` still counts them all.
MAX_THUMBS = 4
#: The roles a person reads as messages; tool and system rows never match.
_ROLES = frozenset({"user", "assistant"})
#: ``kind`` values: every message, one with an attached file, one with a picture,
#: one with a web link.
KINDS = ("", "files", "images", "links")
_ATTACHED_FILE_RE = re.compile(r"\[attached_file \d+\] (\S+)")
_IMAGE_EXT_RE = re.compile(r"\.(png|jpe?g|gif|webp|bmp|svg)$", re.IGNORECASE)
_URL_RE = re.compile(r"https?://[^\s<>()\[\]|`]+")
#: The label and the URL both stop at ``[``, the one character a match starts
#: at, so a run of ``[`` or of ``[a](https://`` is scanned once, not once per ``[``.
_MD_LINK_RE = re.compile(r"\[([^\[\]\n]*)\]\((https?://[^\s()\[\]]+)\)")
#: Markdown punctuation a snippet drops: table pipes and rules, headings,
#: emphasis, list markers, quote markers and code fences. Linear on any input:
#: the line-start blanks are ``[ \t]*`` (one line, read once), and a table rule
#: starts only at a pipe or at the first dash of a run (``(?<!-)``), so no
#: whitespace or dash run is re-read from each of its characters.
_MD_NOISE_RE = re.compile(
    r"(?m)^[ \t]*(?:#{1,6}\s+|>\s?|[-*+]\s+(?=\S))"
    r"|(?:\|[ \t]*)?(?<!-):?-{3,}:?\s*(?=\||$)|[|`]|\*\*|__|~~"
)
#: Longest URL a snippet keeps whole; a longer one shows its host only.
URL_SNIPPET_MAX = 40
_BAD = object()
T = TypeVar("T")


def _read_settled(read: Callable[..., T], *args: Any, **kwargs: Any) -> T:
    """``read(*args, **kwargs)``, run again from a fresh probe when a write moved
    the transcript under it, at most ``SNAPSHOT_ATTEMPTS`` times in all (the slot
    detail read's bound); the last attempt's ``TranscriptRevisionChanged`` is
    raised. Blocking IO, off the loop."""
    for attempt in range(1, SNAPSHOT_ATTEMPTS):
        try:
            return read(*args, **kwargs)
        except TranscriptRevisionChanged:
            logger.debug("history read moved (attempt %d/%d); retrying", attempt, SNAPSHOT_ATTEMPTS)
    return read(*args, **kwargs)


def _bad(code: str, error: str) -> web.Response:
    return web.json_response({"error": error, "code": code}, status=400)


def _epoch(raw: str) -> float | None | object:
    raw = raw.strip()
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        return _BAD
    if value != value or value in (float("inf"), float("-inf")) or value < 0:
        return _BAD
    return value


def _int(raw: str | None) -> int | None | object:
    if raw is None or raw.strip() == "":
        return None
    try:
        value = int(raw)
    except ValueError:
        return _BAD
    return _BAD if value < 0 else value


def _row_epoch(ts: object) -> float | None:
    if not isinstance(ts, str) or not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def row_files(msg: dict) -> list[str]:
    """The files attached to *msg*, the way the chat's own renderer reads them."""
    meta = msg.get("meta")
    files = meta.get("files") if isinstance(meta, dict) else None
    if isinstance(files, list):
        listed = [f for f in files if isinstance(f, str) and f]
        if listed:
            return listed
    content = msg.get("content")
    return _ATTACHED_FILE_RE.findall(content) if isinstance(content, str) else []


def row_images(msg: dict, files: list[str]) -> list[str]:
    """Local pictures *msg* shows: attached image files, then inline images."""
    # Absolute local paths only: a URL here would make the panel load a remote
    # picture with no consent, so a "file" that is a link is never a thumbnail.
    images = [
        str(path)
        for f in files
        if _IMAGE_EXT_RE.search(f)
        and (path := local_destination(f)) is not None
        and not is_remote_destination(str(path))
    ]
    content = msg.get("content")
    if isinstance(content, str) and "![" in content:
        try:
            # shortcut: remote (http) images are not counted, since the window has
            # no consent to load them; count them too if a reader asks for it.
            images.extend(
                str(path)
                for ref in iter_local_refs(content)
                if (path := local_destination(ref.dest)) is not None
                and not is_remote_destination(str(path))
                and str(path) not in images
            )
        except Exception:
            logger.debug("history search: image scan failed", exc_info=True)
    return images


def readable_text(content: str) -> str:
    """*content* without its attachment markers and local image markup.

    The window shows pictures and files as badges, so their paths would only
    repeat them, and a query should match what the person wrote, not a path.
    """
    text = _ATTACHED_FILE_RE.sub("", content)
    if "![" not in text:
        return text
    try:
        refs = iter_local_refs(text)
    except Exception:
        logger.debug("history search: image scan failed", exc_info=True)
        return text
    for ref in reversed(refs):
        text = text[: ref.start] + text[ref.end :]
    return text


def row_links(text: str) -> list[str]:
    """The web links *text* carries, in order."""
    return _URL_RE.findall(text)


def _short_url(match: re.Match) -> str:
    url = match.group(0)
    if len(url) <= URL_SNIPPET_MAX:
        return url
    host = url.split("://", 1)[1].split("/", 1)[0]
    return host + "/…"


def snippet_text(text: str) -> str:
    """*text* as a person reads it: link labels instead of markdown links, long
    URLs cut to their host, and table and emphasis markup dropped."""
    text = _MD_LINK_RE.sub(lambda m: m.group(1) or m.group(2), text)
    text = _URL_RE.sub(_short_url, text)
    return _MD_NOISE_RE.sub(" ", text)


def _plain_snippet(text: str) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= PLAIN_SNIPPET_MAX else flat[:PLAIN_SNIPPET_MAX] + "…"


def _hit(msg: dict, index: int, query: Any, kind: str) -> dict | None:
    """The hit *msg* makes at *index*, or None when a filter drops it.

    Only speech is searched (``is_speech_row``, the backend twin of what a chat
    draws as a message), so a hit is a message the chat itself shows.
    """
    role, content = msg.get("role"), msg.get("content")
    if role not in _ROLES or not isinstance(content, str):
        return None
    if not is_speech_row(role, content, msg.get("meta"), variants=msg.get("variants")):
        return None
    files = row_files(msg)
    images = row_images(msg, files)
    if kind == "files" and not files:
        return None
    if kind == "images" and not images:
        return None
    text = readable_text(content)
    links = row_links(text)
    if kind == "links" and not links:
        return None
    # The query matches what the message says, URLs whole; the excerpt is the
    # redacted text made readable. Redacted FIRST: shortening a URL drops the
    # scheme a credential pattern keys on.
    if query is not None and not history_search.needles_match_text(
        query.needles, text.casefold(), query.adjacency_floor
    ):
        return None
    shown = snippet_text(redact(text))
    if query is not None:
        found, _count = message_hits([{**msg, "content": shown}], query, _ROLES, max_hits=1)
        snippet = found[0]["snippet"] if found else _plain_snippet(shown)
    else:
        if not text.strip() and not files and not images:
            return None
        snippet = _plain_snippet(shown)
    hit: dict[str, Any] = {"index": index, "role": role, "snippet": snippet}
    if isinstance(msg.get("ts"), str):
        hit["ts"] = msg["ts"]
    meta = msg.get("meta")
    if isinstance(meta, dict) and isinstance(meta.get("mid"), str):
        hit["mid"] = meta["mid"]
    other_files = [f for f in files if not _IMAGE_EXT_RE.search(f)]
    if other_files:
        hit["file_count"] = len(other_files)
    if links:
        hit["link_count"] = len(links)
    if images:
        hit["image_count"] = len(images)
        hit["images"] = images[:MAX_THUMBS]
    return hit


def search_history(
    log: Any,
    key: str,
    *,
    query: Any,
    kind: str,
    since: float | None,
    until: float | None,
    before: int | None,
    limit: int,
    floor: str = "",
) -> dict[str, Any]:
    """Walk *key*'s rows newest first from *before*; blocking file IO, off the loop.

    Stops at *limit* hits, after ``SCAN_BUDGET_ROWS`` rows, at the transcript's
    first row, or at a page whose every dated row is older than *since* (rows are
    written in time order). ``next_before`` is the index the next reply resumes
    below, or None when nothing older is left to search.
    """
    hits: list[dict] = []
    probe = log.read_messages_chained_page(key, limit=0)
    total = probe.total
    cursor = total if before is None else min(before, total)
    scanned = 0
    later_users: set[tuple[str, str | None]] = set()
    while cursor > 0 and scanned < SCAN_BUDGET_ROWS:
        page = log.read_messages_chained_page(
            key, limit=min(SCAN_PAGE_ROWS, cursor), before=cursor, expected_revision=probe.revision
        )
        rows = page.messages
        start = page.next_before
        floor_reached = False
        if floor:
            rows, start, floor_reached = clip_to_floor(rows, start, floor)
        all_older = bool(rows)
        for offset in range(len(rows) - 1, -1, -1):
            index = start + offset
            msg = rows[offset]
            scanned += 1
            at = _row_epoch(msg.get("ts")) if isinstance(msg, dict) else None
            if at is None or since is None or at >= since:
                all_older = False
            if not isinstance(msg, dict):
                continue
            if msg.get("role") == "user" and isinstance(msg.get("content"), str):
                meta = msg.get("meta")
                meta = meta if isinstance(meta, dict) else {}
                content, mid = msg["content"], meta.get("mid")
                successor = meta.get("supersededBy")
                # Twin of groupDisplayItems.supersededSuccessorIdx: only a later
                # non-steer user row with the same text replaces this steer.
                # The id-less fallback covers the chat's queue-pop rows.
                if (
                    meta.get("steer") is True
                    and meta.get("steerState") == "superseded"
                    and isinstance(successor, str)
                    and successor
                    and ((content, successor) in later_users or (content, None) in later_users)
                ):
                    continue
                if not meta.get("steer") and (isinstance(mid, str) or not mid):
                    later_users.add((content, mid or None))
            if at is not None and (
                (until is not None and at >= until) or (since is not None and at < since)
            ):
                continue
            hit = _hit(msg, index, query, kind)
            if hit is None:
                continue
            hits.append(hit)
            if len(hits) >= limit:
                return {"hits": hits, "next_before": index or None, "total": total}
        cursor = start
        if floor_reached or (since is not None and all_older) or not rows:
            cursor = 0
    return {"hits": hits, "next_before": cursor or None, "total": total}


def read_around(
    log: Any,
    key: str,
    *,
    start: int,
    end: int,
    floor: str = "",
    speech_only: bool = False,
    mid: str | None = None,
) -> dict[str, Any] | None:
    """Rows ``[start, end)`` of *key*, clipped to the transcript; blocking IO.

    *speech_only* keeps only the messages a bot chat draws (``is_speech_row``).
    ``has_earlier`` is False at the first row or at the display floor.
    With *mid*, re-centre on that message in one pinned revision. Check the
    requested range first, then scan at most ``SCAN_BUDGET_ROWS`` recent rows.
    Return None if the message is not found or is behind the display floor.
    """
    probe = log.read_messages_chained_page(key, limit=0)
    total = probe.total
    width = end - start
    end = min(end, total)
    start = min(start, end)
    page = log.read_messages_chained_page(
        key, limit=end - start, before=end, expected_revision=probe.revision
    )
    if mid is not None:
        cursor, scanned = total, 0
        while True:
            index = None
            for offset, row in enumerate(page.messages):
                meta = row.get("meta") if isinstance(row, dict) else None
                if isinstance(meta, dict) and meta.get("mid") == mid:
                    index = page.next_before + offset
                    break
            if index is not None:
                start = max(0, index - width // 2)
                end = min(total, index + (width + 1) // 2)
                page = log.read_messages_chained_page(
                    key, limit=end - start, before=end, expected_revision=probe.revision
                )
                break
            if cursor <= 0 or scanned >= SCAN_BUDGET_ROWS:
                # shortcut: a moved hit outside the scan budget needs a fresh
                # search; add a resumable id lookup if that becomes common.
                return None
            limit = min(SCAN_PAGE_ROWS, cursor, SCAN_BUDGET_ROWS - scanned)
            page = log.read_messages_chained_page(
                key, limit=limit, before=cursor, expected_revision=probe.revision
            )
            scanned += limit
            cursor = page.next_before
    rows, first = page.messages, page.next_before
    reached = False
    if floor:
        rows, first, reached = clip_to_floor(rows, first, floor)
    last = first + len(rows)
    if speech_only:
        rows = [
            m
            for m in rows
            if isinstance(m, dict)
            and is_speech_row(
                m.get("role"), m.get("content"), m.get("meta"), variants=m.get("variants")
            )
        ]
    if mid is not None and not any(
        isinstance(m.get("meta"), dict) and m["meta"].get("mid") == mid for m in rows
    ):
        return None
    return {
        "rows": rows,
        "start": first,
        "end": last,
        "total": total,
        "has_earlier": first > 0 and not reached,
    }


def _slot_or_refusal(
    request: web.Request, operation: str
) -> tuple[Any, DashboardState] | web.Response:
    state: DashboardState = request.app["state"]
    name = request.match_info["slot"]
    slot = state._slots.get(name)
    if not slot:
        return slot_not_found()
    denied = deny_app_slot_access(request.get("app", ""), slot, name, operation)
    if denied is not None:
        return denied
    if not state.conversation_log:
        return web.json_response(
            {"error": "history is not available", "code": "history_unavailable"}, status=503
        )
    return slot, state


async def _floor(state: DashboardState, key: str) -> str:
    log = state.conversation_log
    if log is None or not key.startswith("cron:"):
        return ""
    return await asyncio.to_thread(read_display_floor, log, key)


async def api_chat_slot_history_search(request: web.Request) -> web.Response:
    """GET /api/chat/slots/{slot}/history/search — matching older messages, newest first.

    Query params, all optional, at least one of ``q`` / ``kind`` / ``since`` /
    ``until`` required (none answers an empty list):
      - ``q``: text, the session search's syntax (at least ``SEARCH_MIN_CHARS``)
      - ``kind``: ``files`` (an attached file), ``images`` (an image) or ``links``
        (a web link)
      - ``since`` / ``until``: epoch seconds; ``until`` is exclusive
      - ``before``: resume below this row index (a previous reply's ``next_before``)
      - ``limit``: hits per reply (default ``DEFAULT_HITS``, at most ``MAX_HITS``)

    Returns ``{hits: [{index, role, ts?, mid?, snippet, file_count?, link_count?,
    image_count?, images?}], next_before, total}``. Excerpts are redacted.
    """
    found = _slot_or_refusal(request, "chat.slot_history_search")
    if isinstance(found, web.Response):
        return found
    slot, state = found
    q = sanitize_string(request.query.get("q", "")).strip()[:256]
    kind = request.query.get("kind", "").strip()
    if kind not in KINDS:
        return _bad("invalid_kind", "kind must be files, images or links")
    since = _epoch(request.query.get("since", ""))
    until = _epoch(request.query.get("until", ""))
    if since is _BAD or until is _BAD:
        return _bad("invalid_time", "since and until must be times in seconds")
    before = _int(request.query.get("before"))
    limit = _int(request.query.get("limit"))
    if before is _BAD or limit is _BAD:
        return _bad("invalid_query_params", "before and limit must be whole numbers")
    hits_wanted = max(1, min(limit if isinstance(limit, int) else DEFAULT_HITS, MAX_HITS))
    query = message_query(q) if len(q) >= SEARCH_MIN_CHARS else None
    if query is not None and not query.needles:
        return web.json_response({"hits": [], "next_before": None, "total": 0})
    if query is None and not kind and since is None and until is None:
        return web.json_response({"hits": [], "next_before": None, "total": 0})
    key = slot_history_key(slot)
    floor = await _floor(state, key)
    try:
        body = await asyncio.to_thread(
            _read_settled,
            search_history,
            state.conversation_log,
            key,
            query=query,
            kind=kind,
            since=since if isinstance(since, float) else None,
            until=until if isinstance(until, float) else None,
            before=before if isinstance(before, int) else None,
            limit=hits_wanted,
            floor=floor,
        )
    except (OSError, TranscriptRevisionChanged):
        logger.warning("history search failed for %s", key, exc_info=True)
        return web.json_response(
            {"error": "could not read this chat's history", "code": "history_unreadable"},
            status=503,
        )
    return web.json_response(body)


async def api_chat_slot_history_around(request: web.Request) -> web.Response:
    """GET /api/chat/slots/{slot}/history/around?start=&end= — rows ``[start, end)``.

    Read only, for the search panel's preview. At most ``MAX_AROUND_ROWS`` rows;
    a wider range is cut from its start. Returns ``{messages, start, end, total,
    has_earlier}``, the messages prepared and redacted as the slot detail read
    sends them; in a bot chat only the messages its chat draws. Optional ``mid``
    re-centres the range on that message, or answers ``404 message_not_found``
    if it is absent from the bounded lookup or behind the display floor.
    """
    found = _slot_or_refusal(request, "chat.slot_history_around")
    if isinstance(found, web.Response):
        return found
    slot, state = found
    start = _int(request.query.get("start"))
    end = _int(request.query.get("end"))
    if not isinstance(start, int) or not isinstance(end, int) or end < start:
        return _bad("invalid_range", "start and end must be whole numbers, start <= end")
    mid = request.query.get("mid")
    if mid is not None and (not mid.strip() or len(mid) > 256 or sanitize_string(mid) != mid):
        return _bad("invalid_mid", "mid must be a nonempty message id of at most 256 characters")
    start = max(start, end - MAX_AROUND_ROWS)
    key = slot_history_key(slot)
    floor = await _floor(state, key)
    try:
        read = await asyncio.to_thread(
            _read_settled,
            read_around,
            state.conversation_log,
            key,
            start=start,
            end=end,
            floor=floor,
            speech_only=is_member_thread(slot),
            mid=mid,
        )
    except (OSError, TranscriptRevisionChanged):
        logger.warning("history preview read failed for %s", key, exc_info=True)
        return web.json_response(
            {"error": "could not read this chat's history", "code": "history_unreadable"},
            status=503,
        )
    if read is None:
        return web.json_response(
            {"error": "message not found; search again", "code": "message_not_found"}, status=404
        )
    messages = _prepare_messages(read["rows"], False, live_child="", workspace=slot.workspace)
    return web.json_response(
        {
            "messages": messages,
            "start": read["start"],
            "end": read["end"],
            "total": read["total"],
            "has_earlier": read["has_earlier"],
        }
    )


__all__ = [
    "KINDS",
    "MAX_AROUND_ROWS",
    "SCAN_BUDGET_ROWS",
    "api_chat_slot_history_around",
    "api_chat_slot_history_search",
    "read_around",
    "row_files",
    "row_images",
    "search_history",
]
