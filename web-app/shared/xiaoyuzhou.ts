import { EdgeHttpError } from "./http";

const API_BASE = "https://api.xiaoyuzhoufm.com";
const APP_UA = "Xiaoyuzhou/2.99.1(android 28)";

const EID_RE = /^[0-9a-f]{24}$/i;
const EID_IN_URL = /xiaoyuzhoufm\.com\/episode\/([0-9a-f]{24})/i;

export function parseEpisodeId(raw: string): string {
  const text = (raw || "").trim();
  const m = text.match(EID_IN_URL);
  if (m) return m[1].toLowerCase();
  if (EID_RE.test(text)) return text.toLowerCase();
  throw new EdgeHttpError(
    400,
    "invalid_url",
    "没认出单集链接，应形如 https://www.xiaoyuzhoufm.com/episode/<24 位 id>",
  );
}

function appHeaders(accessToken?: string, deviceId?: string): Record<string, string> {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const localTime = now.toISOString().replace("Z", "+0800");
  const headers: Record<string, string> = {
    os: "android",
    "os-version": "28",
    manufacturer: "Xiaomi",
    model: "MI 6",
    resolution: "1080x1920",
    market: "xiaomi",
    applicationid: "app.podcast.cosmos",
    "app-version": "2.99.1",
    "app-buildno": "1362",
    webviewversion: "138.0.7204.179",
    "User-Agent": APP_UA,
    "app-permissions": "100100",
    wificonnected: "false",
    timezone: "Asia/Shanghai",
    "local-time": localTime,
    "content-type": "application/json;charset=utf-8",
  };
  if (accessToken) headers["x-jike-access-token"] = accessToken;
  if (deviceId) headers["x-jike-device-id"] = deviceId;
  return headers;
}

export interface XyzAuth {
  accessToken: string;
  refreshToken?: string;
  deviceId?: string;
}

export interface XyzCheckResult {
  ok: boolean;
  reachable: boolean;
  authenticated: boolean;
  upstreamStatus: number;
  message: string;
  refreshedTokens: { accessToken: string; refreshToken: string } | null;
}

async function refreshAccessToken(
  refreshToken: string,
  deviceId: string,
): Promise<{ accessToken: string; refreshToken: string } | null> {
  if (!refreshToken) return null;
  const headers = appHeaders(undefined, deviceId);
  headers["x-jike-refresh-token"] = refreshToken;
  const res = await fetch(`${API_BASE}/app_auth_tokens.refresh`, {
    method: "POST",
    headers,
  });
  if (!res.ok) return null;
  let body: Record<string, string> = {};
  try {
    body = (await res.json()) as Record<string, string>;
  } catch {
    // empty body ok
  }
  const newAccess = res.headers.get("x-jike-access-token") || body["x-jike-access-token"];
  const newRefresh =
    res.headers.get("x-jike-refresh-token") || body["x-jike-refresh-token"] || refreshToken;
  if (!newAccess) return null;
  return { accessToken: newAccess, refreshToken: newRefresh };
}

function summarizeErrorBody(raw: string): string {
  const text = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, 160);
}

/**
 * Stateless connectivity & credential check against `api.xiaoyuzhoufm.com`.
 *
 * - Without a token: probes whether this edge node can reach `api.xiaoyuzhoufm.com`
 *   (401 = gateway reachable and waiting for token; 403 = blocked by WAF/OpenResty).
 * - With a token: validates both edge reachability and token authenticity (with 401 refresh).
 */
export async function checkXiaoyuzhouConnection(
  auth?: Partial<XyzAuth>,
): Promise<XyzCheckResult> {
  const deviceId = auth?.deviceId || crypto.randomUUID();
  let accessToken = (auth?.accessToken || "").trim();
  let refreshToken = (auth?.refreshToken || "").trim();
  let refreshedTokens: { accessToken: string; refreshToken: string } | null = null;

  if (!accessToken) {
    const res = await fetch(`${API_BASE}/v1/episode/get?eid=000000000000000000000000`, {
      method: "GET",
      headers: appHeaders(undefined, deviceId),
    });
    if (res.status === 401) {
      return {
        ok: true,
        reachable: true,
        authenticated: false,
        upstreamStatus: 401,
        message: "当前边缘节点可直连 api.xiaoyuzhoufm.com（未被 403 拦截），导入有效 Token 即可抓取字幕",
        refreshedTokens: null,
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        reachable: false,
        authenticated: false,
        upstreamStatus: 403,
        message:
          "当前云端边缘节点访问 api.xiaoyuzhoufm.com 被小宇宙 WAF 拦截（HTTP 403），无法从 Cloudflare 节点直接拉取小宇宙字幕",
        refreshedTokens: null,
      };
    }
    const preview = summarizeErrorBody(await res.text());
    return {
      ok: res.ok,
      reachable: res.status < 500,
      authenticated: false,
      upstreamStatus: res.status,
      message: `边缘节点返回 HTTP ${res.status}${preview ? `：${preview}` : ""}`,
      refreshedTokens: null,
    };
  }

  const probeAuthed = () =>
    fetch(`${API_BASE}/v1/subscription/list`, {
      method: "POST",
      headers: appHeaders(accessToken, deviceId),
      body: JSON.stringify({ limit: "1", sortOrder: "desc", sortBy: "subscribedAt" }),
    });

  let res = await probeAuthed();
  if (res.status === 401 && refreshToken) {
    const refreshed = await refreshAccessToken(refreshToken, deviceId);
    if (refreshed) {
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken;
      refreshedTokens = refreshed;
      res = await probeAuthed();
    }
  }

  if (res.ok) {
    return {
      ok: true,
      reachable: true,
      authenticated: true,
      upstreamStatus: res.status,
      message: refreshedTokens
        ? "边缘节点可直连 api.xiaoyuzhoufm.com，Token 已自动刷新并验证通过"
        : "边缘节点可直连 api.xiaoyuzhoufm.com，Token 验证通过，可直接抓取字幕",
      refreshedTokens,
    };
  }
  if (res.status === 403) {
    return {
      ok: false,
      reachable: false,
      authenticated: false,
      upstreamStatus: 403,
      message:
        "当前云端边缘节点访问 api.xiaoyuzhoufm.com 被小宇宙 WAF 拦截（HTTP 403），即使导入 Token 也无法在 Cloudflare 节点拉取字幕",
      refreshedTokens,
    };
  }
  if (res.status === 401) {
    return {
      ok: false,
      reachable: true,
      authenticated: false,
      upstreamStatus: 401,
      message:
        "边缘节点可连通 api.xiaoyuzhoufm.com（未被 403 拦截），但当前 Token 已失效或格式有误，请重新导入",
      refreshedTokens: null,
    };
  }
  const preview = summarizeErrorBody(await res.text());
  return {
    ok: false,
    reachable: res.status < 500,
    authenticated: false,
    upstreamStatus: res.status,
    message: `连接测试失败（HTTP ${res.status}）${preview ? `：${preview}` : ""}`,
    refreshedTokens,
  };
}

export async function fetchXiaoyuzhouTranscript(rawUrl: string, auth: XyzAuth) {
  if (!auth.accessToken) {
    throw new EdgeHttpError(401, "not_logged_in", "请先在「设置 → 小宇宙 Token」导入你的小宇宙凭证");
  }
  const eid = parseEpisodeId(rawUrl);
  const deviceId = auth.deviceId || crypto.randomUUID();
  let accessToken = auth.accessToken;
  let refreshToken = auth.refreshToken || "";
  let refreshedTokens: { accessToken: string; refreshToken: string } | null = null;

  const apiRequest = async (
    method: "GET" | "POST",
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const doFetch = () =>
      fetch(`${API_BASE}${path}`, {
        method,
        headers: appHeaders(accessToken, deviceId),
        body: method === "POST" ? JSON.stringify(payload ?? {}) : undefined,
      });

    let res = await doFetch();
    if (res.status === 401) {
      const refreshed = await refreshAccessToken(refreshToken, deviceId);
      if (!refreshed) {
        throw new EdgeHttpError(
          401,
          "auth_expired",
          "小宇宙 Token 已过期且无法自动刷新，请前往「设置 → 小宇宙 Token」重新导入",
        );
      }
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken;
      refreshedTokens = refreshed;
      res = await doFetch();
    }
    if (res.status === 403) {
      throw new EdgeHttpError(
        403,
        "waf_blocked",
        "当前 Cloudflare 边缘节点访问 api.xiaoyuzhoufm.com 被小宇宙 OpenResty 拦截（HTTP 403），无法从此节点直接拉取字幕",
      );
    }
    if (!res.ok) {
      const preview = summarizeErrorBody(await res.text());
      throw new EdgeHttpError(
        502,
        "api_error",
        `小宇宙接口报错（HTTP ${res.status}）：${preview || res.statusText}`,
      );
    }
    return (await res.json()) as Record<string, unknown>;
  };

  const epRes = await apiRequest("GET", `/v1/episode/get?eid=${encodeURIComponent(eid)}`);
  const ep = (epRes.data || {}) as {
    eid?: string;
    title?: string;
    duration?: number;
    pubDate?: string;
    transcriptMediaId?: string;
    transcript?: { mediaId?: string };
    media?: { id?: string; source?: { url?: string } };
    enclosure?: { url?: string };
    podcast?: { title?: string };
  };

  const mediaId = ep.transcriptMediaId || ep.transcript?.mediaId || ep.media?.id;
  if (!mediaId) {
    throw new EdgeHttpError(404, "no_media_id", "这一集没有音频 media id，拿不到字幕");
  }

  const trRes = await apiRequest("POST", "/v1/episode-transcript/get", { eid, mediaId });
  let inner = (trRes.data || {}) as Record<string, unknown>;
  if (inner.data && typeof inner.data === "object") {
    inner = inner.data as Record<string, unknown>;
  }
  const transcriptUrl = typeof inner.transcriptUrl === "string" ? inner.transcriptUrl : null;
  if (!transcriptUrl) {
    throw new EdgeHttpError(404, "no_subtitle", "这一集还没有官方字幕（小宇宙未生成文稿）");
  }

  const cdnRes = await fetch(transcriptUrl, {
    headers: { "User-Agent": APP_UA },
  });
  if (!cdnRes.ok) {
    throw new EdgeHttpError(502, "transcript_cdn_error", `拉取字幕文件失败（HTTP ${cdnRes.status}）`);
  }
  const rawList = (await cdnRes.json()) as unknown;
  if (!Array.isArray(rawList)) {
    throw new EdgeHttpError(502, "transcript_shape_error", "字幕内容格式异常");
  }

  const segments = rawList
    .filter((item): item is { startMs?: number; text?: string } => Boolean(item && typeof item === "object"))
    .map((item) => ({
      startMs: Number(item.startMs || 0),
      text: String(item.text || "").trim(),
    }))
    .filter((s) => s.text.length > 0);

  return {
    transcript: {
      key: eid,
      eid,
      title: ep.title || eid,
      podcastTitle: ep.podcast?.title || "",
      pubDate: ep.pubDate || "",
      durationSeconds: Number(ep.duration || 0),
      audioUrl: ep.media?.source?.url || ep.enclosure?.url || "",
      segments,
      fetched: Date.now() / 1000,
    },
    refreshedTokens,
  };
}
