import type { XyzSession } from "./storage";

function cleanTokenValue(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
}

function readKey(obj: Record<string, unknown>, keys: string[]): string {
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(obj)) {
    lowerMap.set(k.toLowerCase(), v);
  }
  for (const key of keys) {
    const val = cleanTokenValue(lowerMap.get(key.toLowerCase()));
    if (val) return val;
  }
  return "";
}

/**
 * Parse user-pasted Xiaoyuzhou credentials into a browser-local XyzSession.
 *
 * Accepts:
 * 1. JSON from `xyz` CLI `token.json` (snake_case), camelCase JSON, or header-keyed JSON.
 * 2. Key-value / HTTP header lines (e.g. `x-jike-access-token: ...`).
 * 3. A single bare access token string.
 */
export function parseXyzTokenInput(raw: string): XyzSession {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    throw new Error("请粘贴 token.json 内容或 x-jike-access-token");
  }

  // 1. JSON object (e.g. xyz token.json)
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("JSON 格式不完整或有语法错误，请检查是否完整复制了 token.json");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JSON 根节点必须是一个对象");
    }
    const obj = parsed as Record<string, unknown>;
    const accessToken = readKey(obj, [
      "access_token",
      "accessToken",
      "x-jike-access-token",
      "token",
    ]);
    if (!accessToken) {
      throw new Error("JSON 中未找到 access_token（或 x-jike-access-token）字段");
    }
    const refreshToken = readKey(obj, [
      "refresh_token",
      "refreshToken",
      "x-jike-refresh-token",
    ]);
    const deviceId =
      readKey(obj, ["device_id", "deviceId", "x-jike-device-id"]) || crypto.randomUUID();
    const uid = readKey(obj, ["uid", "userId", "user_id"]);
    const nickname = readKey(obj, ["nickname", "nick_name", "name"]);

    return {
      accessToken,
      refreshToken,
      deviceId,
      uid,
      nickname,
      savedAt: Date.now(),
    };
  }

  // 2. HTTP headers or key=value lines
  const kv: Record<string, string> = {};
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const m = line.match(/^([A-Za-z0-9_-]+)\s*[:=]\s*(.+)$/);
    if (m) {
      kv[m[1].toLowerCase()] = cleanTokenValue(m[2]);
    }
  }
  if (Object.keys(kv).length > 0) {
    const accessToken = readKey(kv, [
      "x-jike-access-token",
      "access_token",
      "accesstoken",
      "token",
    ]);
    if (!accessToken) {
      throw new Error("未在粘贴内容中找到 x-jike-access-token 或 access_token");
    }
    return {
      accessToken,
      refreshToken: readKey(kv, ["x-jike-refresh-token", "refresh_token", "refreshtoken"]),
      deviceId:
        readKey(kv, ["x-jike-device-id", "device_id", "deviceid"]) || crypto.randomUUID(),
      uid: readKey(kv, ["uid", "user_id"]),
      nickname: readKey(kv, ["nickname"]),
      savedAt: Date.now(),
    };
  }

  // 3. Single bare access token string
  if (lines.length === 1 && !/\s/.test(lines[0])) {
    const token = cleanTokenValue(lines[0]);
    if (token.length < 16) {
      throw new Error("Token 长度过短，请确认复制了完整的 x-jike-access-token");
    }
    return {
      accessToken: token,
      refreshToken: "",
      deviceId: crypto.randomUUID(),
      uid: "",
      nickname: "",
      savedAt: Date.now(),
    };
  }

  throw new Error(
    "无法识别粘贴的内容：请粘贴完整的 token.json、响应头（x-jike-access-token: ...）或单个 Token 字符串",
  );
}
