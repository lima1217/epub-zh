"""EPUB translation orchestration: inspect (dry-run), translate, and resume.

Pure orchestration without terminal UI (Rich) or direct ``os.environ`` reads;
callers supply ``translator``, ``cancel``, and ``on_event`` / ``on_progress``.
"""

from __future__ import annotations

import hashlib
import shutil
import tempfile
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path

from lxml import etree

from epub_zh.backmatter import reference_docs
from epub_zh.common import TranslationMode, atomic_write_bytes, validate_mode
from epub_zh.config import (
    DEFAULT_BATCH_CHARS,
    DEFAULT_BATCH_SIZE,
    DEFAULT_CONCURRENCY,
    ResolvedSettings,
)
from epub_zh.epub_io import (
    EpubPackage,
    pack_epub,
    state_dir_for,
    unpack_epub,
)
from epub_zh.jobs import (
    DocCompleted,
    JobEvent,
    JobFinished,
    JobProgress,
    JobStarted,
    JobState,
    ProgressUpdated,
)
from epub_zh.metadata import apply_output_metadata, output_title, read_title
from epub_zh.translate import BatchTranslator, Translator
from epub_zh.xhtml import (
    BlockUnit,
    apply_translations,
    collect_blocks,
    make_batches,
    needs_translation,
    parse_xhtml,
    serialize_xhtml,
)

ProgressCallback = Callable[[JobProgress], None]
EventCallback = Callable[[JobEvent], None]


class TranslationFailed(RuntimeError):
    """A doc failed; ``state.json`` / ``job.json`` records it so the job can be resumed."""

    def __init__(self, doc: str, cause: BaseException) -> None:
        super().__init__(f"Failed on {doc}: {cause}")
        self.doc = doc


class TranslationCancelled(RuntimeError):
    """The job was cancelled via its ``cancel`` event; progress is saved for resume."""


@dataclass(frozen=True)
class DocSummary:
    key: str
    block_count: int
    is_ref: bool


@dataclass(frozen=True)
class DryRunReport:
    source: Path
    mode: TranslationMode
    skip_refs: bool
    docs: tuple[DocSummary, ...]
    unique_blocks: int
    total_chars: int
    estimated_calls: int


@dataclass
class _DocWork:
    key: str
    path: Path
    tree: etree._ElementTree
    units: list[BlockUnit]
    text_ids: list[int] = field(default_factory=list)  # into the job-wide unique text list
    waiting: set[int] = field(default_factory=set)  # batch ids not yet returned


@dataclass
class _TranslationPlan:
    docs: list[Path]
    refs: set[Path]
    work: list[_DocWork]
    texts: list[str]
    batches: list[list[int]]
    original_title: str | None
    title_id: int | None
    summaries: tuple[DocSummary, ...]


def _rel_key(workdir: Path, doc: Path) -> str:
    return doc.resolve().relative_to(workdir.resolve()).as_posix()


def _default_workdir(source: Path, output: Path) -> Path:
    digest = hashlib.sha1(f"{source.resolve()}|{output.resolve()}".encode()).hexdigest()[:12]
    return state_dir_for(output) / f"work-{digest}"


def _parse_all(docs: list[Path]) -> dict[Path, tuple[etree._ElementTree, list[BlockUnit]]]:
    parsed: dict[Path, tuple[etree._ElementTree, list[BlockUnit]]] = {}
    for doc in docs:
        tree = parse_xhtml(str(doc))
        parsed[doc] = (tree, collect_blocks(tree.getroot()))
    return parsed


def _build_plan(
    workdir: Path,
    *,
    done_keys: set[str],
    skip_refs: bool,
    batch_chars: int,
    batch_size: int,
    include_title: bool,
    need_refs: bool,
) -> _TranslationPlan:
    """Shared planning core used by both dry-run inspection and real execution."""
    pkg = EpubPackage.open(workdir)
    docs = pkg.content_docs()
    parsed = _parse_all(docs)
    refs = (
        reference_docs(workdir, docs, {d: (t.getroot(), u) for d, (t, u) in parsed.items()})
        if need_refs
        else set()
    )

    texts: list[str] = []
    text_index: dict[str, int] = {}
    work: list[_DocWork] = []
    summaries: list[DocSummary] = []

    for doc in docs:
        key = _rel_key(workdir, doc)
        tree, all_units = parsed[doc]
        is_ref = doc.resolve() in refs
        summaries.append(DocSummary(key=key, block_count=len(all_units), is_ref=is_ref))
        if key in done_keys:
            continue
        units = [] if (skip_refs and is_ref) else all_units
        units = [u for u in units if needs_translation(u.source_text)]
        item = _DocWork(key=key, path=doc, tree=tree, units=units)
        for u in units:
            if u.source_text not in text_index:
                text_index[u.source_text] = len(texts)
                texts.append(u.source_text)
            item.text_ids.append(text_index[u.source_text])
        work.append(item)

    original_title = read_title(workdir) if include_title else None
    title_id: int | None = None
    if include_title and original_title and needs_translation(original_title):
        if original_title not in text_index:
            text_index[original_title] = len(texts)
            texts.append(original_title)
        title_id = text_index[original_title]

    batches = make_batches(texts, max_chars=batch_chars, max_items=batch_size)
    batch_of_text: dict[int, int] = {t: b for b, ids in enumerate(batches) for t in ids}
    for item in work:
        item.waiting = {batch_of_text[t] for t in item.text_ids}

    return _TranslationPlan(
        docs=docs,
        refs=refs,
        work=work,
        texts=texts,
        batches=batches,
        original_title=original_title,
        title_id=title_id,
        summaries=tuple(summaries),
    )


def inspect_epub(
    *,
    source: Path,
    mode: str,
    skip_refs: bool = False,
    batch_size: int | None = None,
    batch_chars: int | None = None,
) -> DryRunReport:
    """Parse-only inspection: unpack to a temp dir, return a typed report, leave no state."""
    validated_mode = validate_mode(mode)
    batch_size = batch_size or DEFAULT_BATCH_SIZE
    batch_chars = batch_chars or DEFAULT_BATCH_CHARS
    source = source.resolve()
    tmp = Path(tempfile.mkdtemp(prefix="epub-zh-dry-"))
    try:
        unpack_epub(source, tmp)
        plan = _build_plan(
            tmp,
            done_keys=set(),
            skip_refs=skip_refs,
            batch_chars=batch_chars,
            batch_size=batch_size,
            include_title=False,
            need_refs=True,
        )
        return DryRunReport(
            source=source,
            mode=validated_mode,
            skip_refs=skip_refs,
            docs=plan.summaries,
            unique_blocks=len(plan.texts),
            total_chars=sum(map(len, plan.texts)),
            estimated_calls=len(plan.batches),
        )
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# Backward-compatible name for callers/tests expecting run_dry_run.
run_dry_run = inspect_epub


def run_translate(
    *,
    source: Path,
    output: Path,
    mode: str,
    settings: ResolvedSettings,
    skip_refs: bool = False,
    translator: BatchTranslator | None = None,
    session_id: str | None = None,
    state_path: Path | None = None,
    job_id: str | None = None,
    filename: str | None = None,
    created: float | None = None,
    cancel: threading.Event | None = None,
    on_progress: ProgressCallback | None = None,
    on_event: EventCallback | None = None,
) -> Path:
    """Fresh translation job. ``settings.api_key`` must be set unless ``translator`` is provided."""
    validated_mode = validate_mode(mode)
    source = source.resolve()
    output = output.resolve()
    api_key = settings.api_key
    if translator is None and not api_key:
        raise ValueError("api_key is required for translation")

    workdir = _default_workdir(source, output)
    unpack_epub(source, workdir)
    resolved_state_path = (state_path or (state_dir_for(output) / "state.json")).resolve()
    state = JobState(
        source=str(source),
        output=str(output),
        mode=validated_mode,
        model=settings.model,
        base_url=settings.base_url or "",
        workdir=str(workdir),
        batch_size=settings.batch_size,
        batch_chars=settings.batch_chars,
        temperature=settings.temperature,
        skip_refs=skip_refs,
        phase="running",
        job_id=job_id,
        filename=filename,
        created=created,
    )
    state.save(resolved_state_path)
    return _run_job(
        state=state,
        state_path=resolved_state_path,
        api_key=api_key or "",
        concurrency=settings.concurrency,
        translator=translator,
        session_id=session_id,
        cancel=cancel,
        on_progress=on_progress,
        on_event=on_event,
    )


def run_resume(
    *,
    state_path: Path,
    api_key: str,
    concurrency: int = DEFAULT_CONCURRENCY,
    translator: BatchTranslator | None = None,
    session_id: str | None = None,
    cancel: threading.Event | None = None,
    on_progress: ProgressCallback | None = None,
    on_event: EventCallback | None = None,
) -> Path:
    """Resume from ``state.json`` / ``job.json``. Job params come from state; the key
    and concurrency (which don't change the output) are passed in."""
    if translator is None and not api_key:
        raise ValueError("api_key is required for resume")
    state_path = state_path.resolve()
    state = JobState.load(state_path)
    workdir = Path(state.workdir)
    if not workdir.exists():
        raise FileNotFoundError(f"Workdir missing for resume: {workdir}")
    return _run_job(
        state=state,
        state_path=state_path,
        api_key=api_key,
        concurrency=concurrency,
        translator=translator,
        session_id=session_id,
        cancel=cancel,
        on_progress=on_progress,
        on_event=on_event,
    )


def _run_job(
    *,
    state: JobState,
    state_path: Path,
    api_key: str,
    concurrency: int = DEFAULT_CONCURRENCY,
    translator: BatchTranslator | None = None,
    session_id: str | None = None,
    cancel: threading.Event | None = None,
    on_progress: ProgressCallback | None = None,
    on_event: EventCallback | None = None,
) -> Path:
    """Translate every pending doc and persist checkpoints atomically per finished doc."""
    source = Path(state.source)
    output = Path(state.output)
    workdir = Path(state.workdir)

    done_before = set(state.completed_docs)
    plan = _build_plan(
        workdir,
        done_keys=done_before,
        skip_refs=state.skip_refs,
        batch_chars=state.batch_chars,
        batch_size=state.batch_size,
        include_title=state.title_zh is None,
        need_refs=state.skip_refs,
    )

    state.total_docs = len(plan.docs)
    state.phase = "running"
    state.failed_doc = None
    state.error = None
    state.save(state_path)

    def emit(event: JobEvent) -> None:
        if on_event is not None:
            on_event(event)

    def check_cancelled() -> None:
        if cancel is not None and cancel.is_set():
            state.phase = "cancelled"
            state.failed_doc = None
            state.error = None
            state.save(state_path)
            raise TranslationCancelled()

    emit(
        JobStarted(
            source=source,
            output=output,
            mode=validate_mode(state.mode),
            docs_total=len(plan.docs),
            docs_pending=len(plan.work),
            refs_skipped=len(plan.refs),
            blocks_total=len(plan.texts),
            batches_total=len(plan.batches),
            concurrency=concurrency,
        )
    )

    resolved_session_id = session_id or hashlib.sha1(str(output).encode()).hexdigest()
    active_translator: BatchTranslator = translator or Translator(
        api_key=api_key,
        base_url=state.base_url or None,
        model=state.model,
        temperature=state.temperature,
        session_id=resolved_session_id,
    )

    results: list[str] = [""] * len(plan.texts)
    prior = len(done_before & {_rel_key(workdir, d) for d in plan.docs})
    blocks_done = 0

    def report(batch_blocks: int = 0) -> None:
        if plan.texts:
            share = blocks_done / len(plan.texts)
            fraction = (prior + (len(plan.docs) - prior) * share) / len(plan.docs)
        else:
            fraction = len(state.completed_docs) / len(plan.docs) if plan.docs else 1.0
        snap = JobProgress(
            docs_done=len(state.completed_docs),
            docs_total=len(plan.docs),
            blocks_done=blocks_done,
            blocks_total=len(plan.texts),
            fraction=min(fraction, 1.0),
        )
        emit(ProgressUpdated(progress=snap, batch_blocks=batch_blocks))
        if on_progress is not None:
            on_progress(snap)

    def finish(item: _DocWork) -> None:
        if item.units:
            apply_translations(item.units, [results[t] for t in item.text_ids], state.mode)
            atomic_write_bytes(item.path, serialize_xhtml(item.tree))
        state.completed_docs.append(item.key)
        state.save(state_path)
        emit(
            DocCompleted(
                doc_key=item.key,
                docs_done=len(state.completed_docs),
                docs_total=len(plan.docs),
            )
        )

    pending: list[_DocWork] = []
    for item in plan.work:
        if item.waiting:
            pending.append(item)
        else:
            finish(item)  # nothing to translate (empty, skipped, or numbers only)

    report(0)
    check_cancelled()

    if plan.batches:
        executor = ThreadPoolExecutor(
            max_workers=max(1, concurrency), thread_name_prefix="epub-zh-api"
        )
        try:
            futures: dict[Future[list[str]], int] = {
                executor.submit(
                    active_translator.translate_batch, [plan.texts[i] for i in ids]
                ): b
                for b, ids in enumerate(plan.batches)
            }
            for fut in as_completed(futures):
                b = futures[fut]
                try:
                    translated = fut.result()
                except Exception as exc:  # noqa: BLE001 — persist failure for resume
                    key = next(
                        (item.key for item in pending if b in item.waiting), "(book title)"
                    )
                    state.phase = "failed"
                    state.failed_doc = key
                    state.error = str(exc)
                    state.save(state_path)
                    raise TranslationFailed(key, exc) from exc
                for i, text in zip(plan.batches[b], translated, strict=True):
                    results[i] = text
                if plan.title_id is not None and plan.title_id in plan.batches[b]:
                    state.title_zh = results[plan.title_id]
                    state.save(state_path)
                blocks_done += len(plan.batches[b])
                still: list[_DocWork] = []
                for item in pending:
                    item.waiting.discard(b)
                    if item.waiting:
                        still.append(item)
                    else:
                        finish(item)
                pending = still
                report(len(plan.batches[b]))
                check_cancelled()
        finally:
            # On failure / cancel: drop queued batches; in-flight calls finish in the background.
            executor.shutdown(wait=False, cancel_futures=True)

    check_cancelled()
    state.output_title = (
        output_title(plan.original_title, state.title_zh, state.mode) or state.output_title
    )
    apply_output_metadata(workdir, title=state.output_title, mode=state.mode)
    pack_epub(workdir, output)
    state.phase = "done"
    state.failed_doc = None
    state.error = None
    state.save(state_path)
    emit(JobFinished(output=output))
    return state_path
