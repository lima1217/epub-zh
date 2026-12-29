import { EdgeHttpError } from "./http";

const API_BASE = "https://api.xiaoyuzhoufm.com";
const PODCASTER_BASE = "https://podcaster-api.xiaoyuzhoufm.com";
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

function webHeaders(): Record<string, string> {
  return {
    accept: "application/json, text/plain, */*",
    "content-type": "application/json;charset=UTF-8",
    origin: "https://podcaster.xiaoyuzhoufm.com",
    referer: "https://podcaster.xiaoyuzhoufm.com/",
    "user-agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  };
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

export async function sendSmsCode(phone: string, areaCode = "+86") {
  const cleanPhone = (phone || "").trim();
  if (!cleanPhone) {
    throw new EdgeHttpError(400, "missing_phone", "请填写手机号");
  }
  const res = await fetch(`${PODCASTER_BASE}/v1/auth/send-code`, {
    method: "POST",
    headers: webHeaders(),
    body: JSON.stringify({
      mobilePhoneNumber: cleanPhone,
      areaCode: (areaCode || "+86").trim(),
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new EdgeHttpError(
      res.status >= 400 && res.status < 500 ? 400 : 502,
      "send_code_failed",
      `发送验证码失败（HTTP ${res.status}）：${body || "请检查手机号格式或稍后重试"}`,
    );
  }
  return { ok: true };
}

export async function loginWithSms(phone: string, verifyCode: string, areaCode = "+86") {
  const cleanPhone = (phone || "").trim();
  const cleanCode = (verifyCode || "").trim();
  if (!cleanPhone || !cleanCode) {
    throw new EdgeHttpError(400, "missing_fields", "请填写手机号和短信验证码");
  }
  const res = await fetch(`${PODCASTER_BASE}/v1/auth/login-with-sms`, {
    method: "POST",
    headers: webHeaders(),
    body: JSON.stringify({
      areaCode: (areaCode || "+86").trim(),
      verifyCode: cleanCode,
      mobilePhoneNumber: cleanPhone,
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new EdgeHttpError(
      401,
      "login_failed",
      `小宇宙登录失败（HTTP ${res.status}）：验证码可能错误或已过期 ${body ? `(${body})` : ""}`,
    );
  }

  const accessToken = res.headers.get("x-jike-access-token");
  const refreshToken = res.headers.get("x-jike-refresh-token");
  if (!accessToken || !refreshToken) {
    throw new EdgeHttpError(502, "no_token", "登录响应缺少访问令牌，请稍后重试");
  }
  const data = (await res.json()) as { data?: { user?: { uid?: string; nickname?: string } } };
  const user = data.data?.user || {};
  return {
    ok: true,
    accessToken,
    refreshToken,
    deviceId: crypto.randomUUID(),
    uid: user.uid || "",
    nickname: user.nickname || "",
    savedAt: Date.now(),
  };
}

export interface XyzAuth {
  accessToken: string;
  refreshToken?: string;
  deviceId?: string;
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

export async function fetchXiaoyuzhouTranscript(rawUrl: string, auth: XyzAuth) {
  if (!auth.accessToken) {
    throw new EdgeHttpError(401, "not_logged_in", "请先在「设置 → 播客字幕」登录你的小宇宙账号");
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
          "小宇宙登录态已过期，请前往「设置 → 播客字幕」重新通过短信验证码登录",
        );
      }
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken;
      refreshedTokens = refreshed;
      res = await doFetch();
    }
    if (!res.ok) {
      const preview = (await res.text()).slice(0, 200);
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
