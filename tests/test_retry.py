from __future__ import annotations

import re
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from openai import APIConnectionError, APITimeoutError, AuthenticationError

from epub_zh.translate import (
    DEFAULT_REQUEST_TIMEOUT_S,
    Translator,
    check_gateway,
    is_transient_api_error,
)
from epub_zh.xhtml import ParseError


def _completion(content: str) -> SimpleNamespace:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))]
    )


def test_is_transient_api_error_excludes_parse_and_auth() -> None:
    assert not is_transient_api_error(
        ParseError("Could not parse 3 numbered translations from model output")
    )
    assert not is_transient_api_error(ValueError("unrelated"))
    assert is_transient_api_error(APIConnectionError(request=MagicMock()))
    assert is_transient_api_error(APITimeoutError(request=MagicMock()))
    auth = AuthenticationError(
        "nope",
        response=MagicMock(status_code=401, headers={}),
        body=None,
    )
    assert not is_transient_api_error(auth)


def test_translator_passes_request_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}

    def fake_openai(**kwargs):  # noqa: ANN003
        captured.update(kwargs)
        return MagicMock()

    monkeypatch.setattr("epub_zh.translate.OpenAI", fake_openai)
    tr = Translator(api_key="sk-test", base_url=None, model="m")
    assert captured["timeout"] == DEFAULT_REQUEST_TIMEOUT_S
    assert tr.request_timeout_s == DEFAULT_REQUEST_TIMEOUT_S


def test_translate_batch_retries_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    sleeps: list[float] = []
    monkeypatch.setattr("epub_zh.translate.time.sleep", lambda s: sleeps.append(s))
    client = MagicMock()
    client.chat.completions.create.side_effect = [
        APITimeoutError(request=MagicMock()),
        _completion("1. 你好"),
    ]
    tr = Translator(api_key="sk-test", base_url=None, model="m", max_attempts=6)
    tr.client = client
    assert tr.translate_batch(["Hello"]) == ["你好"]
    assert client.chat.completions.create.call_count == 2
    assert len(sleeps) == 1


def test_translate_batch_retries_connection_then_fast_parse_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sleeps: list[float] = []
    monkeypatch.setattr("epub_zh.translate.time.sleep", lambda s: sleeps.append(s))

    client = MagicMock()
    # connection error (backoff sleep) -> unparseable (fast retry, no sleep) -> ok
    client.chat.completions.create.side_effect = [
        APIConnectionError(request=MagicMock()),
        _completion("foo\nbar"),
        _completion("1. 你好"),
    ]

    tr = Translator(api_key="sk-test", base_url=None, model="m", max_attempts=6)
    tr.client = client
    assert tr.translate_batch(["Hello"]) == ["你好"]
    assert client.chat.completions.create.call_count == 3
    assert len(sleeps) == 1


def test_translate_batch_does_not_retry_auth(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("epub_zh.translate.time.sleep", lambda _s: None)
    client = MagicMock()
    client.chat.completions.create.side_effect = AuthenticationError(
        "nope",
        response=MagicMock(status_code=401, headers={}),
        body=None,
    )
    tr = Translator(api_key="sk-test", base_url=None, model="m", max_attempts=3)
    tr.client = client
    with pytest.raises(AuthenticationError):
        tr.translate_batch(["Hello"])
    assert client.chat.completions.create.call_count == 1


def test_translate_batch_disables_thinking_on_custom_base_url() -> None:
    client = MagicMock()
    client.chat.completions.create.return_value = _completion("1. 你好")
    tr = Translator(
        api_key="sk-test",
        base_url="https://api.z.ai/api/coding/paas/v4",
        model="glm-4.7",
    )
    tr.client = client
    assert tr.translate_batch(["Hello"]) == ["你好"]
    kwargs = client.chat.completions.create.call_args.kwargs
    assert kwargs["extra_body"] == {
        "thinking": {"type": "disabled"},
        "enable_thinking": False,
    }


def test_translate_batch_omits_thinking_extra_on_openai_default() -> None:
    client = MagicMock()
    client.chat.completions.create.return_value = _completion("1. 你好")
    tr = Translator(api_key="sk-test", base_url=None, model="gpt-4o-mini")
    tr.client = client
    assert tr.translate_batch(["Hello"]) == ["你好"]
    kwargs = client.chat.completions.create.call_args.kwargs
    assert "extra_body" not in kwargs
    assert kwargs["temperature"] == 1.3


def test_translate_batch_passes_custom_temperature() -> None:
    client = MagicMock()
    client.chat.completions.create.return_value = _completion("1. 你好")
    tr = Translator(api_key="sk-test", base_url=None, model="m", temperature=0.7)
    tr.client = client
    assert tr.translate_batch(["Hello"]) == ["你好"]
    assert client.chat.completions.create.call_args.kwargs["temperature"] == 0.7


def test_translate_batch_splits_fast_without_backoff_on_parse_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sleeps: list[float] = []
    monkeypatch.setattr("epub_zh.translate.time.sleep", lambda s: sleeps.append(s))
    client = MagicMock()

    def side_effect(**kwargs):  # noqa: ANN003
        user = kwargs["messages"][1]["content"]
        m = re.search(r"Translate these (\d+) excerpts", user)
        assert m
        n = int(m.group(1))
        if n > 1:
            body = "\n".join(f"{i}. x" for i in range(1, n))
            return _completion(body)
        return _completion("1. 你好")

    client.chat.completions.create.side_effect = side_effect
    tr = Translator(api_key="sk-test", base_url=None, model="m", max_attempts=6)
    tr.client = client
    assert tr.translate_batch(["A", "B"]) == ["你好", "你好"]
    # Zero backoff sleeps; 2 attempts on batch of 2 (1 initial + 1 fast parse retry) then 2 singles.
    assert sleeps == []
    assert client.chat.completions.create.call_count == 4


def test_check_gateway_returns_typed_results(monkeypatch: pytest.MonkeyPatch) -> None:
    missing = check_gateway(api_key=None, base_url="https://x/v1", model="m")
    assert not missing.ok and missing.error == "missing_api_key"

    monkeypatch.setattr("epub_zh.translate.list_models", lambda **_: ["a", "m"])
    ok = check_gateway(api_key="sk-x", base_url="https://x/v1", model="m")
    assert ok.ok and ok.available_models == ("a", "m")

    bad = check_gateway(api_key="sk-x", base_url="https://x/v1", model="other")
    assert not bad.ok and bad.error is None and bad.available_models == ("a", "m")
