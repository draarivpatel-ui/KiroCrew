"""One-time re-read of folder files whose chunks were stored with no extraction.

An extraction call that fails (a refused worker, a timeout, an empty reply)
stores its chunk with no entities and no summary, and the folder watcher then
writes the file ``done`` under its content hash. An unchanged file is never read
again, so those chunks stay empty for good: a stretch of refused extraction
workers leaves whole folders searchable by text but missing from the graph, with
nothing on the Knowledge page to say so.

:func:`release_unextracted_files` finds the ``done`` files of one folder source
whose every chunk has no summary and no entity mention, and clears their bytes
hash. A ``done`` row with an empty hash is the shape the watcher already re-reads
(it fails both unchanged checks in the scan), so the same sweep re-ingests those
files through the normal path, under its chunk budget, with nothing else touched.

It runs once per source: the ``EXTRACTION_BACKFILL_KEY`` stamp on the source's
properties, written in the same transaction, stops later sweeps from picking a
file again whose chunks still extract to nothing.
"""

from __future__ import annotations

import json
import logging

from .store_parts.source_rows import _without_sync_status

logger = logging.getLogger(__name__)

#: Set on a folder source's properties once its files were checked.
EXTRACTION_BACKFILL_KEY = "extraction_backfill"
_EXTRACTION_BACKFILL_VERSION = 1

# SQLite's default host-parameter limit is 999 on older builds.
_ID_BATCH = 500


def needs_extraction_backfill(props: dict) -> bool:
    """Whether this source's files have not been checked yet."""
    return not props.get(EXTRACTION_BACKFILL_KEY)


def _extracted_ids(db, ids: list[str]) -> tuple[set[str], set[str]]:
    """``(present, extracted)`` among *ids*: active rows, and active rows with a
    summary or at least one entity mention."""
    present: set[str] = set()
    extracted: set[str] = set()
    for start in range(0, len(ids), _ID_BATCH):
        batch = ids[start : start + _ID_BATCH]
        marks = ",".join("?" * len(batch))
        for row in db.execute(
            f"SELECT i.id, (COALESCE(i.summary, '') != '' OR EXISTS "  # noqa: S608
            f"(SELECT 1 FROM mentions m WHERE m.item_id = i.id)) AS has_extraction "
            f"FROM items i WHERE i.status = 'active' AND i.id IN ({marks})",
            batch,
        ).fetchall():
            present.add(row["id"])
            if row["has_extraction"]:
                extracted.add(row["id"])
    return present, extracted


def release_unextracted_files(store, source_id: str) -> int:
    """Clear the bytes hash of every ``done`` file whose chunks all lack an
    extraction, and stamp the source checked. Returns the files released.

    One ``BEGIN IMMEDIATE``: the pick, the release and the stamp land together,
    so a crash leaves either nothing done or a source whose released files the
    next sweep still re-reads. Synchronous and takes the write lock, so an
    event-loop caller hands it to ``asyncio.to_thread``.

    shortcut: a file whose chunks truly name nothing is re-read once too, and a
    re-read during another outage stores empty chunks again with the stamp
    already set; recording failed calls per chunk (#19789) is what retries those.
    """
    db = store.db
    db.execute("BEGIN IMMEDIATE")
    try:
        src = db.execute("SELECT properties FROM sources WHERE id = ?", (source_id,)).fetchone()
        if src is None:
            db.execute("COMMIT")
            return 0
        try:
            props = json.loads(src["properties"] or "{}")
        except (ValueError, TypeError, RecursionError):
            props = {}
        if not isinstance(props, dict) or not needs_extraction_backfill(props):
            db.execute("COMMIT")
            return 0

        rows = db.execute(
            "SELECT file_path, item_ids FROM folder_file_state "
            "WHERE source_id = ? AND status = 'done' AND COALESCE(content_hash, '') != ''",
            (source_id,),
        ).fetchall()
        groups: dict[str, list[str]] = {}
        for row in rows:
            try:
                ids = json.loads(row["item_ids"] or "[]")
            except (ValueError, TypeError, RecursionError):
                continue
            if isinstance(ids, list) and ids and all(isinstance(i, str) for i in ids):
                groups[row["file_path"]] = ids
        present, extracted = _extracted_ids(db, sorted({i for ids in groups.values() for i in ids}))
        # Every item still active and none extracted. A file with a missing or
        # archived item is left alone: a re-read would replace an archived item
        # with an active one and make text the user excluded searchable again.
        released = [
            fp
            for fp, ids in groups.items()
            if all(i in present and i not in extracted for i in ids)
        ]
        db.executemany(
            "UPDATE folder_file_state SET content_hash = '' "
            "WHERE source_id = ? AND file_path = ?",
            [(source_id, fp) for fp in released],
        )
        props[EXTRACTION_BACKFILL_KEY] = _EXTRACTION_BACKFILL_VERSION
        db.execute(
            "UPDATE sources SET properties = ? WHERE id = ? AND properties = ?",
            (_without_sync_status(json.dumps(props)), source_id, src["properties"]),
        )
        db.execute("COMMIT")
    except Exception:
        db.execute("ROLLBACK")
        raise
    if released:
        logger.info(
            "Knowledge source %s: %d file(s) had no entities or summaries in any "
            "chunk; they are read again in this sweep",
            source_id,
            len(released),
        )
    return len(released)
