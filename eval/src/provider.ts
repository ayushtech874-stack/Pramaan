export type ModelId =
  | "gpt-6-luna"
  | "gemini-3.5-flash-lite"
  | "gemini-3.8-flash";

export interface ModelPricing {
  provider: "openai" | "google";
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  freeTierRpm?: number;
  freeTierRpd?: number;
}

export const MODEL_PRICING: Record<ModelId, ModelPricing> = {
  "gpt-6-luna": {
    provider: "openai",
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.5,
  },
  "gemini-3.5-flash-lite": {
    provider: "google",
    inputPerMillionUsd: 0.3,
    outputPerMillionUsd: 2.5,
    freeTierRpm: 15,
    freeTierRpd: 500,
  },
  "gemini-3.8-flash": {
    provider: "google",
    // Introductory rate through 2026-12-31 ($0.75 / $3.75); doubles 2027-01-01 ($1.50 / $7.50)
    inputPerMillionUsd:
      Date.now() >= Date.UTC(2027, 0, 1) ? 1.5 : 0.75,
    outputPerMillionUsd:
      Date.now() >= Date.UTC(2027, 0, 1) ? 7.5 : 3.75,
    freeTierRpm: 5,
    freeTierRpd: 20,
  },
};

export class RateLimitError extends Error {
  constructor(modelId: ModelId) {
    super(`Rate limit hit (HTTP 429) for ${modelId}; stopping immediately.`);
    this.name = "RateLimitError";
  }
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export function calculateCostUsd(modelId: ModelId, usage: TokenUsage): number {
  const pricing = MODEL_PRICING[modelId];
  return (
    (usage.inputTokens / 1_000_000) * pricing.inputPerMillionUsd +
    (usage.outputTokens / 1_000_000) * pricing.outputPerMillionUsd
  );
}

export interface ExtractPageInput {
  imageBase64: string;
  mimeType: "image/jpeg" | "image/png";
  pageNumber: number;
  prompt: string;
}

export interface ExtractPageResponse {
  rawText: string;
  usage: TokenUsage;
  latencyMs: number;
}

export interface VisionModelProvider {
  readonly modelId: ModelId;
  extractPage(input: ExtractPageInput): Promise<ExtractPageResponse>;
}

export type FetchLike = typeof fetch;

/**
 * OpenAI adapter kept in code for future paid-tier evaluation; currently disabled.
 */
export class OpenAIVisionProvider implements VisionModelProvider {
  readonly modelId: ModelId;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    modelId: "gpt-6-luna",
    apiKey: string,
    fetchImpl: FetchLike = fetch
  ) {
    this.modelId = modelId;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async extractPage(input: ExtractPageInput): Promise<ExtractPageResponse> {
    const start = performance.now();
    const res = await this.fetchImpl(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: input.prompt },
                {
                  type: "image_url",
                  image_url: {
                    url: `data:${input.mimeType};base64,${input.imageBase64}`,
                  },
                },
              ],
            },
          ],
        }),
      }
    );

    const latencyMs = Math.round(performance.now() - start);
    if (res.status === 429) {
      throw new RateLimitError(this.modelId);
    }
    if (!res.ok) {
      throw new Error(`OpenAI API error: HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const rawText = json.choices?.[0]?.message?.content ?? "";
    return {
      rawText,
      usage: {
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      },
      latencyMs,
    };
  }
}

export class GeminiVisionProvider implements VisionModelProvider {
  readonly modelId: ModelId;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    modelId: "gemini-3.5-flash-lite" | "gemini-3.8-flash",
    apiKey: string,
    fetchImpl: FetchLike = fetch
  ) {
    this.modelId = modelId;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async extractPage(input: ExtractPageInput): Promise<ExtractPageResponse> {
    const start = performance.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.modelId}:generateContent`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: input.prompt },
              {
                inlineData: {
                  mimeType: input.mimeType,
                  data: input.imageBase64,
                },
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0,
        },
      }),
    });

    const latencyMs = Math.round(performance.now() - start);
    if (res.status === 429) {
      throw new RateLimitError(this.modelId);
    }
    if (!res.ok) {
      throw new Error(`Gemini API error: HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
      };
    };

    const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    return {
      rawText,
      usage: {
        inputTokens: json.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: json.usageMetadata?.candidatesTokenCount ?? 0,
      },
      latencyMs,
    };
  }
}

/**
 * Creates a VisionModelProvider reading API keys ONLY from environment variables.
 * `gpt-6-luna` is disabled while operating on free-tier-only rules.
 */
export function createVisionProvider(
  modelId: ModelId,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}
): VisionModelProvider {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  if (modelId === "gpt-6-luna") {
    throw new Error("gpt-6-luna is disabled (no free tier available)");
  }

  const key = env.GEMINI_API_KEY;
  if (!key) {
    throw new Error("GEMINI_API_KEY environment variable is required");
  }
  return new GeminiVisionProvider(modelId, key, fetchImpl);
}
