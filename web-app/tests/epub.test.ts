import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  applyOutputMetadata,
  listContentDocs,
  openEpub,
  outputTitle,
  packEpub,
  parseXhtml,
  readTitle,
  referenceDocs,
} from "../src/lib/epub";
import { collectBlocks } from "../src/lib/xhtml";

async function makeMinimalEpub(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Dream Machine</dc:title>
    <dc:language>en</dc:language>
    <dc:identifier id="BookId">urn:uuid:12345</dc:identifier>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="r0" href="refs_split_000.xhtml" media-type="application/xhtml+xml"/>
    <item id="r1" href="refs_split_001.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"/>
    <itemref idref="r0"/>
    <itemref idref="r1"/>
  </spine>
</package>`,
  );
  zip.file(
    "OEBPS/toc.ncx",
    `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="urn:uuid:12345"/></head>
  <docTitle><text>The Dream Machine</text></docTitle>
</ncx>`,
  );
  zip.file(
    "OEBPS/ch1.xhtml",
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter 1</h1><p>Computing history.</p></body></html>`,
  );
  zip.file(
    "OEBPS/refs_split_000.xhtml",
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Bibliography</h1><p>Smith, 1990.</p></body></html>`,
  );
  zip.file(
    "OEBPS/refs_split_001.xhtml",
    `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Jones, 1991.</p></body></html>`,
  );
  return zip.generateAsync({ type: "uint8array" });
}

describe("epub container, backmatter, and metadata", () => {
  it("opens EPUB, lists spine docs, detects split bibliography docs, and rewrites metadata", async () => {
    const raw = await makeMinimalEpub();
    const epub = await openEpub(raw);
    const docs = await listContentDocs(epub);
    expect(docs).toEqual([
      "OEBPS/ch1.xhtml",
      "OEBPS/refs_split_000.xhtml",
      "OEBPS/refs_split_001.xhtml",
    ]);

    const parsed = new Map();
    for (const d of docs) {
      const xhtml = parseXhtml(await epub.zip.file(d)!.async("string"));
      parsed.set(d, { xhtml, units: collectBlocks(xhtml.doc.documentElement) });
    }
    const refs = await referenceDocs(epub, docs, parsed);
    expect([...refs].sort()).toEqual([
      "OEBPS/refs_split_000.xhtml",
      "OEBPS/refs_split_001.xhtml",
    ]);

    expect(await readTitle(epub)).toBe("The Dream Machine");
    const newTitle = outputTitle("The Dream Machine", "《梦想机器》", "bilingual");
    expect(newTitle).toBe("梦想机器（中英对照）");

    await applyOutputMetadata(epub, { title: newTitle, mode: "bilingual" });
    const packed = await packEpub(epub);
    const reopened = await JSZip.loadAsync(await packed.arrayBuffer());
    expect(Object.keys(reopened.files)[0]).toBe("mimetype");

    const opfText = await reopened.file("OEBPS/content.opf")!.async("string");
    expect(opfText).toContain("梦想机器（中英对照）");
    expect(opfText).toContain("urn:uuid:12345-zh-bilingual");

    const ncxText = await reopened.file("OEBPS/toc.ncx")!.async("string");
    expect(ncxText).toContain("梦想机器（中英对照）");
    expect(ncxText).toContain("urn:uuid:12345-zh-bilingual");
  });

  it("rejects zip-slip archive members", async () => {
    const zip = new JSZip();
    zip.file("../evil.txt", "boom");
    const buf = await zip.generateAsync({ type: "uint8array" });
    await expect(openEpub(buf)).rejects.toThrow(/Unsafe path/);
  });
});
