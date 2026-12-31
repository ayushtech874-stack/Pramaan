import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXTRACTION_PROMPT,
  ExtractionResultSchema,
  PARSER_VERSION,
  PROMPT_VERSION,
  parseExtractionOutput,
  type ExtractionResult,
  type GroundTruthBill,
} from "@pramaan/shared";
import {
  calculateCostUsd,
  createVisionProvider,
  type ModelId,
  type TokenUsage,
  type VisionModelProvider,
} from "./provider.js";

export {
  EXTRACTION_PROMPT,
  PARSER_VERSION,
  PROMPT_VERSION,
  parseExtractionOutput,
};

export function getPromptHash(prompt: string = EXTRACTION_PROMPT): string {
  return crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 16);
}

export interface PageExtractionOutcome {
  ok: boolean;
  data?: ExtractionResult;
  error?: string;
  usage: TokenUsage;
  costUsd: number;
  latencyMs: number;
  rawText: string;
}

/**
 * Guardrail for Gemini Free Tier: refuses any file inside `eval/private` or
 * any ground truth with `source: "real"` so real shop bills are never sent to the free tier.
 */
export function assertSyntheticOnly(options: {
  imagePath?: string;
  groundTruth?: Pick<GroundTruthBill, "meta">;
}): void {
  if (options.imagePath) {
    const normalized = path.resolve(options.imagePath).replace(/\\/g, "/");
    if (normalized.includes("/eval/private/")) {
      throw new Error(
        "Refusing to send real bill from eval/private to Gemini free tier (synthetic bills only)"
      );
    }
  }
  if (options.groundTruth && options.groundTruth.meta.source === "real") {
    throw new Error(
      'Refusing to send ground truth with source "real" to Gemini free tier (synthetic bills only)'
    );
  }
}

/**
 * Estimates total USD cost for extracting `pageCount` pages with `modelId`.
 */
export function estimateBatchCostUsd(
  modelId: ModelId,
  pageCount: number,
  avgInputTokensPerPage = 1500,
  avgOutputTokensPerPage = 700
): number {
  return calculateCostUsd(modelId, {
    inputTokens: pageCount * avgInputTokensPerPage,
    outputTokens: pageCount * avgOutputTokensPerPage,
  });
}



/**
 * Runs extraction on a single synthetic bill page image and validates the output
 * against `ExtractionResultSchema`.
 */
export async function extractBillPage(
  provider: VisionModelProvider,
  input: {
    imageBase64: string;
    mimeType: "image/jpeg" | "image/png";
    pageNumber?: number;
    imagePath?: string;
    groundTruth?: Pick<GroundTruthBill, "meta">;
  }
): Promise<PageExtractionOutcome> {
  assertSyntheticOnly({
    imagePath: input.imagePath,
    groundTruth: input.groundTruth,
  });

  const response = await provider.extractPage({
    imageBase64: input.imageBase64,
    mimeType: input.mimeType,
    pageNumber: input.pageNumber ?? 1,
    prompt: EXTRACTION_PROMPT,
  });

  const costUsd = calculateCostUsd(provider.modelId, response.usage);
  const parsed = parseExtractionOutput(response.rawText);

  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.error,
      usage: response.usage,
      costUsd,
      latencyMs: response.latencyMs,
      rawText: response.rawText,
    };
  }

  return {
    ok: true,
    data: parsed.data,
    usage: response.usage,
    costUsd,
    latencyMs: response.latencyMs,
    rawText: response.rawText,
  };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const [, , modelArg, imagePath] = process.argv;
  if (!modelArg || !imagePath) {
    console.error("Usage: tsx eval/src/extract.ts <modelId> <imagePath>");
    process.exit(1);
  }
  assertSyntheticOnly({ imagePath });
  const modelId = modelArg as ModelId;
  const ext = path.extname(imagePath).toLowerCase();
  const mimeType = ext === ".png" ? "image/png" : "image/jpeg";

  fs.readFile(imagePath)
    .then(async (buf) => {
      const provider = createVisionProvider(modelId);
      const result = await extractBillPage(provider, {
        imageBase64: buf.toString("base64"),
        mimeType,
        imagePath,
      });
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
