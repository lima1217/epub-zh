export type TranslationMode = "zh" | "bilingual";

export const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
export const DEFAULT_MODEL = "deepseek-flash";
export const DEFAULT_BATCH_SIZE = 40;
export const DEFAULT_BATCH_CHARS = 3000;
export const DEFAULT_CONCURRENCY = 8;
export const DEFAULT_TEMPERATURE = 1.3;

export const MODE_LABEL: Record<TranslationMode, string> = {
  zh: "中文版",
  bilingual: "中英对照",
};

export const MODE_DISPLAY: Record<TranslationMode, string> = {
  zh: "仅中文",
  bilingual: "中英对照",
};

export const ID_SUFFIX: Record<TranslationMode, string> = {
  zh: "-zh",
  bilingual: "-zh-bilingual",
};

export function validateMode(mode: string): TranslationMode {
  if (mode === "zh" || mode === "bilingual") return mode;
  throw new Error(`mode must be 'zh' or 'bilingual', got ${JSON.stringify(mode)}`);
}

export function localName(node: Element): string {
  return node.localName || node.tagName.replace(/^[^:]+:/, "");
}

export function safeFilename(title: string, fallback = "book"): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .replace(/^[. ]+|[. ]+$/g, "");
  return (cleaned || fallback).slice(0, 120);
}

export function redactKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "*".repeat(trimmed.length);
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

export function randomHex(bytes = 6): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}
