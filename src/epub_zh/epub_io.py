"""EPUB archive I/O, zip-slip containment, and OPF/spine discovery."""

from __future__ import annotations

import os
import shutil
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

from lxml import etree

from epub_zh.common import local_name

CONTAINER_NS = {"c": "urn:oasis:names:tc:opendocument:xmlns:container"}
OPF_NS = {
    "opf": "http://www.idpf.org/2007/opf",
    "dc": "http://purl.org/dc/elements/1.1/",
}
_CONTENT_MEDIA_TYPES = frozenset(
    {
        "application/xhtml+xml",
        "text/html",
        "application/x-dtbook+xml",
    }
)


def is_within(root: Path, candidate: Path) -> bool:
    """True if ``candidate`` resolves inside ``root``."""
    root_r = root.resolve()
    cand_r = candidate.resolve()
    return cand_r == root_r or root_r in cand_r.parents


def _assert_safe_zip_member(filename: str) -> None:
    """Reject absolute paths and .. traversal in ZIP member names (zip slip)."""
    name = filename.replace("\\", "/")
    if name.startswith("/") or Path(name).is_absolute():
        raise ValueError(f"Unsafe path in EPUB archive: {filename!r}")
    if ".." in Path(name).parts:
        raise ValueError(f"Unsafe path in EPUB archive: {filename!r}")


def _safe_extractall(zf: zipfile.ZipFile, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest.resolve()
    for info in zf.infolist():
        _assert_safe_zip_member(info.filename)
        target = (dest / info.filename).resolve()
        if not is_within(dest_resolved, target):
            raise ValueError(f"Zip slip blocked for member: {info.filename!r}")
        if info.is_dir() or info.filename.endswith("/"):
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(info, "r") as src, open(target, "wb") as out:
            shutil.copyfileobj(src, out)


def parse_xml(path: Path) -> etree._ElementTree:
    parser = etree.XMLParser(recover=True, resolve_entities=False, remove_blank_text=False)
    return etree.parse(str(path), parser)


def unpack_epub(source: Path, workdir: Path) -> None:
    if workdir.exists():
        shutil.rmtree(workdir)
    workdir.mkdir(parents=True)
    with zipfile.ZipFile(source, "r") as zf:
        _safe_extractall(zf, workdir)


def pack_epub(workdir: Path, output: Path) -> None:
    """Atomically write EPUB with ``mimetype`` stored first and uncompressed."""
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent)
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        mimetype = workdir / "mimetype"
        with zipfile.ZipFile(tmp_path, "w") as zf:
            if mimetype.exists():
                zf.write(mimetype, "mimetype", compress_type=zipfile.ZIP_STORED)
            for path in sorted(workdir.rglob("*")):
                if not path.is_file():
                    continue
                arcname = path.relative_to(workdir).as_posix()
                if arcname == "mimetype":
                    continue
                zf.write(path, arcname, compress_type=zipfile.ZIP_DEFLATED)
        os.replace(tmp_path, output)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def find_opf(workdir: Path) -> Path:
    workdir_r = workdir.resolve()
    container = workdir / "META-INF" / "container.xml"
    if container.exists():
        root = parse_xml(container).getroot()
        rootfile = root.find("c:rootfiles/c:rootfile", CONTAINER_NS)
        if rootfile is not None:
            full_path = rootfile.attrib.get("full-path")
            if full_path:
                if ".." in Path(full_path).parts or Path(full_path).is_absolute():
                    raise ValueError(f"Unsafe OPF path in container.xml: {full_path!r}")
                opf = (workdir / full_path).resolve()
                if opf.exists() and is_within(workdir_r, opf):
                    return opf
                if opf.exists():
                    raise ValueError(f"OPF path escapes EPUB workdir: {full_path!r}")
    matches = [p for p in workdir.rglob("*.opf") if is_within(workdir_r, p)]
    if not matches:
        raise FileNotFoundError("No OPF package document found in EPUB")
    return matches[0]


@dataclass(frozen=True)
class EpubPackage:
    """Validated handle to an unpacked EPUB directory and its OPF package."""

    workdir: Path
    opf_path: Path

    @classmethod
    def open(cls, workdir: Path) -> EpubPackage:
        resolved = workdir.resolve()
        opf = find_opf(resolved)
        if not is_within(resolved, opf):
            raise ValueError(f"OPF outside EPUB workdir: {opf}")
        return cls(workdir=resolved, opf_path=opf)

    @property
    def opf_dir(self) -> Path:
        return self.opf_path.parent

    def parse_opf(self) -> etree._ElementTree:
        return parse_xml(self.opf_path)

    def resolve_href(self, base_dir: Path, href: str) -> Path | None:
        cleaned = unquote(href.split("#", 1)[0])
        if not cleaned:
            return None
        path = (base_dir / cleaned).resolve()
        return path if is_within(self.workdir, path) else None

    def content_docs(self) -> list[Path]:
        """Return spine document paths in reading order, falling back to all XHTML/HTML."""
        root = self.parse_opf().getroot()

        manifest: dict[str, str] = {}
        for item in root.iter():
            if local_name(item.tag) != "item":
                continue
            item_id = item.attrib.get("id")
            href = item.attrib.get("href")
            media = item.attrib.get("media-type", "")
            if item_id and href and media in _CONTENT_MEDIA_TYPES:
                manifest[item_id] = href

        docs: list[Path] = []
        seen: set[Path] = set()
        for itemref in root.iter():
            if local_name(itemref.tag) != "itemref":
                continue
            idref = itemref.attrib.get("idref")
            if not idref or idref not in manifest:
                continue
            path = (self.opf_dir / unquote(manifest[idref])).resolve()
            if not is_within(self.workdir, path):
                raise ValueError(f"Content doc path escapes EPUB workdir: {manifest[idref]!r}")
            if path.exists() and path not in seen:
                docs.append(path)
                seen.add(path)

        if docs:
            return docs

        for pattern in ("*.xhtml", "*.html", "*.htm"):
            for path in sorted(self.opf_dir.rglob(pattern)):
                resolved = path.resolve()
                if is_within(self.workdir, resolved) and resolved not in seen:
                    docs.append(resolved)
                    seen.add(resolved)
        if not docs:
            raise FileNotFoundError("No XHTML/HTML content documents found in EPUB")
        return docs


def list_content_docs(workdir: Path) -> list[Path]:
    """Return spine document paths in reading order, falling back to all XHTML/HTML."""
    return EpubPackage.open(workdir).content_docs()


def state_dir_for(output: Path) -> Path:
    return output.parent / ".epub-zh-state" / output.stem
