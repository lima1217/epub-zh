import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserTranslator, checkGateway } from "../src/lib/translator";

describe("browser direct translator", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checks gateway via GET /models directly", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: "deepseek-flash" }, { id: "deepseek-chat" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const res = await checkGateway({
      apiKey: "sk-test",
      baseUrl: "https://api.deepseek.com/v1/",
      model: "deepseek-flash",
    });
    expect(res.ok).toBe(true);
    expect(res.availableModels).toContain("deepseek-flash");
  });

  it("bisects batch on ParseError and succeeds", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const userPrompt = body.messages[1].content;
      if (userPrompt.includes("2 excerpts")) {
        // Return broken numbering so fast retry fails and triggers bisect
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "1. only one line" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const line = userPrompt.includes("First") ? "1. 第一句" : "1. 第二句";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: line } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const translator = new BrowserTranslator({
      apiKey: "sk-test",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      sleepFn: async () => {},
    });

    const out = await translator.translateBatch(["First", "Second"]);
    expect(out).toEqual(["第一句", "第二句"]);
    // 2 calls for initial + 1 parse retry, then 2 bisected single-item calls
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("retries transient HTTP 429 errors", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "rate limit" } }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "1" },
        });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "1. 你好" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const translator = new BrowserTranslator({
      apiKey: "sk-test",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      sleepFn: async () => {},
    });
    const out = await translator.translateBatch(["Hello"]);
    expect(out).toEqual(["你好"]);
    expect(calls).toBe(2);
  });
});
