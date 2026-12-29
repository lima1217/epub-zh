"""Local web UI: drag an EPUB onto a page, translate it, save the result;
or fetch transcripts through registered ``TranscriptProvider`` plugins.

Stdlib only (``http.server``). Binds to loopback; each translation job keeps a
single atomically written ``job.json`` under ``jobs_dir/<id>/`` (with legacy
read fallback for older ``meta.json`` + ``state.json`` directories). One worker
thread runs jobs in upload order.
"""

from __future__ import annotations

import json
import os
import queue
import shutil
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import resources
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

from epub_zh.common import atomic_write_bytes, validate_mode
from epub_zh.config import (
    FieldSpec,
    format_settings_rows,
    resolve_settings,
    update_config_values,
    user_config_path,
)
from epub_zh.jobs import JOB_ID_RE, JobPhase, JobProgress, JobState
from epub_zh.pipeline import TranslationCancelled, run_resume, run_translate
from epub_zh.podcast import PodcastProvider
from epub_zh.transcripts import (
    TranscriptError,
    TranscriptProvider,
    TranscriptStore,
    format_paragraphs,
)
from epub_zh.translate import BatchTranslator, check_gateway
from epub_zh.youtube import YouTubeProvider

MAX_UPLOAD_BYTES = 500 * 1024 * 1024
_SETTABLE = ("api_key", "base_url", "model", "batch_size", "concurrency", "temperature")


def default_jobs_dir() -> Path:
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "epub-zh" / "jobs"


def _clean_filename(raw: str) -> str:
    name = Path(raw.replace("\\", "/")).name
    name = "".join(ch for ch in name if ch.isprintable() and ch not in '"/\\')
    return name.strip() or "book.epub"


@dataclass
class JobEntry:
    """In-memory handle over a single durable ``JobState`` (``job.json``)."""

    dir: Path
    state: JobState
    progress: JobProgress | None = None
    cancel: threading.Event = field(default_factory=threading.Event)

    @property
    def id(self) -> str:
        assert self.state.job_id is not None
        return self.state.job_id

    @property
    def status(self) -> JobPhase:
        return self.state.effective_phase()

    @property
    def error(self) -> str | None:
        return self.state.error

    @property
    def source(self) -> Path:
        return self.dir / "source.epub"

    @property
    def output(self) -> Path:
        return self.dir / "output.epub"

    @property
    def job_path(self) -> Path:
        return self.dir / "job.json"

    @property
    def download_name(self) -> str:
        return self.state.download_name()

    def to_dict(self) -> dict[str, Any]:
        status = self.status
        p = self.progress
        percent = (
            100.0
            if status == "done"
            else min(99.9, 100.0 * p.fraction)
            if p
            else 0.0
        )
        return {
            "id": self.id,
            "filename": self.state.filename or self.source.name,
            "download_name": self.download_name,
            "mode": self.state.mode,
            "skip_refs": self.state.skip_refs,
            "created": self.state.created or 0.0,
            "status": status,
            "error": self.state.error,
            "percent": round(percent, 1),
            "docs_done": p.docs_done if p else 0,
            "docs_total": p.docs_total if p else 0,
            "blocks_done": p.blocks_done if p else 0,
            "blocks_total": p.blocks_total if p else 0,
        }


class JobManager:
    def __init__(
        self,
        jobs_dir: Path,
        *,
        translator_factory: Callable[[], BatchTranslator] | None = None,
    ) -> None:
        self.jobs_dir = jobs_dir
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self._translator_factory = translator_factory
        self.jobs: dict[str, JobEntry] = {}
        self.lock = threading.Lock()
        self.queue: queue.Queue[str] = queue.Queue()
        self._load_existing()
        self.worker = threading.Thread(target=self._work, name="epub-zh-worker", daemon=True)
        self.worker.start()

    # ---- disk -------------------------------------------------------------

    def _load_existing(self) -> None:
        for job_dir in sorted(p for p in self.jobs_dir.iterdir() if p.is_dir()):
            if not JOB_ID_RE.match(job_dir.name):
                continue
            job_path = job_dir / "job.json"
            state: JobState | None = None
            if job_path.is_file():
                try:
                    loaded = JobState.load(job_path)
                    if loaded.job_id == job_dir.name:
                        state = loaded.normalize_after_restart()
                except (OSError, ValueError, TypeError):
                    state = None
            if state is None:
                state = JobState.load_legacy_web_job(job_dir)
            if state is None:
                continue

            progress: JobProgress | None = None
            if state.total_docs:
                done = len(state.completed_docs)
                progress = JobProgress(done, state.total_docs, 0, 0, done / state.total_docs)
            self.jobs[job_dir.name] = JobEntry(dir=job_dir, state=state, progress=progress)

    # ---- public API -------------------------------------------------------

    def list(self) -> list[dict[str, Any]]:
        with self.lock:
            entries = sorted(
                self.jobs.values(), key=lambda j: j.state.created or 0.0, reverse=True
            )
            return [j.to_dict() for j in entries]

    def get(self, job_id: str) -> JobEntry | None:
        with self.lock:
            return self.jobs.get(job_id)

    def create(
        self, *, filename: str, mode: str, data: bytes, skip_refs: bool = False
    ) -> JobEntry:
        validated_mode = validate_mode(mode)
        filename = _clean_filename(filename)
        if not filename.lower().endswith(".epub"):
            raise ValueError("只支持 .epub 文件")
        if not data.startswith(b"PK"):
            raise ValueError("文件不是有效的 EPUB（不是 zip 格式）")

        job_id = uuid.uuid4().hex[:12]
        job_dir = self.jobs_dir / job_id
        job_dir.mkdir(parents=True)
        source = job_dir / "source.epub"
        output = job_dir / "output.epub"
        atomic_write_bytes(source, data)

        state = JobState(
            source=str(source.resolve()),
            output=str(output.resolve()),
            mode=validated_mode,
            model="",
            base_url="",
            workdir="",
            skip_refs=skip_refs,
            phase="queued",
            job_id=job_id,
            filename=filename,
            created=time.time(),
        )
        entry = JobEntry(dir=job_dir, state=state)
        state.save(entry.job_path)
        with self.lock:
            self.jobs[job_id] = entry
        self.queue.put(job_id)
        return entry

    def resume(self, job_id: str) -> JobEntry:
        with self.lock:
            entry = self.jobs[job_id]
            if not entry.state.can_resume():
                raise ValueError(f"任务状态为 {entry.status}，无法继续")
            entry.state.phase = "queued"
            entry.state.error = None
            entry.state.failed_doc = None
            entry.cancel.clear()
            entry.state.save(entry.job_path)
        self.queue.put(job_id)
        return entry

    def cancel(self, job_id: str) -> JobEntry:
        with self.lock:
            entry = self.jobs[job_id]
            if not entry.state.can_cancel():
                raise ValueError(f"任务状态为 {entry.status}，无法取消")
            if entry.status == "queued":
                entry.state.phase = "cancelled"
                entry.state.error = None
                entry.state.save(entry.job_path)
            else:
                entry.cancel.set()
        return entry

    def delete(self, job_id: str) -> None:
        with self.lock:
            entry = self.jobs[job_id]
            if entry.status == "running":
                raise ValueError("任务正在运行，请先取消")
            del self.jobs[job_id]
        shutil.rmtree(entry.dir, ignore_errors=True)

    # ---- worker -----------------------------------------------------------

    def _work(self) -> None:
        while True:
            job_id = self.queue.get()
            with self.lock:
                entry = self.jobs.get(job_id)
                if entry is None or entry.status != "queued":
                    continue
                entry.state.phase = "running"
                entry.state.save(entry.job_path)
            self._run(entry)

    def _run(self, entry: JobEntry) -> None:
        def on_progress(p: JobProgress) -> None:
            with self.lock:
                entry.progress = p

        translator = self._translator_factory() if self._translator_factory else None
        session_id = os.environ.get("OPENCODE_SESSION")
        try:
            settings = resolve_settings()
            if translator is None and not settings.api_key:
                raise RuntimeError("还没有配置 API Key，请在“设置”里填写")
            has_workdir = bool(entry.state.workdir) and Path(entry.state.workdir).is_dir()
            if has_workdir:
                entry.state.save(entry.job_path)
                run_resume(
                    state_path=entry.job_path,
                    api_key=settings.api_key or "",
                    concurrency=settings.concurrency,
                    translator=translator,
                    session_id=session_id,
                    cancel=entry.cancel,
                    on_progress=on_progress,
                )
            else:
                run_translate(
                    source=entry.source,
                    output=entry.output,
                    mode=entry.state.mode,
                    settings=settings,
                    skip_refs=entry.state.skip_refs,
                    translator=translator,
                    session_id=session_id,
                    state_path=entry.job_path,
                    job_id=entry.id,
                    filename=entry.state.filename,
                    created=entry.state.created,
                    cancel=entry.cancel,
                    on_progress=on_progress,
                )
        except TranslationCancelled:
            with self.lock:
                entry.state = JobState.load(entry.job_path) if entry.job_path.is_file() else entry.state
                entry.state.phase = "cancelled"
                entry.state.error = None
                entry.state.save(entry.job_path)
            return
        except Exception as exc:  # noqa: BLE001 — surface any failure in the UI
            message = str(exc.__cause__ or exc)
            with self.lock:
                if entry.job_path.is_file():
                    try:
                        entry.state = JobState.load(entry.job_path)
                    except (OSError, ValueError, TypeError):
                        pass
                entry.state.phase = "failed"
                entry.state.error = message
                entry.state.save(entry.job_path)
            return

        with self.lock:
            if entry.job_path.is_file():
                entry.state = JobState.load(entry.job_path)
            entry.state.phase = "done"
            entry.state.error = None


# ---- HTTP -------------------------------------------------------------------


def _index_html() -> bytes:
    return resources.files("epub_zh").joinpath("web/index.html").read_bytes()


def _settings_payload(providers: dict[str, TranscriptProvider]) -> dict[str, Any]:
    settings = resolve_settings()
    rows = {
        name: {"value": value, "source": src}
        for name, value, src in format_settings_rows(settings)
    }
    payload: dict[str, Any] = {
        "has_key": bool(settings.api_key),
        "model": settings.model,
        "base_url": settings.base_url,
        "batch_size": settings.batch_size,
        "concurrency": settings.concurrency,
        "temperature": settings.temperature,
        "rows": rows,
        "config_path": str(user_config_path()),
    }
    for provider in providers.values():
        payload.update(provider.status_payload())
    return payload


class Handler(BaseHTTPRequestHandler):
    manager: JobManager  # set by make_server
    providers: dict[str, TranscriptProvider]  # set by make_server
    server_version = "epub-zh"

    # quiet: the page polls /api/jobs every second or two
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    # ---- guards -----------------------------------------------------------

    def _host_ok(self) -> bool:
        """Reject DNS-rebinding (Host) and cross-site writes (Origin)."""
        port = self.server.server_address[1]
        allowed = {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}
        if self.headers.get("Host", "") not in allowed:
            return False
        if self.command not in {"GET", "HEAD"}:
            origin = self.headers.get("Origin")
            if origin is not None and urlsplit(origin).netloc not in allowed:
                return False
        return True

    # ---- responses --------------------------------------------------------

    def _attachment(self, body: bytes, ctype: str, name: str) -> None:
        ascii_name = name.encode("ascii", "replace").decode().replace("?", "_")
        disposition = f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"
        self._send(200, body, ctype, {"Content-Disposition": disposition})

    def _send(
        self, status: int, body: bytes, ctype: str, extra: dict[str, str] | None = None
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, data: Any, status: int = 200) -> None:
        self._send(
            status,
            json.dumps(data, ensure_ascii=False).encode(),
            "application/json; charset=utf-8",
        )

    def _error(self, status: int, message: str) -> None:
        self._json({"error": message}, status)

    def _read_body(self, limit: int) -> bytes | None:
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self._error(HTTPStatus.LENGTH_REQUIRED, "缺少 Content-Length")
            return None
        if length < 0 or length > limit:
            self._error(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                f"文件超过 {limit // 1024 // 1024} MB 上限",
            )
            return None
        return self.rfile.read(length)

    def _read_json(self) -> dict[str, Any] | None:
        body = self._read_body(64 * 1024)
        if body is None:
            return None
        try:
            data = json.loads(body or b"{}")
        except ValueError:
            self._error(HTTPStatus.BAD_REQUEST, "请求体不是 JSON")
            return None
        if not isinstance(data, dict):
            self._error(HTTPStatus.BAD_REQUEST, "请求体必须是 JSON 对象")
            return None
        return data

    # ---- routing ----------------------------------------------------------

    def _route(self) -> tuple[list[str], dict[str, list[str]]]:
        url = urlsplit(self.path)
        return [p for p in url.path.split("/") if p], parse_qs(url.query)

    def do_HEAD(self) -> None:  # noqa: N802
        self.do_GET()

    def do_GET(self) -> None:  # noqa: N802
        if not self._host_ok():
            return self._error(HTTPStatus.FORBIDDEN, "forbidden host")
        parts, query = self._route()
        if parts == []:
            return self._send(200, _index_html(), "text/html; charset=utf-8")
        if parts == ["api", "jobs"]:
            return self._json(self.manager.list())
        if parts == ["api", "settings"]:
            return self._json(_settings_payload(self.providers))
        if len(parts) == 4 and parts[:2] == ["api", "jobs"] and parts[3] == "download":
            job = self._job(parts[2])
            if job is None:
                return
            if job.status != "done" or not job.output.is_file():
                return self._error(HTTPStatus.CONFLICT, "译文还没有生成")
            return self._attachment(
                job.output.read_bytes(), "application/epub+zip", job.download_name
            )
        if len(parts) == 2 and parts[0] == "api" and parts[1] in self.providers:
            return self._json(self.providers[parts[1]].store.list())
        if len(parts) in {3, 4} and parts[0] == "api" and parts[1] in self.providers:
            return self._get_transcript(
                self.providers[parts[1]].store, parts[2], parts[3:], query
            )
        self._error(HTTPStatus.NOT_FOUND, "not found")

    def do_POST(self) -> None:  # noqa: N802
        if not self._host_ok():
            return self._error(HTTPStatus.FORBIDDEN, "forbidden origin")
        parts, query = self._route()
        if parts == ["api", "jobs"]:
            mode = (query.get("mode") or ["zh"])[0]
            filename = (query.get("filename") or ["book.epub"])[0]
            skip_refs = (query.get("skip_refs") or ["0"])[0] in {"1", "true"}
            data = self._read_body(MAX_UPLOAD_BYTES)
            if data is None:
                return
            try:
                job = self.manager.create(
                    filename=filename, mode=mode, data=data, skip_refs=skip_refs
                )
            except ValueError as exc:
                return self._error(HTTPStatus.BAD_REQUEST, str(exc))
            return self._json(job.to_dict(), HTTPStatus.CREATED)
        if len(parts) == 2 and parts[0] == "api" and parts[1] in self.providers:
            return self._fetch_transcript(self.providers[parts[1]].store)
        if parts == ["api", "settings"]:
            return self._save_settings()
        if parts == ["api", "settings", "check"]:
            return self._check_settings()
        if len(parts) == 4 and parts[:2] == ["api", "jobs"] and parts[3] in {"resume", "cancel"}:
            job = self._job(parts[2])
            if job is None:
                return
            action = self.manager.resume if parts[3] == "resume" else self.manager.cancel
            try:
                return self._json(action(job.id).to_dict())
            except ValueError as exc:
                return self._error(HTTPStatus.CONFLICT, str(exc))
        self._error(HTTPStatus.NOT_FOUND, "not found")

    def do_DELETE(self) -> None:  # noqa: N802
        if not self._host_ok():
            return self._error(HTTPStatus.FORBIDDEN, "forbidden origin")
        parts, _ = self._route()
        if len(parts) == 3 and parts[:2] == ["api", "jobs"]:
            job = self._job(parts[2])
            if job is None:
                return
            try:
                self.manager.delete(job.id)
            except ValueError as exc:
                return self._error(HTTPStatus.CONFLICT, str(exc))
            return self._json({"ok": True})
        if len(parts) == 3 and parts[0] == "api" and parts[1] in self.providers:
            if not self.providers[parts[1]].store.delete(parts[2]):
                return self._error(HTTPStatus.NOT_FOUND, "字幕不存在")
            return self._json({"ok": True})
        self._error(HTTPStatus.NOT_FOUND, "not found")

    # ---- transcripts ------------------------------------------------------

    def _fetch_transcript(self, store: TranscriptStore) -> None:
        data = self._read_json()
        if data is None:
            return
        try:
            t = store.fetch(data)
        except TranscriptError as exc:
            return self._error(HTTPStatus.BAD_REQUEST, str(exc))
        self._json(t.summary(), HTTPStatus.CREATED)

    def _get_transcript(
        self, store: TranscriptStore, key: str, rest: list[str], query: dict[str, list[str]]
    ) -> None:
        t = store.get(key)
        if t is None:
            return self._error(HTTPStatus.NOT_FOUND, "字幕不存在")
        fmt = (query.get("format") or ["md"])[0]
        if fmt not in {"md", "txt"}:
            return self._error(HTTPStatus.BAD_REQUEST, "format 只能是 md 或 txt")
        if rest == []:
            return self._json(
                {
                    **t.summary(),
                    "markdown": t.to_markdown(),
                    "paragraphs": format_paragraphs(t.paragraphs()),
                }
            )
        if rest == ["download"]:
            if fmt == "md":
                body, ctype, suffix = t.to_markdown(), "text/markdown; charset=utf-8", ".md"
            else:
                body, ctype, suffix = (
                    t.to_timestamped(),
                    "text/plain; charset=utf-8",
                    "（时间码）.txt",
                )
            return self._attachment(body.encode("utf-8"), ctype, f"{t.download_stem}{suffix}")
        self._error(HTTPStatus.NOT_FOUND, "not found")

    def _job(self, job_id: str) -> JobEntry | None:
        job = self.manager.get(job_id) if JOB_ID_RE.match(job_id) else None
        if job is None:
            self._error(HTTPStatus.NOT_FOUND, "任务不存在")
        return job

    # ---- settings ---------------------------------------------------------

    def _save_settings(self) -> None:
        data = self._read_json()
        if data is None:
            return
        extra_specs: list[FieldSpec] = [
            spec for provider in self.providers.values() for spec in provider.setting_specs()
        ]
        updates: dict[str, str] = {}
        for name in _SETTABLE:
            value = data.get(name)
            if value is None or str(value).strip() == "":
                continue  # blank = keep current (the key is never sent back to the page)
            updates[name] = str(value).strip()
        for spec in extra_specs:
            if spec.name not in data or data[spec.name] is None:
                continue
            raw = str(data[spec.name]).strip()
            if raw == "" and not spec.clearable:
                continue
            updates[spec.name] = raw
        try:
            update_config_values(user_config_path(), updates, extra_specs=extra_specs)
        except ValueError as exc:
            return self._error(HTTPStatus.BAD_REQUEST, str(exc))
        self._json(_settings_payload(self.providers))

    def _check_settings(self) -> None:
        settings = resolve_settings()
        result = check_gateway(
            api_key=settings.api_key, base_url=settings.base_url, model=settings.model
        )
        if result.error == "missing_api_key":
            return self._json({"ok": False, "message": "还没有配置 API Key"})
        if result.error:
            return self._json({"ok": False, "message": f"连接失败：{result.error}"})
        if result.ok:
            return self._json({"ok": True, "message": f"连接正常，模型 {result.model} 可用"})
        shown = ", ".join(result.available_models[:20]) or "(无)"
        self._json(
            {"ok": False, "message": f"连接成功，但模型 {result.model} 不在可用列表中：{shown}"}
        )


def default_providers(data_dir: Path) -> dict[str, TranscriptProvider]:
    return {
        "podcasts": PodcastProvider(data_dir / "podcasts"),
        "youtube": YouTubeProvider(data_dir / "youtube"),
    }


def make_server(
    *,
    port: int,
    manager: JobManager,
    providers: dict[str, TranscriptProvider] | None = None,
    host: str = "127.0.0.1",
) -> ThreadingHTTPServer:
    """``providers`` defaults to podcasts / youtube dirs next to the jobs dir;
    a partial dict overrides just those kinds."""
    merged = {**default_providers(manager.jobs_dir.parent), **(providers or {})}
    handler = type("BoundHandler", (Handler,), {"manager": manager, "providers": merged})
    server = ThreadingHTTPServer((host, port), handler)
    server.daemon_threads = True
    return server


def bind_server(*, port: int, jobs_dir: Path, tries: int = 10) -> ThreadingHTTPServer:
    """Bind ``port``, or the next free one up to ``tries`` ports above it."""
    manager = JobManager(jobs_dir)
    providers = default_providers(jobs_dir.parent)
    last: OSError | None = None
    for candidate in range(port, port + tries):
        try:
            return make_server(port=candidate, manager=manager, providers=providers)
        except OSError as exc:
            last = exc
    raise OSError(f"ports {port}-{port + tries - 1} are all in use") from last
