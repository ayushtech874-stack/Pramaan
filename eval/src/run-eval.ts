import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ExtractionResultSchema,
  GroundTruthBillSchema,
  PARSER_VERSION,
  parseExtractionOutput,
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
const PREVIOUSLY_SEEN_TEST_BILLS = new Set(["syn-kirana-007", "syn-kirana-010"]);
const PREVIOUSLY_SEEN_NOTE =
  "syn-kirana-007 and syn-kirana-010 (test split) failed schema validation in v1 and were already inspected before parser v2.";

export type EvalSplit = "dev" | "test" | "all";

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
  split: EvalSplit;
  promptVersion: string;
  parserVersion: string;
  totalBillsInSet: number;
  attemptedOrCached: number;
  skippedFromCache: number;
  newlyExecuted: number;
  failedBillIds: string[];
  notRunBillIds: string[];
  previouslySeenTestBills: string[];
  previouslySeenNote: string | null;
  stoppedReason: string | null;
  overall: AggregateReport;
  bySplit: {
    dev: AggregateReport;
    test: AggregateReport;
  };
  bySlice: {
    hindi: AggregateReport;
    blurred: AggregateReport;
    rotated: AggregateReport;
  };
}

export interface DryRunReport {
  dryRun: true;
  modelId: ModelId;
  split: EvalSplit;
  promptVersion: string;
  parserVersion: string;
  promptHash: string;
  totalBillsInSet: number;
  cachedCount: number;
  newCallsNeeded: number;
  cachedBillIds: string[];
  uncachedBillIds: string[];
  bySplit: {
    dev: { total: number; cachedCount: number; newCallsNeeded: number };
    test: { total: number; cachedCount: number; newCallsNeeded: number };
  };
  previouslySeenTestBills: string[];
  previouslySeenNote: string | null;
}

export interface RunEvalOptions {
  modelId: ModelId;
  split?: EvalSplit;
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

async function loadTargetBills(options: {
  syntheticDir: string;
  split: EvalSplit;
  limit?: number;
}): Promise<Array<{ bill: GroundTruthBill; imagePath: string }>> {
  const entries = (await fs.readdir(options.syntheticDir))
    .filter((f) => f.endsWith(".json"))
    .sort();

  const bills: Array<{ bill: GroundTruthBill; imagePath: string }> = [];
  for (const file of entries) {
    const jsonPath = path.join(options.syntheticDir, file);
    const bill = GroundTruthBillSchema.parse(
      JSON.parse(await fs.readFile(jsonPath, "utf8"))
    );
    const imagePath = path.join(options.syntheticDir, `${bill.meta.bill_id}.png`);
    assertSyntheticOnly({ imagePath, groundTruth: bill });
    bills.push({ bill, imagePath });
  }

  const splitCheck = validateSupplierSplit(bills.map((b) => b.bill));
  if (!splitCheck.valid) {
    throw new Error(
      `Supplier overlap between dev and test: ${splitCheck.overlappingSuppliers.join(", ")}`
    );
  }

  const filtered =
    options.split === "all"
      ? bills
      : bills.filter((b) => b.bill.meta.split === options.split);

  return options.limit !== undefined
    ? filtered.slice(0, options.limit)
    : filtered;
}

async function readMatchingCache(
  resultPath: string,
  modelId: ModelId,
  imageSha256: string,
  promptHash: string
): Promise<SavedBillResult | null> {
  try {
    const raw = await fs.readFile(resultPath, "utf8");
    const parsed = JSON.parse(raw) as SavedBillResult;
    if (
      parsed.status === "done" &&
      parsed.modelId === modelId &&
      parsed.imageSha256 === imageSha256 &&
      parsed.promptHash === promptHash
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Inspects cache and reports how many new calls would be required for `modelId`
 * and `split`, making zero network/API calls and writing zero files.
 */
export async function dryRunEvalBatch(
  options: RunEvalOptions
): Promise<DryRunReport> {
  const split = options.split ?? "all";
  const syntheticDir = options.syntheticDir ?? DEFAULT_SYNTHETIC_DIR;
  const resultsDir = path.join(
    options.resultsDir ?? DEFAULT_RESULTS_DIR,
    options.modelId
  );
  const promptHash = options.promptHashOverride ?? getPromptHash();
  const targetBills = await loadTargetBills({
    syntheticDir,
    split,
    limit: options.limit,
  });

  const cachedBillIds: string[] = [];
  const uncachedBillIds: string[] = [];
  const bySplit = {
    dev: { total: 0, cachedCount: 0, newCallsNeeded: 0 },
    test: { total: 0, cachedCount: 0, newCallsNeeded: 0 },
  };
  const previouslySeenTestBills: string[] = [];

  for (const { bill, imagePath } of targetBills) {
    const billId = bill.meta.bill_id;
    const billSplit = bill.meta.split;
    if (PREVIOUSLY_SEEN_TEST_BILLS.has(billId)) {
      previouslySeenTestBills.push(billId);
    }

    const imageBytes = await fs.readFile(imagePath);
    const imageSha256 = crypto
      .createHash("sha256")
      .update(imageBytes)
      .digest("hex");
    const resultPath = path.join(resultsDir, `${billId}.json`);
    const cached = await readMatchingCache(
      resultPath,
      options.modelId,
      imageSha256,
      promptHash
    );

    bySplit[billSplit].total++;
    if (cached) {
      cachedBillIds.push(billId);
      bySplit[billSplit].cachedCount++;
    } else {
      uncachedBillIds.push(billId);
      bySplit[billSplit].newCallsNeeded++;
    }
  }

  return {
    dryRun: true,
    modelId: options.modelId,
    split,
    promptVersion: PROMPT_VERSION,
    parserVersion: PARSER_VERSION,
    promptHash,
    totalBillsInSet: targetBills.length,
    cachedCount: cachedBillIds.length,
    newCallsNeeded: uncachedBillIds.length,
    cachedBillIds,
    uncachedBillIds,
    bySplit,
    previouslySeenTestBills,
    previouslySeenNote:
      previouslySeenTestBills.length > 0 ? PREVIOUSLY_SEEN_NOTE : null,
  };
}

export async function runEvalBatch(
  options: RunEvalOptions
): Promise<EvalSummary> {
  const split = options.split ?? "all";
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

  const targetBills = await loadTargetBills({
    syntheticDir,
    split,
    limit: options.limit,
  });

  await fs.mkdir(resultsDir, { recursive: true });

  const scores: Array<{ bill: GroundTruthBill; score: BillScore }> = [];
  const failedBillIds: string[] = [];
  const notRunBillIds: string[] = [];
  const previouslySeenTestBills: string[] = [];
  let skippedFromCache = 0;
  let newlyExecuted = 0;
  let stoppedReason: string | null = null;

  for (let i = 0; i < targetBills.length; i++) {
    const { bill, imagePath } = targetBills[i];
    const billId = bill.meta.bill_id;
    const resultPath = path.join(resultsDir, `${billId}.json`);
    if (PREVIOUSLY_SEEN_TEST_BILLS.has(billId)) {
      previouslySeenTestBills.push(billId);
    }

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
    const cached = await readMatchingCache(
      resultPath,
      options.modelId,
      imageSha256,
      promptHash
    );

    if (cached) {
      skippedFromCache++;
      const parsedFromCache = cached.rawText
        ? parseExtractionOutput(cached.rawText)
        : cached.ok && cached.extracted
          ? (() => {
              const s = ExtractionResultSchema.safeParse(cached.extracted);
              return s.success
                ? ({ ok: true, data: s.data } as const)
                : ({ ok: false, error: "Invalid cached extraction" } as const);
            })()
          : ({ ok: false, error: cached.error ?? "Failed cached extraction" } as const);

      const score = parsedFromCache.ok
        ? scoreExtraction(bill, parsedFromCache.data, {
            costUsd: cached.costUsd,
            latencyMs: cached.latencyMs,
          })
        : scoreFailedExtraction(bill, {
            costUsd: cached.costUsd,
            latencyMs: cached.latencyMs,
          });
      if (score.failed) {
        failedBillIds.push(billId);
      }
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
      if (score.failed) {
        failedBillIds.push(billId);
      }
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
  const devScores = scores
    .filter((s) => s.bill.meta.split === "dev")
    .map((s) => s.score);
  const testScores = scores
    .filter((s) => s.bill.meta.split === "test")
    .map((s) => s.score);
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
    split,
    promptVersion: PROMPT_VERSION,
    parserVersion: PARSER_VERSION,
    totalBillsInSet: targetBills.length,
    attemptedOrCached: scores.length,
    skippedFromCache,
    newlyExecuted,
    failedBillIds,
    notRunBillIds,
    previouslySeenTestBills,
    previouslySeenNote:
      previouslySeenTestBills.length > 0 ? PREVIOUSLY_SEEN_NOTE : null,
    stoppedReason,
    overall: aggregateReport(allScores),
    bySplit: {
      dev: aggregateReport(devScores),
      test: aggregateReport(testScores),
    },
    bySlice: {
      hindi: aggregateReport(hindiScores),
      blurred: aggregateReport(blurredScores),
      rotated: aggregateReport(rotatedScores),
    },
  };

  const summaryFile = split === "all" ? "summary.json" : `summary-${split}.json`;
  await fs.writeFile(
    path.join(resultsDir, summaryFile),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8"
  );

  return summary;
}

export function parseCliArgs(argv: string[]): {
  modelId: ModelId;
  split: EvalSplit;
  limit?: number;
  dryRun: boolean;
} {
  let modelId: ModelId = "gemini-3.5-flash-lite";
  let split: EvalSplit = "all";
  let limit: number | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--model" && argv[i + 1]) {
      modelId = argv[++i] as ModelId;
    } else if (arg === "--split" && argv[i + 1]) {
      const val = argv[++i];
      if (val !== "dev" && val !== "test" && val !== "all") {
        throw new Error("--split must be one of dev, test, all");
      }
      split = val;
    } else if (arg === "--limit" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error("--limit must be a positive integer");
      }
      limit = n;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  return { modelId, split, limit, dryRun };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const { modelId, split, limit, dryRun } = parseCliArgs(process.argv.slice(2));
  if (dryRun) {
    dryRunEvalBatch({ modelId, split, limit })
      .then((report) => {
        console.log(JSON.stringify(report, null, 2));
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exit(1);
      });
  } else {
    runEvalBatch({ modelId, split, limit })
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
}
