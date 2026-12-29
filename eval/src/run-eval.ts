import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ExtractionResultSchema,
  GroundTruthBillSchema,
  type ExtractionResult,
  type GroundTruthBill,
} from "@pramaan/shared";
import {
  assertSyntheticOnly,
  extractBillPage,
  getPromptHash,
  PROMPT_VERSION,
} from "./extract.js";
import {
  createVisionProvider,
  MODEL_PRICING,
  RateLimitError,
  type FetchLike,
  type ModelId,
  type TokenUsage,
} from "./provider.js";
import {
  aggregateReport,
  scoreExtraction,
  scoreFailedExtraction,
  validateSupplierSplit,
  type AggregateReport,
  type BillScore,
} from "./score.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SYNTHETIC_DIR = path.resolve(__dirname, "../synthetic");
const DEFAULT_RESULTS_DIR = path.resolve(__dirname, "../results");

const DEVANAGARI_RE = /[\u0900-\u097F]/;

export interface SavedBillResult {
  status: "done";
  billId: string;
  modelId: ModelId;
  promptVersion: string;
  promptHash: string;
  imageSha256: string;
  ok: boolean;
  error: string | null;
  usage: TokenUsage;
  costUsd: number;
  latencyMs: number;
  rawText: string;
  extracted: ExtractionResult | null;
}

export interface EvalSummary {
  modelId: ModelId;
  totalBillsInSet: number;
  attemptedOrCached: number;
  skippedFromCache: number;
  newlyExecuted: number;
  notRunBillIds: string[];
  stoppedReason: string | null;
  overall: AggregateReport;
  bySlice: {
    hindi: AggregateReport;
    blurred: AggregateReport;
    rotated: AggregateReport;
  };
}

export interface RunEvalOptions {
  modelId: ModelId;
  limit?: number;
  syntheticDir?: string;
  resultsDir?: string;
  delayMs?: number;
  promptHashOverride?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
}

function isHindiBill(bill: GroundTruthBill): boolean {
  if (bill.supplier.name && DEVANAGARI_RE.test(bill.supplier.name)) {
    return true;
  }
  return bill.items.some((it) => DEVANAGARI_RE.test(it.raw_name));
}

function defaultDelayMs(modelId: ModelId): number {
  const rpm = MODEL_PRICING[modelId].freeTierRpm ?? 5;
  return Math.ceil(60_000 / rpm) + 500;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

export async function runEvalBatch(
  options: RunEvalOptions
): Promise<EvalSummary> {
  const syntheticDir = options.syntheticDir ?? DEFAULT_SYNTHETIC_DIR;
  const resultsDir = path.join(
    options.resultsDir ?? DEFAULT_RESULTS_DIR,
    options.modelId
  );
  const delayMs = options.delayMs ?? defaultDelayMs(options.modelId);
  const promptHash = options.promptHashOverride ?? getPromptHash();

  // Create provider early so disabled models (gpt-6-luna) or missing keys fail immediately
  const provider = createVisionProvider(options.modelId, {
    env: options.env,
    fetchImpl: options.fetchImpl,
  });

  const entries = (await fs.readdir(syntheticDir))
    .filter((f) => f.endsWith(".json"))
    .sort();

  const bills: Array<{ bill: GroundTruthBill; imagePath: string }> = [];
  for (const file of entries) {
    const jsonPath = path.join(syntheticDir, file);
    const bill = GroundTruthBillSchema.parse(
      JSON.parse(await fs.readFile(jsonPath, "utf8"))
    );
    const imagePath = path.join(syntheticDir, `${bill.meta.bill_id}.png`);
    assertSyntheticOnly({ imagePath, groundTruth: bill });
    bills.push({ bill, imagePath });
  }

  const splitCheck = validateSupplierSplit(bills.map((b) => b.bill));
  if (!splitCheck.valid) {
    throw new Error(
      `Supplier overlap between dev and test: ${splitCheck.overlappingSuppliers.join(", ")}`
    );
  }

  const targetBills =
    options.limit !== undefined ? bills.slice(0, options.limit) : bills;

  await fs.mkdir(resultsDir, { recursive: true });

  const scores: Array<{ bill: GroundTruthBill; score: BillScore }> = [];
  const notRunBillIds: string[] = [];
  let skippedFromCache = 0;
  let newlyExecuted = 0;
  let stoppedReason: string | null = null;

  for (let i = 0; i < targetBills.length; i++) {
    const { bill, imagePath } = targetBills[i];
    const billId = bill.meta.bill_id;
    const resultPath = path.join(resultsDir, `${billId}.json`);

    if (stoppedReason) {
      notRunBillIds.push(billId);
      continue;
    }

    const imageBytes = await fs.readFile(imagePath);
    const imageSha256 = crypto
      .createHash("sha256")
      .update(imageBytes)
      .digest("hex");

    // Resume support: skip only if image hash, model, and prompt hash all match
    let cached: SavedBillResult | null = null;
    try {
      const raw = await fs.readFile(resultPath, "utf8");
      const parsed = JSON.parse(raw) as SavedBillResult;
      if (
        parsed.status === "done" &&
        parsed.modelId === options.modelId &&
        parsed.imageSha256 === imageSha256 &&
        parsed.promptHash === promptHash
      ) {
        cached = parsed;
      }
    } catch {
      cached = null;
    }

    if (cached) {
      skippedFromCache++;
      const validExtracted =
        cached.ok && cached.extracted
          ? ExtractionResultSchema.safeParse(cached.extracted)
          : null;
      const score =
        validExtracted?.success
          ? scoreExtraction(bill, validExtracted.data, {
              costUsd: cached.costUsd,
              latencyMs: cached.latencyMs,
            })
          : scoreFailedExtraction(bill, {
              costUsd: cached.costUsd,
              latencyMs: cached.latencyMs,
            });
      scores.push({ bill, score });
      continue;
    }

    if (newlyExecuted > 0) {
      await sleep(delayMs);
    }

    try {
      const imageBase64 = imageBytes.toString("base64");
      const outcome = await extractBillPage(provider, {
        imageBase64,
        mimeType: "image/png",
        imagePath,
        groundTruth: bill,
      });

      newlyExecuted++;

      const saved: SavedBillResult = {
        status: "done",
        billId,
        modelId: options.modelId,
        promptVersion: PROMPT_VERSION,
        promptHash,
        imageSha256,
        ok: outcome.ok,
        error: outcome.error ?? null,
        usage: outcome.usage,
        costUsd: outcome.costUsd,
        latencyMs: outcome.latencyMs,
        rawText: outcome.rawText,
        extracted: outcome.data ?? null,
      };
      await fs.writeFile(resultPath, `${JSON.stringify(saved, null, 2)}\n`, "utf8");

      const score =
        outcome.ok && outcome.data
          ? scoreExtraction(bill, outcome.data, {
              costUsd: outcome.costUsd,
              latencyMs: outcome.latencyMs,
            })
          : scoreFailedExtraction(bill, {
              costUsd: outcome.costUsd,
              latencyMs: outcome.latencyMs,
            });
      scores.push({ bill, score });
    } catch (err) {
      // Rate limit or network/API error: mark as "not run" (do not cache) and stop
      notRunBillIds.push(billId);
      stoppedReason =
        err instanceof RateLimitError
          ? err.message
          : err instanceof Error
            ? `API/network error: ${err.message}`
            : "Unknown API/network error";
    }
  }

  const allScores = scores.map((s) => s.score);
  const hindiScores = scores
    .filter((s) => isHindiBill(s.bill))
    .map((s) => s.score);
  const blurredScores = scores
    .filter((s) => s.bill.meta.quality === "blurred")
    .map((s) => s.score);
  const rotatedScores = scores
    .filter((s) => s.bill.meta.quality === "rotated")
    .map((s) => s.score);

  const summary: EvalSummary = {
    modelId: options.modelId,
    totalBillsInSet: targetBills.length,
    attemptedOrCached: scores.length,
    skippedFromCache,
    newlyExecuted,
    notRunBillIds,
    stoppedReason,
    overall: aggregateReport(allScores),
    bySlice: {
      hindi: aggregateReport(hindiScores),
      blurred: aggregateReport(blurredScores),
      rotated: aggregateReport(rotatedScores),
    },
  };

  await fs.writeFile(
    path.join(resultsDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8"
  );

  return summary;
}

function parseCliArgs(argv: string[]): { modelId: ModelId; limit?: number } {
  let modelId: ModelId = "gemini-3.5-flash-lite";
  let limit: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--model" && argv[i + 1]) {
      modelId = argv[++i] as ModelId;
    } else if (arg === "--limit" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error("--limit must be a positive integer");
      }
      limit = n;
    }
  }

  return { modelId, limit };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const { modelId, limit } = parseCliArgs(process.argv.slice(2));
  runEvalBatch({ modelId, limit })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (summary.stoppedReason) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
