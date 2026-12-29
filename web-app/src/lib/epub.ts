import JSZip from "jszip";
import { ID_SUFFIX, localName, MODE_LABEL, type TranslationMode } from "./common";
import { type BlockUnit, type ParsedXhtml, parseXhtml, serializeXhtml } from "./xhtml";

const CONTENT_MEDIA_TYPES = new Set([
  "application/xhtml+xml",
  "text/html",
  "application/x-dtbook+xml",
]);

const REF_TYPES = new Set(["index", "bibliography"]);
const OPS_NS = "http://www.idpf.org/2007/ops";
const DC_NS = "http://purl.org/dc/elements/1.1/";
const HEADING_SCAN = 5;
const TITLE_RE =
  /^(?:(?:general|subject|name|selected|select|annotated)\s+)?(?:index|index of names|index of subjects|bibliography|references|works cited|sources|further reading|suggested reading|recommended reading|sources and further reading)$/i;
const SPLIT_RE = /^(.+)_split_(\d+)$/;
const CJK_RE = /[\u3400-\u9fff]/;
const QUOTES_TRIM_RE = /^[《》〈〉「」『』"'“”‘’\s]+|[《》〈〉「」『』"'“”‘’\s]+$/g;

export interface EpubArchive {
  zip: JSZip;
  opfPath: string;
  opfDir: string;
}

function assertSafeArchivePath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error(`Unsafe path in EPUB archive: ${JSON.stringify(raw)}`);
  }
  const parts = normalized.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.includes("..")) {
    throw new Error(`Unsafe path in EPUB archive: ${JSON.stringify(raw)}`);
  }
  return parts.join("/");
}

function dirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

function stemOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot === -1 ? base : base.slice(0, dot);
}

export function resolveHref(baseDir: string, href: string): string | null {
  const raw = href.split("#", 1)[0];
  let cleaned: string;
  try {
    cleaned = decodeURIComponent(raw);
  } catch {
    cleaned = raw;
  }
  if (!cleaned) return null;
  if (cleaned.startsWith("/") || /^[a-z]+:/i.test(cleaned)) return null;
  const combined = baseDir ? `${baseDir}/${cleaned}` : cleaned;
  const stack: string[] = [];
  for (const part of combined.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null; // escapes archive root
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

function parseXmlDoc(xml: string): Document {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length === 0 && doc.documentElement) {
    return doc;
  }
  return parser.parseFromString(xml, "text/html");
}

function serializeXmlDoc(doc: Document): string {
  const out = new XMLSerializer().serializeToString(doc);
  if (/^\s*<\?xml/i.test(out)) return out;
  return `<?xml version="1.0" encoding="utf-8"?>\n${out}`;
}

export async function openEpub(blob: Blob | ArrayBuffer | Uint8Array): Promise<EpubArchive> {
  const zip = await JSZip.loadAsync(blob);
  for (const name of Object.keys(zip.files)) {
    assertSafeArchivePath(name);
  }

  let opfPath: string | null = null;
  const containerFile = zip.file("META-INF/container.xml");
  if (containerFile) {
    const containerXml = await containerFile.async("string");
    const doc = parseXmlDoc(containerXml);
    const rootfiles = [...doc.getElementsByTagName("*")].filter(
      (el) => localName(el).toLowerCase() === "rootfile",
    );
    const fullPath = rootfiles[0]?.getAttribute("full-path");
    if (fullPath) {
      const safe = assertSafeArchivePath(fullPath);
      if (zip.file(safe)) {
        opfPath = safe;
      }
    }
  }

  if (!opfPath) {
    const candidates = Object.keys(zip.files)
      .filter((k) => !zip.files[k].dir && k.toLowerCase().endsWith(".opf"))
      .sort();
    if (candidates.length === 0) {
      throw new Error("EPUB 中找不到 OPF 封装文件");
    }
    opfPath = candidates[0];
  }

  return { zip, opfPath, opfDir: dirOf(opfPath) };
}

export async function listContentDocs(epub: EpubArchive): Promise<string[]> {
  const opfXml = await epub.zip.file(epub.opfPath)!.async("string");
  const doc = parseXmlDoc(opfXml);

  const manifest = new Map<string, string>();
  for (const el of doc.getElementsByTagName("*")) {
    if (localName(el) !== "item") continue;
    const id = el.getAttribute("id");
    const href = el.getAttribute("href");
    const media = el.getAttribute("media-type") || "";
    if (id && href && CONTENT_MEDIA_TYPES.has(media)) {
      manifest.set(id, href);
    }
  }

  const docs: string[] = [];
  const seen = new Set<string>();
  for (const el of doc.getElementsByTagName("*")) {
    if (localName(el) !== "itemref") continue;
    const idref = el.getAttribute("idref");
    if (!idref || !manifest.has(idref)) continue;
    const resolved = resolveHref(epub.opfDir, manifest.get(idref)!);
    if (!resolved) {
      throw new Error(`Content doc path escapes EPUB root: ${manifest.get(idref)}`);
    }
    if (epub.zip.file(resolved) && !seen.has(resolved)) {
      docs.push(resolved);
      seen.add(resolved);
    }
  }

  if (docs.length > 0) return docs;

  const prefix = epub.opfDir ? `${epub.opfDir}/` : "";
  const fallback = Object.keys(epub.zip.files)
    .filter((k) => {
      if (epub.zip.files[k].dir) return false;
      if (prefix && !k.startsWith(prefix)) return false;
      return /\.(xhtml|html|htm)$/i.test(k);
    })
    .sort();
  if (fallback.length === 0) {
    throw new Error("EPUB 中找不到 XHTML/HTML 正文文档");
  }
  return fallback;
}

function getEpubTypes(el: Element): string[] {
  const raw =
    el.getAttributeNS(OPS_NS, "type") ||
    el.getAttribute("epub:type") ||
    "";
  return raw
    .split(/\s+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

async function landmarkDocs(epub: EpubArchive): Promise<Set<string>> {
  const opfXml = await epub.zip.file(epub.opfPath)!.async("string");
  const doc = parseXmlDoc(opfXml);
  const found = new Set<string>();
  const navHrefs: string[] = [];

  for (const el of doc.getElementsByTagName("*")) {
    const name = localName(el);
    if (name === "reference") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (REF_TYPES.has(type)) {
        const path = resolveHref(epub.opfDir, el.getAttribute("href") || "");
        if (path) found.add(path);
      }
    } else if (name === "item") {
      const props = (el.getAttribute("properties") || "").split(/\s+/);
      if (props.includes("nav")) {
        const href = el.getAttribute("href") || "";
        if (href) navHrefs.push(href);
      }
    }
  }

  for (const href of navHrefs) {
    const navPath = resolveHref(epub.opfDir, href);
    if (!navPath) continue;
    const navFile = epub.zip.file(navPath);
    if (!navFile) continue;
    try {
      const navText = await navFile.async("string");
      const navParsed = parseXhtml(navText);
      const navDir = dirOf(navPath);
      for (const el of navParsed.doc.getElementsByTagName("*")) {
        if (localName(el).toLowerCase() !== "a") continue;
        if (getEpubTypes(el).some((t) => REF_TYPES.has(t))) {
          const target = resolveHref(navDir, el.getAttribute("href") || "");
          if (target) found.add(target);
        }
      }
    } catch {
      // ignore malformed nav
    }
  }
  return found;
}

function typedAsReference(doc: Document): boolean {
  const bodies = [...doc.getElementsByTagName("*")].filter(
    (el) => localName(el).toLowerCase() === "body",
  );
  const body = bodies[0];
  if (!body) return false;
  const candidates: Element[] = [body, ...body.children];
  return candidates.some((el) => getEpubTypes(el).some((t) => REF_TYPES.has(t)));
}

function titledAsReference(units: BlockUnit[]): boolean {
  for (const u of units.slice(0, HEADING_SCAN)) {
    const cleaned = u.sourceText.trim().replace(/[.:]+$/, "");
    if (TITLE_RE.test(cleaned)) return true;
  }
  return false;
}

export async function referenceDocs(
  epub: EpubArchive,
  docs: string[],
  parsed: Map<string, { xhtml: ParsedXhtml; units: BlockUnit[] }>,
): Promise<Set<string>> {
  const docSet = new Set(docs);
  const marked = new Set<string>();
  for (const p of await landmarkDocs(epub)) {
    if (docSet.has(p)) marked.add(p);
  }
  for (const [docKey, entry] of parsed.entries()) {
    if (typedAsReference(entry.xhtml.doc) || titledAsReference(entry.units)) {
      marked.add(docKey);
    }
  }

  const result = new Set<string>();
  let inherited: string | null = null;
  for (const docKey of docs) {
    const m = stemOf(docKey).match(SPLIT_RE);
    const base = m ? `${dirOf(docKey)}/${m[1]}` : null;
    if (marked.has(docKey)) {
      result.add(docKey);
      inherited = base;
    } else if (base !== null && base === inherited) {
      result.add(docKey);
    } else {
      inherited = null;
    }
  }
  return result;
}

export async function readTitle(epub: EpubArchive): Promise<string | null> {
  const opfXml = await epub.zip.file(epub.opfPath)!.async("string");
  const doc = parseXmlDoc(opfXml);
  for (const el of doc.getElementsByTagName("*")) {
    if (localName(el) === "title" && (!el.namespaceURI || el.namespaceURI === DC_NS)) {
      const text = (el.textContent || "").split(/\s+/).filter(Boolean).join(" ");
      if (text) return text;
    }
  }
  return null;
}

export function cleanTranslatedTitle(text: string | null | undefined): string | null {
  if (!text) return null;
  const cleaned = text
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .replace(QUOTES_TRIM_RE, "");
  return cleaned || null;
}

export function outputTitle(
  original: string | null | undefined,
  translated: string | null | undefined,
  mode: TranslationMode,
): string | null {
  const clean = cleanTranslatedTitle(translated);
  const hasZh = Boolean(clean && CJK_RE.test(clean));
  if (mode === "zh" && hasZh) return clean;
  const base = hasZh ? clean : original;
  if (!base) return null;
  return `${base}（${MODE_LABEL[mode] || "中文版"}）`;
}

export async function applyOutputMetadata(
  epub: EpubArchive,
  opts: { title: string | null; mode: TranslationMode },
): Promise<void> {
  const opfXml = await epub.zip.file(epub.opfPath)!.async("string");
  const doc = parseXmlDoc(opfXml);
  const root = doc.documentElement;
  const suffix = ID_SUFFIX[opts.mode] || "-zh";

  if (opts.title) {
    for (const el of doc.getElementsByTagName("*")) {
      if (localName(el) === "title" && (!el.namespaceURI || el.namespaceURI === DC_NS)) {
        el.textContent = opts.title;
        break;
      }
    }
    for (const meta of doc.getElementsByTagName("*")) {
      if (localName(meta) === "meta" && meta.getAttribute("name") === "calibre:title_sort") {
        meta.setAttribute("content", opts.title);
      }
    }
  }

  if (opts.mode === "zh") {
    for (const el of doc.getElementsByTagName("*")) {
      if (localName(el) === "language" && (!el.namespaceURI || el.namespaceURI === DC_NS)) {
        el.textContent = "zh-CN";
        break;
      }
    }
  }

  const uidAttr = root?.getAttribute("unique-identifier");
  let oldUid: string | null = null;
  let newUid: string | null = null;
  const idents = [...doc.getElementsByTagName("*")].filter(
    (el) => localName(el) === "identifier" && (!el.namespaceURI || el.namespaceURI === DC_NS),
  );
  for (const ident of idents) {
    if (ident.getAttribute("id") === uidAttr && ident.textContent?.trim()) {
      oldUid = ident.textContent.trim();
      newUid = oldUid.endsWith(suffix) ? oldUid : oldUid + suffix;
      break;
    }
  }
  if (oldUid && newUid && newUid !== oldUid) {
    for (const ident of idents) {
      if ((ident.textContent || "").trim() === oldUid) {
        ident.textContent = newUid;
      }
    }
  }

  epub.zip.file(epub.opfPath, serializeXmlDoc(doc));

  // Keep NCX docTitle / dtb:uid in sync
  for (const item of doc.getElementsByTagName("*")) {
    if (localName(item) !== "item") continue;
    if (item.getAttribute("media-type") !== "application/x-dtbncx+xml") continue;
    const ncxPath = resolveHref(epub.opfDir, item.getAttribute("href") || "");
    if (!ncxPath) continue;
    const ncxFile = epub.zip.file(ncxPath);
    if (!ncxFile) continue;
    const ncxDoc = parseXmlDoc(await ncxFile.async("string"));
    if (opts.title) {
      for (const el of ncxDoc.getElementsByTagName("*")) {
        if (localName(el) === "docTitle") {
          for (const child of el.children) {
            if (localName(child) === "text") child.textContent = opts.title;
          }
        }
      }
    }
    if (oldUid && newUid && newUid !== oldUid) {
      for (const meta of ncxDoc.getElementsByTagName("*")) {
        if (
          localName(meta) === "meta" &&
          meta.getAttribute("name") === "dtb:uid" &&
          (meta.getAttribute("content") || "").trim() === oldUid
        ) {
          meta.setAttribute("content", newUid);
        }
      }
    }
    epub.zip.file(ncxPath, serializeXmlDoc(ncxDoc));
  }
}

export async function packEpub(epub: EpubArchive): Promise<Blob> {
  const out = new JSZip();
  const mimetypeFile = epub.zip.file("mimetype");
  if (mimetypeFile) {
    const content = await mimetypeFile.async("uint8array");
    out.file("mimetype", content, { compression: "STORE" });
  }

  const names = Object.keys(epub.zip.files)
    .filter((name) => !epub.zip.files[name].dir && name !== "mimetype")
    .sort();
  for (const name of names) {
    const content = await epub.zip.file(name)!.async("uint8array");
    out.file(name, content, { compression: "DEFLATE" });
  }

  return out.generateAsync({
    type: "blob",
    mimeType: "application/epub+zip",
  });
}

export { parseXhtml, serializeXhtml };
