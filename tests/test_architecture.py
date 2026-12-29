"""Static AST import-boundary fences keeping uncomplected concerns separated."""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src" / "epub_zh"


def _imports_of(module_name: str) -> set[str]:
    tree = ast.parse((SRC / f"{module_name}.py").read_text(encoding="utf-8"))
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                found.add(alias.name)
                found.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            found.add(node.module)
            found.add(node.module.split(".")[0])
    return found


@pytest.mark.parametrize(
    ("module", "forbidden"),
    [
        # Pure primitives: zero internal or third-party deps
        ("common", {"epub_zh", "lxml", "openai", "rich", "typer", "http"}),
        # Pure XHTML & batch core: no network, SDK, config, CLI, or HTTP
        ("xhtml", {"openai", "rich", "typer", "http", "os", "epub_zh.config", "epub_zh.server", "epub_zh.cli", "epub_zh.translate"}),
        # Pure EPUB container / metadata / backmatter: no job state, config, LLM, or UI
        ("epub_io", {"openai", "rich", "typer", "http", "json", "epub_zh.config", "epub_zh.jobs", "epub_zh.server", "epub_zh.cli"}),
        ("backmatter", {"openai", "rich", "typer", "http", "xml", "epub_zh.config", "epub_zh.jobs", "epub_zh.translate", "epub_zh.server"}),
        ("metadata", {"openai", "rich", "typer", "http", "epub_zh.config", "epub_zh.jobs", "epub_zh.translate", "epub_zh.server"}),
        # Core LLM settings: zero knowledge of optional transcript plugins or UI
        ("config", {"openai", "rich", "typer", "http", "lxml", "epub_zh.youtube", "epub_zh.podcast", "epub_zh.transcripts", "epub_zh.server"}),
        # Pure orchestration pipeline: zero Rich/CLI/HTTP/os.environ coupling
        ("pipeline", {"rich", "typer", "http", "os", "epub_zh.server", "epub_zh.cli"}),
        # Optional transcript plugins: deletable whole, zero EPUB-core coupling
        ("transcripts", {"lxml", "openai", "rich", "typer", "http", "epub_zh.epub_io", "epub_zh.metadata", "epub_zh.backmatter", "epub_zh.xhtml", "epub_zh.pipeline", "epub_zh.jobs", "epub_zh.translate"}),
        ("podcast", {"lxml", "openai", "rich", "typer", "http", "epub_zh.epub_io", "epub_zh.metadata", "epub_zh.backmatter", "epub_zh.xhtml", "epub_zh.pipeline", "epub_zh.jobs", "epub_zh.translate"}),
        ("youtube", {"lxml", "openai", "rich", "typer", "http", "epub_zh.epub_io", "epub_zh.metadata", "epub_zh.backmatter", "epub_zh.xhtml", "epub_zh.pipeline", "epub_zh.jobs", "epub_zh.translate"}),
    ],
)
def test_module_import_boundaries(module: str, forbidden: set[str]) -> None:
    actual = _imports_of(module)
    violations = sorted(actual & forbidden)
    assert not violations, f"{module}.py violates import boundary: {violations}"
