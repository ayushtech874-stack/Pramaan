import crypto from "node:crypto";
import {
  EXTRACTION_PROMPT,
  PARSER_VERSION,
  PROMPT_VERSION,
  getAllowlistedFixtureId,
  parseExtractionOutput,
  type ExtractionResult,
} from "@pramaan/shared";
import type { Redis } from "ioredis";
import type { RenderedPage } from "./media.js";

export type SyntheticGeminiModel = "gemini-3.5-flash-lite" | "gemini-3.8-flash";

const MODEL_PRICING_PER_MILLION: Record<
  SyntheticGeminiModel,
  { inputUsd: number; outputUsd: number }
> = {
  "gemini-3.5-flash-lite": { inputUsd: 0.3, outputUsd: 2.5 },
  "gemini-3.8-flash": { inputUsd: 0.75, outputUsd: 3.75 },
};

export interface DailyCallLimiter {
  tryConsume(cap: number): Promise<{ allowed: boolean; used: number; cap: number }>;
}

export class GeminiRateLimitError extends Error {
  readonly errorCode = "GEMINI_RATE_LIMIT" as const;
  constructor(message = "Gemini free-tier rate limit exceeded (HTTP 429)") {
    super(message);
    this.name = "GeminiRateLimitError";
  }
}

export class GeminiCapExceededError extends Error {
  readonly errorCode = "GEMINI_CAP_EXCEEDED" as const;
  constructor(used: number, cap: number) {
    super(`Daily Gemini demo call cap reached (${used}/${cap})`);
    this.name = "GeminiCapExceededError";
  }
}

export class GeminiExtractionError extends Error {
  readonly errorCode = "EXTRACTION_FAILED" as const;
  constructor(message: string) {
    super(message);
    this.name = "GeminiExtractionError";
  }
}

export interface SyntheticGeminiGateConfig {
  nodeEnv: "development" | "test" | "production";
  enableSyntheticGemini: boolean;
  apiKey?: string;
  model: SyntheticGeminiModel;
  dailyCallCap: number;
  limiter: DailyCallLimiter;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface AllowlistVerificationResult {
  allAllowlisted: boolean;
  fileHashes: string[];
  fixtureIds: string[];
}

export function getIstDateKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Redis-backed daily call limiter keyed by Asia/Kolkata date.
 * Increments atomically before each live call so concurrent jobs cannot exceed the cap.
 */
export class RedisDailyCallLimiter implements DailyCallLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix = "pramaan:gemini:daily"
  ) {}

  async tryConsume(cap: number): Promise<{ allowed: boolean; used: number; cap: number }> {
    const key = `${this.keyPrefix}:${getIstDateKey()}`;
    const used = await this.redis.incr(key);
    if (used === 1) {
      await this.redis.expire(key, 48 * 60 * 60);
    }
    return { allowed: used <= cap, used, cap };
  }
}

/**
 * In-memory daily call limiter for unit/integration tests.
 */
export class InMemoryDailyCallLimiter implements DailyCallLimiter {
  private counts = new Map<string, number>();

  async tryConsume(cap: number): Promise<{ allowed: boolean; used: number; cap: number }> {
    const key = getIstDateKey();
    const used = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, used);
    return { allowed: used <= cap, used, cap };
  }
}

/**
 * Hard production guard: live Gemini calls are impossible when NODE_ENV=production,
 * even if GEMINI_DEMO_SYNTHETIC_ONLY=true and GEMINI_API_KEY are set.
 */
export function isLiveGeminiPermitted(
  config?: SyntheticGeminiGateConfig
): config is SyntheticGeminiGateConfig & { apiKey: string } {
  if (!config) return false;
  if (config.nodeEnv === "production") return false;
  if (!config.enableSyntheticGemini) return false;
  if (!config.apiKey || config.apiKey.trim().length === 0) return false;
  return true;
}

/**
 * Hashes the actual downloaded file bytes and verifies that EVERY file of the bill
 * matches a committed synthetic SHA-256 in SYNTHETIC_ALLOWLIST.
 */
export function verifyAllowlistedBillBytes(
  downloadedFiles: Array<{ bytes: Buffer }>
): AllowlistVerificationResult {
  if (downloadedFiles.length === 0) {
    return { allAllowlisted: false, fileHashes: [], fixtureIds: [] };
  }

  const fileHashes: string[] = [];
  const fixtureIds: string[] = [];

  for (const file of downloadedFiles) {
    const sha256 = crypto
      .createHash("sha256")
      .update(file.bytes)
      .digest("hex")
      .toLowerCase();
    fileHashes.push(sha256);

    const fixtureId = getAllowlistedFixtureId(sha256);
    if (!fixtureId) {
      return { allAllowlisted: false, fileHashes, fixtureIds: [] };
    }
    fixtureIds.push(fixtureId);
  }

  return { allAllowlisted: true, fileHashes, fixtureIds };
}

export function redactApiKey(text: string, apiKey?: string): string {
  if (!apiKey || apiKey.trim().length === 0) return text;
  return text.split(apiKey).join("[REDACTED_API_KEY]");
}

export interface GeminiCallSuccess {
  data: ExtractionResult;
  rawText: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  promptVersion: string;
  parserVersion: string;
}

/**
 * Calls Gemini exactly once (no automatic retries) on PNG pages rendered from
 * already-verified allowlisted bytes. Never logs or leaks `apiKey`.
 */
export async function callGeminiOnRenderedPages(params: {
  nodeEnv: "development" | "test" | "production";
  apiKey: string;
  model: SyntheticGeminiModel;
  renderedPages: RenderedPage[];
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<GeminiCallSuccess> {
  if (params.nodeEnv === "production") {
    throw new GeminiExtractionError(
      "Live Gemini calls are forbidden when NODE_ENV=production"
    );
  }
  if (params.renderedPages.length === 0) {
    throw new GeminiExtractionError("No rendered pages available for extraction");
  }

  const fetchImpl = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? 30_000;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${params.model}:generateContent`;

  const parts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [{ text: EXTRACTION_PROMPT }];
  for (const page of params.renderedPages) {
    parts.push({
      inlineData: {
        mimeType: "image/png",
        data: page.buffer.toString("base64"),
      },
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": params.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0,
        },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new GeminiExtractionError(
        `Gemini request timed out after ${timeoutMs}ms`
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    const cause =
      err instanceof Error && "cause" in err && err.cause
        ? err.cause instanceof Error
          ? ` (${(err.cause as Error & { code?: string }).code ?? ""} ${err.cause.message})`.trim()
          : ` (${String(err.cause)})`
        : "";
    throw new GeminiExtractionError(
      `Gemini request failed: ${redactApiKey(`${msg}${cause ? ` ${cause}` : ""}`, params.apiKey)}`
    );
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 429) {
    throw new GeminiRateLimitError();
  }

  if (!res.ok) {
    const errBody = redactApiKey(
      (await res.text().catch(() => "")).slice(0, 300),
      params.apiKey
    );
    throw new GeminiExtractionError(
      `Gemini API error (${res.status}): ${errBody}`
    );
  }

  const json = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
    };
  };

  const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  const inputTokens = json.usageMetadata?.promptTokenCount ?? 0;
  const candidatesTokens = json.usageMetadata?.candidatesTokenCount ?? 0;
  const thoughtsTokens = json.usageMetadata?.thoughtsTokenCount ?? 0;
  const outputTokens = candidatesTokens + thoughtsTokens;
  const pricing = MODEL_PRICING_PER_MILLION[params.model];
  const costUsd = Number(
    (
      (inputTokens / 1_000_000) * pricing.inputUsd +
      (outputTokens / 1_000_000) * pricing.outputUsd
    ).toFixed(6)
  );

  const parsed = parseExtractionOutput(rawText);
  if (!parsed.ok) {
    throw new GeminiExtractionError(redactApiKey(parsed.error, params.apiKey));
  }

  return {
    data: parsed.data,
    rawText,
    inputTokens,
    outputTokens,
    costUsd,
    promptVersion: PROMPT_VERSION,
    parserVersion: PARSER_VERSION,
  };
}
