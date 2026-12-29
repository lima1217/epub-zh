import {
  DEFAULT_BASE_URL,
  DEFAULT_BATCH_CHARS,
  DEFAULT_BATCH_SIZE,
  DEFAULT_CONCURRENCY,
  DEFAULT_MODEL,
  DEFAULT_TEMPERATURE,
  type TranslationMode,
} from "./common";

const SETTINGS_KEY = "epub-zh-web:settings:v1";
const XYZ_SESSION_KEY = "epub-zh-web:xyz-session:v1";
const DB_NAME = "epub-zh-local";
const DB_VERSION = 1;

export interface LlmSettings {
  apiKey: string;
  baseUrl: string;
  model: string;
  temperature: number;
  batchSize: number;
  batchChars: number;
  concurrency: number;
}

export interface XyzSession {
  accessToken: string;
  refreshToken: string;
  deviceId: string;
  uid: string;
  nickname: string;
  savedAt: number;
}

export type JobPhase = "queued" | "running" | "cancelled" | "failed" | "done";

export interface JobProgress {
  docsDone: number;
  docsTotal: number;
  blocksDone: number;
  blocksTotal: number;
  fraction: number;
}

export interface StoredJob {
  id: string;
  filename: string;
  mode: TranslationMode;
  skipRefs: boolean;
  created: number;
  phase: JobPhase;
  model: string;
  baseUrl: string;
  temperature: number;
  batchSize: number;
  batchChars: number;
  completedDocs: string[];
  /** Per-completed-chapter serialized XHTML stored locally for resumable checkpoints. */
  translatedFiles: Record<string, string>;
  totalDocs: number | null;
  titleZh: string | null;
  outputTitle: string | null;
  failedDoc: string | null;
  error: string | null;
  sourceBlob: Blob;
  outputBlob: Blob | null;
}

export interface TranscriptSegment {
  startMs: number;
  durMs?: number;
  text: string;
}

export interface StoredPodcast {
  key: string;
  eid: string;
  title: string;
  podcastTitle: string;
  pubDate: string;
  durationSeconds: number;
  audioUrl: string;
  segments: TranscriptSegment[];
  fetched: number;
}

export interface StoredYouTube {
  key: string;
  videoId: string;
  title: string;
  channel: string;
  language: string;
  languageCode: string;
  isGenerated: boolean;
  translated: boolean;
  segments: TranscriptSegment[];
  fetched: number;
}

export function defaultSettings(): LlmSettings {
  return {
    apiKey: "",
    baseUrl: DEFAULT_BASE_URL,
    model: DEFAULT_MODEL,
    temperature: DEFAULT_TEMPERATURE,
    batchSize: DEFAULT_BATCH_SIZE,
    batchChars: DEFAULT_BATCH_CHARS,
    concurrency: DEFAULT_CONCURRENCY,
  };
}

export function validateSettingsPatch(
  current: LlmSettings,
  patch: Partial<Record<keyof LlmSettings, string | number>>,
): LlmSettings {
  const next: LlmSettings = { ...current };

  if (patch.apiKey !== undefined) {
    const k = String(patch.apiKey).trim();
    if (k) next.apiKey = k;
  }
  if (patch.baseUrl !== undefined) {
    const b = String(patch.baseUrl).trim();
    next.baseUrl = b || DEFAULT_BASE_URL;
  }
  if (patch.model !== undefined) {
    const m = String(patch.model).trim();
    next.model = m || DEFAULT_MODEL;
  }
  if (patch.temperature !== undefined && String(patch.temperature).trim() !== "") {
    const t = Number(patch.temperature);
    if (!Number.isFinite(t) || t < 0 || t > 2) {
      throw new Error("翻译温度必须在 0.0 到 2.0 之间");
    }
    next.temperature = Math.round(t * 100) / 100;
  }
  if (patch.batchSize !== undefined && String(patch.batchSize).trim() !== "") {
    const bs = Number(patch.batchSize);
    if (!Number.isInteger(bs) || bs < 1 || bs > 40) {
      throw new Error("每批段落数必须是 1–40 的整数");
    }
    next.batchSize = bs;
  }
  if (patch.batchChars !== undefined && String(patch.batchChars).trim() !== "") {
    const bc = Number(patch.batchChars);
    if (!Number.isInteger(bc) || bc < 200 || bc > 20000) {
      throw new Error("每批字符数必须是 200–20000 的整数");
    }
    next.batchChars = bc;
  }
  if (patch.concurrency !== undefined && String(patch.concurrency).trim() !== "") {
    const c = Number(patch.concurrency);
    if (!Number.isInteger(c) || c < 1 || c > 32) {
      throw new Error("同时请求数必须是 1–32 的整数");
    }
    next.concurrency = c;
  }
  return next;
}

export function loadSettings(): LlmSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaultSettings();
    const parsed = JSON.parse(raw) as Partial<LlmSettings>;
    return {
      ...defaultSettings(),
      ...parsed,
    };
  } catch {
    return defaultSettings();
  }
}

export function saveSettings(settings: LlmSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export function clearApiKey(): LlmSettings {
  const next = { ...loadSettings(), apiKey: "" };
  saveSettings(next);
  return next;
}

export function loadXyzSession(): XyzSession | null {
  try {
    const raw = localStorage.getItem(XYZ_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<XyzSession>;
    if (!parsed.accessToken) return null;
    return {
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken || "",
      deviceId: parsed.deviceId || crypto.randomUUID(),
      uid: parsed.uid || "",
      nickname: parsed.nickname || "",
      savedAt: parsed.savedAt || Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveXyzSession(session: XyzSession): void {
  localStorage.setItem(XYZ_SESSION_KEY, JSON.stringify(session));
}

export function clearXyzSession(): void {
  localStorage.removeItem(XYZ_SESSION_KEY);
}

// ---------- IndexedDB ----------

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("jobs")) {
        db.createObjectStore("jobs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("podcasts")) {
        db.createObjectStore("podcasts", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("youtube")) {
        db.createObjectStore("youtube", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
  return dbPromise;
}

function txRun<T>(
  storeName: "jobs" | "podcasts" | "youtube",
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = fn(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IndexedDB request failed"));
      }),
  );
}

export async function listStoredJobs(): Promise<StoredJob[]> {
  const all = await txRun<StoredJob[]>("jobs", "readonly", (s) => s.getAll());
  return all.sort((a, b) => b.created - a.created);
}

export async function getStoredJob(id: string): Promise<StoredJob | undefined> {
  return txRun<StoredJob | undefined>("jobs", "readonly", (s) => s.get(id));
}

export async function putStoredJob(job: StoredJob): Promise<void> {
  await txRun("jobs", "readwrite", (s) => s.put(job));
}

export async function deleteStoredJob(id: string): Promise<void> {
  await txRun("jobs", "readwrite", (s) => s.delete(id));
}

export async function listStoredPodcasts(): Promise<StoredPodcast[]> {
  const all = await txRun<StoredPodcast[]>("podcasts", "readonly", (s) => s.getAll());
  return all.sort((a, b) => b.fetched - a.fetched);
}

export async function putStoredPodcast(item: StoredPodcast): Promise<void> {
  await txRun("podcasts", "readwrite", (s) => s.put(item));
}

export async function deleteStoredPodcast(key: string): Promise<void> {
  await txRun("podcasts", "readwrite", (s) => s.delete(key));
}

export async function listStoredYouTube(): Promise<StoredYouTube[]> {
  const all = await txRun<StoredYouTube[]>("youtube", "readonly", (s) => s.getAll());
  return all.sort((a, b) => b.fetched - a.fetched);
}

export async function putStoredYouTube(item: StoredYouTube): Promise<void> {
  await txRun("youtube", "readwrite", (s) => s.put(item));
}

export async function deleteStoredYouTube(key: string): Promise<void> {
  await txRun("youtube", "readwrite", (s) => s.delete(key));
}

export async function clearAllIndexedData(): Promise<void> {
  await Promise.all([
    txRun("jobs", "readwrite", (s) => s.clear()),
    txRun("podcasts", "readwrite", (s) => s.clear()),
    txRun("youtube", "readwrite", (s) => s.clear()),
  ]);
}

export async function estimateStorageUsage(): Promise<{ usage: number; quota: number } | null> {
  if (!navigator.storage?.estimate) return null;
  try {
    const est = await navigator.storage.estimate();
    return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
  } catch {
    return null;
  }
}
