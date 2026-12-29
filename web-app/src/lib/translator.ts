import { DEFAULT_TEMPERATURE } from "./common";
import { ParseError, parseNumbered } from "./xhtml";

export const SYSTEM_PROMPT = `将输入中按编号排列的英文书籍片段译为准确、自然的简体中文。

## 规则

- 语境消歧与术语一致：先通读本批全部条目，结合上下文判定书籍领域与语域，再完成多义词的词义消歧；专业术语采用域内惯用译名或业内通行原文，文化负载词与典故在正文内自然化译，全篇锁定单一译名。
- 隐喻与话语意译：英语比喻、习语及话语限定词（委婉、让步、转折标记）按语境中的真实意思意译，不照字面仿译，也不遗漏原文的限定与对比信息。
- 汉语意合与动宾重构：不照搬英文名词短语和被动语态，将多重后置定语、名词化结构改写为直接的中文动宾短句与流水句；以现代汉语书面语规范为底线，口吻与节奏贴合原文语域。

## 译风示范

原文：
1. The committee scrapped the old review process instead of patching it—it stalled every proposal. Still, a new charter isn’t a silver bullet, strictly speaking.
2. What actually moves the needle is the criteria you set early, assumptions tested in practice, and risks surfaced before a decision locks in.

译文：
1. 旧评审流程每次都会卡住提案，委员会没再打补丁，直接把它取消了。不过严格来说，新章程也算不上万能解法。
2. 真正起作用的，是前期怎么定标准、有没有在实践中验证假设，以及在敲定决策前能否把风险暴露出来。

## 输出

按输入编号 1 至 N 逐条完整译出标题与正文，保留行内序号与引号；每条占独立一行，行首以阿拉伯数字加英文句点和空格起首（如 1. 译文），编号与条数与输入一一对应，条内不换行。仅输出纯文本译文列表，不加粗、缩进、列表符号或 Markdown 代码块，不附前后说明与译者注。
`;

const MAX_ATTEMPTS = 6;
const MAX_PARSE_RETRIES = 1;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 60000;
const DEFAULT_TIMEOUT_MS = 120000;

export interface BatchTranslator {
  translateBatch(texts: string[], signal?: AbortSignal): Promise<string[]>;
}

export interface GatewayCheckResult {
  ok: boolean;
  message: string;
  availableModels: string[];
}

export class ApiStatusError extends Error {
  status: number;
  retryAfter: string | null;

  constructor(status: number, message: string, retryAfter: string | null = null) {
    super(message);
    this.name = "ApiStatusError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed || "https://api.deepseek.com/v1";
}

function isOfficialOpenAi(baseUrl: string): boolean {
  return /^https?:\/\/api\.openai\.com(\/|$)/i.test(baseUrl);
}

function isTransientError(err: unknown): boolean {
  if (err instanceof ApiStatusError) {
    return err.status === 408 || err.status === 429 || err.status >= 500;
  }
  if (err instanceof DOMException && err.name === "AbortError") {
    return false;
  }
  // Network/timeout fetch errors
  return err instanceof TypeError || (err instanceof Error && err.name === "TimeoutError");
}

function retryDelayMs(err: unknown, attempt: number): number {
  if (err instanceof ApiStatusError && err.retryAfter) {
    const parsed = Number(err.retryAfter);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(parsed * 1000, MAX_DELAY_MS);
    }
  }
  const base = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
  const jitter = Math.random() * Math.min(500, base * 0.1);
  return base + jitter;
}

function explainFetchError(err: unknown, baseUrl: string): Error {
  if (err instanceof TypeError) {
    return new Error(
      `浏览器无法直连 ${baseUrl}（可能是网络不通，或该中转站未开启浏览器 CORS 跨域支持；DeepSeek / OpenAI / OpenRouter / 硅基流动等官方接口通常支持直连）`,
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<Response> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onOuterAbort = () => ctrl.abort();
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error(`请求超时（>${Math.round(timeoutMs / 1000)} 秒）`);
      timeoutErr.name = "TimeoutError";
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

async function parseErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const data = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof data.error === "string" && data.error) return data.error;
      if (typeof data.error === "object" && data.error?.message) return data.error.message;
      if (data.message) return data.message;
    } catch {
      // plain text
    }
    return text.slice(0, 240) || res.statusText;
  } catch {
    return res.statusText || `HTTP ${res.status}`;
  }
}

export async function checkGateway(opts: {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
}): Promise<GatewayCheckResult> {
  if (!opts.apiKey.trim()) {
    return { ok: false, message: "请先填入 API Key", availableModels: [] };
  }
  const base = normalizeBaseUrl(opts.baseUrl);
  try {
    const res = await fetchWithTimeout(
      `${base}/models`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${opts.apiKey.trim()}`,
        },
      },
      opts.timeoutMs ?? 20000,
    );
    if (!res.ok) {
      const detail = await parseErrorDetail(res);
      return { ok: false, message: `认证或请求失败（HTTP ${res.status}）：${detail}`, availableModels: [] };
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    const models = (data.data || [])
      .map((m) => m.id)
      .filter((id): id is string => Boolean(id))
      .sort();
    if (models.length === 0 || models.includes(opts.model)) {
      return {
        ok: true,
        message: `连接成功 · ${opts.model} 可用`,
        availableModels: models,
      };
    }
    const preview = models.slice(0, 5).join("、");
    return {
      ok: false,
      message: `API Key 有效，但未在模型列表中找到 ${opts.model}（可用示例：${preview}）`,
      availableModels: models,
    };
  } catch (err) {
    const e = explainFetchError(err, base);
    return { ok: false, message: e.message, availableModels: [] };
  }
}

export interface BrowserTranslatorOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  temperature?: number;
  sessionId?: string;
  maxAttempts?: number;
  timeoutMs?: number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class BrowserTranslator implements BatchTranslator {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly temperature: number;
  private readonly sessionId?: string;
  private readonly maxAttempts: number;
  private readonly timeoutMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(opts: BrowserTranslatorOptions) {
    this.apiKey = opts.apiKey.trim();
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.model = opts.model.trim();
    this.temperature = opts.temperature ?? DEFAULT_TEMPERATURE;
    this.sessionId = opts.sessionId;
    this.maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.sleepFn = opts.sleepFn ?? sleep;
  }

  async translateBatch(texts: string[], signal?: AbortSignal): Promise<string[]> {
    if (texts.length === 0) return [];
    try {
      return await this.translateBatchWithRetries(texts, signal);
    } catch (err) {
      if (err instanceof ParseError && texts.length > 1) {
        const mid = Math.floor(texts.length / 2);
        const left = await this.translateBatch(texts.slice(0, mid), signal);
        const right = await this.translateBatch(texts.slice(mid), signal);
        return [...left, ...right];
      }
      throw err;
    }
  }

  private async translateBatchWithRetries(
    texts: string[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    const payload = texts.map((t, i) => `${i + 1}. ${t}`).join("\n");
    const body: Record<string, unknown> = {
      model: this.model,
      temperature: this.temperature,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `Translate these ${texts.length} excerpts to Simplified Chinese:\n\n${payload}`,
        },
      ],
    };
    if (!isOfficialOpenAi(this.baseUrl)) {
      body.thinking = { type: "disabled" };
      body.enable_thinking = false;
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (this.baseUrl.toLowerCase().includes("opencode") && this.sessionId) {
      headers["x-opencode-session"] = this.sessionId;
    }

    let transportAttempts = 0;
    let parseAttempts = 0;

    while (true) {
      if (signal?.aborted) {
        throw signal.reason || new DOMException("Aborted", "AbortError");
      }
      try {
        const res = await fetchWithTimeout(
          `${this.baseUrl}/chat/completions`,
          {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          },
          this.timeoutMs,
          signal,
        );
        if (!res.ok) {
          const detail = await parseErrorDetail(res);
          throw new ApiStatusError(
            res.status,
            `API 错误（HTTP ${res.status}）：${detail}`,
            res.headers.get("retry-after"),
          );
        }
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null } }>;
        };
        const content = data.choices?.[0]?.message?.content || "";
        return parseNumbered(content, texts.length);
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason || new DOMException("Aborted", "AbortError");
        }
        if (err instanceof ParseError) {
          parseAttempts += 1;
          if (parseAttempts > MAX_PARSE_RETRIES || this.maxAttempts <= 1) {
            throw err;
          }
          continue;
        }
        transportAttempts += 1;
        if (transportAttempts >= this.maxAttempts || !isTransientError(err)) {
          throw explainFetchError(err, this.baseUrl);
        }
        const delay = retryDelayMs(err, transportAttempts - 1);
        await this.sleepFn(delay, signal);
      }
    }
  }
}
