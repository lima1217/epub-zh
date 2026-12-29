import { safeFilename } from "./common";
import type { StoredPodcast, StoredYouTube, TranscriptSegment } from "./storage";

const PODCAST_SENTENCE_END = /[。？！?!.…；;”’」』）)\]]$/;
const YT_SENTENCE_END = /[.!?。？！…"”'’)]$/;
const NO_SPACE_LANGS = ["zh", "ja", "ko"];

export function fmtTs(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

export interface FormattedParagraph {
  ms: number;
  ts: string;
  text: string;
}

export function podcastLocalDate(pubDate: string): string {
  if (!pubDate) return "";
  const dt = new Date(pubDate);
  if (Number.isNaN(dt.getTime())) return pubDate.slice(0, 10);
  // Convert to UTC+8 (Beijing time)
  const cn = new Date(dt.getTime() + 8 * 3600 * 1000);
  const y = cn.getUTCFullYear();
  const m = String(cn.getUTCMonth() + 1).padStart(2, "0");
  const d = String(cn.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function podcastParagraphs(segments: TranscriptSegment[]): FormattedParagraph[] {
  const out: FormattedParagraph[] = [];
  let start: number | null = null;
  let buf = "";
  for (const seg of segments) {
    if (start === null) start = Math.floor(seg.startMs);
    buf += seg.text;
    if (PODCAST_SENTENCE_END.test(buf) || buf.startsWith("[")) {
      out.push({ ms: start, ts: fmtTs(start), text: buf });
      start = null;
      buf = "";
    }
  }
  if (buf) {
    const ms = start ?? 0;
    out.push({ ms, ts: fmtTs(ms), text: buf });
  }
  return out;
}

export function podcastMarkdown(item: StoredPodcast): string {
  const episodeUrl = `https://www.xiaoyuzhoufm.com/episode/${item.eid}`;
  const lines = [
    `# ${item.title}`,
    "",
    `- 播客：${item.podcastTitle}`,
    `- 发布：${podcastLocalDate(item.pubDate)}　时长：${fmtTs(item.durationSeconds * 1000)}　字幕段数：${item.segments.length}`,
    `- 单集：${episodeUrl}`,
  ];
  if (item.audioUrl) lines.push(`- 音频：${item.audioUrl}`);
  lines.push(
    "",
    "> 字幕来自小宇宙官方转录，已按句合并为段落，时间码为该段起点。",
    "",
  );
  for (const p of podcastParagraphs(item.segments)) {
    lines.push(`**[${p.ts}]** ${p.text}`, "");
  }
  return lines.join("\n");
}

export function youtubeTrackLabel(item: StoredYouTube): string {
  const name = item.language.replace(/\s*\(auto-generated\)$/i, "");
  if (item.translated) return `${name}（YouTube 机翻）`;
  return item.isGenerated ? `${name}（自动生成）` : name;
}

export function youtubeDurationSeconds(segments: TranscriptSegment[]): number {
  if (segments.length === 0) return 0;
  const last = segments[segments.length - 1];
  return Math.floor((last.startMs + (last.durMs ?? 0)) / 1000);
}

export function youtubeParagraphs(
  segments: TranscriptSegment[],
  languageCode: string,
): FormattedParagraph[] {
  const sep = NO_SPACE_LANGS.some((p) => languageCode.toLowerCase().startsWith(p)) ? "" : " ";
  const soft = sep === "" ? 150 : 400;
  const hard = sep === "" ? 400 : 900;
  const out: FormattedParagraph[] = [];
  let start: number | null = null;
  let buf = "";

  for (const seg of segments) {
    const text = seg.text.split(/\s+/).filter(Boolean).join(" ");
    if (!text) continue;
    if (start === null) {
      start = Math.floor(seg.startMs);
      buf = text;
    } else {
      buf = `${buf}${sep}${text}`;
    }
    if ((buf.length >= soft && YT_SENTENCE_END.test(buf)) || buf.length >= hard) {
      out.push({ ms: start, ts: fmtTs(start), text: buf });
      start = null;
      buf = "";
    }
  }
  if (buf) {
    const ms = start ?? 0;
    out.push({ ms, ts: fmtTs(ms), text: buf });
  }
  return out;
}

export function youtubeMarkdown(item: StoredYouTube): string {
  const url = `https://www.youtube.com/watch?v=${item.videoId}`;
  const durSec = youtubeDurationSeconds(item.segments);
  const label = youtubeTrackLabel(item);
  const lines = [`# ${item.title}`, ""];
  if (item.channel) lines.push(`- 频道：${item.channel}`);
  lines.push(
    `- 字幕：${label}　时长：${fmtTs(durSec * 1000)}　字幕条数：${item.segments.length}`,
    `- 视频：${url}`,
    "",
    "> 字幕来自 YouTube，已合并为段落，时间码为该段起点。",
    "",
  );
  for (const p of youtubeParagraphs(item.segments, item.languageCode)) {
    lines.push(`**[${p.ts}]** ${p.text}`, "");
  }
  return lines.join("\n");
}

export function renderTimestamped(paragraphs: FormattedParagraph[]): string {
  if (paragraphs.length === 0) return "";
  return paragraphs.map((p) => `[${p.ts}] ${p.text}`).join("\n") + "\n";
}

export function podcastDownloadName(item: StoredPodcast, fmt: "md" | "txt"): string {
  return `${safeFilename(item.title, item.eid)}.${fmt}`;
}

export function youtubeDownloadName(item: StoredYouTube, fmt: "md" | "txt"): string {
  return `${safeFilename(item.title, item.videoId)}.${item.languageCode}.${fmt}`;
}
