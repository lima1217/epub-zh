"""OpenAI-compatible LLM translation gateway, health check, and retry/bisect resilience."""

from __future__ import annotations

import logging
import os
import random
import time
from dataclasses import dataclass
from typing import Any, Mapping, Protocol

from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    DefaultHttpxClient,
    OpenAI,
    RateLimitError,
)

from epub_zh import __version__
from epub_zh.config import DEFAULT_TEMPERATURE
from epub_zh.xhtml import ParseError, parse_numbered

logger = logging.getLogger(__name__)

# Literary batch translation never benefits from chain-of-thought. Reasoning
# models (e.g. GLM-4.7 on Z.AI) enable thinking by default and inflate latency.
# Send both vendor spellings; gateways ignore unknown keys.
_DISABLE_THINKING_EXTRA_BODY = {
    "thinking": {"type": "disabled"},
    "enable_thinking": False,
}

SYSTEM_PROMPT = """将输入中按编号排列的英文书籍片段译为准确、自然的简体中文。

## 规则

- 语境消歧与术语一致：先通读本批全部条目，结合上下文判定书籍领域与语域，再完成多义词的词义消歧；专业术语采用域内惯用译名或业内通行原文，文化负载词与典故在正文内自然化译，全篇锁定单一译名。
- 隐喻与话语意译：英语比喻、习语及话语限定词（委婉、让步、转折标记）按语境中的真实意思意译，不照字面仿译，也不遗漏原文的限定与对比信息。
- 汉语意合与动宾重构：不照搬英文名词短语和被动语态，将多重后置定语、名词化结构改写为直接的中文动宾短句与流水句；以现代汉语书面语规范为底线，口吻与节奏贴合原文语域。

## 译风示范

原文：
1. The committee scrapped the old review process instead of patching it—it stalled every proposal. Still, a new charter isn’t a silver bullet, strictly speaking.
2. What actually moves the needle is the criteria you set early, assumptions tested in practice, and risks surfaced before a decision locks in.

译文：
1. 旧评审流程每次都会卡住提案，委员会没再打补丁，直接把它取消了。不过严格来说，新章程也算不上万能解法。
2. 真正起作用的，是前期怎么定标准、有没有在实践中验证假设，以及在敲定决策前能否把风险暴露出来。

## 输出

按输入编号 1 至 N 逐条完整译出标题与正文，保留行内序号与引号；每条占独立一行，行首以阿拉伯数字加英文句点和空格起首（如 1. 译文），编号与条数与输入一一对应，条内不换行。仅输出纯文本译文列表，不加粗、缩进、列表符号或 Markdown 代码块，不附前后说明与译者注。
"""

# Transient API transport failures — exponential backoff (never for auth/4xx).
_MAX_ATTEMPTS = 6
# Parse failures (model dropped/merged numbering) get at most one immediate retry
# with no backoff sleep before bisecting into smaller batches.
_MAX_PARSE_RETRIES = 1
_BASE_DELAY_S = 1.0
_MAX_DELAY_S = 60.0
# Per-request HTTP timeout so hung gateways fail into the retry loop.
DEFAULT_REQUEST_TIMEOUT_S = 120.0


class BatchTranslator(Protocol):
    """Deep translation seam consumed by the pipeline (and faked directly in tests)."""

    def translate_batch(self, texts: list[str]) -> list[str]: ...


@dataclass(frozen=True)
class GatewayCheckResult:
    """Shared outcome for CLI ``config check`` and Web ``/api/settings/check``."""

    ok: bool
    model: str
    base_url: str | None
    available_models: tuple[str, ...] = ()
    error: str | None = None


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


def is_transient_api_error(exc: BaseException) -> bool:
    """True for transient transport/rate-limit/server errors that warrant backoff."""
    if isinstance(exc, (APIConnectionError, APITimeoutError, RateLimitError)):
        return True
    if isinstance(exc, APIStatusError):
        return exc.status_code in {408, 429} or exc.status_code >= 500
    return False


def sanitize_no_proxy(value: str) -> str:
    """Drop bracketed IPv6 entries (e.g. ``[::1]``) that older httpx builds reject."""
    return ",".join(
        host
        for host in (part.strip() for part in value.split(","))
        if host and "[" not in host and "]" not in host
    )


def _has_bracketed_no_proxy(environ: Mapping[str, str] | None = None) -> bool:
    env = environ if environ is not None else os.environ
    return any("[" in (env.get(k) or "") or "]" in (env.get(k) or "") for k in ("NO_PROXY", "no_proxy"))


def _build_default_headers(base_url: str | None, session_id: str | None) -> dict[str, str]:
    """Self-identifying headers for OpenAI-compatible gateways.

    OpenCode Go rejects requests missing ``x-opencode-session`` with HTTP 400;
    send that header only to OpenCode endpoints.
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
    """Construct an OpenAI SDK client without mutating process-global ``os.environ``."""
    kwargs: dict[str, Any] = {
        "api_key": api_key,
        "timeout": timeout,
        "default_headers": _build_default_headers(base_url, session_id),
    }
    if base_url:
        kwargs["base_url"] = base_url
    try:
        return OpenAI(**kwargs)
    except Exception as exc:  # noqa: BLE001 — handle older httpx InvalidURL on bracketed NO_PROXY
        if type(exc).__name__ != "InvalidURL" or not _has_bracketed_no_proxy():
            raise
        # Fall back to an explicit client that skips broken env NO_PROXY parsing.
        proxy = (
            os.environ.get("HTTPS_PROXY")
            or os.environ.get("https_proxy")
            or os.environ.get("HTTP_PROXY")
            or os.environ.get("http_proxy")
            or os.environ.get("ALL_PROXY")
            or os.environ.get("all_proxy")
        )
        client_kwargs: dict[str, Any] = {"trust_env": False, "timeout": timeout}
        if proxy:
            client_kwargs["proxy"] = proxy
        kwargs["http_client"] = DefaultHttpxClient(**client_kwargs)
        return OpenAI(**kwargs)


def list_models(*, api_key: str, base_url: str | None, timeout: float = 20.0) -> list[str]:
    """Model ids the gateway serves (GET /models)."""
    client = build_client(api_key=api_key, base_url=base_url, timeout=timeout)
    return sorted(m.id for m in client.models.list())


def check_gateway(
    *,
    api_key: str | None,
    base_url: str | None,
    model: str,
    timeout: float = 20.0,
) -> GatewayCheckResult:
    """Verify the API key authenticates and ``model`` is listed by GET /models."""
    if not api_key:
        return GatewayCheckResult(ok=False, model=model, base_url=base_url, error="missing_api_key")
    try:
        models = tuple(list_models(api_key=api_key, base_url=base_url, timeout=timeout))
    except Exception as exc:  # noqa: BLE001 — report any gateway/auth failure
        return GatewayCheckResult(ok=False, model=model, base_url=base_url, error=str(exc))
    return GatewayCheckResult(
        ok=model in models,
        model=model,
        base_url=base_url,
        available_models=models,
    )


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
            logger.warning("splitting batch of %d after parse failure", len(texts))
            return self.translate_batch(texts[:mid]) + self.translate_batch(texts[mid:])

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
        create_kwargs: dict[str, Any] = {
            "model": self.model,
            "temperature": self.temperature,
            "messages": messages,
        }
        # Official OpenAI rejects unknown body keys; custom gateways need this.
        if self.base_url:
            create_kwargs["extra_body"] = _DISABLE_THINKING_EXTRA_BODY

        transport_attempts = 0
        parse_attempts = 0
        while True:
            try:
                resp = self.client.chat.completions.create(**create_kwargs)
                content = resp.choices[0].message.content or ""
                return parse_numbered(content, len(texts))
            except ParseError:
                parse_attempts += 1
                # Fast retry at most once (no backoff sleep), then let caller bisect.
                if parse_attempts > _MAX_PARSE_RETRIES or self.max_attempts <= 1:
                    raise
                logger.warning("parse retry %d/%d", parse_attempts, _MAX_PARSE_RETRIES)
            except Exception as exc:  # noqa: BLE001 — classify then retry or raise
                transport_attempts += 1
                if transport_attempts >= self.max_attempts or not is_transient_api_error(exc):
                    raise
                delay = _retry_delay_seconds(exc, transport_attempts - 1)
                logger.warning(
                    "API retry %d/%d in %.1fs (%s: %s)",
                    transport_attempts,
                    self.max_attempts - 1,
                    delay,
                    type(exc).__name__,
                    exc,
                )
                time.sleep(delay)
