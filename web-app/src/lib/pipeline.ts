import { MODE_LABEL, randomHex, safeFilename, type TranslationMode } from "./common";
import {
  applyOutputMetadata,
  listContentDocs,
  openEpub,
  outputTitle,
  packEpub,
  parseXhtml,
  readTitle,
  referenceDocs,
  serializeXhtml,
} from "./epub";
import {
  deleteStoredJob,
  getStoredJob,
  type JobPhase,
  type JobProgress,
  listStoredJobs,
  loadSettings,
  putStoredJob,
  type StoredJob,
} from "./storage";
import { type BatchTranslator, BrowserTranslator } from "./translator";
import {
  applyTranslations,
  type BlockUnit,
  collectBlocks,
  makeBatches,
  needsTranslation,
  type ParsedXhtml,
} from "./xhtml";

const INTERRUPTED_ERROR = "上次页面关闭前未完成，可点“继续翻译”从断点恢复";

export interface JobView {
  id: string;
  filename: string;
  downloadName: string;
  mode: TranslationMode;
  skipRefs: boolean;
  created: number;
  status: JobPhase;
  error: string | null;
  percent: number;
  docsDone: number;
  docsTotal: number;
  blocksDone: number;
  blocksTotal: number;
}

export function jobDownloadName(job: Pick<StoredJob, "outputTitle" | "filename" | "mode">): string {
  if (job.outputTitle) {
    return `${safeFilename(job.outputTitle)}.epub`;
  }
  const stem = job.filename.toLowerCase().endsWith(".epub")
    ? job.filename.slice(0, -5)
    : job.filename;
  return `${safeFilename(stem)}（${MODE_LABEL[job.mode] || "中文版"}）.epub`;
}

interface DocWork {
  key: string;
  xhtml: ParsedXhtml;
  units: BlockUnit[];
  textIds: number[];
  waiting: Set<number>;
}

export class BrowserJobManager {
  private jobs = new Map<string, StoredJob>();
  private progress = new Map<string, JobProgress>();
  private queue: string[] = [];
  private activeId: string | null = null;
  private activeAbort: AbortController | null = null;
  private listeners = new Set<() => void>();
  private readonly translatorFactory?: (job: StoredJob) => BatchTranslator;

  constructor(opts?: { translatorFactory?: (job: StoredJob) => BatchTranslator }) {
    this.translatorFactory = opts?.translatorFactory;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  async init(): Promise<void> {
    const stored = await listStoredJobs();
    for (const job of stored) {
      let mutated = false;
      if (job.phase === "done" && !job.outputBlob) {
        job.phase = "failed";
        job.error = job.error || INTERRUPTED_ERROR;
        mutated = true;
      } else if (job.phase === "running" || job.phase === "queued") {
        job.phase = "failed";
        job.error = job.error || INTERRUPTED_ERROR;
        mutated = true;
      }
      if (mutated) {
        await putStoredJob(job);
      }
      this.jobs.set(job.id, job);
      if (job.totalDocs) {
        this.progress.set(job.id, {
          docsDone: job.completedDocs.length,
          docsTotal: job.totalDocs,
          blocksDone: 0,
          blocksTotal: 0,
          fraction: job.phase === "done" ? 1 : job.completedDocs.length / job.totalDocs,
        });
      }
    }
    this.notify();
  }

  listViews(): JobView[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.created - a.created)
      .map((j) => {
        const p = this.progress.get(j.id);
        const percent =
          j.phase === "done"
            ? 100
            : p
              ? Math.min(99.9, Math.round(p.fraction * 1000) / 10)
              : 0;
        return {
          id: j.id,
          filename: j.filename,
          downloadName: jobDownloadName(j),
          mode: j.mode,
          skipRefs: j.skipRefs,
          created: j.created,
          status: j.phase,
          error: j.error,
          percent,
          docsDone: p?.docsDone ?? j.completedDocs.length,
          docsTotal: p?.docsTotal ?? (j.totalDocs ?? 0),
          blocksDone: p?.blocksDone ?? 0,
          blocksTotal: p?.blocksTotal ?? 0,
        };
      });
  }

  async addJob(file: File, opts: { mode: TranslationMode; skipRefs: boolean }): Promise<StoredJob> {
    const settings = loadSettings();
    const job: StoredJob = {
      id: randomHex(6),
      filename: file.name || "book.epub",
      mode: opts.mode,
      skipRefs: opts.skipRefs,
      created: Date.now() / 1000,
      phase: "queued",
      model: settings.model,
      baseUrl: settings.baseUrl,
      temperature: settings.temperature,
      batchSize: settings.batchSize,
      batchChars: settings.batchChars,
      completedDocs: [],
      translatedFiles: {},
      totalDocs: null,
      titleZh: null,
      outputTitle: null,
      failedDoc: null,
      error: null,
      sourceBlob: file,
      outputBlob: null,
    };
    await putStoredJob(job);
    this.jobs.set(job.id, job);
    this.queue.push(job.id);
    this.notify();
    void this.pump();
    return job;
  }

  async resumeJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) throw new Error("任务不存在");
    if (job.phase !== "failed" && job.phase !== "cancelled") return;
    const settings = loadSettings();
    if (!this.translatorFactory && !settings.apiKey.trim()) {
      throw new Error("请先在设置里配置 API Key");
    }
    // If the job never completed any chapters yet, allow updated settings to take effect.
    if (job.completedDocs.length === 0) {
      job.model = settings.model;
      job.baseUrl = settings.baseUrl;
      job.temperature = settings.temperature;
      job.batchSize = settings.batchSize;
      job.batchChars = settings.batchChars;
    }
    job.phase = "queued";
    job.failedDoc = null;
    job.error = null;
    await putStoredJob(job);
    if (!this.queue.includes(id)) this.queue.push(id);
    this.notify();
    void this.pump();
  }

  async cancelJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    if (this.activeId === id && this.activeAbort) {
      this.activeAbort.abort();
      return;
    }
    if (job.phase === "queued") {
      this.queue = this.queue.filter((qid) => qid !== id);
      job.phase = "cancelled";
      job.error = null;
      await putStoredJob(job);
      this.notify();
    }
  }

  async removeJob(id: string): Promise<void> {
    if (this.activeId === id) {
      throw new Error("请先取消正在翻译的任务再删除");
    }
    this.queue = this.queue.filter((qid) => qid !== id);
    this.jobs.delete(id);
    this.progress.delete(id);
    await deleteStoredJob(id);
    this.notify();
  }

  async getOutputBlob(id: string): Promise<{ blob: Blob; name: string }> {
    const job = this.jobs.get(id) || (await getStoredJob(id));
    if (!job || !job.outputBlob) {
      throw new Error("译文文件尚未就绪");
    }
    return { blob: job.outputBlob, name: jobDownloadName(job) };
  }

  async clearAll(): Promise<void> {
    if (this.activeAbort) this.activeAbort.abort();
    this.queue = [];
    this.jobs.clear();
    this.progress.clear();
    this.notify();
  }

  private async pump(): Promise<void> {
    if (this.activeId !== null) return;
    const nextId = this.queue.shift();
    if (!nextId) return;
    const job = this.jobs.get(nextId);
    if (!job || job.phase !== "queued") {
      void this.pump();
      return;
    }

    this.activeId = nextId;
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    try {
      await this.executeJob(job, ctrl.signal);
    } finally {
      this.activeId = null;
      this.activeAbort = null;
      this.notify();
      void this.pump();
    }
  }

  private async executeJob(job: StoredJob, signal: AbortSignal): Promise<void> {
    const settings = loadSettings();
    if (!this.translatorFactory && !settings.apiKey.trim()) {
      job.phase = "failed";
      job.error = "未配置 API Key，请点击右上角「设置」填写后点「继续翻译」";
      await putStoredJob(job);
      this.notify();
      return;
    }

    job.phase = "running";
    job.failedDoc = null;
    job.error = null;
    await putStoredJob(job);
    this.notify();

    try {
      const epub = await openEpub(job.sourceBlob);
      // Re-apply previously completed chapters from IndexedDB checkpoint
      for (const [docKey, content] of Object.entries(job.translatedFiles)) {
        epub.zip.file(docKey, content);
      }

      const docs = await listContentDocs(epub);
      const doneBefore = new Set(job.completedDocs);
      const parsed = new Map<string, { xhtml: ParsedXhtml; units: BlockUnit[] }>();

      for (const docKey of docs) {
        const raw = await epub.zip.file(docKey)!.async("string");
        const xhtml = parseXhtml(raw);
        const root = xhtml.doc.documentElement;
        const units = root ? collectBlocks(root) : [];
        parsed.set(docKey, { xhtml, units });
      }

      const refs = job.skipRefs ? await referenceDocs(epub, docs, parsed) : new Set<string>();
      const texts: string[] = [];
      const textIndex = new Map<string, number>();
      const work: DocWork[] = [];

      for (const docKey of docs) {
        if (doneBefore.has(docKey)) continue;
        const entry = parsed.get(docKey)!;
        const isRef = refs.has(docKey);
        const filtered = (job.skipRefs && isRef ? [] : entry.units).filter((u) =>
          needsTranslation(u.sourceText),
        );
        const item: DocWork = {
          key: docKey,
          xhtml: entry.xhtml,
          units: filtered,
          textIds: [],
          waiting: new Set(),
        };
        for (const u of filtered) {
          let tid = textIndex.get(u.sourceText);
          if (tid === undefined) {
            tid = texts.length;
            textIndex.set(u.sourceText, tid);
            texts.push(u.sourceText);
          }
          item.textIds.push(tid);
        }
        work.push(item);
      }

      const originalTitle = await readTitle(epub);
      let titleId: number | null = null;
      if (job.titleZh === null && originalTitle && needsTranslation(originalTitle)) {
        let tid = textIndex.get(originalTitle);
        if (tid === undefined) {
          tid = texts.length;
          textIndex.set(originalTitle, tid);
          texts.push(originalTitle);
        }
        titleId = tid;
      }

      const batches = makeBatches(texts, {
        maxChars: job.batchChars,
        maxItems: job.batchSize,
      });
      const batchOfText = new Map<number, number>();
      batches.forEach((ids, b) => {
        for (const tid of ids) batchOfText.set(tid, b);
      });
      for (const item of work) {
        for (const tid of item.textIds) {
          item.waiting.add(batchOfText.get(tid)!);
        }
      }

      job.totalDocs = docs.length;
      await putStoredJob(job);

      const results = new Array<string>(texts.length).fill("");
      const prior = docs.filter((d) => doneBefore.has(d)).length;
      let blocksDone = 0;

      const report = () => {
        const fraction =
          texts.length > 0
            ? (prior + (docs.length - prior) * (blocksDone / texts.length)) / docs.length
            : docs.length > 0
              ? job.completedDocs.length / docs.length
              : 1;
        this.progress.set(job.id, {
          docsDone: job.completedDocs.length,
          docsTotal: docs.length,
          blocksDone,
          blocksTotal: texts.length,
          fraction: Math.min(fraction, 1),
        });
        this.notify();
      };

      const finishDoc = async (item: DocWork) => {
        if (item.units.length > 0) {
          applyTranslations(
            item.units,
            item.textIds.map((tid) => results[tid]),
            job.mode,
            item.xhtml.isXml,
          );
          const serialized = serializeXhtml(item.xhtml);
          epub.zip.file(item.key, serialized);
          job.translatedFiles[item.key] = serialized;
        }
        if (!job.completedDocs.includes(item.key)) {
          job.completedDocs.push(item.key);
        }
        await putStoredJob(job);
      };

      let pending: DocWork[] = [];
      for (const item of work) {
        if (item.waiting.size > 0) {
          pending.push(item);
        } else {
          await finishDoc(item);
        }
      }
      report();

      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      if (batches.length > 0) {
        const translator: BatchTranslator =
          this.translatorFactory?.(job) ??
          new BrowserTranslator({
            apiKey: settings.apiKey,
            baseUrl: job.baseUrl,
            model: job.model,
            temperature: job.temperature,
            sessionId: job.id,
          });

        const concurrency = Math.max(1, Math.min(settings.concurrency, batches.length));
        let nextBatchIdx = 0;
        let firstError: unknown = null;
        const innerAbort = new AbortController();
        const onOuterAbort = () => innerAbort.abort();
        signal.addEventListener("abort", onOuterAbort, { once: true });

        // Serialize IndexedDB checkpoint writes so concurrent workers never interleave saves
        let persistChain: Promise<void> = Promise.resolve();

        const runWorker = async () => {
          while (true) {
            if (firstError || innerAbort.signal.aborted) return;
            const b = nextBatchIdx++;
            if (b >= batches.length) return;
            const ids = batches[b];
            try {
              const translated = await translator.translateBatch(
                ids.map((id) => texts[id]),
                innerAbort.signal,
              );
              if (firstError || innerAbort.signal.aborted) return;
              for (let i = 0; i < ids.length; i++) {
                results[ids[i]] = translated[i];
              }
              blocksDone += ids.length;
              const titleHit = titleId !== null && ids.includes(titleId);
              if (titleHit && titleId !== null) {
                job.titleZh = results[titleId];
              }

              const newlyFinished: DocWork[] = [];
              const still: DocWork[] = [];
              for (const item of pending) {
                item.waiting.delete(b);
                if (item.waiting.size > 0) {
                  still.push(item);
                } else {
                  newlyFinished.push(item);
                }
              }
              pending = still;

              persistChain = persistChain.then(async () => {
                if (titleHit && newlyFinished.length === 0) {
                  await putStoredJob(job);
                }
                for (const item of newlyFinished) {
                  await finishDoc(item);
                }
              });
              await persistChain;
              report();
            } catch (err) {
              if (!firstError) {
                firstError = err;
                innerAbort.abort();
              }
              return;
            }
          }
        };

        try {
          await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
          await persistChain;
        } finally {
          signal.removeEventListener("abort", onOuterAbort);
        }

        if (signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (firstError) {
          throw firstError;
        }
      }

      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      job.outputTitle = outputTitle(originalTitle, job.titleZh, job.mode) || job.outputTitle;
      await applyOutputMetadata(epub, { title: job.outputTitle, mode: job.mode });
      const packed = await packEpub(epub);

      job.outputBlob = packed;
      // Clear intermediate chapter cache once packed EPUB is stored, saving browser quota.
      job.translatedFiles = {};
      job.phase = "done";
      job.failedDoc = null;
      job.error = null;
      await putStoredJob(job);
      report();
    } catch (err) {
      if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        job.phase = "cancelled";
        job.failedDoc = null;
        job.error = null;
        await putStoredJob(job);
        return;
      }
      job.phase = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      await putStoredJob(job);
    }
  }
}
