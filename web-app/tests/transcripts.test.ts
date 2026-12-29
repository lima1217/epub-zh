import { afterEach, describe, expect, it, vi } from "vitest";
import { checkXiaoyuzhouConnection, parseEpisodeId } from "../shared/xiaoyuzhou";
import { parseXyzTokenInput } from "../src/lib/xyzToken";
import {
  decodeHtmlEntities,
  parseCaptionXml,
  parseVideoId,
  pickTrack,
} from "../shared/youtube";
import {
  fmtTs,
  podcastLocalDate,
  podcastMarkdown,
  podcastParagraphs,
  youtubeMarkdown,
  youtubeParagraphs,
} from "../src/lib/transcripts";

describe("youtube & xiaoyuzhou shared parsing and formatting", () => {
  it("extracts video IDs from watch, youtu.be, shorts, and bare ID", () => {
    expect(parseVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42")).toBe("dQw4w9WgXcQ");
    expect(parseVideoId("https://youtu.be/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(parseVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(parseVideoId("dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
  });

  it("parses standard timedtext XML and srv3 XML with HTML entities", () => {
    const std = `<transcript><text start="1.5" dur="2.0">Hello &amp;#39;world&amp;#39;!</text></transcript>`;
    expect(parseCaptionXml(std)).toEqual([
      { startMs: 1500, durMs: 2000, text: "Hello 'world'!" },
    ]);

    const srv3 = `<timedtext><body><p t="3000" d="1200"><s>Hi &amp; bye</s></p></body></timedtext>`;
    expect(parseCaptionXml(srv3)).toEqual([
      { startMs: 3000, durMs: 1200, text: "Hi & bye" },
    ]);
    expect(decodeHtmlEntities("A &amp; B &lt;3")).toBe("A & B <3");
  });

  it("picks tracks preferring manual over generated and falling back to translation", () => {
    const tracks = [
      {
        baseUrl: "https://example.com/en-asr",
        language: "English (auto-generated)",
        languageCode: "en",
        isGenerated: true,
        translationLanguages: [{ language: "Chinese (Simplified)", languageCode: "zh-Hans" }],
      },
      {
        baseUrl: "https://example.com/ja-man",
        language: "Japanese",
        languageCode: "ja",
        isGenerated: false,
        translationLanguages: [{ language: "Chinese (Simplified)", languageCode: "zh-Hans" }],
      },
    ];
    expect(pickTrack(tracks, "auto").languageCode).toBe("ja");
    expect(pickTrack(tracks, "en").url).toBe("https://example.com/en-asr");
    const zh = pickTrack(tracks, "zh");
    expect(zh.translated).toBe(true);
    expect(zh.languageCode).toBe("zh-Hans");
    expect(zh.url).toContain("tlang=zh-Hans");
  });

  it("parses Xiaoyuzhou episode IDs and formats paragraphs/markdown", () => {
    const eid = "65f1a2b3c4d5e6f708192a3b";
    expect(parseEpisodeId(`推荐收听 https://www.xiaoyuzhoufm.com/episode/${eid}?s=1`)).toBe(eid);
    expect(podcastLocalDate("2025-04-01T18:30:00Z")).toBe("2025-04-02");
    expect(fmtTs(3661000)).toBe("01:01:01");

    const paras = podcastParagraphs([
      { startMs: 1000, text: "今天聊聊，" },
      { startMs: 3000, text: "浏览器本地应用。" },
    ]);
    expect(paras).toEqual([{ ms: 1000, ts: "00:01", text: "今天聊聊，浏览器本地应用。" }]);

    const md = podcastMarkdown({
      key: eid,
      eid,
      title: "测试单集",
      podcastTitle: "测试播客",
      pubDate: "2025-04-01T10:00:00Z",
      durationSeconds: 120,
      audioUrl: "https://cdn.example.com/a.mp3",
      segments: [{ startMs: 1000, text: "你好。" }],
      fetched: 1700000000,
    });
    expect(md).toContain("# 测试单集");
    expect(md).toContain("**[00:01]** 你好。");

    const ytParas = youtubeParagraphs(
      [
        { startMs: 0, durMs: 1000, text: "Hello" },
        { startMs: 1000, durMs: 1000, text: "world." },
      ],
      "en",
    );
    expect(ytParas).toEqual([{ ms: 0, ts: "00:00", text: "Hello world." }]);
    const ytMd = youtubeMarkdown({
      key: "dQw4w9WgXcQ.en",
      videoId: "dQw4w9WgXcQ",
      title: "Demo",
      channel: "Channel",
      language: "English (auto-generated)",
      languageCode: "en",
      isGenerated: true,
      translated: false,
      segments: [{ startMs: 0, durMs: 2000, text: "Hello world." }],
      fetched: 1700000000,
    });
    expect(ytMd).toContain("English（自动生成）");
  });
});

describe("xiaoyuzhou token import and connectivity check", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses xyz token.json, HTTP header lines, and bare token string", () => {
    const fromJson = parseXyzTokenInput(
      JSON.stringify({
        access_token: "acc-1234567890abcdef",
        refresh_token: "ref-1234567890abcdef",
        device_id: "dev-1",
        uid: "u-1",
        nickname: "测试用户",
      }),
    );
    expect(fromJson.accessToken).toBe("acc-1234567890abcdef");
    expect(fromJson.refreshToken).toBe("ref-1234567890abcdef");
    expect(fromJson.deviceId).toBe("dev-1");
    expect(fromJson.nickname).toBe("测试用户");

    const fromHeaders = parseXyzTokenInput(
      "x-jike-access-token: Bearer header-tok-1234567890\nx-jike-refresh-token: header-ref-1234567890",
    );
    expect(fromHeaders.accessToken).toBe("header-tok-1234567890");
    expect(fromHeaders.refreshToken).toBe("header-ref-1234567890");

    const fromBare = parseXyzTokenInput("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.baretoken");
    expect(fromBare.accessToken).toBe("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.baretoken");
    expect(fromBare.refreshToken).toBe("");

    expect(() => parseXyzTokenInput("{broken")).toThrow(/JSON/);
    expect(() => parseXyzTokenInput("short")).toThrow(/长度过短/);
  });

  it("distinguishes reachable 401 vs WAF-blocked 403 and validates token with refresh", async () => {
    // 1. Unauthenticated probe: 401 means api.xiaoyuzhoufm.com is reachable (not blocked by 403)
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Unauthorized", { status: 401 }),
    );
    const probeOk = await checkXiaoyuzhouConnection();
    expect(probeOk.reachable).toBe(true);
    expect(probeOk.ok).toBe(true);
    expect(probeOk.upstreamStatus).toBe(401);

    // 2. Unauthenticated probe: 403 means WAF blocked
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("<html><title>403 Forbidden</title><center>openresty</center></html>", {
        status: 403,
      }),
    );
    const probeBlocked = await checkXiaoyuzhouConnection();
    expect(probeBlocked.reachable).toBe(false);
    expect(probeBlocked.ok).toBe(false);
    expect(probeBlocked.upstreamStatus).toBe(403);

    // 3. Authenticated probe with 401 -> refresh -> 200
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
      .mockResolvedValueOnce(
        new Response("{}", {
          status: 200,
          headers: {
            "x-jike-access-token": "new-acc-token",
            "x-jike-refresh-token": "new-ref-token",
          },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }));

    const authed = await checkXiaoyuzhouConnection({
      accessToken: "old-acc",
      refreshToken: "old-ref",
      deviceId: "dev-1",
    });
    expect(authed.ok).toBe(true);
    expect(authed.authenticated).toBe(true);
    expect(authed.refreshedTokens).toEqual({
      accessToken: "new-acc-token",
      refreshToken: "new-ref-token",
    });
  });
});
