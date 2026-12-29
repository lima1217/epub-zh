import "./styles.css";
import { MODE_DISPLAY, redactKey, type TranslationMode } from "./lib/common";
import { BrowserJobManager, type JobView } from "./lib/pipeline";
import {
  clearAllIndexedData,
  clearApiKey,
  clearXyzSession,
  deleteStoredPodcast,
  deleteStoredYouTube,
  estimateStorageUsage,
  listStoredPodcasts,
  listStoredYouTube,
  type LlmSettings,
  loadSettings,
  loadXyzSession,
  putStoredPodcast,
  putStoredYouTube,
  saveSettings,
  saveXyzSession,
  type StoredPodcast,
  type StoredYouTube,
  validateSettingsPatch,
  type XyzSession,
} from "./lib/storage";
import {
  type FormattedParagraph,
  podcastDownloadName,
  podcastLocalDate,
  podcastMarkdown,
  podcastParagraphs,
  renderTimestamped,
  youtubeDownloadName,
  youtubeDurationSeconds,
  youtubeMarkdown,
  youtubeParagraphs,
  youtubeTrackLabel,
} from "./lib/transcripts";
import { checkGateway } from "./lib/translator";
import { parseXyzTokenInput } from "./lib/xyzToken";

const $ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) =>
  root.querySelector<T>(s)!;
const $$ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) =>
  [...root.querySelectorAll<T>(s)];

const STATUS: Record<string, string> = {
  queued: "排队中",
  running: "翻译中",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const YT_LANG_HINT: Record<string, string> = {
  auto: "将抓取视频原始字幕（优先人工字幕，无则自动生成）。",
  en: "将优先抓取英文字幕，缺失时尝试 YouTube 英文机翻。",
  zh: "将优先抓取中文字幕，缺失时尝试 YouTube 中文机翻。",
};

const ICONS = {
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff:
    '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/>',
  more: '<circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  ext: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
  trash:
    '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
  play: '<polygon points="5 3 19 12 5 21 5 3"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  fileTxt:
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
} as const;

type IconName = keyof typeof ICONS;

const jobManager = new BrowserJobManager();
let settings: LlmSettings = loadSettings();
let xyzSession: XyzSession | null = loadXyzSession();
let currentTab: "epub" | "podcast" | "youtube" = "epub";
let openMenuId: string | null = null;
const openJobDetails = new Set<string>();
const openJobErrors = new Set<string>();
let toastTimer: number | undefined;

function toast(msg: string): void {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("show"), 2600);
}

async function edgePost<T>(
  path: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
  const isJson = (res.headers.get("Content-Type") || "").includes("json");
  const data = isJson ? ((await res.json()) as { error?: string } & T) : null;
  if (!res.ok) {
    throw new Error(
      (data && data.error) ||
        (res.status === 404
          ? "未检测到边缘接口（本地请用 npm run pages:dev 启动，或部署到 Cloudflare Pages 后使用）"
          : res.statusText || `HTTP ${res.status}`),
    );
  }
  return data as T;
}

function el(
  tag: string,
  attrs: Record<string, unknown> = {},
  ...kids: Array<Node | string | null | false | undefined>
): HTMLElement {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on") && typeof v === "function") {
      n.addEventListener(k.slice(2), v as EventListener);
    } else if (v !== null && v !== undefined && v !== false) {
      n.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const k of kids) {
    if (k !== null && k !== undefined && k !== false) n.append(k);
  }
  return n;
}

function ico(name: IconName): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "ico");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name];
  return svg;
}

function relTime(ts: number): string {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  const d = new Date(ts * 1000);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
}

function dur(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function downloadText(text: string, filename: string, mime: string): void {
  downloadBlob(new Blob([text], { type: `${mime};charset=utf-8` }), filename);
}

function closeMenus(): void {
  if (!openMenuId) return;
  openMenuId = null;
  $$(".menu-pop").forEach((m) => ((m as HTMLElement).hidden = true));
  $$("[data-menu-btn]").forEach((b) => b.setAttribute("aria-expanded", "false"));
}

document.addEventListener("click", (e) => {
  if (!(e.target as Element | null)?.closest(".menu-wrap")) closeMenus();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMenus();
});

interface MenuEntry {
  icon: IconName;
  label: string;
  sub?: string;
  danger?: boolean;
  action: () => void;
}

function buildMenu(id: string, items: Array<MenuEntry | "---">): HTMLElement {
  const pop = el("div", { class: "menu-pop", role: "menu", hidden: openMenuId !== id });
  for (const item of items) {
    if (item === "---") {
      pop.append(el("div", { class: "menu-sep" }));
      continue;
    }
    pop.append(
      el(
        "button",
        {
          type: "button",
          role: "menuitem",
          class: `menu-item${item.danger ? " danger" : ""}`,
          onclick: (e: Event) => {
            e.stopPropagation();
            closeMenus();
            item.action();
          },
        },
        ico(item.icon),
        el(
          "span",
          { class: "mi-copy" },
          el("span", {}, item.label),
          item.sub ? el("span", { class: "mi-sub" }, item.sub) : null,
        ),
      ),
    );
  }
  const btn = el(
    "button",
    {
      type: "button",
      class: "sm icon-only",
      "data-menu-btn": id,
      "aria-label": "更多操作",
      "aria-haspopup": "menu",
      "aria-expanded": String(openMenuId === id),
      title: "更多操作",
      onclick: (e: Event) => {
        e.stopPropagation();
        const willOpen = openMenuId !== id;
        closeMenus();
        if (willOpen) {
          openMenuId = id;
          const rect = btn.getBoundingClientRect();
          pop.classList.toggle("drop-up", window.innerHeight - rect.bottom < 190 && rect.top > 190);
          pop.hidden = false;
          btn.setAttribute("aria-expanded", "true");
        }
      },
    },
    ico("more"),
  );
  return el("div", { class: "menu-wrap" }, btn, pop);
}

// ---------- Scent & Global Status ----------

function updateDropScent(): void {
  const mode = (localStorage.getItem("epub-zh-mode") || "zh") as TranslationMode;
  const skip = localStorage.getItem("epub-zh-skip-refs") === "1";
  $("#scentMode").textContent = `上次格式：${MODE_DISPLAY[mode] || mode}${
    skip ? " · 跳过参考文献" : ""
  }`;
  const mPill = $("#scentModel");
  if (settings.apiKey.trim()) {
    mPill.className = "pill ok";
    mPill.textContent = `引擎：${settings.model} · 温度 ${settings.temperature}`;
  } else {
    mPill.className = "pill warn";
    mPill.textContent = "引擎：待配置 API Key";
  }
}

function updateSettingsScent(): void {
  const hasKey = Boolean(settings.apiKey.trim());
  const hasXyz = Boolean(xyzSession?.accessToken);

  $("#keyBanner").hidden = hasKey;
  $("#xyzBanner").hidden = hasXyz;
  $("#alert-epub").hidden = hasKey;
  $("#alert-podcast").hidden = hasXyz;

  const userPill = $("#xyzUserPill");
  if (hasXyz) {
    userPill.hidden = false;
    userPill.textContent = xyzSession?.nickname
      ? `已导入：${xyzSession.nickname}`
      : `已导入 Token（${redactKey(xyzSession!.accessToken)}）`;
  } else {
    userPill.hidden = true;
  }

  const btn = $("#openSettings");
  const dot = $("#envDot");
  const lbl = $("#envLabel");
  if (!hasKey) {
    btn.classList.add("needs-setup");
    dot.className = "dot warn";
    lbl.textContent = "待配置 API Key";
  } else {
    btn.classList.remove("needs-setup");
    dot.className = "dot ok";
    lbl.textContent = settings.model || "已配置";
  }
  btn.title = [
    `模型：${hasKey ? `${settings.model}（温度 ${settings.temperature}）` : "未配置 Key"}`,
    `小宇宙：${hasXyz ? `已登录（${xyzSession?.nickname || "已保存"}）` : "未登录"}`,
    "数据仅存浏览器本地",
  ].join(" · ");

  updateDropScent();
}

// ---------- EPUB Dropzone & Mode Picker ----------

const drop = $("#drop");
const fileInput = $<HTMLInputElement>("#file");
drop.addEventListener("click", () => fileInput.click());
drop.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener("change", () => {
  if (fileInput.files) void handleFiles([...fileInput.files]);
  fileInput.value = "";
});

let dragDepth = 0;
function setDragging(active: boolean): void {
  document.body.classList.toggle("dragging", active);
  $("#dropTitle").textContent = active ? "松开鼠标，选择翻译格式" : "把 EPUB 文件拖到这里";
}
window.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragDepth++;
  setDragging(true);
});
window.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    setDragging(false);
  }
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  setDragging(false);
  if (e.dataTransfer?.files) void handleFiles([...e.dataTransfer.files]);
});

function predictedName(filename: string, mode: TranslationMode): string {
  const stem = filename.toLowerCase().endsWith(".epub") ? filename.slice(0, -5) : filename;
  return `${stem}（${mode === "bilingual" ? "中英对照" : "中文版"}）.epub`;
}

function pickMode(files: File[]): Promise<TranslationMode | null> {
  const dlg = $<HTMLDialogElement>("#modePick");
  const pf = $("#pickFiles");
  if (files.length === 1) {
    pf.replaceChildren(el("strong", {}, files[0].name));
  } else {
    const shown = files
      .slice(0, 3)
      .map((f) => f.name)
      .join("、");
    const extra = files.length > 3 ? ` 等共 ${files.length} 本` : "";
    pf.replaceChildren(
      el("strong", {}, `已选 ${files.length} 本电子书`),
      el("div", { class: "pf-more" }, shown + extra),
    );
  }
  const sample = files[0].name;
  $("#outPreviewZh").textContent = `输出：${predictedName(sample, "zh")}`;
  $("#outPreviewBi").textContent = `输出：${predictedName(sample, "bilingual")}`;

  const last = (localStorage.getItem("epub-zh-mode") || "zh") as TranslationMode;
  $<HTMLInputElement>("#pickSkipRefs").checked = localStorage.getItem("epub-zh-skip-refs") === "1";
  $$<HTMLButtonElement>(".choice", dlg).forEach((b) => {
    const isLast = b.dataset.mode === last;
    b.classList.toggle("last-used", isLast);
    const badge = $<HTMLElement>("[data-last-badge]", b);
    if (badge) badge.hidden = !isLast;
  });

  return new Promise((resolve) => {
    const done = (mode: TranslationMode | null) => {
      dlg.removeEventListener("close", onClose);
      if (dlg.open) dlg.close();
      resolve(mode);
    };
    const onClose = () => done(null);
    dlg.addEventListener("close", onClose);
    $$<HTMLButtonElement>(".choice", dlg).forEach(
      (b) => (b.onclick = () => done((b.dataset.mode as TranslationMode) || null)),
    );
    $("#pickCancel").onclick = () => done(null);
    $("#pickCloseX").onclick = () => done(null);
    dlg.showModal();
    $<HTMLButtonElement>(`.choice[data-mode="${last}"]`, dlg)?.focus();
  });
}

async function handleFiles(files: File[]): Promise<void> {
  const epubs = files.filter((f) => f.name.toLowerCase().endsWith(".epub"));
  if (!epubs.length) {
    if (files.length) toast("只支持 .epub 文件");
    return;
  }
  showTab("epub");
  if ($<HTMLDialogElement>("#modePick").open) {
    toast("请先为上一批文件选择翻译格式");
    return;
  }
  const mode = await pickMode(epubs);
  if (!mode) return;
  const skipRefs = $<HTMLInputElement>("#pickSkipRefs").checked;
  localStorage.setItem("epub-zh-mode", mode);
  localStorage.setItem("epub-zh-skip-refs", skipRefs ? "1" : "0");
  updateDropScent();
  if (!settings.apiKey.trim()) openSettings("llm");
  for (const f of epubs) {
    try {
      await jobManager.addJob(f, { mode, skipRefs });
      toast(`已加入本地队列：${f.name}`);
    } catch (err) {
      toast(`${f.name}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ---------- Jobs Rendering ----------

function updateTabJobScent(jobs: JobView[]): void {
  const running = jobs.find((j) => j.status === "running");
  const activeCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
  const doneCount = jobs.filter((j) => j.status === "done").length;

  $("#epubPulse").hidden = !running;
  const badge = $("#count-epub");
  badge.hidden = !jobs.length;
  badge.textContent = String(jobs.length);

  const totalBadge = $("#jobsTotalBadge");
  totalBadge.hidden = !jobs.length;
  totalBadge.textContent = String(jobs.length);

  const summary = $("#jobsSummaryPill");
  if (!jobs.length) {
    summary.hidden = true;
  } else {
    const parts: string[] = [];
    if (activeCount) parts.push(`${activeCount} 进行中`);
    if (doneCount) parts.push(`${doneCount} 已完成`);
    const paused = jobs.length - activeCount - doneCount;
    if (paused) parts.push(`${paused} 待继续`);
    summary.textContent = parts.join(" · ");
    summary.hidden = false;
  }

  document.title = running
    ? `(${Math.round(running.percent)}%) EPUB 中译`
    : "EPUB 中译 · 字幕工作台";
}

function renderStageStepper(j: JobView): HTMLElement {
  const stage = !j.docsTotal ? 0 : j.docsDone >= j.docsTotal ? 2 : 1;
  const labels = ["解包", "翻译正文", "打包输出"];
  const wrap = el("span", { class: "stage-steps" });
  labels.forEach((lbl, idx) => {
    if (idx > 0) wrap.append(el("span", { class: "stage-arr" }, "→"));
    const cls = idx < stage ? "done" : idx === stage ? "active" : "";
    wrap.append(el("span", { class: `stage-step ${cls}` }, lbl));
  });
  return wrap;
}

async function saveJobOutput(j: JobView): Promise<void> {
  try {
    const { blob, name } = await jobManager.getOutputBlob(j.id);
    const picker = (window as unknown as { showSaveFilePicker?: (opts: unknown) => Promise<FileSystemFileHandle> })
      .showSaveFilePicker;
    if (picker) {
      let handle: FileSystemFileHandle | null = null;
      try {
        handle = await picker({
          suggestedName: name,
          types: [{ description: "EPUB 电子书", accept: { "application/epub+zip": [".epub"] } }],
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        handle = null;
      }
      if (handle) {
        const w = await handle.createWritable();
        await w.write(blob);
        await w.close();
        toast(`已保存：${handle.name}`);
        return;
      }
    }
    downloadBlob(blob, name);
    toast("已开始下载");
  } catch (err) {
    toast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function renderJobCard(j: JobView, queueIdx: number): HTMLElement {
  const isDone = j.status === "done";
  const isRunning = j.status === "running";
  const isQueued = j.status === "queued";
  const isPaused = j.status === "failed" || j.status === "cancelled";

  const heading = isDone ? j.downloadName : j.filename;
  const statusLabel = isRunning
    ? `${STATUS.running} ${j.percent}%`
    : isQueued && queueIdx > 0
      ? `排队第 ${queueIdx} 位`
      : STATUS[j.status] || j.status;

  const subMeta = [
    el("span", { class: "pill" }, MODE_DISPLAY[j.mode] || j.mode),
    j.skipRefs ? el("span", { class: "pill" }, "跳过参考文献") : null,
    isDone && j.filename !== j.downloadName
      ? el("span", { class: "meta-item", title: `源文件：${j.filename}` }, `源：${j.filename}`)
      : null,
    j.created ? el("span", { class: "meta-item" }, relTime(j.created)) : null,
  ];

  let bodyEl: HTMLElement | null = null;
  if (isRunning) {
    const progressText = !j.docsTotal
      ? "正在浏览器内解析 EPUB 结构…"
      : j.docsDone >= j.docsTotal
        ? "正在写入目录并打包…"
        : `章节 ${j.docsDone} / ${j.docsTotal}` +
          (j.blocksTotal ? ` · 段落 ${j.blocksDone} / ${j.blocksTotal}` : "");
    bodyEl = el(
      "div",
      { class: "progress-wrap" },
      el("div", { class: "bar" }, el("div", { style: `width:${j.percent}%` })),
      el("div", { class: "stages" }, renderStageStepper(j), el("span", { class: "num" }, progressText)),
    );
  } else if (isPaused) {
    const errText =
      j.error ||
      (j.status === "cancelled" ? "已手动暂停，随时可从浏览器断点继续翻译。" : "翻译中断，可点击继续。");
    const isLong = errText.length > 95 || errText.includes("\n");
    const firstLine = errText.split("\n")[0];
    const summaryText = isLong ? `${firstLine.slice(0, 90)}…` : errText;
    bodyEl =
      j.status === "failed"
        ? el(
            "div",
            { class: "err-box" },
            el("div", {}, summaryText),
            isLong
              ? el(
                  "details",
                  {
                    open: openJobErrors.has(j.id),
                    ontoggle: (e: Event) => {
                      const target = e.target as HTMLDetailsElement;
                      if (target.open) openJobErrors.add(j.id);
                      else openJobErrors.delete(j.id);
                    },
                  },
                  el("summary", {}, "查看完整报错"),
                  el("pre", {}, errText),
                )
              : null,
          )
        : el("div", { class: "card-sub", style: "margin-top:8px" }, errText);
  }

  const detailsOpen = openJobDetails.has(j.id);
  const detailsEl = detailsOpen
    ? el(
        "div",
        { class: "job-details" },
        el("div", {}, el("b", {}, "源文件："), j.filename),
        el("div", {}, el("b", {}, "输出名："), j.downloadName),
        el("div", {}, el("b", {}, "翻译格式："), MODE_DISPLAY[j.mode] || j.mode),
        j.docsTotal
          ? el("div", { class: "num" }, el("b", {}, "文档进度："), `${j.docsDone} / ${j.docsTotal} 个文件`)
          : null,
      )
    : null;

  let leftHint = "";
  if (isDone) leftHint = j.docsTotal ? `共完成 ${j.docsTotal} 个章节文件 · 存在本机浏览器` : "译文已就绪，可保存到本地";
  else if (isQueued) leftHint = "等待前序任务完成后自动开始";
  else if (isPaused) leftHint = j.docsTotal ? `已保存本地断点（${j.docsDone} / ${j.docsTotal} 个文件）` : "支持断点续译";

  const actions: HTMLElement[] = [];
  if (isDone) {
    actions.push(
      el("button", { type: "button", class: "primary sm", onclick: () => void saveJobOutput(j) }, ico("download"), "保存到本地"),
    );
  }
  if (isPaused) {
    actions.push(
      el(
        "button",
        {
          type: "button",
          class: "primary sm",
          onclick: async () => {
            try {
              await jobManager.resumeJob(j.id);
            } catch (err) {
              toast(err instanceof Error ? err.message : String(err));
              if (!settings.apiKey.trim()) openSettings("llm");
            }
          },
        },
        ico("play"),
        "继续翻译",
      ),
    );
  }
  if (isRunning || isQueued) {
    actions.push(
      el("button", { type: "button", class: "sm", onclick: () => void jobManager.cancelJob(j.id) }, "取消"),
    );
  }
  if (!isRunning) {
    actions.push(
      buildMenu(`job-${j.id}`, [
        {
          icon: "info",
          label: detailsOpen ? "隐藏任务详情" : "查看任务详情",
          sub: "源文件、输出名与章节数",
          action: () => {
            if (openJobDetails.has(j.id)) openJobDetails.delete(j.id);
            else openJobDetails.add(j.id);
            renderJobs();
          },
        },
        "---",
        {
          icon: "trash",
          label: "删除任务",
          sub: "仅移除浏览器本地记录，不影响已下载文件",
          danger: true,
          action: async () => {
            if (!confirm(`删除「${j.filename}」的任务和浏览器内缓存的译文？已下载的文件不受影响。`)) return;
            try {
              await jobManager.removeJob(j.id);
              openJobDetails.delete(j.id);
              openJobErrors.delete(j.id);
            } catch (err) {
              toast(err instanceof Error ? err.message : String(err));
            }
          },
        },
      ]),
    );
  }

  return el(
    "div",
    { class: `card ${j.status}${isDone ? " done-compact" : ""}` },
    el(
      "div",
      { class: "card-top" },
      el(
        "div",
        { class: "card-main" },
        el("div", { class: "card-title", title: heading }, heading),
        el("div", { class: "card-sub" }, ...subMeta),
      ),
      el(
        "span",
        { class: `status-pill num ${j.status}` },
        isRunning ? el("span", { class: "dot pulse" }) : null,
        isDone ? ico("check") : null,
        statusLabel,
      ),
    ),
    bodyEl,
    detailsEl,
    el(
      "div",
      { class: "card-foot" },
      el("div", { class: "card-foot-left" }, leftHint),
      el("div", { class: "actions" }, ...actions),
    ),
  );
}

function renderJobs(): void {
  const jobs = jobManager.listViews();
  updateTabJobScent(jobs);
  const box = $("#jobs");
  if (!jobs.length) {
    box.replaceChildren(
      el(
        "div",
        { class: "empty" },
        el("strong", {}, "还没有翻译任务"),
        el("span", {}, "拖入一本英文 .epub，即可选择「仅中文」或「中英对照」开始翻译。"),
      ),
    );
    return;
  }

  const active = jobs.filter((j) => j.status !== "done");
  const done = jobs.filter((j) => j.status === "done");
  const queuedOrder = jobs
    .filter((j) => j.status === "queued")
    .sort((a, b) => a.created - b.created);
  const qPos = new Map(queuedOrder.map((j, i) => [j.id, i + 1]));

  const nodes: HTMLElement[] = [];
  if (active.length && done.length) {
    nodes.push(el("div", { class: "group-head" }, `进行中与待处理 (${active.length})`));
  }
  active.forEach((j) => nodes.push(renderJobCard(j, qPos.get(j.id) || 0)));

  if (done.length) {
    if (active.length) nodes.push(el("div", { class: "group-head" }, `已完成 (${done.length})`));
    done.forEach((j) => nodes.push(renderJobCard(j, 0)));
  }
  box.replaceChildren(...nodes);
}

jobManager.subscribe(() => renderJobs());

// ---------- Settings Dialog ----------

const STABS = ["llm", "podcast", "storage"] as const;
type SettingsTab = (typeof STABS)[number];

function showSettingsTab(name: SettingsTab): void {
  $$<HTMLButtonElement>(".stabs button").forEach((b) =>
    b.setAttribute("aria-selected", String(b.dataset.stab === name)),
  );
  for (const t of STABS) {
    $(`#spanel-${t}`).hidden = t !== name;
  }
  $("#saveBtn").hidden = name !== "llm";
  if (name === "storage") void refreshStorageStats();
}

$$<HTMLButtonElement>(".stabs button").forEach((b) =>
  b.addEventListener("click", () => showSettingsTab(b.dataset.stab as SettingsTab)),
);

function updateAdvLlmScent(): void {
  const c = $<HTMLInputElement>("#sConc").value || "8";
  const b = $<HTMLInputElement>("#sBatch").value || "40";
  $("#advLlmScent").textContent = `并发 ${c} · 每批 ${b} 段`;
}

function syncTempUI(raw: string | number, fromRange = false): void {
  const num = Number(raw);
  const valid = Number.isFinite(num) && num >= 0 && num <= 2;
  if (fromRange && valid) {
    $<HTMLInputElement>("#sTemp").value = num.toFixed(1);
  } else if (!fromRange && valid) {
    $<HTMLInputElement>("#sTempRange").value = String(num);
  }
  $$<HTMLButtonElement>(".temp-preset").forEach((b) => {
    const preset = Number(b.dataset.temp);
    b.classList.toggle("active", valid && Math.abs(num - preset) < 1e-6);
  });
}

function renderXyzSettingsPanel(): void {
  const loggedIn = Boolean(xyzSession?.accessToken);
  $("#sDotPodcast").className = `dot ${loggedIn ? "ok" : "warn"}`;
  $("#xyzCard").className = `status-card ${loggedIn ? "ok" : "missing"}`;
  $("#xyzDot").className = `dot ${loggedIn ? "ok" : "warn"}`;
  $("#xyzStatusTitle").textContent = loggedIn
    ? xyzSession?.nickname
      ? `已导入小宇宙凭证：${xyzSession.nickname}`
      : `已导入小宇宙 Token（${redactKey(xyzSession!.accessToken)}）`
    : "尚未导入小宇宙 Token";
  $("#xyzStatus").textContent = loggedIn
    ? `Token ${redactKey(xyzSession!.accessToken)}${
        xyzSession?.refreshToken ? " · 含自动刷新令牌" : " · 仅含访问令牌"
      }（仅存在本机浏览器 localStorage）`
    : "粘贴你的 token.json 或 x-jike-access-token 后即可抓取小宇宙字幕，也可直接点下方按钮测试 Cloudflare 边缘节点连通性。";
  $("#xyzLogoutBtn").hidden = !loggedIn;
  $("#xyzCheckBtn").textContent = loggedIn ? "测试节点与 Token" : "测试节点连通性";
}

async function refreshStorageStats(): Promise<void> {
  const [pods, yts, est] = await Promise.all([
    listStoredPodcasts(),
    listStoredYouTube(),
    estimateStorageUsage(),
  ]);
  $("#statJobs").textContent = String(jobManager.listViews().length);
  $("#statPodcasts").textContent = String(pods.length);
  $("#statYoutube").textContent = String(yts.length);
  $("#statUsage").textContent = est ? formatBytes(est.usage) : "浏览器托管";
}

function openSettings(focusSection?: SettingsTab): void {
  settings = loadSettings();
  xyzSession = loadXyzSession();

  $<HTMLInputElement>("#sKey").value = "";
  const hasKey = Boolean(settings.apiKey.trim());
  $("#keyNow").textContent = hasKey ? `（当前 ${redactKey(settings.apiKey)}）` : "（未设置）";
  $("#clearKeyBtn").hidden = !hasKey;
  $<HTMLInputElement>("#sBase").value = settings.baseUrl;
  $<HTMLInputElement>("#sModel").value = settings.model;
  $<HTMLInputElement>("#sTemp").value = String(settings.temperature);
  $<HTMLInputElement>("#sTempRange").value = String(settings.temperature);
  syncTempUI(settings.temperature, false);
  $<HTMLInputElement>("#sBatch").value = String(settings.batchSize);
  $<HTMLInputElement>("#sConc").value = String(settings.concurrency);
  $("#checkMsg").textContent = "";
  $("#xyzLoginMsg").textContent = "";
  $<HTMLTextAreaElement>("#xyzTokenInput").value = "";
  updateAdvLlmScent();

  $("#sDotLlm").className = `dot ${hasKey ? "ok" : "warn"}`;
  renderXyzSettingsPanel();
  $<HTMLDetailsElement>("#advLlm").open = false;

  const target: SettingsTab =
    focusSection || (currentTab === "podcast" ? "podcast" : "llm");
  showSettingsTab(target);
  $<HTMLDialogElement>("#settings").showModal();
}

function saveLlmSettingsFromForm(): boolean {
  try {
    const next = validateSettingsPatch(settings, {
      apiKey: $<HTMLInputElement>("#sKey").value,
      baseUrl: $<HTMLInputElement>("#sBase").value,
      model: $<HTMLInputElement>("#sModel").value,
      temperature: $<HTMLInputElement>("#sTemp").value,
      batchSize: $<HTMLInputElement>("#sBatch").value,
      concurrency: $<HTMLInputElement>("#sConc").value,
    });
    settings = next;
    saveSettings(settings);
    updateSettingsScent();
    $<HTMLInputElement>("#sKey").value = "";
    const hasKey = Boolean(settings.apiKey.trim());
    $("#keyNow").textContent = hasKey ? `（当前 ${redactKey(settings.apiKey)}）` : "（未设置）";
    $("#clearKeyBtn").hidden = !hasKey;
    $("#sDotLlm").className = `dot ${hasKey ? "ok" : "warn"}`;
    return true;
  } catch (err) {
    const msg = $("#checkMsg");
    msg.style.color = "var(--err)";
    msg.textContent = err instanceof Error ? err.message : String(err);
    showSettingsTab("llm");
    return false;
  }
}

$("#sTempRange").addEventListener("input", () =>
  syncTempUI($<HTMLInputElement>("#sTempRange").value, true),
);
$("#sTemp").addEventListener("input", () =>
  syncTempUI($<HTMLInputElement>("#sTemp").value, false),
);
$$<HTMLButtonElement>(".temp-preset").forEach((b) =>
  b.addEventListener("click", () => {
    const v = b.dataset.temp || "1.3";
    $<HTMLInputElement>("#sTemp").value = v;
    $<HTMLInputElement>("#sTempRange").value = v;
    syncTempUI(v, false);
  }),
);
$("#sConc").addEventListener("input", updateAdvLlmScent);
$("#sBatch").addEventListener("input", updateAdvLlmScent);
$("#openSettings").addEventListener("click", () => openSettings());
$("#bannerSettings").addEventListener("click", () => openSettings("llm"));
$$<HTMLButtonElement>(".open-settings").forEach((b) =>
  b.addEventListener("click", () => openSettings((b.dataset.section as SettingsTab) || "llm")),
);
$("#settingsCancel").addEventListener("click", () => $<HTMLDialogElement>("#settings").close());
$("#settingsCloseX").addEventListener("click", () => $<HTMLDialogElement>("#settings").close());
$("#saveBtn").addEventListener("click", () => {
  if (saveLlmSettingsFromForm()) {
    $<HTMLDialogElement>("#settings").close();
    toast("设置已保存到本机浏览器");
  }
});
$("#clearKeyBtn").addEventListener("click", () => {
  if (!confirm("清除本机浏览器中保存的 API Key？")) return;
  settings = clearApiKey();
  updateSettingsScent();
  $("#keyNow").textContent = "（未设置）";
  $("#clearKeyBtn").hidden = true;
  $("#sDotLlm").className = "dot warn";
  toast("API Key 已清除");
});

$("#checkBtn").addEventListener("click", async () => {
  const msg = $("#checkMsg");
  if (!saveLlmSettingsFromForm()) return;
  msg.style.color = "var(--muted)";
  msg.textContent = "正在由浏览器直连测试…";
  const r = await checkGateway({
    apiKey: settings.apiKey,
    baseUrl: settings.baseUrl,
    model: settings.model,
  });
  msg.style.color = r.ok ? "var(--ok)" : "var(--err)";
  msg.textContent = r.message;
});

// Xiaoyuzhou Token Import & Connectivity Check
interface XyzCheckResponse {
  ok: boolean;
  reachable: boolean;
  authenticated: boolean;
  upstreamStatus: number;
  message: string;
  refreshedTokens?: { accessToken: string; refreshToken: string } | null;
}

async function runXyzConnectionCheck(sess: XyzSession | null): Promise<void> {
  const msg = $("#xyzLoginMsg");
  const checkBtn = $<HTMLButtonElement>("#xyzCheckBtn");
  checkBtn.disabled = true;
  msg.style.color = "var(--muted)";
  msg.textContent = sess?.accessToken
    ? "正在通过边缘节点测试 api.xiaoyuzhoufm.com 连通性与 Token…"
    : "正在测试边缘节点能否直连 api.xiaoyuzhoufm.com…";
  try {
    const headers: Record<string, string> = {};
    if (sess?.accessToken) headers["x-xyz-access-token"] = sess.accessToken;
    if (sess?.refreshToken) headers["x-xyz-refresh-token"] = sess.refreshToken;
    if (sess?.deviceId) headers["x-xyz-device-id"] = sess.deviceId;
    const res = await edgePost<XyzCheckResponse>("/api/xiaoyuzhou/check", {}, headers);
    if (res.refreshedTokens && sess) {
      xyzSession = {
        ...sess,
        accessToken: res.refreshedTokens.accessToken,
        refreshToken: res.refreshedTokens.refreshToken,
        savedAt: Date.now(),
      };
      saveXyzSession(xyzSession);
      renderXyzSettingsPanel();
      updateSettingsScent();
    }
    msg.style.color = res.ok ? "var(--ok)" : "var(--err)";
    msg.textContent = res.message;
  } catch (err) {
    msg.style.color = "var(--err)";
    msg.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    checkBtn.disabled = false;
  }
}

$("#xyzPickFileBtn").addEventListener("click", () => {
  $<HTMLInputElement>("#xyzTokenFile").click();
});

$<HTMLInputElement>("#xyzTokenFile").addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    $<HTMLTextAreaElement>("#xyzTokenInput").value = text.trim();
    $("#xyzLoginMsg").style.color = "var(--muted)";
    $("#xyzLoginMsg").textContent = `已读取 ${file.name}，点击「导入并测试连通性」保存。`;
  } catch (err) {
    $("#xyzLoginMsg").style.color = "var(--err)";
    $("#xyzLoginMsg").textContent = `读取文件失败：${err instanceof Error ? err.message : String(err)}`;
  }
});

$("#xyzImportBtn").addEventListener("click", async () => {
  const raw = $<HTMLTextAreaElement>("#xyzTokenInput").value;
  const msg = $("#xyzLoginMsg");
  const btn = $<HTMLButtonElement>("#xyzImportBtn");
  try {
    const parsed = parseXyzTokenInput(raw);
    xyzSession = parsed;
    saveXyzSession(xyzSession);
    $<HTMLTextAreaElement>("#xyzTokenInput").value = "";
    renderXyzSettingsPanel();
    updateSettingsScent();
    toast("小宇宙 Token 已保存到本机浏览器");
    btn.disabled = true;
    try {
      await runXyzConnectionCheck(xyzSession);
    } finally {
      btn.disabled = false;
    }
  } catch (err) {
    msg.style.color = "var(--err)";
    msg.textContent = err instanceof Error ? err.message : String(err);
  }
});

$("#xyzCheckBtn").addEventListener("click", () => {
  void runXyzConnectionCheck(xyzSession);
});

$("#xyzLogoutBtn").addEventListener("click", () => {
  if (!confirm("清除浏览器中保存的小宇宙 Token？")) return;
  clearXyzSession();
  xyzSession = null;
  $("#xyzLoginMsg").textContent = "";
  renderXyzSettingsPanel();
  updateSettingsScent();
  toast("已清除本地小宇宙 Token");
});

// Local Data Management
$("#clearContentBtn").addEventListener("click", async () => {
  if (!confirm("清空浏览器内保存的所有 EPUB 任务与已抓取字幕？你的 API Key 和小宇宙登录态会保留。")) return;
  await jobManager.clearAll();
  await clearAllIndexedData();
  await Promise.all([podcastUI.refresh(), youtubeUI.refresh(), refreshStorageStats()]);
  toast("已清空本地任务与字幕缓存");
});

$("#clearAllBtn").addEventListener("click", async () => {
  if (!confirm("彻底清空本机浏览器中的全部数据（包含 API Key、小宇宙登录态、EPUB 与字幕）？")) return;
  await jobManager.clearAll();
  await clearAllIndexedData();
  clearXyzSession();
  xyzSession = null;
  settings = clearApiKey();
  localStorage.clear();
  settings = loadSettings();
  updateSettingsScent();
  renderXyzSettingsPanel();
  await Promise.all([podcastUI.refresh(), youtubeUI.refresh(), refreshStorageStats()]);
  toast("已彻底清除全部本地数据");
});

// ---------- Workspace Tabs ----------

const TABS = ["epub", "podcast", "youtube"] as const;
function showTab(name: "epub" | "podcast" | "youtube"): void {
  currentTab = name;
  closeMenus();
  $$<HTMLButtonElement>(".tabs button").forEach((b) =>
    b.setAttribute("aria-selected", String(b.dataset.tab === name)),
  );
  for (const t of TABS) {
    $(`#tab-${t}`).hidden = t !== name;
  }
  localStorage.setItem("epub-zh-tab", name);
}
$$<HTMLButtonElement>(".tabs button").forEach((b) =>
  b.addEventListener("click", () => showTab(b.dataset.tab as "epub" | "podcast" | "youtube")),
);

// ---------- URL Scent & Transcript Reader ----------

function recognizeUrl(
  kind: "podcasts" | "youtube",
  raw: string,
  lang?: string,
): { state: "ok" | "warn"; id?: string; text: string } | null {
  const text = raw.trim();
  if (!text) return null;
  if (kind === "podcasts") {
    const m = text.match(/xiaoyuzhoufm\.com\/episode\/([0-9a-f]{24})/i);
    if (m) return { state: "ok", id: m[1].toLowerCase(), text: `已识别小宇宙单集 ID ${m[1].slice(0, 8)}…` };
    if (/^[0-9a-f]{24}$/i.test(text))
      return { state: "ok", id: text.toLowerCase(), text: `已识别单集 ID ${text.slice(0, 8)}…` };
    if (/xiaoyuzhoufm\.com\/podcast\//i.test(text)) {
      return { state: "warn", text: "这是播客节目主页链接，请粘贴具体「单集」链接（/episode/…）" };
    }
    return { state: "warn", text: "未识别出小宇宙单集链接，应包含 xiaoyuzhoufm.com/episode/<24位ID>" };
  }
  const m = text.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
  const bare = /^[A-Za-z0-9_-]{11}$/.test(text) ? text : null;
  const vid = (m && m[1]) || bare;
  if (vid) {
    const langLabel =
      lang === "zh" ? "中文（无则机翻）" : lang === "en" ? "英文（无则机翻）" : "原始字幕（优先人工）";
    return { state: "ok", id: vid, text: `已识别视频 ${vid} · 目标：${langLabel}` };
  }
  return { state: "warn", text: "未识别出 YouTube 视频链接，支持 watch?v=、youtu.be/ 或 shorts/ 链接" };
}

function highlightText(text: string, query: string): Array<string | HTMLElement> {
  if (!query) return [text];
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const out: Array<string | HTMLElement> = [];
  let i = 0;
  let idx: number;
  while ((idx = lower.indexOf(q, i)) !== -1) {
    if (idx > i) out.push(text.slice(i, idx));
    out.push(el("mark", {}, text.slice(idx, idx + query.length)));
    i = idx + query.length;
  }
  if (i < text.length) out.push(text.slice(i));
  return out;
}

interface NormalizedTranscriptItem {
  key: string;
  title: string;
  subtitle: string;
  date: string;
  durationSeconds: number;
  segmentCount: number;
  fetched: number;
  url: string;
  paragraphs: () => FormattedParagraph[];
  markdown: () => string;
  downloadName: (fmt: "md" | "txt") => string;
}

function createTranscriptController(opts: {
  section: HTMLElement;
  kind: "podcasts" | "youtube";
  loadAll: () => Promise<NormalizedTranscriptItem[]>;
  fetchOne: (url: string, lang?: string) => Promise<NormalizedTranscriptItem>;
  deleteOne: (key: string) => Promise<void>;
}) {
  const { section, kind } = opts;
  const form = $<HTMLFormElement>("form", section);
  const urlInput = form.elements.namedItem("url") as HTMLInputElement;
  const langSel = form.querySelector<HTMLSelectElement>("select[name=lang]");
  const submitBtn = $<HTMLButtonElement>("button[type=submit]", form);
  const msgEl = $("[data-msg]", section);
  const list = $("[data-list]", section);
  const countBadge = $("[data-count]", section);
  const tabCount = $(`#count-${kind}`);
  const filterInput = $<HTMLInputElement>("[data-filter]", section);

  const open = new Set<string>();
  const inDocQuery: Record<string, string> = {};
  let items: NormalizedTranscriptItem[] = [];
  let listFilter = "";
  let lastError = "";

  if (langSel) {
    langSel.value = localStorage.getItem(`epub-zh-${kind}-lang`) || "auto";
    langSel.addEventListener("change", () => {
      localStorage.setItem(`epub-zh-${kind}-lang`, langSel.value);
      updateInputScent();
    });
  }

  function idleText(): string {
    if (kind === "youtube" && langSel) return YT_LANG_HINT[langSel.value] || YT_LANG_HINT.auto;
    return "粘贴分享文案或链接即可自动提取单集 ID，抓取小宇宙官方转录文稿。";
  }

  function updateInputScent(): void {
    if (lastError) {
      msgEl.className = "scent-msg err";
      msgEl.textContent = lastError;
      return;
    }
    const rec = recognizeUrl(kind, urlInput.value, langSel?.value);
    if (!rec) {
      msgEl.className = "scent-msg";
      msgEl.textContent = idleText();
      return;
    }
    if (rec.state === "ok") {
      const exists = items.some((it) => it.key === rec.id || it.key.startsWith(`${rec.id}.`));
      msgEl.className = "scent-msg ok";
      msgEl.textContent = rec.text + (exists ? " · 本地已有记录，抓取将更新" : "");
    } else {
      msgEl.className = "scent-msg warn";
      msgEl.textContent = rec.text;
    }
  }

  urlInput.addEventListener("input", () => {
    lastError = "";
    updateInputScent();
  });
  filterInput.addEventListener("input", () => {
    listFilter = filterInput.value.trim().toLowerCase();
    render();
  });

  function renderReaderContent(
    bodyEl: HTMLElement,
    statsEl: HTMLElement,
    paras: FormattedParagraph[],
    totalChars: number,
    q: string,
  ): void {
    const query = q.trim();
    const matched = query
      ? paras.filter((p) => p.text.toLowerCase().includes(query.toLowerCase()))
      : paras;
    statsEl.textContent = query
      ? `匹配 ${matched.length} / ${paras.length} 段`
      : `约 ${totalChars.toLocaleString()} 字 · ${paras.length} 段`;
    if (!matched.length) {
      bodyEl.replaceChildren(el("div", { class: "reader-empty" }, `未找到包含「${query}」的段落`));
      return;
    }
    bodyEl.replaceChildren(
      ...matched.map((p) =>
        el(
          "div",
          { class: "reader-para" },
          el("span", { class: "ts-badge num" }, p.ts),
          el("div", { class: "reader-text" }, ...highlightText(p.text, query)),
        ),
      ),
    );
  }

  function renderReader(it: NormalizedTranscriptItem): HTMLElement {
    const paras = it.paragraphs();
    const totalChars = paras.reduce((acc, p) => acc + p.text.length, 0);
    const q = inDocQuery[it.key] || "";
    const statsEl = el("span", { class: "reader-stats num" });
    const bodyEl = el("div", { class: "reader-body" });

    const searchBox = el("input", {
      class: "reader-search",
      type: "search",
      placeholder: "文内查找关键词…",
      value: q,
      oninput: (e: Event) => {
        const val = (e.target as HTMLInputElement).value;
        inDocQuery[it.key] = val;
        renderReaderContent(bodyEl, statsEl, paras, totalChars, val);
      },
    });

    renderReaderContent(bodyEl, statsEl, paras, totalChars, q);

    return el(
      "div",
      { class: "reader" },
      el(
        "div",
        { class: "reader-bar" },
        statsEl,
        el(
          "div",
          { class: "reader-tools" },
          paras.length > 0 ? searchBox : null,
          el("button", { type: "button", class: "sm", onclick: () => void copyMd(it) }, ico("copy"), "复制全文"),
        ),
      ),
      bodyEl,
    );
  }

  async function copyMd(it: NormalizedTranscriptItem): Promise<void> {
    try {
      await navigator.clipboard.writeText(it.markdown());
      toast("已复制 Markdown 文稿");
    } catch (err) {
      toast(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function render(): void {
    const total = items.length;
    countBadge.hidden = !total;
    countBadge.textContent = String(total);
    tabCount.hidden = !total;
    tabCount.textContent = String(total);
    filterInput.hidden = total < 3;

    if (!total) {
      const hint =
        kind === "podcasts"
          ? "粘贴一条小宇宙单集链接，抓取后可在线阅读、复制 Markdown 或导出文件。"
          : "粘贴任意带字幕的 YouTube 链接，即可按段落整理并导出为 Markdown 或时间码 TXT。";
      list.replaceChildren(
        el("div", { class: "empty" }, el("strong", {}, "还没有抓取过字幕"), el("span", {}, hint)),
      );
      return;
    }

    const visible = listFilter
      ? items.filter((it) => `${it.title} ${it.subtitle}`.toLowerCase().includes(listFilter))
      : items;

    if (!visible.length) {
      list.replaceChildren(
        el(
          "div",
          { class: "empty" },
          el("strong", {}, "没有匹配的字幕"),
          el("span", {}, "试试更换关键词，或清空筛选框查看全部。"),
        ),
      );
      return;
    }

    list.replaceChildren(
      ...visible.map((it) => {
        const isOpen = open.has(it.key);
        const metaPills: HTMLElement[] = [];
        if (it.subtitle) {
          const isMachine = it.subtitle.includes("机翻") || it.subtitle.includes("自动生成");
          metaPills.push(el("span", { class: `pill${isMachine ? " warn" : ""}` }, it.subtitle));
        }
        if (it.durationSeconds)
          metaPills.push(el("span", { class: "meta-item num" }, dur(it.durationSeconds)));
        if (it.segmentCount)
          metaPills.push(el("span", { class: "meta-item num" }, `${it.segmentCount} 条字幕`));
        if (it.date) metaPills.push(el("span", { class: "meta-item num" }, it.date));
        else if (it.fetched)
          metaPills.push(el("span", { class: "meta-item" }, `${relTime(it.fetched)}抓取`));

        const moreMenu = buildMenu(`${kind}-${it.key}`, [
          {
            icon: "fileTxt",
            label: "下载时间码 TXT",
            sub: "纯文本，每段前带 [mm:ss]",
            action: () =>
              downloadText(renderTimestamped(it.paragraphs()), it.downloadName("txt"), "text/plain"),
          },
          {
            icon: "ext",
            label: "打开原链接",
            sub: kind === "podcasts" ? "在新标签打开小宇宙单集" : "在新标签打开 YouTube 视频",
            action: () => window.open(it.url, "_blank", "noopener"),
          },
          "---",
          {
            icon: "trash",
            label: "删除字幕",
            sub: "仅移除本机浏览器缓存",
            danger: true,
            action: async () => {
              if (!confirm(`删除「${it.title}」的字幕？已下载的文件不受影响。`)) return;
              await opts.deleteOne(it.key);
              open.delete(it.key);
              delete inDocQuery[it.key];
              await refresh();
            },
          },
        ]);

        return el(
          "div",
          { class: "card" },
          el(
            "div",
            { class: "card-top" },
            el(
              "div",
              { class: "card-main" },
              el("div", { class: "card-title", title: it.title }, it.title),
              el("div", { class: "card-sub" }, ...metaPills),
            ),
          ),
          isOpen ? renderReader(it) : null,
          el(
            "div",
            { class: "card-foot" },
            el(
              "div",
              { class: "card-foot-left" },
              isOpen ? "已展开文稿 · 支持文内搜索" : "点击预览即可阅读全文，或直接复制/导出",
            ),
            el(
              "div",
              { class: "actions" },
              el(
                "button",
                {
                  type: "button",
                  class: "sm",
                  onclick: () => {
                    if (open.has(it.key)) open.delete(it.key);
                    else open.add(it.key);
                    render();
                  },
                },
                ico(isOpen ? "eyeOff" : "eye"),
                isOpen ? "收起文稿" : "预览文稿",
              ),
              el("button", { type: "button", class: "sm", onclick: () => void copyMd(it) }, ico("copy"), "复制 MD"),
              el(
                "button",
                {
                  type: "button",
                  class: "primary sm",
                  onclick: () => downloadText(it.markdown(), it.downloadName("md"), "text/markdown"),
                },
                ico("download"),
                "下载 MD",
              ),
              moreMenu,
            ),
          ),
        );
      }),
    );
  }

  async function refresh(): Promise<void> {
    items = await opts.loadAll();
    render();
    updateInputScent();
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = urlInput.value.trim();
    if (!url) {
      urlInput.focus();
      return;
    }
    if (kind === "podcasts" && !xyzSession?.accessToken) {
      openSettings("podcast");
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = "抓取中…";
    lastError = "";
    updateInputScent();
    try {
      const item = await opts.fetchOne(url, langSel?.value);
      urlInput.value = "";
      toast(`已抓取：${item.title}（${item.segmentCount} 条字幕）`);
      await refresh();
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      updateInputScent();
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "抓取字幕";
    }
  });

  updateInputScent();
  return { refresh };
}

function normalizePodcast(p: StoredPodcast): NormalizedTranscriptItem {
  return {
    key: p.key,
    title: p.title,
    subtitle: p.podcastTitle,
    date: podcastLocalDate(p.pubDate),
    durationSeconds: p.durationSeconds,
    segmentCount: p.segments.length,
    fetched: p.fetched,
    url: `https://www.xiaoyuzhoufm.com/episode/${p.eid}`,
    paragraphs: () => podcastParagraphs(p.segments),
    markdown: () => podcastMarkdown(p),
    downloadName: (fmt) => podcastDownloadName(p, fmt),
  };
}

function normalizeYouTube(y: StoredYouTube): NormalizedTranscriptItem {
  const label = youtubeTrackLabel(y);
  return {
    key: y.key,
    title: y.title,
    subtitle: [y.channel, label].filter(Boolean).join(" · "),
    date: "",
    durationSeconds: youtubeDurationSeconds(y.segments),
    segmentCount: y.segments.length,
    fetched: y.fetched,
    url: `https://www.youtube.com/watch?v=${y.videoId}`,
    paragraphs: () => youtubeParagraphs(y.segments, y.languageCode),
    markdown: () => youtubeMarkdown(y),
    downloadName: (fmt) => youtubeDownloadName(y, fmt),
  };
}

const podcastUI = createTranscriptController({
  section: $("#tab-podcast"),
  kind: "podcasts",
  loadAll: async () => (await listStoredPodcasts()).map(normalizePodcast),
  fetchOne: async (url) => {
    const sess = loadXyzSession();
    if (!sess?.accessToken) {
      throw new Error("请先在「设置 → 小宇宙 Token」导入你的 token.json 或 Token");
    }
    const res = await edgePost<{
      transcript: StoredPodcast;
      refreshedTokens?: { accessToken: string; refreshToken: string } | null;
    }>(
      "/api/xiaoyuzhou/transcript",
      { url },
      {
        "x-xyz-access-token": sess.accessToken,
        "x-xyz-refresh-token": sess.refreshToken,
        "x-xyz-device-id": sess.deviceId,
      },
    );
    if (res.refreshedTokens) {
      xyzSession = {
        ...sess,
        accessToken: res.refreshedTokens.accessToken,
        refreshToken: res.refreshedTokens.refreshToken,
        savedAt: Date.now(),
      };
      saveXyzSession(xyzSession);
    }
    await putStoredPodcast(res.transcript);
    return normalizePodcast(res.transcript);
  },
  deleteOne: deleteStoredPodcast,
});

const youtubeUI = createTranscriptController({
  section: $("#tab-youtube"),
  kind: "youtube",
  loadAll: async () => (await listStoredYouTube()).map(normalizeYouTube),
  fetchOne: async (url, lang) => {
    const res = await edgePost<{ transcript: StoredYouTube }>("/api/youtube/transcript", {
      url,
      lang: lang || "auto",
    });
    await putStoredYouTube(res.transcript);
    return normalizeYouTube(res.transcript);
  },
  deleteOne: deleteStoredYouTube,
});

// ---------- Boot ----------

updateSettingsScent();
const savedTab = localStorage.getItem("epub-zh-tab");
showTab(savedTab === "podcast" || savedTab === "youtube" ? savedTab : "epub");

void Promise.all([jobManager.init(), podcastUI.refresh(), youtubeUI.refresh()]);
