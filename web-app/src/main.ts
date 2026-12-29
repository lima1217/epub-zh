import "./styles.css";
import { MODE_DISPLAY, redactKey, type TranslationMode } from "./lib/common";
import { BrowserJobManager, type JobView } from "./lib/pipeline";
import {
  clearAllJobs,
  clearApiKey,
  estimateStorageUsage,
  type LlmSettings,
  loadSettings,
  saveSettings,
  validateSettingsPatch,
} from "./lib/storage";
import { checkGateway } from "./lib/translator";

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

const ICONS = {
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  more: '<circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  trash:
    '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
  play: '<polygon points="5 3 19 12 5 21 5 3"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
} as const;

type IconName = keyof typeof ICONS;

const jobManager = new BrowserJobManager();
let settings: LlmSettings = loadSettings();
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
  $("#keyBanner").hidden = hasKey;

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
  btn.title = hasKey
    ? `模型：${settings.model}（温度 ${settings.temperature}）· 数据仅存本机浏览器`
    : "点击配置 API Key（仅存本机浏览器）";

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

function updateJobSummary(jobs: JobView[]): void {
  const running = jobs.find((j) => j.status === "running");
  const activeCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
  const doneCount = jobs.filter((j) => j.status === "done").length;

  $("#epubPulse").hidden = !running;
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

  document.title = running ? `(${Math.round(running.percent)}%) EPUB 中译` : "EPUB 中译";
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
    const picker = (
      window as unknown as {
        showSaveFilePicker?: (opts: unknown) => Promise<FileSystemFileHandle>;
      }
    ).showSaveFilePicker;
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
      el(
        "button",
        { type: "button", class: "primary sm", onclick: () => void saveJobOutput(j) },
        ico("download"),
        "保存到本地",
      ),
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
  updateJobSummary(jobs);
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

const STABS = ["llm", "storage"] as const;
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

async function refreshStorageStats(): Promise<void> {
  const jobs = jobManager.listViews();
  const est = await estimateStorageUsage();
  $("#statJobs").textContent = String(jobs.length);
  $("#statDone").textContent = String(jobs.filter((j) => j.status === "done").length);
  $("#statUsage").textContent = est ? formatBytes(est.usage) : "浏览器托管";
}

function openSettings(focusSection: SettingsTab = "llm"): void {
  settings = loadSettings();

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
  updateAdvLlmScent();

  $("#sDotLlm").className = `dot ${hasKey ? "ok" : "warn"}`;
  $<HTMLDetailsElement>("#advLlm").open = false;

  showSettingsTab(focusSection);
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
$("#openSettings").addEventListener("click", () => openSettings("llm"));
$("#bannerSettings").addEventListener("click", () => openSettings("llm"));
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

// Local Data Management
$("#clearContentBtn").addEventListener("click", async () => {
  if (!confirm("清空浏览器内保存的所有 EPUB 翻译任务与电子书缓存？你的 API Key 会保留。")) return;
  await jobManager.clearAll();
  await clearAllJobs();
  await refreshStorageStats();
  toast("已清空本地翻译任务与缓存");
});

$("#clearAllBtn").addEventListener("click", async () => {
  if (!confirm("彻底清空本机浏览器中的全部数据（包含 API Key、EPUB 与翻译断点）？")) return;
  await jobManager.clearAll();
  await clearAllJobs();
  settings = clearApiKey();
  localStorage.clear();
  settings = loadSettings();
  updateSettingsScent();
  await refreshStorageStats();
  toast("已彻底清除全部本地数据");
});

// ---------- Boot ----------

updateSettingsScent();
void jobManager.init();
