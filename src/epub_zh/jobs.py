"""Unified durable translation job state, explicit lifecycle phases, and progress events.

Single source of truth for both CLI (``state.json``) and Web (``job.json``).
"""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Literal

from epub_zh.common import TranslationMode, atomic_write_text, safe_filename, validate_mode
from epub_zh.config import DEFAULT_BATCH_CHARS, DEFAULT_BATCH_SIZE, DEFAULT_TEMPERATURE
from epub_zh.epub_io import state_dir_for
from epub_zh.metadata import MODE_LABEL

JobPhase = Literal["queued", "running", "cancelled", "failed", "done"]
_VALID_PHASES: frozenset[str] = frozenset({"queued", "running", "cancelled", "failed", "done"})
JOB_ID_RE = re.compile(r"^[0-9a-f]{12}$")
RESTART_INTERRUPTED_ERROR = "服务重启前未完成，可点“继续”"


@dataclass(frozen=True)
class JobProgress:
    """Snapshot passed to progress observers after each finished API batch."""

    docs_done: int
    docs_total: int
    blocks_done: int  # unique blocks translated in this run
    blocks_total: int  # unique blocks to translate in this run
    fraction: float  # whole-job progress, 0..1 (counts docs finished in earlier runs)


@dataclass(frozen=True)
class JobStarted:
    source: Path
    output: Path
    mode: TranslationMode
    docs_total: int
    docs_pending: int
    refs_skipped: int
    blocks_total: int
    batches_total: int
    concurrency: int


@dataclass(frozen=True)
class ProgressUpdated:
    progress: JobProgress
    batch_blocks: int = 0


@dataclass(frozen=True)
class DocCompleted:
    doc_key: str
    docs_done: int
    docs_total: int


@dataclass(frozen=True)
class JobFinished:
    output: Path


JobEvent = JobStarted | ProgressUpdated | DocCompleted | JobFinished


@dataclass
class JobState:
    source: str
    output: str
    mode: str
    model: str
    base_url: str
    workdir: str
    completed_docs: list[str] = field(default_factory=list)
    failed_doc: str | None = None
    error: str | None = None
    batch_size: int = DEFAULT_BATCH_SIZE  # max blocks per API call
    total_docs: int | None = None  # None in legacy state files from before this field
    batch_chars: int = DEFAULT_BATCH_CHARS  # target source characters per API call
    temperature: float = DEFAULT_TEMPERATURE  # sampling temperature for LLM calls
    skip_refs: bool = False  # leave bibliography / index docs untranslated
    title_zh: str | None = None  # model's translation of dc:title
    output_title: str | None = None  # title written into the translated EPUB
    phase: JobPhase | None = None  # explicit lifecycle phase (None in pre-phase state files)
    job_id: str | None = None
    filename: str | None = None
    created: float | None = None

    def effective_phase(self) -> JobPhase:
        """Return explicit phase when recorded, else infer for legacy ``state.json`` files."""
        if self.phase in _VALID_PHASES:
            return self.phase
        if self.failed_doc:
            return "failed"
        out = Path(self.output)
        all_done = self.total_docs is None or len(self.completed_docs) >= self.total_docs
        if all_done and out.is_file():
            return "done"
        return "running"

    def normalize_after_restart(self) -> JobState:
        """Normalize persisted state when a server process boots after shutdown/crash."""
        phase = self.effective_phase()
        out_exists = Path(self.output).is_file()
        if phase == "done" and out_exists and self.failed_doc is None:
            self.phase = "done"
            self.error = None
        elif phase == "cancelled":
            self.phase = "cancelled"
            self.error = None
        elif phase == "failed":
            self.phase = "failed"
            self.error = self.error or RESTART_INTERRUPTED_ERROR
        else:
            # Was queued/running when the process exited (or marked done without output file).
            self.phase = "failed"
            self.error = self.error or RESTART_INTERRUPTED_ERROR
        return self

    def can_resume(self) -> bool:
        return self.effective_phase() in {"failed", "cancelled"}

    def can_cancel(self) -> bool:
        return self.effective_phase() in {"queued", "running"}

    def download_name(self) -> str:
        """``梦想机器.epub`` / ``梦想机器（中英对照）.epub``; before the title is known,
        the upload's name plus ``（中文版）`` / ``（中英对照）``."""
        if self.output_title:
            return f"{safe_filename(self.output_title)}.epub"
        raw_name = self.filename or Path(self.source).name
        stem = raw_name[:-5] if raw_name.lower().endswith(".epub") else raw_name
        return f"{safe_filename(stem)}（{MODE_LABEL.get(self.mode, '中文版')}）.epub"

    def status_line(self) -> str:
        """One-line progress summary for ``epub-zh status`` / monitoring."""
        total = "?" if self.total_docs is None else str(self.total_docs)
        done = len(self.completed_docs)
        phase = self.effective_phase()
        if phase == "failed":
            if self.failed_doc:
                return f"failed {done}/{total} on {self.failed_doc}: {self.error}"
            return f"failed {done}/{total}: {self.error}"
        if phase == "done":
            return f"complete {done}/{total} -> {Path(self.output)}"
        if phase == "cancelled":
            return f"cancelled {done}/{total}"
        if phase == "queued":
            return f"queued {done}/{total}"
        return f"running {done}/{total}"

    def save(self, path: Path) -> None:
        payload = json.dumps(asdict(self), ensure_ascii=False, indent=2)
        atomic_write_text(path, payload)

    @classmethod
    def load(cls, path: Path) -> JobState:
        data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
        known = set(cls.__dataclass_fields__)
        filtered = {k: v for k, v in data.items() if k in known}
        if "mode" in filtered:
            filtered["mode"] = validate_mode(str(filtered["mode"]))
        return cls(**filtered)

    @classmethod
    def load_legacy_web_job(cls, job_dir: Path) -> JobState | None:
        """Read a pre-unification web job directory (``meta.json`` + optional ``state.json``)."""
        meta_path = job_dir / "meta.json"
        if not meta_path.is_file():
            return None
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            job_id = str(meta["id"])
            filename = str(meta["filename"])
            mode = validate_mode(str(meta["mode"]))
            created = float(meta["created"])
            skip_refs = bool(meta.get("skip_refs", False))
        except (OSError, ValueError, KeyError, TypeError):
            return None
        if not JOB_ID_RE.match(job_id) or job_dir.name != job_id:
            return None

        output = job_dir / "output.epub"
        legacy_state_path = state_dir_for(output) / "state.json"
        if legacy_state_path.is_file():
            try:
                state = cls.load(legacy_state_path)
                state.job_id = job_id
                state.filename = filename
                state.created = created
                state.skip_refs = skip_refs
                return state.normalize_after_restart()
            except (OSError, ValueError, TypeError):
                pass

        state = cls(
            source=str(job_dir / "source.epub"),
            output=str(output),
            mode=mode,
            model="",
            base_url="",
            workdir="",
            skip_refs=skip_refs,
            job_id=job_id,
            filename=filename,
            created=created,
            phase=None,
        )
        return state.normalize_after_restart()
