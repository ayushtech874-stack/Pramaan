import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/provider.js";
import { runEvalBatch } from "../src/run-eval.js";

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
    expect(resumed.notRunBillIds).toEqual([]);
    expect(resumed.stoppedReason).toBeNull();
    expect(resumed.overall.totalBills).toBe(3);
    expect(resumed.overall.failedBills).toBe(1);
  });

  it("reports separate slices for Hindi, blurred, and rotated bills across all 10 synthetic bills", async () => {
    const resultsDir = await makeTempDir();

    const mockFetch: FetchLike = async (_url, init) => {
      // Match the exact bill by looking at base64 length/prefix or simply return each bill in order
      void init;
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "{}" }] } }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400 },
        }),
        { status: 200 }
      );
    };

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
    void mockFetch;

    const summary = await runEvalBatch({
      modelId: "gemini-3.5-flash-lite",
      resultsDir,
      delayMs: 0,
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: orderedFetch,
    });

    expect(summary.overall.totalBills).toBe(10);
    expect(summary.bySlice.hindi.totalBills).toBe(4); // 004, 005, 009, 010
    expect(summary.bySlice.blurred.totalBills).toBe(3); // 002, 005, 008
    expect(summary.bySlice.rotated.totalBills).toBe(3); // 003, 009, 010
    expect(summary.bySlice.hindi.keyHeaderAccuracy).toBe(1);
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
