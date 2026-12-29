"""Shared pure primitives with zero internal dependencies."""

from __future__ import annotations

import os
import re
import tempfile
from pathlib import Path
from typing import Literal, cast

TranslationMode = Literal["zh", "bilingual"]
MODES: frozenset[str] = frozenset({"zh", "bilingual"})

_BAD_FILENAME = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')


def validate_mode(mode: str) -> TranslationMode:
    if mode not in MODES:
        raise ValueError("mode must be 'zh' or 'bilingual'")
    return cast(TranslationMode, mode)


def local_name(tag: object) -> str:
    if isinstance(tag, str):
        return tag.rsplit("}", 1)[-1] if "}" in tag else tag
    return ""


def safe_filename(title: str, *, max_len: int = 120) -> str:
    name = _BAD_FILENAME.sub(" ", title)
    name = " ".join(name.split()).strip(". ")
    return name[:max_len].rstrip() or "book"


def atomic_write_bytes(path: Path, data: bytes, *, mode: int | None = None) -> None:
    """Write ``data`` to a sibling temp file and atomically replace ``path``."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            try:
                tmp_path.chmod(mode)
            except OSError:
                pass
        os.replace(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def atomic_write_text(path: Path, text: str, *, mode: int | None = None) -> None:
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode)
