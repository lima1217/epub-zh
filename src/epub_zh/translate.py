from __future__ import annotations

import os
import random
import re
import sys
import time
from dataclasses import dataclass

from lxml import etree
from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    OpenAI,
    RateLimitError,
)

from epub_zh import __version__
from epub_zh.config import DEFAULT_TEMPERATURE

TRANSLATION_CLASS = "epub-zh-translation"


class ParseError(ValueError):
    """Model returned unparseable numbered translations."""

# Literary batch translation never benefits from chain-of-thought. Reasoning
# models (e.g. GLM-4.7 on Z.AI) enable thinking by default and inflate latency.
# Send both vendor spellings; gateways ignore unknown keys.
_DISABLE_THINKING_EXTRA_BODY = {
    "thinking": {"type": "disabled"},
    "enable_thinking": False,
}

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

_WS_RE = re.compile(r"\s+")


@dataclass
class BlockUnit:
    index: int
    element: etree._Element
    source_text: str


def _local_name(tag: str) -> str:
    if isinstance(tag, str) and "}" in tag:
        return tag.rsplit("}", 1)[-1]
    return str(tag)


def _element_text(el: etree._Element) -> str:
    parts: list[str] = []
    if el.text:
        parts.append(el.text)
    for child in el:
        if _local_name(child.tag).lower() in SKIP_TAGS:
            continue
        parts.append(_element_text(child))
        if child.tail:
            parts.append(child.tail)
    return _WS_RE.sub(" ", "".join(parts)).strip()


def _has_nested_content_child(el: etree._Element) -> bool:
    for child in el:
        if _local_name(child.tag).lower() in NESTED_CONTENT_TAGS:
            return True
    return False


def _own_element_text(el: etree._Element) -> str:
    """Text on this element excluding nested block/container subtrees."""
    parts: list[str] = []
    if el.text:
        parts.append(el.text)
    for child in el:
        name = _local_name(child.tag).lower()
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


def _is_code_container(el: etree._Element) -> bool:
    """True when el is a pre/code tag or carries a code/listing class."""
    if not isinstance(el.tag, str):
        return False
    name = _local_name(el.tag).lower()
    if name in {"pre", "code"}:
        return True
    classes = {(c or "").lower() for c in (el.get("class") or "").split()}
    return bool(classes & _CODE_CONTAINER_CLASSES)


def _under_code_container(el: etree._Element) -> bool:
    """True when el is, or sits inside, a code/listing container."""
    if _is_code_container(el):
        return True
    for anc in el.iterancestors():
        if _is_code_container(anc):
            return True
    return False


def collect_blocks(root: etree._Element) -> list[BlockUnit]:
    units: list[BlockUnit] = []
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        name = _local_name(el.tag).lower()
        if name in SKIP_TAGS:
            continue
        if name not in BLOCK_TAGS:
            continue
        if _is_translation(el):
            continue
        if _under_code_container(el):
            continue
        # Leaf-ish units only: if this block wraps nested content, translate just
        # its own label text (e.g. TOC chapter title before a nested <ol>), not
        # the concatenated descendant prose (which is collected separately).
        if _has_nested_content_child(el):
            text = _own_element_text(el)
        else:
            text = _element_text(el)
        if len(text) < 2:
            continue
        # Skip if looks like pure punctuation/numbers only and very short
        if not any(ch.isalpha() for ch in text):
            continue
        units.append(BlockUnit(index=len(units), element=el, source_text=text))
    return units


_LATIN_RE = re.compile(r"[A-Za-z]")
_URLISH_RE = re.compile(r"^(?:(?:https?://|www\.)\S+|[\w.+-]+@[\w-]+\.[\w.-]+)$", re.IGNORECASE)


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
    """Replace own/inline label text; keep nested block/container subtrees.

    Used when a collected unit is a parent that also wraps nested content (TOC
    chapter label beside a nested <ol>, lead-in text before a <section>, etc.).
    Wiping the whole element would delete those nested units and their markup
    (links, lists, sections).
    """
    inline_children: list[etree._Element] = []
    for child in list(el):
        name = _local_name(child.tag).lower()
        if name in NESTED_CONTENT_TAGS:
            # Tails after nested containers were part of own-text extraction;
            # drop stale source language once the label is replaced.
            child.tail = None
            continue
        if name in SKIP_TAGS:
            el.remove(child)
            continue
        inline_children.append(child)

    if inline_children:
        # Prefer the first inline wrapper (e.g. <a href=...>) so attributes stay.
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
    # Prefer same tag when it's a paragraph-like block
    local = _local_name(el.tag).lower()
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
    if len(units) != len(translations):
        raise ValueError(
            f"Translation count mismatch: {len(units)} units vs {len(translations)} results"
        )
    for unit, zh in zip(units, translations, strict=True):
        zh = zh.strip()
        if not zh:
            continue
        if mode == "zh":
            _set_element_text(unit.element, zh)
        elif mode == "bilingual":
            _insert_translation_after(unit.element, zh)
        else:
            raise ValueError(f"Unknown mode: {mode}")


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


SYSTEM_PROMPT = """你是专业文学译者，将英文书籍片段译为简体中文。

## 准则
1. 忠实完整：源文每句、每个细节都进译文，核对人称、指代与长句逻辑。
2. 去翻译腔：按中文语序重写，把英文长定语拆成短句，把抽象名词与习语化为动词短语和地道表达。
3. 语域：还原源文的语气、节奏与情感（庄重、口语、学术、幽默等）。
4. 专名与术语：外文人名、专有名词保持英文原文；核心概念与术语前后译法一致。
5. 数字：大数按简体中文习惯写（万、亿）。

## 行文
直述：意思一次说清；停顿、补充、并列用逗号、句号、冒号、括号，或拆成短句。
硬护栏（译文正文不用）：破折号（—— — – ― --）；纠偏对举（不是……而是……、并非……而是、与其……不如、与其说……不如说）。
源文若是上述结构，改用正面陈述、自然转折、并列或拆成短句，原意不变。

## 输出
逐条译完，只输出译文，按输入同样编号，每条一行：1. ... 2. ...
无开场白、注释、说明或 markdown。
"""


def _parse_numbered(text: str, expected: int) -> list[str]:
    lines = [ln.strip() for ln in text.strip().splitlines() if ln.strip()]
    # Prefer "N. content" pattern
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


# Transient API / parse failures — retry with backoff (not auth or bad-request).
_MAX_ATTEMPTS = 6
_BASE_DELAY_S = 1.0
_MAX_DELAY_S = 60.0
# Per-request HTTP timeout so hung gateways fail into the retry loop.
DEFAULT_REQUEST_TIMEOUT_S = 120.0


def _retry_delay_seconds(exc: BaseException, attempt: int) -> float:
    """Honor Retry-After when present; otherwise exponential backoff with jitter."""
    if isinstance(exc, APIStatusError):
        headers = getattr(getattr(exc, "response", None), "headers", None) or {}
        raw = headers.get("retry-after") or headers.get("Retry-After")
        if raw is not None:
            try:
                return min(float(raw), _MAX_DELAY_S)
            except (TypeError, ValueError):
                pass
    delay = min(_BASE_DELAY_S * (2**attempt), _MAX_DELAY_S)
    return delay + random.uniform(0, min(0.5, delay * 0.1))


def _is_retryable(exc: BaseException) -> bool:
    if isinstance(exc, (APIConnectionError, APITimeoutError, RateLimitError)):
        return True
    if isinstance(exc, APIStatusError):
        # 429 already covered by RateLimitError; keep 5xx and 408.
        return exc.status_code in {408, 429} or exc.status_code >= 500
    # Model returned unparseable numbering — often transient.
    if isinstance(exc, ParseError):
        return True
    return False


def _sanitize_no_proxy(value: str) -> str:
    """Drop malformed NO_PROXY entries that httpx cannot parse.

    httpx's get_environment_proxies() treats a bracketed IPv6 entry such as
    "[::1]" as a domain and builds a broken mount pattern ("all://*[::1]"),
    which raises ``InvalidURL`` on any client construction. The bracketed form
    is redundant with the unbracketed "::1" (already in the list), so entries
    containing square brackets are safe to drop.
    """
    return ",".join(
        host
        for host in (part.strip() for part in value.split(","))
        if host and "[" not in host and "]" not in host
    )


def _sanitize_proxy_env() -> None:
    """Neutralize a malformed NO_PROXY in the environment before any client is
    built, so a bad injected value (e.g. from the host app) can't crash runs.
    """
    for key in ("NO_PROXY", "no_proxy"):
        raw = os.environ.get(key)
        if raw and ("[" in raw or "]" in raw):
            cleaned = _sanitize_no_proxy(raw)
            if cleaned:
                os.environ[key] = cleaned
            else:
                os.environ.pop(key, None)


def _build_default_headers(base_url: str | None, session_id: str | None) -> dict[str, str]:
    """Self-identifying headers for OpenAI-compatible gateways.

    Hosted gateways gate SDK traffic on a recognizable user agent and often on
    a stable per-conversation session id (OpenCode Go rejects requests missing
    ``x-opencode-session`` with HTTP 400). Send that header only to OpenCode
    endpoints; other gateways ignore it.
    """
    headers = {"User-Agent": f"epub-zh/{__version__}"}
    if base_url and "opencode" in base_url.lower() and session_id:
        headers["x-opencode-session"] = session_id
    return headers


def build_client(
    *,
    api_key: str,
    base_url: str | None,
    session_id: str | None = None,
    timeout: float = DEFAULT_REQUEST_TIMEOUT_S,
) -> OpenAI:
    _sanitize_proxy_env()
    kwargs: dict = {
        "api_key": api_key,
        "timeout": timeout,
        "default_headers": _build_default_headers(base_url, session_id),
    }
    if base_url:
        kwargs["base_url"] = base_url
    return OpenAI(**kwargs)


def list_models(*, api_key: str, base_url: str | None, timeout: float = 20.0) -> list[str]:
    """Model ids the gateway serves (GET /models)."""
    client = build_client(api_key=api_key, base_url=base_url, timeout=timeout)
    return sorted(m.id for m in client.models.list())


class Translator:
    def __init__(
        self,
        *,
        api_key: str,
        base_url: str | None,
        model: str,
        temperature: float = DEFAULT_TEMPERATURE,
        session_id: str | None = None,
        max_attempts: int = _MAX_ATTEMPTS,
        request_timeout_s: float = DEFAULT_REQUEST_TIMEOUT_S,
    ) -> None:
        self.client = build_client(
            api_key=api_key,
            base_url=base_url,
            session_id=session_id,
            timeout=request_timeout_s,
        )
        self.model = model
        self.base_url = base_url
        self.temperature = temperature
        self.max_attempts = max_attempts
        self.request_timeout_s = request_timeout_s

    def translate_batch(self, texts: list[str]) -> list[str]:
        if not texts:
            return []
        try:
            return self._translate_batch_with_retries(texts)
        except ParseError:
            # Models sometimes merge/drop numbered items (esp. code/javadoc
            # fragments). Bisect until each call is small enough to parse.
            if len(texts) <= 1:
                raise
            mid = len(texts) // 2
            print(
                f"epub-zh: splitting batch of {len(texts)} after parse failure",
                file=sys.stderr,
            )
            return self.translate_batch(texts[:mid]) + self.translate_batch(
                texts[mid:]
            )

    def _translate_batch_with_retries(self, texts: list[str]) -> list[str]:
        payload = "\n".join(f"{i}. {t}" for i, t in enumerate(texts, start=1))
        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": (
                    f"Translate these {len(texts)} excerpts to Simplified Chinese:\n\n"
                    f"{payload}"
                ),
            },
        ]
        create_kwargs: dict = {
            "model": self.model,
            "temperature": self.temperature,
            "messages": messages,
        }
        # Official OpenAI rejects unknown body keys; custom gateways need this.
        if self.base_url:
            create_kwargs["extra_body"] = _DISABLE_THINKING_EXTRA_BODY
        last_exc: BaseException | None = None
        for attempt in range(self.max_attempts):
            try:
                resp = self.client.chat.completions.create(**create_kwargs)
                content = resp.choices[0].message.content or ""
                return _parse_numbered(content, len(texts))
            except Exception as exc:  # noqa: BLE001 — classify then retry or raise
                last_exc = exc
                if attempt + 1 >= self.max_attempts or not _is_retryable(exc):
                    raise
                delay = _retry_delay_seconds(exc, attempt)
                print(
                    f"epub-zh: API retry {attempt + 1}/{self.max_attempts - 1} "
                    f"in {delay:.1f}s ({type(exc).__name__}: {exc})",
                    file=sys.stderr,
                )
                time.sleep(delay)
        assert last_exc is not None
        raise last_exc
