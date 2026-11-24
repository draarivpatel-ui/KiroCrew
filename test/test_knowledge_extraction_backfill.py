"""A folder file whose chunks were all stored with no extraction is read again once.

An extraction outage stores chunks with no entities and no summary, and the file's
row is written ``done`` under its content hash, so an unchanged file would never be
read again. The first sweep with a pool releases those files, and only those, and
stamps the source so a file whose chunks still extract to nothing is not re-read on
every later sweep.
"""

from __future__ import annotations

import json

import pytest

from kiro_crew.knowledge.chunker import HeadingAwareChunker
from kiro_crew.knowledge.extractor import EntityExtractor
from kiro_crew.knowledge.folder_watcher import FolderWatcher
from kiro_crew.knowledge.ingestion import IngestionPipeline
from kiro_crew.knowledge.readers import FileReader
from kiro_crew.knowledge.store import KnowledgeStore

#: The stamp a checked source carries (``folder_extraction_backfill.EXTRACTION_BACKFILL_KEY``).
EXTRACTION_BACKFILL_KEY = "extraction_backfill"

GOOD_REPLY = json.dumps(
    {
        "title": "Billing storage",
        "entities": [{"name": "DynamoDB", "type": "technology", "description": "db"}],
        "relations": [],
        "category": "design_doc",
        "summary": "Billing stores invoices in DynamoDB.",
    }
)


class _Pool:
    def __init__(self, reply: str):
        self.reply = reply
        self.batch_prompts: list[str] = []

    async def send_batch(self, prompts, timeout=60.0):
        self.batch_prompts.extend(prompts)
        return [self.reply for _ in prompts]

    async def send(self, prompt, timeout=60.0):
        return ""


@pytest.fixture
def kstore(tmp_path):
    store = KnowledgeStore(str(tmp_path / "knowledge.db"))
    yield store
    store.close()


def _pipeline(store, pool) -> IngestionPipeline:
    return IngestionPipeline(
        store=store,
        extractor=EntityExtractor(pool=pool),
        chunker=HeadingAwareChunker(),
        reader=FileReader(),
        embedder=None,
    )


def _source(store, source_id: str) -> dict:
    return dict(store.db.execute("SELECT * FROM sources WHERE id = ?", (source_id,)).fetchone())


def _summaries(store, source_id: str) -> list[str]:
    return [
        r["summary"] or ""
        for r in store.db.execute(
            "SELECT summary FROM items WHERE source_id = ? AND status = 'active'", (source_id,)
        ).fetchall()
    ]


async def _scan(store, source_id: str, pool) -> None:
    await FolderWatcher(store, _pipeline(store, pool)).scan_source(_source(store, source_id))


@pytest.mark.asyncio
async def test_an_outage_file_is_read_again_once_and_extracted_files_are_left(kstore, tmp_path):
    folder = tmp_path / "docs"
    folder.mkdir()
    (folder / "good.md").write_text("# Good\n\nGOOD-FILE-TEXT is here.\n")
    source_id = kstore.add_source("docs", "local_folder", str(folder))
    await _scan(kstore, source_id, _Pool(GOOD_REPLY))

    # The outage: the new file's chunks get no usable reply.
    (folder / "outage.md").write_text("# Outage\n\nOUTAGE-FILE-TEXT is here.\n")
    await _scan(kstore, source_id, _Pool("not json"))
    assert "" in _summaries(kstore, source_id)

    # A database written before this build carries no stamp.
    kstore.merge_source_properties(source_id, remove_keys=(EXTRACTION_BACKFILL_KEY,))

    pool = _Pool(GOOD_REPLY)
    await _scan(kstore, source_id, pool)

    assert any("OUTAGE-FILE-TEXT" in p for p in pool.batch_prompts)
    assert not any("GOOD-FILE-TEXT" in p for p in pool.batch_prompts)
    assert "" not in _summaries(kstore, source_id)
    row = kstore.db.execute(
        "SELECT status, content_hash FROM folder_file_state WHERE file_path = ?",
        (str(folder / "outage.md"),),
    ).fetchone()
    assert row["status"] == "done" and row["content_hash"]

    # Stamped: a file that still extracts to nothing is not re-read every sweep.
    (folder / "nothing.md").write_text("# Nothing\n\nNOTHING-FILE-TEXT is here.\n")
    await _scan(kstore, source_id, _Pool("not json"))
    later = _Pool(GOOD_REPLY)
    await _scan(kstore, source_id, later)
    assert later.batch_prompts == []


@pytest.mark.asyncio
async def test_no_pool_leaves_the_source_unstamped(kstore, tmp_path):
    folder = tmp_path / "docs"
    folder.mkdir()
    (folder / "a.md").write_text("# A\n\nA-FILE-TEXT is here.\n")
    source_id = kstore.add_source("docs", "local_folder", str(folder))

    await _scan(kstore, source_id, None)
    props = json.loads(_source(kstore, source_id)["properties"] or "{}")
    assert EXTRACTION_BACKFILL_KEY not in props

    # The first sweep that can extract re-reads the file.
    pool = _Pool(GOOD_REPLY)
    await _scan(kstore, source_id, pool)
    assert any("A-FILE-TEXT" in p for p in pool.batch_prompts)
    assert "" not in _summaries(kstore, source_id)


@pytest.mark.asyncio
async def test_a_file_with_an_archived_chunk_is_not_read_again(kstore, tmp_path):
    folder = tmp_path / "docs"
    folder.mkdir()
    (folder / "old.md").write_text("# Old\n\nARCHIVED-FILE-TEXT is here.\n")
    source_id = kstore.add_source("docs", "local_folder", str(folder))
    await _scan(kstore, source_id, _Pool("not json"))
    kstore.merge_source_properties(source_id, remove_keys=(EXTRACTION_BACKFILL_KEY,))
    kstore.db.execute("UPDATE items SET status = 'archived' WHERE source_id = ?", (source_id,))
    kstore.db.commit()

    pool = _Pool(GOOD_REPLY)
    await _scan(kstore, source_id, pool)

    assert pool.batch_prompts == []
    assert _summaries(kstore, source_id) == []
