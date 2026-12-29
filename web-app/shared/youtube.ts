import { EdgeHttpError } from "./http";

const WATCH_URL = "https://www.youtube.com/watch?v=";
const INNERTUBE_API_URL = "https://www.youtube.com/youtubei/v1/player?key=";
const INNERTUBE_CONTEXT = {
  client: { clientName: "ANDROID", clientVersion: "20.10.38" },
};
const WEB_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ID_IN_URL = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/;
const BARE_ID = /^[A-Za-z0-9_-]{11}$/;

const PREFERRED: Record<"en" | "zh", string[]> = {
  en: ["en", "en-US", "en-GB"],
  zh: ["zh-Hans", "zh-CN", "zh", "zh-SG", "zh-Hant", "zh-TW", "zh-HK"],
};
const LANG_LABEL: Record<"en" | "zh", string> = {
  en: "英文",
  zh: "中文",
};

export type YouTubeLang = "auto" | "en" | "zh";

export interface CaptionTrack {
  baseUrl: string;
  language: string;
  languageCode: string;
  isGenerated: boolean;
  translationLanguages: Array<{ language: string; languageCode: string }>;
}

export interface ParsedSnippet {
  startMs: number;
  durMs: number;
  text: string;
}

export function parseVideoId(raw: string): string {
  const text = (raw || "").trim();
  const m = text.match(ID_IN_URL);
  if (m) return m[1];
  if (BARE_ID.test(text)) return text;
  throw new EdgeHttpError(
    400,
    "invalid_url",
    "没认出 YouTube 链接，应形如 https://www.youtube.com/watch?v=… 或 https://youtu.be/…",
  );
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeHtmlEntities(input: string): string {
  const decodeOnce = (str: string) =>
    str.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
      const lower = body.toLowerCase();
      if (lower.startsWith("#x")) {
        const cp = parseInt(lower.slice(2), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (lower.startsWith("#")) {
        const cp = parseInt(lower.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return NAMED_ENTITIES[lower] ?? match;
    });
  // YouTube timedtext occasionally double-encodes entities like &amp;#39;
  return decodeOnce(decodeOnce(input));
}

function readAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = attrs.match(re);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

export function parseCaptionXml(xml: string): ParsedSnippet[] {
  const snippets: ParsedSnippet[] = [];

  // Standard timedtext XML: <text start="1.23" dur="4.56">...</text>
  const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let m: RegExpExecArray | null;
  while ((m = textRe.exec(xml)) !== null) {
    const attrs = m[1];
    const startSec = Number(readAttr(attrs, "start") ?? "0");
    const durSec = Number(readAttr(attrs, "dur") ?? "0");
    const clean = decodeHtmlEntities(m[2]).replace(/<[^>]*>/g, "").trim();
    if (!clean) continue;
    snippets.push({
      startMs: Math.round((Number.isFinite(startSec) ? startSec : 0) * 1000),
      durMs: Math.round((Number.isFinite(durSec) ? durSec : 0) * 1000),
      text: clean,
    });
  }
  if (snippets.length > 0) return snippets;

  // Fallback srv3 format: <p t="1230" d="4560">...</p>
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  while ((m = pRe.exec(xml)) !== null) {
    const attrs = m[1];
    const tMs = Number(readAttr(attrs, "t") ?? "0");
    const dMs = Number(readAttr(attrs, "d") ?? "0");
    const clean = decodeHtmlEntities(m[2].replace(/<[^>]*>/g, "")).trim();
    if (!clean) continue;
    snippets.push({
      startMs: Math.round(Number.isFinite(tMs) ? tMs : 0),
      durMs: Math.round(Number.isFinite(dMs) ? dMs : 0),
      text: clean,
    });
  }
  return snippets;
}

export function pickTrack(
  tracks: CaptionTrack[],
  lang: YouTubeLang,
): { url: string; language: string; languageCode: string; isGenerated: boolean; translated: boolean } {
  if (tracks.length === 0) {
    throw new EdgeHttpError(404, "no_transcript", "这个视频没有任何字幕");
  }
  if (lang === "auto") {
    const manual = tracks.filter((t) => !t.isGenerated);
    const chosen = (manual.length > 0 ? manual : tracks)[0];
    return {
      url: chosen.baseUrl,
      language: chosen.language,
      languageCode: chosen.languageCode,
      isGenerated: chosen.isGenerated,
      translated: false,
    };
  }

  const preferred = PREFERRED[lang];
  for (const generated of [false, true]) {
    const pool = tracks.filter((t) => t.isGenerated === generated);
    for (const code of preferred) {
      const hit = pool.find((t) => t.languageCode === code);
      if (hit) {
        return {
          url: hit.baseUrl,
          language: hit.language,
          languageCode: hit.languageCode,
          isGenerated: hit.isGenerated,
          translated: false,
        };
      }
    }
    const prefixHit = pool.find((t) => t.languageCode.split("-")[0] === lang);
    if (prefixHit) {
      return {
        url: prefixHit.baseUrl,
        language: prefixHit.language,
        languageCode: prefixHit.languageCode,
        isGenerated: prefixHit.isGenerated,
        translated: false,
      };
    }
  }

  const sortedSources = [...tracks]
    .filter((t) => t.translationLanguages.length > 0)
    .sort((a, b) => Number(a.isGenerated) - Number(b.isGenerated));

  for (const source of sortedSources) {
    const byCode = new Map(source.translationLanguages.map((tl) => [tl.languageCode, tl.language]));
    const targetCode = preferred.find((code) => byCode.has(code));
    if (targetCode) {
      return {
        url: `${source.baseUrl}&tlang=${encodeURIComponent(targetCode)}`,
        language: byCode.get(targetCode)!,
        languageCode: targetCode,
        isGenerated: true,
        translated: true,
      };
    }
  }

  const have = [...new Set(tracks.map((t) => t.language))].sort().join("、");
  throw new EdgeHttpError(
    404,
    "no_matching_track",
    `这个视频没有${LANG_LABEL[lang]}字幕，YouTube 也不提供${LANG_LABEL[lang]}机翻；可用的字幕：${have}`,
  );
}

interface RawCaptionJson {
  captionTracks?: Array<{
    baseUrl?: string;
    languageCode?: string;
    kind?: string;
    isTranslatable?: boolean;
    name?: { simpleText?: string; runs?: Array<{ text?: string }> };
  }>;
  translationLanguages?: Array<{
    languageCode?: string;
    languageName?: { simpleText?: string; runs?: Array<{ text?: string }> };
  }>;
}

interface PlayerResponse {
  playabilityStatus?: {
    status?: string;
    reason?: string;
  };
  videoDetails?: {
    title?: string;
    author?: string;
  };
  captions?: {
    playerCaptionsTracklistRenderer?: RawCaptionJson;
  };
}

function parseCaptionTracks(captionsJson: RawCaptionJson): CaptionTrack[] {
  const translationLanguages = (captionsJson.translationLanguages || [])
    .map((tl) => ({
      languageCode: tl.languageCode || "",
      language: tl.languageName?.runs?.[0]?.text || tl.languageName?.simpleText || tl.languageCode || "",
    }))
    .filter((tl) => Boolean(tl.languageCode));

  return (captionsJson.captionTracks || [])
    .filter((c) => Boolean(c.baseUrl && c.languageCode))
    .map((c) => ({
      baseUrl: c.baseUrl!.replace("&fmt=srv3", ""),
      language: c.name?.runs?.[0]?.text || c.name?.simpleText || c.languageCode!,
      languageCode: c.languageCode!,
      isGenerated: c.kind === "asr",
      translationLanguages: c.isTranslatable ? translationLanguages : [],
    }));
}

function assertPlayability(statusData: PlayerResponse["playabilityStatus"]): void {
  const status = statusData?.status;
  if (!status || status === "OK") return;
  const reason = statusData?.reason || "";
  if (status === "LOGIN_REQUIRED") {
    if (reason.includes("not a bot") || reason.includes("confirm")) {
      throw new EdgeHttpError(
        429,
        "ip_blocked",
        "YouTube 暂时限制了当前云端节点 IP（触发了防爬虫校验），请稍后重试或改用本地版 epub-zh serve",
      );
    }
    if (reason.includes("inappropriate") || reason.includes("age")) {
      throw new EdgeHttpError(403, "age_restricted", "视频有年龄限制，无法匿名抓取字幕");
    }
  }
  if (status === "ERROR" && reason.includes("unavailable")) {
    throw new EdgeHttpError(404, "video_unavailable", "视频不存在或已下架");
  }
  throw new EdgeHttpError(
    422,
    "video_unplayable",
    `视频无法播放或抓取字幕${reason ? `（${reason}）` : ""}`,
  );
}

function extractInitialPlayerResponse(html: string): PlayerResponse | null {
  const marker = "var ytInitialPlayerResponse = ";
  const start = html.indexOf(marker);
  if (start === -1) return null;
  let i = start + marker.length;
  if (html[i] !== "{") return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start + marker.length, i + 1)) as PlayerResponse;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function fetchWatchHtml(videoId: string): Promise<{ html: string; cookie: string }> {
  const baseHeaders: Record<string, string> = {
    "User-Agent": WEB_UA,
    "Accept-Language": "en-US,en;q=0.9",
  };
  let res = await fetch(`${WATCH_URL}${videoId}`, { headers: baseHeaders });
  if (res.status === 429) {
    throw new EdgeHttpError(
      429,
      "ip_blocked",
      "YouTube 限制了当前云端节点 IP，请稍后重试",
    );
  }
  if (!res.ok) {
    throw new EdgeHttpError(502, "youtube_http_error", `请求 YouTube 失败（HTTP ${res.status}）`);
  }
  let html = await res.text();
  let cookie = "";
  if (html.includes('action="https://consent.youtube.com/s"')) {
    const m = html.match(/name="v" value="(.*?)"/);
    if (m) {
      cookie = `CONSENT=YES+${m[1]}`;
      res = await fetch(`${WATCH_URL}${videoId}`, {
        headers: { ...baseHeaders, Cookie: cookie },
      });
      if (res.ok) {
        html = await res.text();
      }
    }
  }
  return { html, cookie };
}

async function fetchOembed(videoId: string): Promise<{ title?: string; channel?: string }> {
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`,
    )}&format=json`;
    const res = await fetch(url, { headers: { "User-Agent": WEB_UA } });
    if (!res.ok) return {};
    const data = (await res.json()) as { title?: string; author_name?: string };
    return { title: data.title, channel: data.author_name };
  } catch {
    return {};
  }
}

export async function fetchYouTubeTranscript(rawUrl: string, rawLang: string) {
  const videoId = parseVideoId(rawUrl);
  const lang: YouTubeLang =
    rawLang === "en" || rawLang === "zh" || rawLang === "auto" ? rawLang : "auto";

  const [{ html, cookie }, oembed] = await Promise.all([
    fetchWatchHtml(videoId),
    fetchOembed(videoId),
  ]);

  let playerData: PlayerResponse | null = null;
  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY":\s*"([a-zA-Z0-9_-]+)"/);

  if (apiKeyMatch) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": WEB_UA,
      "Accept-Language": "en-US,en;q=0.9",
    };
    if (cookie) headers.Cookie = cookie;

    const innerRes = await fetch(`${INNERTUBE_API_URL}${apiKeyMatch[1]}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        context: INNERTUBE_CONTEXT,
        videoId,
      }),
    });
    if (innerRes.status === 429) {
      throw new EdgeHttpError(429, "ip_blocked", "YouTube 限制了当前云端节点 IP，请稍后重试");
    }
    if (innerRes.ok) {
      playerData = (await innerRes.json()) as PlayerResponse;
    }
  } else if (html.includes('class="g-recaptcha"')) {
    throw new EdgeHttpError(429, "ip_blocked", "YouTube 对当前节点触发了人机验证，请稍后重试");
  }

  // Fallback to embedded ytInitialPlayerResponse if InnerTube had no captions
  if (!playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks) {
    const embedded = extractInitialPlayerResponse(html);
    if (embedded?.captions?.playerCaptionsTracklistRenderer?.captionTracks) {
      playerData = embedded;
    }
  }

  if (!playerData) {
    throw new EdgeHttpError(502, "unparsable", "无法解析 YouTube 页面字幕信息");
  }

  assertPlayability(playerData.playabilityStatus);
  const captionsJson = playerData.captions?.playerCaptionsTracklistRenderer;
  if (!captionsJson || !captionsJson.captionTracks || captionsJson.captionTracks.length === 0) {
    throw new EdgeHttpError(404, "transcripts_disabled", "这个视频关闭了字幕或没有任何字幕");
  }

  const tracks = parseCaptionTracks(captionsJson);
  const picked = pickTrack(tracks, lang);
  if (picked.url.includes("&exp=xpe")) {
    throw new EdgeHttpError(
      422,
      "po_token_required",
      "该视频字幕需要 YouTube PO Token 校验，云端节点暂无法匿名拉取",
    );
  }

  const capHeaders: Record<string, string> = { "User-Agent": WEB_UA };
  if (cookie) capHeaders.Cookie = cookie;
  const capRes = await fetch(picked.url, { headers: capHeaders });
  if (capRes.status === 429) {
    throw new EdgeHttpError(429, "ip_blocked", "YouTube 限制了当前云端节点 IP，请稍后重试");
  }
  if (!capRes.ok) {
    throw new EdgeHttpError(502, "caption_fetch_failed", `拉取字幕内容失败（HTTP ${capRes.status}）`);
  }

  const xml = await capRes.text();
  const segments = parseCaptionXml(xml);
  if (segments.length === 0) {
    throw new EdgeHttpError(404, "empty_transcript", "抓取到的字幕内容为空");
  }

  const title = oembed.title || playerData.videoDetails?.title || videoId;
  const channel = oembed.channel || playerData.videoDetails?.author || "";

  return {
    key: `${videoId}.${picked.languageCode}`,
    videoId,
    title,
    channel,
    language: picked.language,
    languageCode: picked.languageCode,
    isGenerated: picked.isGenerated,
    translated: picked.translated,
    segments,
    fetched: Date.now() / 1000,
  };
}
