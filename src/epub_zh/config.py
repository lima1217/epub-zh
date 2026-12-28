from __future__ import annotations

import json
import math
import os
import re
import tomllib
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any, Literal

# DeepSeek official is the built-in default gateway (OpenAI-compatible).
DEFAULT_BASE_URL = "https://api.deepseek.com/v1"
DEFAULT_MODEL = "deepseek-flash"
DEFAULT_BATCH_SIZE = 40  # max blocks per API call
DEFAULT_BATCH_CHARS = 3000  # target source characters per API call
DEFAULT_CONCURRENCY = 8  # API calls in flight at once
DEFAULT_TEMPERATURE = 1.3  # sampling temperature (DeepSeek recommends 1.3 for translation)

CONFIG_FILENAME = "config.toml"
LOCAL_CONFIG_NAME = ".epub-zh.toml"


@dataclass(frozen=True)
class FieldSpec:
    name: str
    kind: Literal["str", "int", "float"] = "str"
    env_key: str | None = None
    default: str | int | float | None = None
    int_range: tuple[int, int] | None = None
    float_range: tuple[float, float] | None = None


# Single source of truth for config fields (parse / merge / resolve / show).
SETTING_FIELDS: tuple[FieldSpec, ...] = (
    FieldSpec("api_key", env_key="OPENAI_API_KEY"),
    FieldSpec("base_url", env_key="OPENAI_BASE_URL", default=DEFAULT_BASE_URL),
    FieldSpec("model", env_key="OPENAI_MODEL", default=DEFAULT_MODEL),
    FieldSpec(
        "batch_size",
        kind="int",
        default=DEFAULT_BATCH_SIZE,
        int_range=(1, 40),
    ),
    FieldSpec(
        "batch_chars",
        kind="int",
        default=DEFAULT_BATCH_CHARS,
        int_range=(200, 20000),
    ),
    FieldSpec(
        "concurrency",
        kind="int",
        default=DEFAULT_CONCURRENCY,
        int_range=(1, 32),
    ),
    FieldSpec(
        "temperature",
        kind="float",
        default=DEFAULT_TEMPERATURE,
        float_range=(0.0, 2.0),
    ),
    # Proxy for the web page's YouTube captions only (the LLM API ignores it).
    FieldSpec("youtube_proxy", env_key="EPUB_ZH_YOUTUBE_PROXY"),
)


@dataclass(frozen=True)
class FileConfig:
    api_key: str | None = None
    base_url: str | None = None
    model: str | None = None
    batch_size: int | None = None
    batch_chars: int | None = None
    concurrency: int | None = None
    temperature: float | None = None
    youtube_proxy: str | None = None


@dataclass(frozen=True)
class ResolvedSettings:
    api_key: str | None
    base_url: str | None
    model: str
    batch_size: int
    sources: dict[str, str]  # field -> where it came from
    batch_chars: int = DEFAULT_BATCH_CHARS
    concurrency: int = DEFAULT_CONCURRENCY
    temperature: float = DEFAULT_TEMPERATURE
    youtube_proxy: str | None = None


def user_config_path() -> Path:
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        return Path(xdg) / "epub-zh" / CONFIG_FILENAME
    return Path.home() / ".config" / "epub-zh" / CONFIG_FILENAME


def local_config_path(cwd: Path | None = None) -> Path:
    return (cwd or Path.cwd()) / LOCAL_CONFIG_NAME


def _coerce_field(spec: FieldSpec, raw: Any, *, path: Path) -> str | int | float | None:
    if raw is None:
        return None
    if spec.kind == "str":
        if not isinstance(raw, str):
            raise ValueError(f"{spec.name} must be a string in {path}")
        return raw or None
    if spec.kind == "float":
        if not isinstance(raw, (int, float)) or isinstance(raw, bool):
            raise ValueError(f"{spec.name} must be a number in {path}")
        val = float(raw)
        if not math.isfinite(val):
            raise ValueError(f"{spec.name} must be a finite number in {path}")
        if spec.float_range is not None:
            lo, hi = spec.float_range
            if not (lo <= val <= hi):
                raise ValueError(f"{spec.name} must be {lo}..{hi} in {path}")
        return val
    if not isinstance(raw, int) or isinstance(raw, bool):
        raise ValueError(f"{spec.name} must be an integer in {path}")
    if spec.int_range is not None:
        lo, hi = spec.int_range
        if not (lo <= raw <= hi):
            raise ValueError(f"{spec.name} must be {lo}..{hi} in {path}")
    return raw


def _parse_toml(path: Path) -> FileConfig:
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Config root must be a table: {path}")

    values: dict[str, str | int | float | None] = {}
    for spec in SETTING_FIELDS:
        values[spec.name] = _coerce_field(spec, data.get(spec.name), path=path)
    return FileConfig(**values)  # type: ignore[arg-type]


def load_file_config(path: Path) -> FileConfig | None:
    if not path.is_file():
        return None
    return _parse_toml(path)


def merge_file_configs(*configs: FileConfig | None) -> FileConfig:
    """Later non-None fields override earlier ones."""
    values: dict[str, str | int | float | None] = {f.name: None for f in SETTING_FIELDS}
    for cfg in configs:
        if cfg is None:
            continue
        for spec in SETTING_FIELDS:
            val = getattr(cfg, spec.name)
            if val is not None:
                values[spec.name] = val
    return FileConfig(**values)  # type: ignore[arg-type]


def load_layered_file_config(
    cwd: Path | None = None,
) -> tuple[FileConfig, dict[str, str]]:
    """User config then local project config (local wins).

    Returns merged FileConfig and a map of field → config path that supplied it.
    """
    field_file: dict[str, str] = {}
    configs: list[FileConfig] = []
    for path in (user_config_path(), local_config_path(cwd)):
        cfg = load_file_config(path)
        if cfg is None:
            continue
        configs.append(cfg)
        for spec in SETTING_FIELDS:
            if getattr(cfg, spec.name) is not None:
                field_file[spec.name] = str(path)
    return merge_file_configs(*configs), field_file


def resolve_settings(
    *,
    cli_api_key: str | None = None,
    cli_base_url: str | None = None,
    cli_model: str | None = None,
    cli_batch_size: int | None = None,
    cli_concurrency: int | None = None,
    cli_temperature: float | None = None,
    cwd: Path | None = None,
    environ: dict[str, str] | None = None,
) -> ResolvedSettings:
    """
    Precedence (high → low):
      CLI flag > environment > .epub-zh.toml > ~/.config/epub-zh/config.toml > defaults
    """
    env = environ if environ is not None else os.environ
    file_cfg, field_file = load_layered_file_config(cwd)

    cli_overrides: dict[str, str | int | float | None] = {
        "api_key": cli_api_key,
        "base_url": cli_base_url,
        "model": cli_model,
        "batch_size": cli_batch_size,
        "concurrency": cli_concurrency,
        "temperature": cli_temperature,
    }

    sources: dict[str, str] = {}
    resolved: dict[str, str | int | float | None] = {}

    for spec in SETTING_FIELDS:
        cli = cli_overrides.get(spec.name)
        if cli is not None:
            sources[spec.name] = "cli"
            resolved[spec.name] = cli
            continue
        if spec.env_key and env.get(spec.env_key):
            sources[spec.name] = f"env:{spec.env_key}"
            raw = env[spec.env_key]
            if spec.kind == "int":
                resolved[spec.name] = int(raw)
            elif spec.kind == "float":
                resolved[spec.name] = float(raw)
            else:
                resolved[spec.name] = raw
            continue
        file_val = getattr(file_cfg, spec.name)
        if file_val is not None:
            sources[spec.name] = field_file.get(spec.name, "config")
            resolved[spec.name] = file_val
            continue
        if spec.default is not None:
            sources[spec.name] = "default"
            resolved[spec.name] = spec.default
            continue
        sources[spec.name] = "unset"
        resolved[spec.name] = None

    model = resolved["model"]
    batch_size = resolved["batch_size"]
    batch_chars = resolved["batch_chars"]
    concurrency = resolved["concurrency"]
    temperature = resolved["temperature"]
    assert isinstance(model, str)
    assert isinstance(batch_size, int)
    assert isinstance(batch_chars, int)
    assert isinstance(concurrency, int)
    assert isinstance(temperature, float)
    api_key = resolved["api_key"]
    base_url = resolved["base_url"]
    youtube_proxy = resolved["youtube_proxy"]
    return ResolvedSettings(
        api_key=api_key if isinstance(api_key, str) else None,
        base_url=base_url if isinstance(base_url, str) else None,
        model=model,
        batch_size=batch_size,
        sources=sources,
        batch_chars=batch_chars,
        concurrency=concurrency,
        temperature=temperature,
        youtube_proxy=youtube_proxy if isinstance(youtube_proxy, str) else None,
    )


CONFIG_TEMPLATE = """\
# epub-zh LLM settings
# Precedence: CLI > environment > .epub-zh.toml > this file > defaults
#
# Built-in default gateway: DeepSeek official (OpenAI-compatible).
#   base_url = https://api.deepseek.com/v1
#   model = deepseek-flash
# Any OpenAI-compatible gateway works: point base_url/model at your vendor.

api_key = "sk-..."
# base_url = "https://api.deepseek.com/v1"
# model = "deepseek-flash"
# batch_size = 40      # max paragraphs per API call
# batch_chars = 3000   # target English characters per API call
# concurrency = 8      # API calls in flight; lower it if the gateway rate-limits (429)
# temperature = 1.3    # sampling temperature, 0.0..2.0 (DeepSeek recommends 1.3 for translation)
# youtube_proxy = "http://127.0.0.1:7890"  # web page YouTube captions only
"""


def write_config_template(path: Path, *, force: bool = False) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and not force:
        raise FileExistsError(f"Config already exists: {path}")
    path.write_text(CONFIG_TEMPLATE, encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return path


def set_config_value(path: Path, name: str, raw: str) -> str | int | float:
    """Set one field in a config TOML, keeping comments and other lines.

    Replaces the active ``name = ...`` line, else appends one; commented
    lines are never touched. The result must parse before it is written.
    """
    spec = next((s for s in SETTING_FIELDS if s.name == name), None)
    if spec is None:
        known = ", ".join(s.name for s in SETTING_FIELDS)
        raise ValueError(f"Unknown setting {name!r} (known: {known})")
    value: str | int | float
    if spec.kind == "int":
        try:
            value = int(raw)
        except ValueError as exc:
            raise ValueError(f"{name} must be an integer") from exc
    elif spec.kind == "float":
        try:
            value = float(raw)
        except ValueError as exc:
            raise ValueError(f"{name} must be a number") from exc
    else:
        value = raw
    _coerce_field(spec, value, path=path)  # range / type check
    rendered = f"{name} = {value if isinstance(value, (int, float)) else json.dumps(value)}"

    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    lines = text.splitlines()
    active = re.compile(rf"^\s*{re.escape(name)}\s*=")
    hits = [i for i, line in enumerate(lines) if active.match(line)]
    if hits:
        lines[hits[0]] = rendered
    else:
        lines.append(rendered)
    new_text = "\n".join(lines) + "\n"
    tomllib.loads(new_text)  # raises before anything is written

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(new_text, encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return value


def format_settings_rows(settings: ResolvedSettings) -> list[tuple[str, str, str]]:
    """Display rows for ``config show``: (name, value, source)."""
    rows: list[tuple[str, str, str]] = []
    for spec in SETTING_FIELDS:
        src = settings.sources.get(spec.name, "?")
        if spec.name == "api_key":
            key = settings.api_key
            if not key:
                display = "(unset)"
            elif len(key) > 10:
                display = f"{key[:4]}…{key[-4:]}"
            else:
                display = "(set)"
        elif spec.name == "base_url":
            display = settings.base_url or f"{DEFAULT_BASE_URL} (default)"
        elif spec.name == "youtube_proxy":
            display = settings.youtube_proxy or "(unset)"
        else:
            display = str(getattr(settings, spec.name))
        rows.append((spec.name, display, src))
    return rows


# Keep dataclass field names aligned with SETTING_FIELDS (dev assert).
assert {f.name for f in fields(FileConfig)} == {f.name for f in SETTING_FIELDS}
