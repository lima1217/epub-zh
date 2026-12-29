import { localName, validateMode } from "./common";

export const TRANSLATION_CLASS = "epub-zh-translation";

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

export const BLOCK_TAGS = new Set([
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
]);

export const CONTAINER_TAGS = new Set([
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
]);

export const NESTED_CONTENT_TAGS = new Set([...BLOCK_TAGS, ...CONTAINER_TAGS]);

export const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "math",
  "code",
  "pre",
]);

const CODE_CONTAINER_CLASSES = new Set([
  "code",
  "listing",
  "verbatim",
  "highlight",
  "sourcecode",
  "source-code",
  "programlisting",
]);

const WS_RE = /\s+/g;
const LATIN_RE = /[A-Za-z]/;
const ALPHA_RE = /\p{L}/u;
const URLISH_RE = /^(?:(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w-]+\.[\w.-]+)$/i;
const XML_DECL_RE = /^\s*(<\?xml[^?]*\?>)/i;

export interface BlockUnit {
  index: number;
  element: Element;
  sourceText: string;
}

export interface ParsedXhtml {
  doc: Document;
  isXml: boolean;
  xmlDecl: string | null;
}

function elementText(el: Element): string {
  const parts: string[] = [];
  for (const child of el.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (child.nodeValue) parts.push(child.nodeValue);
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element;
      if (SKIP_TAGS.has(localName(childEl).toLowerCase())) continue;
      parts.push(elementText(childEl));
    }
  }
  return parts.join("").replace(WS_RE, " ").trim();
}

function hasNestedContentChild(el: Element): boolean {
  for (const child of el.children) {
    if (NESTED_CONTENT_TAGS.has(localName(child).toLowerCase())) return true;
  }
  return false;
}

function ownElementText(el: Element): string {
  const parts: string[] = [];
  for (const child of el.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (child.nodeValue) parts.push(child.nodeValue);
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element;
      const name = localName(childEl).toLowerCase();
      if (SKIP_TAGS.has(name) || NESTED_CONTENT_TAGS.has(name)) continue;
      parts.push(elementText(childEl));
    }
  }
  return parts.join("").replace(WS_RE, " ").trim();
}

function isTranslation(el: Element): boolean {
  const cls = el.getAttribute("class") || "";
  return cls.split(/\s+/).includes(TRANSLATION_CLASS);
}

function isCodeContainer(el: Element): boolean {
  const name = localName(el).toLowerCase();
  if (name === "pre" || name === "code") return true;
  const classes = (el.getAttribute("class") || "")
    .split(/\s+/)
    .map((c) => c.toLowerCase())
    .filter(Boolean);
  return classes.some((c) => CODE_CONTAINER_CLASSES.has(c));
}

function underCodeContainer(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (isCodeContainer(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function walkElements(root: Element, visit: (el: Element) => void): void {
  visit(root);
  for (const child of root.children) {
    walkElements(child, visit);
  }
}

export function collectBlocks(root: Element): BlockUnit[] {
  const units: BlockUnit[] = [];
  walkElements(root, (el) => {
    const name = localName(el).toLowerCase();
    if (SKIP_TAGS.has(name) || !BLOCK_TAGS.has(name)) return;
    if (isTranslation(el) || underCodeContainer(el)) return;
    const text = hasNestedContentChild(el) ? ownElementText(el) : elementText(el);
    if (text.length < 2 || !ALPHA_RE.test(text)) return;
    units.push({ index: units.length, element: el, sourceText: text });
  });
  return units;
}

export function needsTranslation(text: string): boolean {
  const t = text.trim();
  return LATIN_RE.test(t) && !URLISH_RE.test(t);
}

export function makeBatches(
  texts: string[],
  opts: { maxChars: number; maxItems: number },
): number[][] {
  const batches: number[][] = [];
  let current: number[] = [];
  let size = 0;
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    if (current.length > 0 && (current.length >= opts.maxItems || size + text.length > opts.maxChars)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(i);
    size += text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function setOwnElementText(el: Element, text: string): void {
  const inlineChildren: Element[] = [];
  for (const child of [...el.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) {
      el.removeChild(child);
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element;
      const name = localName(childEl).toLowerCase();
      if (NESTED_CONTENT_TAGS.has(name)) continue;
      if (SKIP_TAGS.has(name)) {
        el.removeChild(childEl);
        continue;
      }
      inlineChildren.push(childEl);
    }
  }

  if (inlineChildren.length > 0) {
    const first = inlineChildren[0];
    for (const extra of inlineChildren.slice(1)) {
      el.removeChild(extra);
    }
    first.textContent = text;
  } else {
    const doc = el.ownerDocument;
    const textNode = doc.createTextNode(text);
    el.insertBefore(textNode, el.firstChild);
  }
}

function setElementText(el: Element, text: string): void {
  if (hasNestedContentChild(el)) {
    setOwnElementText(el, text);
    return;
  }
  el.textContent = text;
}

function insertTranslationAfter(el: Element, text: string, isXml: boolean): void {
  const parent = el.parentNode;
  if (!parent) return;
  const doc = el.ownerDocument;
  const local = localName(el).toLowerCase();
  const keepTags = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "div"]);
  const tagName = keepTags.has(local) ? local : "p";
  const ns = el.namespaceURI;
  const newEl = ns ? doc.createElementNS(ns, tagName) : doc.createElement(tagName);

  const existing = (el.getAttribute("class") || "")
    .split(/\s+/)
    .filter((c) => c && c !== TRANSLATION_CLASS);
  existing.push(TRANSLATION_CLASS);
  newEl.setAttribute("class", existing.join(" "));
  if (isXml) {
    newEl.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:lang", "zh-CN");
  } else {
    newEl.setAttribute("lang", "zh-CN");
  }
  newEl.textContent = text;
  parent.insertBefore(newEl, el.nextSibling);
}

export function applyTranslations(
  units: BlockUnit[],
  translations: string[],
  mode: string,
  isXml = true,
): void {
  const validated = validateMode(mode);
  if (units.length !== translations.length) {
    throw new Error(
      `Translation count mismatch: ${units.length} units vs ${translations.length} results`,
    );
  }
  for (let i = 0; i < units.length; i++) {
    const zh = translations[i].trim();
    if (!zh) continue;
    if (validated === "zh") {
      setElementText(units[i].element, zh);
    } else {
      insertTranslationAfter(units[i].element, zh, isXml);
    }
  }
}

export function parseXhtml(source: string): ParsedXhtml {
  const declMatch = source.match(XML_DECL_RE);
  const xmlDecl = declMatch ? declMatch[1] : null;
  const parser = new DOMParser();

  const xmlDoc = parser.parseFromString(source, "application/xhtml+xml");
  const hasErr =
    xmlDoc.getElementsByTagName("parsererror").length > 0 ||
    !xmlDoc.documentElement ||
    localName(xmlDoc.documentElement).toLowerCase() === "parsererror";

  if (!hasErr) {
    return { doc: xmlDoc, isXml: true, xmlDecl };
  }

  const htmlDoc = parser.parseFromString(source, "text/html");
  return { doc: htmlDoc, isXml: false, xmlDecl: null };
}

export function serializeXhtml(parsed: ParsedXhtml): string {
  const serializer = new XMLSerializer();
  const out = serializer.serializeToString(parsed.doc);
  if (parsed.isXml) {
    if (/^\s*<\?xml/i.test(out)) return out;
    const decl = parsed.xmlDecl || '<?xml version="1.0" encoding="utf-8"?>';
    return `${decl}\n${out}`;
  }
  return out;
}

export function parseNumbered(text: string, expected: number): string[] {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean);
  const numbered = new Map<number, string>();
  for (const ln of lines) {
    const m = ln.match(/^(\d+)[\.)、]\s*(.*)$/);
    if (m) {
      numbered.set(Number(m[1]), m[2].trim());
    }
  }
  let allPresent = true;
  for (let i = 1; i <= expected; i++) {
    if (!numbered.has(i)) {
      allPresent = false;
      break;
    }
  }
  if (allPresent) {
    const out: string[] = [];
    for (let i = 1; i <= expected; i++) {
      out.push(numbered.get(i)!);
    }
    return out;
  }
  if (numbered.size > 0) {
    throw new ParseError(
      `Could not parse ${expected} numbered translations from model output`,
    );
  }
  if (lines.length === expected) {
    return lines;
  }
  throw new ParseError(
    `Could not parse ${expected} numbered translations from model output`,
  );
}
