from __future__ import annotations

import json
import math
import os
import re
import tomllib
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any, Literal

from epub_zh.common import atomic_write_text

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
    clearable: bool = False  # blank value clears instead of keeping existing


# Single source of truth for LLM config fields (parse / merge / resolve / show / CLI bounds).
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
)

_FIELD_MAP: dict[str, FieldSpec] = {spec.name: spec for spec in SETTING_FIELDS}


def field_spec(name: str) -> FieldSpec:
    try:
        return _FIELD_MAP[name]
    except KeyError as exc:
        known = ", ".join(_FIELD_MAP)
        raise ValueError(f"Unknown setting {name!r} (known: {known})") from exc


@dataclass(frozen=True)
class FileConfig:
    api_key: str | None = None
    base_url: str | None = None
    model: str | None = None
    batch_size: int | None = None
    batch_chars: int | None = None
    concurrency: int | None = None
    temperature: float | None = None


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


def user_config_path() -> Path:
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        return Path(xdg) / "epub-zh" / CONFIG_FILENAME
    return Path.home() / ".config" / "epub-zh" / CONFIG_FILENAME


def local_config_path(cwd: Path | None = None) -> Path:
    return (cwd or Path.cwd()) / LOCAL_CONFIG_NAME


def _coerce_value(
    spec: FieldSpec,
    raw: Any,
    *,
    source: str,
    parse_strings: bool = False,
) -> str | int | float | None:
    """Single validation/coercion path for TOML, env, CLI, and config-update inputs."""
    if raw is None:
        return None
    if spec.kind == "str":
        if not isinstance(raw, str):
            raise ValueError(f"{spec.name} must be a string in {source}")
        return raw or None
    if spec.kind == "float":
        if parse_strings and isinstance(raw, str):
            try:
                raw = float(raw)
            except ValueError as exc:
                raise ValueError(f"{spec.name} must be a number in {source}") from exc
        if not isinstance(raw, (int, float)) or isinstance(raw, bool):
            raise ValueError(f"{spec.name} must be a number in {source}")
        val = float(raw)
        if not math.isfinite(val):
            raise ValueError(f"{spec.name} must be a finite number in {source}")
        if spec.float_range is not None:
            lo, hi = spec.float_range
            if not (lo <= val <= hi):
                raise ValueError(f"{spec.name} must be {lo}..{hi} in {source}")
        return val
    # int
    if parse_strings and isinstance(raw, str):
        try:
            raw = int(raw)
        except ValueError as exc:
            raise ValueError(f"{spec.name} must be an integer in {source}") from exc
    if not isinstance(raw, int) or isinstance(raw, bool):
        raise ValueError(f"{spec.name} must be an integer in {source}")
    if spec.int_range is not None:
        lo, hi = spec.int_range
        if not (lo <= raw <= hi):
            raise ValueError(f"{spec.name} must be {lo}..{hi} in {source}")
    return raw


def _read_toml_table(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Config root must be a table: {path}")
    return data


def load_file_config(path: Path) -> FileConfig | None:
    data = _read_toml_table(path)
    if data is None:
        return None
    values: dict[str, str | int | float | None] = {
        spec.name: _coerce_value(spec, data.get(spec.name), source=str(path))
        for spec in SETTING_FIELDS
    }
    return FileConfig(**values)  # type: ignore[arg-type]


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
    """User config then local project config (local wins)."""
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


def resolve_extra_setting(
    spec: FieldSpec,
    *,
    cwd: Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> tuple[str | int | float | None, str]:
    """Resolve an optional plugin-owned setting using the same precedence as core settings."""
    env = environ if environ is not None else os.environ
    if spec.env_key and env.get(spec.env_key):
        val = _coerce_value(
            spec,
            env[spec.env_key],
            source=f"env:{spec.env_key}",
            parse_strings=True,
        )
        return val, f"env:{spec.env_key}"

    found_val: str | int | float | None = None
    found_src = "unset"
    for path in (user_config_path(), local_config_path(cwd)):
        data = _read_toml_table(path)
        if data is None or spec.name not in data:
            continue
        coerced = _coerce_value(spec, data.get(spec.name), source=str(path))
        if coerced is not None:
            found_val = coerced
            found_src = str(path)
        elif spec.clearable:
            found_val = None
            found_src = "unset"
    if found_val is not None:
        return found_val, found_src
    if spec.default is not None:
        return spec.default, "default"
    return None, "unset"


def resolve_settings(
    *,
    cli_api_key: str | None = None,
    cli_base_url: str | None = None,
    cli_model: str | None = None,
    cli_batch_size: int | None = None,
    cli_concurrency: int | None = None,
    cli_temperature: float | None = None,
    cwd: Path | None = None,
    environ: Mapping[str, str] | None = None,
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
            resolved[spec.name] = _coerce_value(spec, cli, source="cli")
            continue
        if spec.env_key and env.get(spec.env_key):
            src = f"env:{spec.env_key}"
            sources[spec.name] = src
            resolved[spec.name] = _coerce_value(
                spec, env[spec.env_key], source=src, parse_strings=True
            )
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
    return ResolvedSettings(
        api_key=api_key if isinstance(api_key, str) else None,
        base_url=base_url if isinstance(base_url, str) else None,
        model=model,
        batch_size=batch_size,
        sources=sources,
        batch_chars=batch_chars,
        concurrency=concurrency,
        temperature=temperature,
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
"""


def write_config_template(path: Path, *, force: bool = False) -> Path:
    if path.exists() and not force:
        raise FileExistsError(f"Config already exists: {path}")
    atomic_write_text(path, CONFIG_TEMPLATE, mode=0o600)
    return path


def update_config_values(
    path: Path,
    updates: Mapping[str, str],
    *,
    extra_specs: Iterable[FieldSpec] = (),
) -> dict[str, str | int | float]:
    """Validate all ``updates``, then atomically write the TOML file once.

    Keeps comments and unrelated lines intact; if any field is invalid or the
    resulting TOML fails to parse, nothing is written to disk.
    """
    spec_map = dict(_FIELD_MAP)
    for spec in extra_specs:
        spec_map[spec.name] = spec

    parsed: dict[str, str | int | float] = {}
    for name, raw in updates.items():
        spec = spec_map.get(name)
        if spec is None:
            known = ", ".join(spec_map)
            raise ValueError(f"Unknown setting {name!r} (known: {known})")
        if spec.kind == "str":
            coerced = _coerce_value(spec, raw, source=str(path))
            # Preserve explicit empty string (e.g. clearing a clearable setting)
            parsed[name] = "" if coerced is None else coerced
        else:
            coerced = _coerce_value(spec, raw, source=str(path), parse_strings=True)
            assert coerced is not None
            parsed[name] = coerced

    if not parsed:
        return {}

    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    lines = text.splitlines()
    for name, value in parsed.items():
        rendered = f"{name} = {value if isinstance(value, (int, float)) else json.dumps(value)}"
        active = re.compile(rf"^\s*{re.escape(name)}\s*=")
        hits = [i for i, line in enumerate(lines) if active.match(line)]
        if hits:
            lines[hits[0]] = rendered
        else:
            lines.append(rendered)

    new_text = "\n".join(lines) + "\n"
    tomllib.loads(new_text)  # raises before anything is written
    atomic_write_text(path, new_text, mode=0o600)
    return parsed


def set_config_value(
    path: Path,
    name: str,
    raw: str,
    *,
    extra_specs: Iterable[FieldSpec] = (),
) -> str | int | float:
    """Set one field in a config TOML, keeping comments and other lines."""
    return update_config_values(path, {name: raw}, extra_specs=extra_specs)[name]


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
        else:
            display = str(getattr(settings, spec.name))
        rows.append((spec.name, display, src))
    return rows


# Keep dataclass field names aligned with SETTING_FIELDS (dev assert).
assert {f.name for f in fields(FileConfig)} == {f.name for f in SETTING_FIELDS}
