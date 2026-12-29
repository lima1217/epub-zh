import { describe, expect, it } from "vitest";
import { parseEpisodeId } from "../shared/xiaoyuzhou";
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
