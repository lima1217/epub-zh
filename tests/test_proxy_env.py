from __future__ import annotations

import os

import pytest

from epub_zh.translate import build_client, sanitize_no_proxy


def test_sanitize_no_proxy_drops_bracketed_ipv6() -> None:
    # "[::1]" is redundant with the unbracketed "::1" already present.
    raw = "127.0.0.1,localhost,::1,[::1]"
    assert sanitize_no_proxy(raw) == "127.0.0.1,localhost,::1"


def test_sanitize_no_proxy_keeps_plain_entries() -> None:
    raw = "127.0.0.1,localhost,::1,example.com"
    assert sanitize_no_proxy(raw) == raw


def test_sanitize_no_proxy_handles_whitespace_and_empty() -> None:
    assert sanitize_no_proxy(" , a.com ,, [fe80::1] ,") == "a.com"


def test_build_client_never_mutates_process_no_proxy_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = "127.0.0.1,localhost,::1,[::1]"
    monkeypatch.setenv("NO_PROXY", raw)
    client = build_client(api_key="sk-test", base_url=None)
    assert client is not None
    assert os.environ["NO_PROXY"] == raw
