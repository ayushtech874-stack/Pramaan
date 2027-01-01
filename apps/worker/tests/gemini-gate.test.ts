import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PARSER_VERSION, PROMPT_VERSION } from "@pramaan/shared";
import { runMigrations } from "../../api/src/db/migrate.js";
import { createAppPool, withShopTransaction } from "../../api/src/db/pool.js";
import { loadWorkerConfig } from "../src/config.js";
import {
  InMemoryDailyCallLimiter,
  callGeminiOnRenderedPages,
  isLiveGeminiPermitted,
  verifyAllowlistedBillBytes,
  type SyntheticGeminiGateConfig,
} from "../src/gemini-gate.js";
import {
  processExtractBillJob,
  type ExtractBillJobData,
} from "../src/processor.js";
import type { WorkerStorageProvider } from "../src/storage.js";
import { recoverStuckBills } from "../src/stuck-jobs.js";

const TEST_ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ??
  "postgres://postgres:postgres@localhost:5433/pramaan_test";
const TEST_APP_PASSWORD =
  process.env.TEST_PRAMAAN_APP_PASSWORD ?? "pramaan_app_test_pw";
const TEST_SWEEPER_PASSWORD =
  process.env.TEST_PRAMAAN_SWEEPER_PASSWORD ?? "pramaan_sweeper_test_pw";
const TEST_APP_URL =
  process.env.TEST_DATABASE_URL ??
  `postgres://pramaan_app:${encodeURIComponent(TEST_APP_PASSWORD)}@localhost:5433/pramaan_test`;
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `Refusing destructive reset on non-test database "${dbName}"`
    );
  }
}

class MemoryWorkerStorage implements WorkerStorageProvider {
  readonly objects = new Map<string, Buffer>();

  async getObject(key: string): Promise<Buffer> {
    const buf = this.objects.get(key);
    if (!buf) throw new Error(`Missing object ${key}`);
    return buf;
  }

  async putObject(
    key: string,
    body: Buffer,
    _contentType: string
  ): Promise<void> {
    this.objects.set(key, body);
  }

  async deleteObjects(keys: string[]): Promise<void> {
    for (const k of keys) this.objects.delete(k);
  }

  async listObjects(_prefix: string): Promise<Array<{ key: string; lastModified: Date }>> {
    return Array.from(this.objects.keys()).map((key) => ({
      key,
      lastModified: new Date(),
    }));
  }

  async close(): Promise<void> {}
}

function makeMockGeminiResponse(overrides?: Partial<{
  supplierName: string;
  billNumber: string;
  billDate: string;
  total: string;
  thoughtsTokenCount: number;
}>): Response {
  const payload = {
    supplier: {
      name: overrides?.supplierName ?? "Mahalaxmi Provision Mart",
      gstin: "27AABCM1234R1Z5",
    },
    bill: {
      number: overrides?.billNumber ?? "SYN-11",
      date: overrides?.billDate ?? "2026-10-10",
    },
    items: [
      {
        raw_name: "AMUL TAAZA 500ML",
        quantity: "10",
        free_quantity: "1",
        unit: "pkt",
        rate: "28.00",
        discount: null,
        tax_rate: "0.00%",
        tax_amount: null,
        amount: "280.00",
        batch: null,
        expiry: null,
        bbox: { page: 1, box: [120, 40, 160, 920] },
      },
    ],
    totals: {
      taxable: "280.00",
      cgst: "0.00",
      sgst: "0.00",
      igst: "0.00",
      other: "0.00",
      round_off: "0.00",
      total: overrides?.total ?? "280.00",
    },
    bboxes: {
      "supplier.name": { page: 1, box: [20, 40, 60, 600] },
      "totals.total": { page: 1, box: [800, 600, 840, 920] },
    },
  };

  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
      usageMetadata: {
        promptTokenCount: 1200,
        candidatesTokenCount: 350,
        ...(overrides?.thoughtsTokenCount !== undefined
          ? { thoughtsTokenCount: overrides.thoughtsTokenCount }
          : {}),
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("Phase 7(b): Synthetic-Allowlist Gemini Worker Gate (Mocked HTTP)", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let shopId: string;
  let userId: string;
  let syn011Bytes: Buffer;
  let syn012Bytes: Buffer;
  let nonAllowlistedPng: Buffer;

  beforeAll(async () => {
    assertTestDatabaseName(TEST_ADMIN_URL);
    adminPool = new pg.Pool({ connectionString: TEST_ADMIN_URL });
    await adminPool.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT ALL ON SCHEMA public TO postgres;
    `);
    await runMigrations(
      TEST_ADMIN_URL,
      TEST_APP_PASSWORD,
      TEST_SWEEPER_PASSWORD
    );
    appPool = createAppPool(TEST_APP_URL);

    // Create one test shop + owner via auth_signup_shop
    const created = await appPool.query<{ shop_id: string; user_id: string }>(
      `SELECT user_id, shop_id FROM auth_signup_shop($1, $2, $3, $4)`,
      ["gate-owner@test.local", "hash", "Gate Shop", "kirana"]
    );
    shopId = created.rows[0].shop_id;
    userId = created.rows[0].user_id;

    syn011Bytes = await fs.readFile(
      path.resolve(process.cwd(), "eval/synthetic/syn-kirana-011.png")
    );
    syn012Bytes = await fs.readFile(
      path.resolve(process.cwd(), "eval/synthetic/syn-kirana-012.png")
    );
    nonAllowlistedPng = await sharp({
      create: {
        width: 120,
        height: 120,
        channels: 3,
        background: { r: 240, g: 240, b: 240 },
      },
    })
      .png()
      .toBuffer();
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  async function seedBill(files: Array<{ bytes: Buffer; storage: MemoryWorkerStorage }>): Promise<string> {
    const billId = crypto.randomUUID();
    await withShopTransaction(appPool, shopId, async (client) => {
      await client.query(
        `INSERT INTO bills (id, shop_id, status, created_by)
         VALUES ($1, $2, 'uploaded', $3)`,
        [billId, shopId, userId]
      );
      for (let i = 0; i < files.length; i++) {
        const key = `shops/${shopId}/bills/${billId}/page-${i + 1}.png`;
        const sha256 = crypto
          .createHash("sha256")
          .update(files[i].bytes)
          .digest("hex");
        await files[i].storage.putObject(key, files[i].bytes, "image/png");
        await client.query(
          `INSERT INTO bill_files (shop_id, bill_id, page, storage_key, sha256, mime_type, size_bytes)
           VALUES ($1, $2, $3, $4, $5, 'image/png', $6)`,
          [shopId, billId, i + 1, key, sha256, files[i].bytes.length]
        );
      }
    });
    return billId;
  }

  it("makes live Gemini calls impossible when NODE_ENV=production", async () => {
    expect(() =>
      loadWorkerConfig({
        NODE_ENV: "production",
        DATABASE_URL: TEST_APP_URL,
        GEMINI_DEMO_SYNTHETIC_ONLY: "true",
        GEMINI_API_KEY: "test-secret-key",
      })
    ).toThrow(/production/i);

    let fetchCalls = 0;
    const prodGate: SyntheticGeminiGateConfig = {
      nodeEnv: "production",
      enableSyntheticGemini: true,
      apiKey: "test-secret-key",
      model: "gemini-3.5-flash-lite",
      dailyCallCap: 20,
      limiter: new InMemoryDailyCallLimiter(),
      fetchFn: async () => {
        fetchCalls += 1;
        return makeMockGeminiResponse();
      },
    };

    expect(isLiveGeminiPermitted(prodGate)).toBe(false);
    await expect(
      callGeminiOnRenderedPages({
        nodeEnv: "production",
        apiKey: "test-secret-key",
        model: "gemini-3.5-flash-lite",
        renderedPages: [
          { page: 1, buffer: syn011Bytes, width: 100, height: 100, sizeBytes: 10 },
        ],
        fetchFn: prodGate.fetchFn,
      })
    ).rejects.toThrow(/NODE_ENV=production/i);

    const storage = new MemoryWorkerStorage();
    const billId = await seedBill([{ bytes: syn011Bytes, storage }]);
    const res = await processExtractBillJob({
      pool: appPool,
      storage,
      data: { shopId, billId },
      geminiGate: prodGate,
    });

    expect(res.outcome).toBe("processed");
    expect(fetchCalls).toBe(0);

    const run = await withShopTransaction(appPool, shopId, async (c) => {
      const r = await c.query<{ model: string; raw_output: { isMock: boolean } }>(
        "SELECT model, raw_output FROM extraction_runs WHERE bill_id = $1",
        [billId]
      );
      return r.rows[0];
    });
    expect(run.model).toBe("mock-phase3");
    expect(run.raw_output.isMock).toBe(true);
  });

  it("refuses live Gemini unless EVERY file of a bill matches the committed synthetic allowlist from downloaded bytes", async () => {
    let fetchCalls = 0;
    const gate: SyntheticGeminiGateConfig = {
      nodeEnv: "test",
      enableSyntheticGemini: true,
      apiKey: "fake-demo-key",
      model: "gemini-3.5-flash-lite",
      dailyCallCap: 20,
      limiter: new InMemoryDailyCallLimiter(),
      fetchFn: async () => {
        fetchCalls += 1;
        return makeMockGeminiResponse();
      },
    };

    // Mixed bill: page 1 allowlisted + page 2 non-allowlisted -> must stay mock
    const mixedCheck = verifyAllowlistedBillBytes([
      { bytes: syn011Bytes },
      { bytes: nonAllowlistedPng },
    ]);
    expect(mixedCheck.allAllowlisted).toBe(false);

    const storage = new MemoryWorkerStorage();
    const mixedBillId = await seedBill([
      { bytes: syn011Bytes, storage },
      { bytes: nonAllowlistedPng, storage },
    ]);
    await processExtractBillJob({
      pool: appPool,
      storage,
      data: { shopId, billId: mixedBillId },
      geminiGate: gate,
    });
    expect(fetchCalls).toBe(0);

    const mixedRun = await withShopTransaction(appPool, shopId, async (c) => {
      const r = await c.query<{ model: string }>(
        "SELECT model FROM extraction_runs WHERE bill_id = $1",
        [mixedBillId]
      );
      return r.rows[0];
    });
    expect(mixedRun.model).toBe("mock-phase3");
  });

  it("calls mocked Gemini once for allowlisted synthetic bytes, sends rendered PNGs from those bytes, and reuses saved results", async () => {
    let fetchCalls = 0;
    let sentMimeTypes: string[] = [];
    const gate: SyntheticGeminiGateConfig = {
      nodeEnv: "test",
      enableSyntheticGemini: true,
      apiKey: "fake-demo-key",
      model: "gemini-3.5-flash-lite",
      dailyCallCap: 1,
      limiter: new InMemoryDailyCallLimiter(),
      fetchFn: async (_url, init) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          contents: Array<{
            parts: Array<{ inlineData?: { mimeType: string; data: string } }>;
          }>;
        };
        sentMimeTypes = body.contents[0].parts
          .filter((p) => p.inlineData)
          .map((p) => p.inlineData!.mimeType);
        return makeMockGeminiResponse();
      },
    };

    const storage = new MemoryWorkerStorage();
    const bill1 = await seedBill([{ bytes: syn011Bytes, storage }]);
    const res1 = await processExtractBillJob({
      pool: appPool,
      storage,
      data: { shopId, billId: bill1 },
      geminiGate: gate,
    });
    expect(res1.outcome).toBe("processed");
    expect(fetchCalls).toBe(1);
    expect(sentMimeTypes).toEqual(["image/png"]);

    const bill1Row = await withShopTransaction(appPool, shopId, async (c) => {
      const b = await c.query<{ status: string; number: string; total: string }>(
        "SELECT status, number, total::text FROM bills WHERE id = $1",
        [bill1]
      );
      const run = await c.query<{
        model: string;
        raw_output: { isMock: boolean; reusedFromRunId: string | null };
      }>("SELECT model, raw_output FROM extraction_runs WHERE bill_id = $1", [
        bill1,
      ]);
      return { bill: b.rows[0], run: run.rows[0] };
    });
    expect(bill1Row.bill.status).toBe("needs_review");
    expect(bill1Row.bill.number).toBe("SYN-11");
    expect(bill1Row.bill.total).toBe("280.00");
    expect(bill1Row.run.model).toBe("gemini-3.5-flash-lite");
    expect(bill1Row.run.raw_output.isMock).toBe(false);
    expect(bill1Row.run.raw_output.reusedFromRunId).toBeNull();

    // Second bill with identical syn-kirana-011 bytes reuses saved run even with dailyCallCap=1
    const bill2 = await seedBill([{ bytes: syn011Bytes, storage }]);
    const res2 = await processExtractBillJob({
      pool: appPool,
      storage,
      data: { shopId, billId: bill2 },
      geminiGate: gate,
    });
    expect(res2.outcome).toBe("processed");
    expect(fetchCalls).toBe(1); // Not incremented!

    const bill2Run = await withShopTransaction(appPool, shopId, async (c) => {
      const r = await c.query<{
        raw_output: { reusedFromRunId: string | null };
      }>("SELECT raw_output FROM extraction_runs WHERE bill_id = $1", [bill2]);
      return r.rows[0];
    });
    expect(bill2Run.raw_output.reusedFromRunId).toBeTruthy();

    // Third bill with a DIFFERENT allowlisted image (syn-012) hits dailyCallCap=1 -> fails cleanly
    const bill3 = await seedBill([{ bytes: syn012Bytes, storage }]);
    await expect(
      processExtractBillJob({
        pool: appPool,
        storage,
        data: { shopId, billId: bill3 },
        geminiGate: gate,
      })
    ).rejects.toThrow(/cap reached/i);
    expect(fetchCalls).toBe(1);

    const bill3State = await withShopTransaction(appPool, shopId, async (c) => {
      const b = await c.query<{ status: string; error_code: string }>(
        "SELECT status, error_code FROM bills WHERE id = $1",
        [bill3]
      );
      const items = await c.query(
        "SELECT id FROM line_items WHERE bill_id = $1",
        [bill3]
      );
      return { bill: b.rows[0], itemCount: items.rowCount };
    });
    expect(bill3State.bill.status).toBe("failed");
    expect(bill3State.bill.error_code).toBe("GEMINI_CAP_EXCEEDED");
    expect(bill3State.itemCount).toBe(0);
  });

  it("marks bill failed on HTTP 429 with zero mock fallback, zero BullMQ retries, zero stuck recovery, and redacted key", async () => {
    const secretKey = "dummy-test-key-never-log-me";
    let fetchCalls = 0;
    const gate429: SyntheticGeminiGateConfig = {
      nodeEnv: "test",
      enableSyntheticGemini: true,
      apiKey: secretKey,
      model: "gemini-3.8-flash",
      dailyCallCap: 20,
      limiter: new InMemoryDailyCallLimiter(),
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(`rate limit for ${secretKey}`, { status: 429 });
      },
    };

    const storage = new MemoryWorkerStorage();
    const billId = await seedBill([{ bytes: syn012Bytes, storage }]);

    const queueName = `extract-bill-gate-${crypto.randomUUID().slice(0, 8)}`;
    const queueConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const workerConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const q = new Queue<ExtractBillJobData>(queueName, { connection: queueConn });

    let workerAttempts = 0;
    const w = new Worker<ExtractBillJobData>(
      queueName,
      async (job) => {
        workerAttempts += 1;
        return processExtractBillJob({
          pool: appPool,
          storage,
          data: job.data,
          geminiGate: gate429,
        });
      },
      { connection: workerConn, concurrency: 1 }
    );

    try {
      await q.add(
        "extract-bill",
        { shopId, billId },
        { jobId: `gate-${billId}`, attempts: 3, backoff: { type: "fixed", delay: 10 } }
      );

      let status = "";
      for (let i = 0; i < 40; i++) {
        const b = await withShopTransaction(appPool, shopId, async (c) => {
          const r = await c.query<{ status: string }>(
            "SELECT status FROM bills WHERE id = $1",
            [billId]
          );
          return r.rows[0].status;
        });
        status = b;
        if (status === "failed") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // Give BullMQ a moment to prove it does NOT schedule a 2nd retry
      await new Promise((r) => setTimeout(r, 250));

      expect(status).toBe("failed");
      expect(workerAttempts).toBe(1);
      expect(fetchCalls).toBe(1);

      const dbState = await withShopTransaction(appPool, shopId, async (c) => {
        const b = await c.query<{
          status: string;
          error_code: string;
          error_message: string;
        }>(
          "SELECT status, error_code, error_message FROM bills WHERE id = $1",
          [billId]
        );
        const items = await c.query(
          "SELECT id FROM line_items WHERE bill_id = $1",
          [billId]
        );
        const runs = await c.query<{ status: string; error: string }>(
          "SELECT status, error FROM extraction_runs WHERE bill_id = $1",
          [billId]
        );
        return { bill: b.rows[0], itemCount: items.rowCount, run: runs.rows[0] };
      });
      expect(dbState.bill.error_code).toBe("GEMINI_RATE_LIMIT");
      expect(dbState.bill.error_message).not.toContain(secretKey);
      expect(dbState.itemCount).toBe(0);
      expect(dbState.run.status).toBe("failed");
      expect(dbState.run.error).not.toContain(secretKey);

      // Stuck-job recovery must NOT re-enqueue a failed bill
      await adminPool.query(
        `UPDATE bills SET updated_at = now() - interval '1 hour' WHERE id = $1`,
        [billId]
      );
      let reEnqueued = 0;
      await recoverStuckBills(appPool, async () => {
        reEnqueued += 1;
      });
      expect(reEnqueued).toBe(0);
    } finally {
      await w.close();
      await q.obliterate({ force: true });
      await q.close();
      await workerConn.quit();
      await queueConn.quit();
    }
  });

  it("does not retry a database save failure after Gemini responds (exactly one Gemini call)", async () => {
    let fetchCalls = 0;
    const gateDbFail: SyntheticGeminiGateConfig = {
      nodeEnv: "test",
      enableSyntheticGemini: true,
      apiKey: "fake-demo-key",
      model: "gemini-3.5-flash-lite",
      dailyCallCap: 20,
      limiter: new InMemoryDailyCallLimiter(),
      fetchFn: async () => {
        fetchCalls += 1;
        // Impossible calendar date passes YYYY-MM-DD regex but fails PostgreSQL DATE cast
        return makeMockGeminiResponse({ billDate: "2026-02-31" });
      },
    };

    const storage = new MemoryWorkerStorage();
    const billId = await seedBill([{ bytes: syn012Bytes, storage }]);

    const queueName = `extract-bill-dbfail-${crypto.randomUUID().slice(0, 8)}`;
    const queueConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const workerConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const q = new Queue<ExtractBillJobData>(queueName, { connection: queueConn });

    let workerAttempts = 0;
    const w = new Worker<ExtractBillJobData>(
      queueName,
      async (job) => {
        workerAttempts += 1;
        return processExtractBillJob({
          pool: appPool,
          storage,
          data: job.data,
          geminiGate: gateDbFail,
        });
      },
      { connection: workerConn, concurrency: 1 }
    );

    try {
      await q.add(
        "extract-bill",
        { shopId, billId },
        { jobId: `dbfail-${billId}`, attempts: 3, backoff: { type: "fixed", delay: 10 } }
      );

      let status = "";
      for (let i = 0; i < 40; i++) {
        status = await withShopTransaction(appPool, shopId, async (c) => {
          const r = await c.query<{ status: string }>(
            "SELECT status FROM bills WHERE id = $1",
            [billId]
          );
          return r.rows[0].status;
        });
        if (status === "failed") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 250));

      expect(status).toBe("failed");
      expect(workerAttempts).toBe(1);
      expect(fetchCalls).toBe(1);
    } finally {
      await w.close();
      await q.obliterate({ force: true });
      await q.close();
      await workerConn.quit();
      await queueConn.quit();
    }
  });

  it("aborts Gemini requests that exceed timeoutMs and counts thinking tokens in outputTokens and costUsd", async () => {
    // 1. Timeout test
    await expect(
      callGeminiOnRenderedPages({
        nodeEnv: "test",
        apiKey: "fake-demo-key",
        model: "gemini-3.5-flash-lite",
        renderedPages: [
          { page: 1, buffer: syn011Bytes, width: 100, height: 100, sizeBytes: 10 },
        ],
        timeoutMs: 25,
        fetchFn: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("The operation was aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      })
    ).rejects.toThrow(/timed out/i);

    // 2. Thinking tokens included in outputTokens and costUsd
    const res = await callGeminiOnRenderedPages({
      nodeEnv: "test",
      apiKey: "fake-demo-key",
      model: "gemini-3.5-flash-lite",
      renderedPages: [
        { page: 1, buffer: syn011Bytes, width: 100, height: 100, sizeBytes: 10 },
      ],
      fetchFn: async () =>
        makeMockGeminiResponse({ thoughtsTokenCount: 650 }),
    });
    // promptTokenCount=1200 ($0.30/1M = $0.00036)
    // candidatesTokenCount=350 + thoughtsTokenCount=650 = 1000 ($2.50/1M = $0.0025)
    expect(res.outputTokens).toBe(1000);
    expect(res.costUsd).toBe(0.00286);
  });

  it("reuses a prior parser_version='v2' saved extraction under v3 without calling Gemini and re-parses multiline NFD raw_name", async () => {
    const syn013Bytes = await fs.readFile(
      path.resolve(process.cwd(), "eval/synthetic/syn-kirana-013.png")
    );
    const storage = new MemoryWorkerStorage();
    const priorBillId = await seedBill([{ bytes: syn013Bytes, storage }]);
    const fileHash = crypto.createHash("sha256").update(syn013Bytes).digest("hex");
    const nfdMultiline =
      "\u0924\u093e\u091c\u093c\u093e \u0926\u0942\u0927 500 \u092e\u093f\u0932\u0940\n8 pkt x 27.00";
    const expectedNfcFirstLine =
      "\u0924\u093e\u091c\u093c\u093e \u0926\u0942\u0927 500 \u092e\u093f\u0932\u0940".normalize("NFC");

    const priorRunId = await withShopTransaction(appPool, shopId, async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO extraction_runs (
           shop_id, bill_id, model, prompt_version, parser_version,
           input_tokens, output_tokens, cost_usd, latency_ms, raw_output, status
         ) VALUES ($1, $2, $3, $4, 'v2', 1200, 350, 0.001235, 2100, $5, 'ok')
         RETURNING id`,
        [
          shopId,
          priorBillId,
          "gemini-3.5-flash-lite",
          PROMPT_VERSION,
          JSON.stringify({
            isMock: false,
            isSyntheticAllowlisted: true,
            fileHashes: [fileHash],
            fixtureIds: ["syn-kirana-013"],
            extracted: {
              supplier: { name: "Mahalaxmi Provision Mart", gstin: "27AABCM1234R1Z5" },
              bill: { number: "SYN-11", date: "2026-10-10" },
              items: [
                {
                  raw_name: nfdMultiline,
                  quantity: "8",
                  free_quantity: null,
                  unit: "pkt",
                  rate: "27.00",
                  discount: null,
                  tax_rate: "0.00",
                  tax_amount: null,
                  amount: "216.00",
                  batch: null,
                  expiry: null,
                  bbox: { page: 1, box: [120, 40, 160, 920] },
                },
              ],
              totals: {
                taxable: "216.00",
                cgst: "0.00",
                sgst: "0.00",
                igst: "0.00",
                other: "0.00",
                round_off: "0.00",
                total: "216.00",
              },
              bboxes: {},
            },
          }),
        ]
      );
      return r.rows[0].id;
    });

    const newBillId = await seedBill([{ bytes: syn013Bytes, storage }]);
    let fetchCalls = 0;
    const gate: SyntheticGeminiGateConfig = {
      nodeEnv: "test",
      enableSyntheticGemini: true,
      apiKey: "fake-demo-key",
      model: "gemini-3.5-flash-lite",
      dailyCallCap: 20,
      limiter: new InMemoryDailyCallLimiter(),
      fetchFn: async () => {
        fetchCalls += 1;
        return makeMockGeminiResponse();
      },
    };

    const res = await processExtractBillJob({
      pool: appPool,
      storage,
      data: { shopId, billId: newBillId },
      geminiGate: gate,
    });

    expect(res.outcome).toBe("processed");
    expect(fetchCalls).toBe(0);

    const saved = await withShopTransaction(appPool, shopId, async (c) => {
      const itemsRes = await c.query<{ raw_name: string }>(
        "SELECT raw_name FROM line_items WHERE bill_id = $1 ORDER BY row_index",
        [newBillId]
      );
      const runRes = await c.query<{
        parser_version: string;
        raw_output: { reusedFromRunId?: string | null };
      }>(
        "SELECT parser_version, raw_output FROM extraction_runs WHERE bill_id = $1 ORDER BY created_at DESC LIMIT 1",
        [newBillId]
      );
      return {
        rawName: itemsRes.rows[0]?.raw_name,
        parserVersion: runRes.rows[0]?.parser_version,
        reusedFromRunId: runRes.rows[0]?.raw_output?.reusedFromRunId,
      };
    });

    expect(saved.rawName).toBe(expectedNfcFirstLine);
    expect(saved.parserVersion).toBe(PARSER_VERSION);
    expect(saved.reusedFromRunId).toBe(priorRunId);
  });
});
