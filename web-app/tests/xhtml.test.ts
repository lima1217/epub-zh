import { describe, expect, it } from "vitest";
import {
  applyTranslations,
  collectBlocks,
  makeBatches,
  needsTranslation,
  ParseError,
  parseNumbered,
  parseXhtml,
  serializeXhtml,
} from "../src/lib/xhtml";

describe("xhtml core", () => {
  it("collects leaf text blocks while skipping code containers and existing translations", () => {
    const sample = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1>Chapter One</h1>
  <p>Hello <em>world</em> from the book.</p>
  <p class="epub-zh-translation">已翻译段落</p>
  <div class="code"><p>const x = 1;</p></div>
  <pre><code>let y = 2;</code></pre>
  <li>Part One<ol><li>Nested item text</li></ol></li>
</body>
</html>`;
    const parsed = parseXhtml(sample);
    const units = collectBlocks(parsed.doc.documentElement);
    expect(units.map((u) => u.sourceText)).toEqual([
      "Chapter One",
      "Hello world from the book.",
      "Part One",
      "Nested item text",
    ]);
  });

  it("applies zh translations preserving nested lists", () => {
    const sample = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <li><a href="ch1.xhtml">Chapter One</a><ol><li>Section A</li></ol></li>
</body>
</html>`;
    const parsed = parseXhtml(sample);
    const units = collectBlocks(parsed.doc.documentElement);
    applyTranslations(units, ["第一章", "第一节"], "zh", parsed.isXml);
    const out = serializeXhtml(parsed);
    expect(out).toContain("第一章");
    expect(out).toContain("第一节");
    expect(out).toContain('href="ch1.xhtml"');
    expect(out).toContain("<ol>");
  });

  it("applies bilingual translations as sibling elements with epub-zh-translation class", () => {
    const sample = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body><p class="lead">Hello world.</p></body>
</html>`;
    const parsed = parseXhtml(sample);
    const units = collectBlocks(parsed.doc.documentElement);
    applyTranslations(units, ["你好世界。"], "bilingual", parsed.isXml);
    const ps = parsed.doc.getElementsByTagName("p");
    expect(ps.length).toBe(2);
    expect(ps[0].textContent).toBe("Hello world.");
    expect(ps[1].textContent).toBe("你好世界。");
    expect(ps[1].getAttribute("class")).toContain("epub-zh-translation");
  });

  it("filters non-Latin text and bare URLs in needsTranslation", () => {
    expect(needsTranslation("Hello world")).toBe(true);
    expect(needsTranslation("12345")).toBe(false);
    expect(needsTranslation("纯中文标题")).toBe(false);
    expect(needsTranslation("https://example.com/book")).toBe(false);
    expect(needsTranslation("author@example.com")).toBe(false);
  });

  it("batches greedily by maxItems and maxChars", () => {
    const batches = makeBatches(["aaaa", "bbbb", "ccccccccc", "dd"], {
      maxChars: 8,
      maxItems: 2,
    });
    expect(batches).toEqual([[0, 1], [2], [3]]);
  });

  it("parses numbered output strictly and throws on gapped numbering", () => {
    expect(parseNumbered("1. 第一段\n2) 第二段\n3、第三段", 3)).toEqual([
      "第一段",
      "第二段",
      "第三段",
    ]);
    expect(() => parseNumbered("1. 第一段\n3. 第三段", 3)).toThrow(ParseError);
    expect(parseNumbered("第一段\n第二段", 2)).toEqual(["第一段", "第二段"]);
  });
});
