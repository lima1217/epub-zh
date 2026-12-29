"""Pure XHTML block extraction, translation application, batching, and numbered-output parsing.

Zero network, SDK, config, or terminal dependencies.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from lxml import etree

from epub_zh.common import local_name, validate_mode

TRANSLATION_CLASS = "epub-zh-translation"


class ParseError(ValueError):
    """Model returned unparseable numbered translations."""


BLOCK_TAGS = frozenset(
    {
        "p",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "li",
        "td",
        "th",
        "blockquote",
        "figcaption",
        "dt",
        "dd",
        "caption",
        "div",
    }
)

# Structural wrappers that are not themselves translation units, but mark nested
# content so ancestors must not concatenate descendant block text.
CONTAINER_TAGS = frozenset(
    {
        "section",
        "article",
        "nav",
        "aside",
        "header",
        "footer",
        "main",
        "table",
        "thead",
        "tbody",
        "tfoot",
        "tr",
        "ul",
        "ol",
        "dl",
        "figure",
    }
)

NESTED_CONTENT_TAGS = BLOCK_TAGS | CONTAINER_TAGS

SKIP_TAGS = frozenset({"script", "style", "noscript", "svg", "math", "code", "pre"})

# EPUB code listings are often <div class="code"><p>…</p></div>, not <pre>/<code>.
_CODE_CONTAINER_CLASSES = frozenset(
    {
        "code",
        "listing",
        "verbatim",
        "highlight",
        "sourcecode",
        "source-code",
        "programlisting",
    }
)

_WS_RE = re.compile(r"\s+")
_LATIN_RE = re.compile(r"[A-Za-z]")
_URLISH_RE = re.compile(r"^(?:(?:https?://|www\.)\S+|[\w.+-]+@[\w-]+\.[\w.-]+)$", re.IGNORECASE)


@dataclass
class BlockUnit:
    index: int
    element: etree._Element
    source_text: str


def _element_text(el: etree._Element) -> str:
    parts: list[str] = []
    if el.text:
        parts.append(el.text)
    for child in el:
        if local_name(child.tag).lower() in SKIP_TAGS:
            continue
        parts.append(_element_text(child))
        if child.tail:
            parts.append(child.tail)
    return _WS_RE.sub(" ", "".join(parts)).strip()


def _has_nested_content_child(el: etree._Element) -> bool:
    return any(local_name(child.tag).lower() in NESTED_CONTENT_TAGS for child in el)


def _own_element_text(el: etree._Element) -> str:
    """Text on this element excluding nested block/container subtrees."""
    parts: list[str] = []
    if el.text:
        parts.append(el.text)
    for child in el:
        name = local_name(child.tag).lower()
        if name in SKIP_TAGS:
            continue
        if name in NESTED_CONTENT_TAGS:
            if child.tail:
                parts.append(child.tail)
            continue
        parts.append(_element_text(child))
        if child.tail:
            parts.append(child.tail)
    return _WS_RE.sub(" ", "".join(parts)).strip()


def _is_translation(el: etree._Element) -> bool:
    classes = el.get("class", "") or ""
    return TRANSLATION_CLASS in classes.split()


def _is_code_container(el: etree._Element) -> bool:
    """True when el is a pre/code tag or carries a code/listing class."""
    if not isinstance(el.tag, str):
        return False
    name = local_name(el.tag).lower()
    if name in {"pre", "code"}:
        return True
    classes = {(c or "").lower() for c in (el.get("class") or "").split()}
    return bool(classes & _CODE_CONTAINER_CLASSES)


def _under_code_container(el: etree._Element) -> bool:
    """True when el is, or sits inside, a code/listing container."""
    if _is_code_container(el):
        return True
    return any(_is_code_container(anc) for anc in el.iterancestors())


def collect_blocks(root: etree._Element) -> list[BlockUnit]:
    units: list[BlockUnit] = []
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        name = local_name(el.tag).lower()
        if name in SKIP_TAGS or name not in BLOCK_TAGS:
            continue
        if _is_translation(el) or _under_code_container(el):
            continue
        # Leaf-ish units only: if this block wraps nested content, translate just
        # its own label text (e.g. TOC chapter title before a nested <ol>), not
        # the concatenated descendant prose (which is collected separately).
        text = _own_element_text(el) if _has_nested_content_child(el) else _element_text(el)
        if len(text) < 2 or not any(ch.isalpha() for ch in text):
            continue
        units.append(BlockUnit(index=len(units), element=el, source_text=text))
    return units


def needs_translation(text: str) -> bool:
    """False for blocks an LLM call can't improve: no Latin letters, or a bare URL / email."""
    t = text.strip()
    return bool(_LATIN_RE.search(t)) and not _URLISH_RE.match(t)


def make_batches(texts: list[str], *, max_chars: int, max_items: int) -> list[list[int]]:
    """Greedy split of ``texts`` (by index, order kept) into batches of at most
    ``max_items`` texts and about ``max_chars`` characters. A single text longer
    than ``max_chars`` gets a batch of its own."""
    batches: list[list[int]] = []
    current: list[int] = []
    size = 0
    for i, text in enumerate(texts):
        if current and (len(current) >= max_items or size + len(text) > max_chars):
            batches.append(current)
            current, size = [], 0
        current.append(i)
        size += len(text)
    if current:
        batches.append(current)
    return batches


def _set_own_element_text(el: etree._Element, text: str) -> None:
    """Replace own/inline label text; keep nested block/container subtrees."""
    inline_children: list[etree._Element] = []
    for child in list(el):
        name = local_name(child.tag).lower()
        if name in NESTED_CONTENT_TAGS:
            child.tail = None
            continue
        if name in SKIP_TAGS:
            el.remove(child)
            continue
        inline_children.append(child)

    if inline_children:
        first = inline_children[0]
        for extra in inline_children[1:]:
            el.remove(extra)
        for nested in list(first):
            first.remove(nested)
        first.text = text
        first.tail = None
        el.text = None
    else:
        el.text = text


def _set_element_text(el: etree._Element, text: str) -> None:
    """Replace translated content, preserving nested block/container subtrees."""
    if _has_nested_content_child(el):
        _set_own_element_text(el, text)
        return
    for child in list(el):
        el.remove(child)
    el.text = text


def _insert_translation_after(el: etree._Element, text: str) -> None:
    parent = el.getparent()
    if parent is None:
        return
    ns = el.nsmap.get(None)
    tag = f"{{{ns}}}p" if ns else "p"
    local = local_name(el.tag).lower()
    if local in {"p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "div"}:
        tag = el.tag
    new_el = etree.Element(tag if isinstance(tag, str) else el.tag)
    existing = (el.get("class") or "").split()
    classes = [c for c in existing if c != TRANSLATION_CLASS]
    classes.append(TRANSLATION_CLASS)
    new_el.set("class", " ".join(classes))
    new_el.set("{http://www.w3.org/XML/1998/namespace}lang", "zh-CN")
    new_el.text = text
    el.addnext(new_el)


def apply_translations(
    units: list[BlockUnit],
    translations: list[str],
    mode: str,
) -> None:
    validated = validate_mode(mode)
    if len(units) != len(translations):
        raise ValueError(
            f"Translation count mismatch: {len(units)} units vs {len(translations)} results"
        )
    for unit, zh in zip(units, translations, strict=True):
        zh = zh.strip()
        if not zh:
            continue
        if validated == "zh":
            _set_element_text(unit.element, zh)
        else:
            _insert_translation_after(unit.element, zh)


def parse_xhtml(path: str | bytes) -> etree._ElementTree:
    parser = etree.XMLParser(recover=True, resolve_entities=False, huge_tree=True)
    return etree.parse(path, parser)


def serialize_xhtml(tree: etree._ElementTree) -> bytes:
    return etree.tostring(
        tree,
        xml_declaration=True,
        encoding="utf-8",
        standalone=None,
        pretty_print=False,
    )


def parse_numbered(text: str, expected: int) -> list[str]:
    """Parse ``1. ...\\n2. ...`` numbered translations from LLM output."""
    lines = [ln.strip() for ln in text.strip().splitlines() if ln.strip()]
    numbered: dict[int, str] = {}
    for ln in lines:
        m = re.match(r"^(\d+)[\.)、]\s*(.*)$", ln)
        if m:
            numbered[int(m.group(1))] = m.group(2).strip()
    wanted = list(range(1, expected + 1))
    if all(i in numbered for i in wanted):
        return [numbered[i] for i in wanted]
    # Partial / gapped numbering is ambiguous — fail instead of realigning
    if numbered:
        raise ParseError(
            f"Could not parse {expected} numbered translations from model output"
        )
    # Fallback: take non-empty lines in order when no numbering detected
    if len(lines) == expected:
        return lines
    raise ParseError(
        f"Could not parse {expected} numbered translations from model output"
    )
