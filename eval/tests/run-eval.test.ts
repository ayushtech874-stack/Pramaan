import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXTRACTION_PROMPT as SHARED_PROMPT,
  PARSER_VERSION as SHARED_PARSER_VERSION,
  PROMPT_VERSION as SHARED_PROMPT_VERSION,
  parseExtractionOutput as sharedParseExtractionOutput,
} from "@pramaan/shared";
import {
  EXTRACTION_PROMPT,
  PARSER_VERSION,
  PROMPT_VERSION,
  parseExtractionOutput,
} from "../src/extract.js";
import type { FetchLike } from "../src/provider.js";
import {
  dryRunEvalBatch,
  parseCliArgs,
  runEvalBatch,
} from "../src/run-eval.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_DIR = path.resolve(__dirname, "../synthetic");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pramaan-eval-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 2(b): Batch Eval Runner (Mocked, Zero Live API Calls)", () => {
  it("supports --limit 1, saves raw response to results, and skips already-done bills on rerun", async () => {
    const resultsDir = await makeTempDir();
    const sampleJson = await fs.readFile(
      path.join(SYNTHETIC_DIR, "syn-kirana-001.json"),
      "utf8"
    );

    let fetchCalls = 0;
    const mockFetch: FetchLike = async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: sampleJson }] } }],
          usageMetadata: { promptTokenCount: 1400, candidatesTokenCount: 600 },
        }),
        { status: 200 }
      );
    };

    const first = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      limit: 1,
      resultsDir,
      delayMs: 0,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: mockFetch,
    });

    expect(fetchCalls).toBe(1);
    expect(first.totalBillsInSet).toBe(1);
    expect(first.newlyExecuted).toBe(1);
    expect(first.skippedFromCache).toBe(0);
    expect(first.overall.keyHeaderAccuracy).toBe(1);

    // Rerun with --limit 1: must skip calling fetch and load from cache
    const second = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      limit: 1,
      resultsDir,
      delayMs: 0,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: mockFetch,
    });

    expect(fetchCalls).toBe(1); // still 1!
    expect(second.newlyExecuted).toBe(0);
    expect(second.skippedFromCache).toBe(1);
    expect(second.overall.keyHeaderAccuracy).toBe(1);

    // Changing promptHash invalidates cache and forces a rerun
    const third = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      limit: 1,
      resultsDir,
      delayMs: 0,
      promptHashOverride: "prompt-v2-changed",
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: mockFetch,
    });
    expect(fetchCalls).toBe(2);
    expect(third.newlyExecuted).toBe(1);
    expect(third.skippedFromCache).toBe(0);

    // Changing image bytes on disk invalidates cache and forces a rerun
    const tempSynth = await makeTempDir();
    await fs.writeFile(
      path.join(tempSynth, "syn-kirana-001.json"),
      sampleJson,
      "utf8"
    );
    await fs.writeFile(
      path.join(tempSynth, "syn-kirana-001.png"),
      Buffer.from("modified-image-bytes"),
      "utf8"
    );
    const fourth = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      limit: 1,
      syntheticDir: tempSynth,
      resultsDir,
      delayMs: 0,
      promptHashOverride: "prompt-v2-changed",
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: mockFetch,
    });
    expect(fetchCalls).toBe(3);
    expect(fourth.newlyExecuted).toBe(1);
  });

  it("counts invalid JSON/schema output as failed, and stops on 429 leaving remaining bills 'not run' for resume", async () => {
    const resultsDir = await makeTempDir();

    let callIndex = 0;
    const mockFetch: FetchLike = async () => {
      callIndex++;
      if (callIndex === 1) {
        // Bill 1: invalid JSON -> saved as failed bill
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "not valid json" }] } }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
          }),
          { status: 200 }
        );
      }
      if (callIndex === 2) {
        // Bill 2: HTTP 429 -> not run, stops immediately
        return new Response("Rate limit", { status: 429 });
      }
      // Bill 2 & 3 on resume: return valid JSON for bill 2/3
      const id = `syn-kirana-00${callIndex - 1}`;
      const json = await fs.readFile(path.join(SYNTHETIC_DIR, `${id}.json`), "utf8");
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: json }] } }],
          usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 500 },
        }),
        { status: 200 }
      );
    };

    const interrupted = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      limit: 3,
      resultsDir,
      delayMs: 0,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: mockFetch,
    });

    expect(interrupted.attemptedOrCached).toBe(1);
    expect(interrupted.overall.failedBills).toBe(1);
    expect(interrupted.failedBillIds).toEqual(["syn-kirana-001"]);
    expect(interrupted.overall.schemaValidRate).toBe(0);
    expect(interrupted.notRunBillIds).toEqual([
      "syn-kirana-002",
      "syn-kirana-003",
    ]);
    expect(interrupted.stoppedReason).toMatch(/429/);

    // Resume: skips bill 1 (cached as failed), runs bills 2 and 3
    const resumed = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      limit: 3,
      resultsDir,
      delayMs: 0,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: mockFetch,
    });

    expect(resumed.skippedFromCache).toBe(1);
    expect(resumed.newlyExecuted).toBe(2);
    expect(resumed.failedBillIds).toEqual(["syn-kirana-001"]);
    expect(resumed.notRunBillIds).toEqual([]);
    expect(resumed.stoppedReason).toBeNull();
    expect(resumed.overall.totalBills).toBe(3);
    expect(resumed.overall.failedBills).toBe(1);
    expect(resumed.bySplit.dev.totalBills).toBe(3);
    expect(resumed.bySplit.dev.failedBills).toBe(1);
  });

  it("reports separate slices for Hindi, blurred, and rotated bills and separates dev vs test splits", async () => {
    const resultsDir = await makeTempDir();

    // Return matching ground-truth JSON in file order
    let idx = 0;
    const orderedFetch: FetchLike = async () => {
      idx++;
      const id = `syn-kirana-${String(idx).padStart(3, "0")}`;
      const json = await fs.readFile(path.join(SYNTHETIC_DIR, `${id}.json`), "utf8");
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: json }] } }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400 },
        }),
        { status: 200 }
      );
    };

    const summary = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      resultsDir,
      delayMs: 0,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: orderedFetch,
    });

    expect(summary.split).toBe("all");
    expect(summary.overall.totalBills).toBe(40);
    expect(summary.bySplit.dev.totalBills).toBe(26);
    expect(summary.bySplit.test.totalBills).toBe(14);
    expect(summary.failedBillIds).toEqual([]);
    expect(summary.notRunBillIds).toEqual([]);
    expect(summary.previouslySeenTestBills).toEqual([
      "syn-kirana-007",
      "syn-kirana-010",
    ]);
    expect(summary.previouslySeenNote).toContain("syn-kirana-007");
    expect(summary.bySlice.hindi.totalBills).toBeGreaterThanOrEqual(4);
    expect(summary.bySlice.blurred.totalBills).toBeGreaterThanOrEqual(3);
    expect(summary.bySlice.rotated.totalBills).toBeGreaterThanOrEqual(3);
    expect(summary.bySlice.hindi.keyHeaderAccuracy).toBe(1);
  });

  it("supports --split dev, --split test, and --dry-run without an API key or network call", async () => {
    const resultsDir = await makeTempDir();

    // Pre-populate cache with syn-kirana-007 via mocked run on --split test --limit 1
    let idx = 0;
    const testBillIds = [
      "syn-kirana-007",
      "syn-kirana-008",
      "syn-kirana-009",
      "syn-kirana-010",
    ];
    const mockFetch: FetchLike = async () => {
      const id = testBillIds[idx++];
      const json = await fs.readFile(path.join(SYNTHETIC_DIR, `${id}.json`), "utf8");
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: json }] } }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400 },
        }),
        { status: 200 }
      );
    };

    const oneTest = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      split: "test",
      limit: 1,
      resultsDir,
      delayMs: 0,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: mockFetch,
    });
    expect(oneTest.split).toBe("test");
    expect(oneTest.overall.totalBills).toBe(1);
    expect(oneTest.bySplit.test.totalBills).toBe(1);
    expect(oneTest.bySplit.dev.totalBills).toBe(0);
    expect(oneTest.previouslySeenTestBills).toEqual(["syn-kirana-007"]);

    // --dry-run needs NO API key or fetch and reports cached vs uncached across dev & test
    const dryAll = await dryRunEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      split: "all",
      resultsDir,
    });
    expect(dryAll.dryRun).toBe(true);
    expect(dryAll.totalBillsInSet).toBe(40);
    expect(dryAll.cachedCount).toBe(1);
    expect(dryAll.newCallsNeeded).toBe(39);
    expect(dryAll.cachedBillIds).toEqual(["syn-kirana-007"]);
    expect(dryAll.bySplit.dev).toEqual({
      total: 26,
      cachedCount: 0,
      newCallsNeeded: 26,
    });
    expect(dryAll.bySplit.test).toEqual({
      total: 14,
      cachedCount: 1,
      newCallsNeeded: 13,
    });

    const dryDev = await dryRunEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      split: "dev",
      resultsDir,
    });
    expect(dryDev.totalBillsInSet).toBe(26);
    expect(dryDev.cachedCount).toBe(0);
    expect(dryDev.newCallsNeeded).toBe(26);
    expect(dryDev.previouslySeenTestBills).toEqual([]);

    expect(parseCliArgs(["--model", "gemini-3.5-flash-lite", "--split", "test", "--dry-run"])).toEqual({
      modelId: "gemini-3.5-flash-lite",
      split: "test",
      limit: undefined,
      dryRun: true,
    });
    expect(() => parseCliArgs(["--split", "invalid"])).toThrow(/--split must be one of/i);
  });

  it("shares identical prompt, promptVersion, parserVersion, and parser with the app worker", async () => {
    expect(EXTRACTION_PROMPT).toBe(SHARED_PROMPT);
    expect(PROMPT_VERSION).toBe(SHARED_PROMPT_VERSION);
    expect(PARSER_VERSION).toBe(SHARED_PARSER_VERSION);
    expect(parseExtractionOutput).toBe(sharedParseExtractionOutput);

    const workerGateSource = await fs.readFile(
      path.resolve(__dirname, "../../apps/worker/src/gemini-gate.ts"),
      "utf8"
    );
    expect(workerGateSource).toContain("EXTRACTION_PROMPT");
    expect(workerGateSource).toContain("PROMPT_VERSION");
    expect(workerGateSource).toContain("PARSER_VERSION");
    expect(workerGateSource).toContain("parseExtractionOutput");
    expect(workerGateSource).toContain('from "@pramaan/shared"');
  });

  it("refuses real bills in a private directory", async () => {
    const tempPrivate = path.join(await makeTempDir(), "eval", "private", "dev");
    await fs.mkdir(tempPrivate, { recursive: true });
    const raw = await fs.readFile(
      path.join(SYNTHETIC_DIR, "syn-kirana-001.json"),
      "utf8"
    );
    await fs.writeFile(path.join(tempPrivate, "syn-kirana-001.json"), raw, "utf8");

    await expect(
      runEvalBatch({
        modelId: "gemini-3.5-flash-lite",
        syntheticDir: tempPrivate,
        resultsDir: await makeTempDir(),
        delayMs: 0,
        env: { GEMINI_API_KEY: "test-key" },
      })
    ).rejects.toThrow(/synthetic bills only/i);
  });
});
