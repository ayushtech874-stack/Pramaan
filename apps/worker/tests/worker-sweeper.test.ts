import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../api/src/app.js";
import { loadConfig } from "../../api/src/config/env.js";
import { runMigrations } from "../../api/src/db/migrate.js";
import { createAppPool, withShopTransaction } from "../../api/src/db/pool.js";
import { BullMqBillJobQueue } from "../../api/src/modules/bills/queue.js";
import { S3StorageProvider } from "../../api/src/storage/provider.js";
import { loadWorkerConfig } from "../src/config.js";
import {
  processExtractBillJob,
  type ExtractBillJobData,
} from "../src/processor.js";
import { renderBillFilesToPngPages } from "../src/media.js";
import {
  S3WorkerStorageProvider,
  type WorkerStorageProvider,
} from "../src/storage.js";
import {
  enqueueExtractBillIdempotent,
  recoverStuckBills,
} from "../src/stuck-jobs.js";
import { FileSweeper } from "../src/sweeper.js";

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
const TEST_SWEEPER_URL =
  process.env.TEST_SWEEPER_DATABASE_URL ??
  `postgres://pramaan_file_sweeper:${encodeURIComponent(TEST_SWEEPER_PASSWORD)}@localhost:5433/pramaan_test`;
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

const S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://localhost:9000";
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY ?? "rustfsadmin";
const S3_SECRET_KEY = process.env.S3_SECRET_KEY ?? "rustfsadmin";

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing destructive reset on non-test database "${dbName}"`);
  }
}

async function makeSharpPng(seed = 6): Promise<Buffer> {
  const width = 100;
  const height = 100;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const val = (Math.floor(x / seed) + Math.floor(y / seed)) % 2 === 0 ? 255 : 0;
      const idx = (y * width + x) * 3;
      raw[idx] = val;
      raw[idx + 1] = val;
      raw[idx + 2] = val;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

describe("Phase 3(c): Worker (Mock Only), Retry, Stuck Recovery, Sweeper & Orphan Check", () => {
  const testQueueName = `extract-bill-test-${crypto.randomUUID().slice(0, 8)}`;

  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let sweeperPool: pg.Pool;
  let apiStorage: S3StorageProvider;
  let workerStorage: S3WorkerStorageProvider;
  let jobQueue: BullMqBillJobQueue;
  let workerConn: Redis;
  let bullWorker: Worker<ExtractBillJobData>;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl: string;
  let tokenA: string;
  let shopAId: string;
  let tokenB: string;

  beforeAll(async () => {
    assertTestDatabaseName(TEST_ADMIN_URL);
    adminPool = new pg.Pool({ connectionString: TEST_ADMIN_URL });

    await adminPool.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT ALL ON SCHEMA public TO postgres;
    `);
    const applied = await runMigrations(
      TEST_ADMIN_URL,
      TEST_APP_PASSWORD,
      TEST_SWEEPER_PASSWORD
    );
    expect(applied).toContain("005_sweeper_orphan_and_stuck_jobs.sql");

    appPool = createAppPool(TEST_APP_URL);
    sweeperPool = new pg.Pool({ connectionString: TEST_SWEEPER_URL });

    const bucket = "pramaan-test-bills";
    apiStorage = new S3StorageProvider({
      endpoint: S3_ENDPOINT,
      region: "us-east-1",
      bucket,
      accessKeyId: S3_ACCESS_KEY,
      secretAccessKey: S3_SECRET_KEY,
    });
    await apiStorage.ensureBucket();

    workerStorage = new S3WorkerStorageProvider({
      endpoint: S3_ENDPOINT,
      region: "us-east-1",
      bucket,
      accessKeyId: S3_ACCESS_KEY,
      secretAccessKey: S3_SECRET_KEY,
    });

    jobQueue = new BullMqBillJobQueue(REDIS_URL, testQueueName);
    workerConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });

    bullWorker = new Worker<ExtractBillJobData>(
      testQueueName,
      async (job) => {
        return processExtractBillJob({
          pool: appPool,
          storage: workerStorage,
          data: job.data,
        });
      },
      { connection: workerConn, concurrency: 1 }
    );

    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
      REDIS_URL,
      S3_ENDPOINT,
      S3_BUCKET: bucket,
      S3_ACCESS_KEY,
      S3_SECRET_KEY,
    });

    const app = createApp({
      pool: appPool,
      config,
      storage: apiStorage,
      jobQueue,
      authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
      uploadRateLimit: { windowMs: 60_000, maxAttempts: 50 },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const signupA = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "worker-a@kirana.in",
        password: "StrongPassword123!",
        shopName: "Worker Kirana A",
        sector: "kirana",
      }),
    });
    expect(signupA.status).toBe(201);
    const bodyA = (await signupA.json()) as {
      accessToken: string;
      user: { shopId: string };
    };
    tokenA = bodyA.accessToken;
    shopAId = bodyA.user.shopId;

    const signupB = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "worker-b@kirana.in",
        password: "StrongPassword123!",
        shopName: "Worker Kirana B",
        sector: "kirana",
      }),
    });
    expect(signupB.status).toBe(201);
    tokenB = ((await signupB.json()) as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    if (bullWorker) {
      await bullWorker.close();
      await workerConn?.quit();
      const cleanupConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
      const cleanupQueue = new Queue<ExtractBillJobData>(testQueueName, {
        connection: cleanupConn,
      });
      await cleanupQueue.obliterate({ force: true }).catch(() => undefined);
      await cleanupQueue.close();
      await cleanupConn.quit();
    }
    await jobQueue?.close();
    await workerStorage?.close();
    await apiStorage?.close();
    await sweeperPool?.end();
    await appPool?.end();
    await adminPool?.end();
  });

  it("end-to-end: uploads bill, BullMQ worker marks mock needs_review, deletes bill, sweeper removes file from storage", async () => {
    const png = await makeSharpPng(6);
    const form = new FormData();
    form.append(
      "files",
      new Blob([Uint8Array.from(png)], { type: "image/png" }),
      "e2e.png"
    );

    const uploadRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const billId = (
      (await uploadRes.json()) as { bill: { id: string } }
    ).bill.id;

    // Wait for BullMQ worker to finish processing
    type BillDetail = {
      bill: { status: string; number: string };
      files: Array<{ signedUrl: string }>;
      lineItems: Array<{ metadata: { isMock?: boolean } }>;
      extractionRuns: Array<{ model: string; status: string }>;
    };
    let detailBody: BillDetail | undefined;

    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${baseUrl}/v1/bills/${billId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const json = (await res.json()) as BillDetail;
      if (json.bill.status === "needs_review") {
        detailBody = json;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    expect(detailBody).toBeDefined();
    expect(detailBody!.bill.status).toBe("needs_review");
    expect(detailBody!.lineItems.length).toBe(1);
    expect(detailBody!.lineItems[0].metadata.isMock).toBe(true);
    expect(detailBody!.extractionRuns[0].model).toBe("mock-phase3");

    const signedUrl = detailBody!.files[0].signedUrl;
    expect((await fetch(signedUrl)).status).toBe(200);

    // Duplicate upload with confirmDuplicate=true reuses earlier extraction
    const dupForm = new FormData();
    dupForm.append(
      "files",
      new Blob([Uint8Array.from(png)], { type: "image/png" }),
      "e2e-dup.png"
    );
    dupForm.append("confirmDuplicate", "true");
    const dupRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: dupForm,
    });
    expect(dupRes.status).toBe(201);
    const dupBillId = ((await dupRes.json()) as { bill: { id: string } }).bill.id;

    let dupModel = "";
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${baseUrl}/v1/bills/${dupBillId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const json = (await res.json()) as {
        bill: { status: string };
        extractionRuns: Array<{ model: string }>;
      };
      if (json.bill.status === "needs_review") {
        dupModel = json.extractionRuns[0]?.model ?? "";
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(dupModel).toBe("reuse-duplicate");

    // Delete original bill -> sweeper deletes file from RustFS
    const delRes = await fetch(`${baseUrl}/v1/bills/${billId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(delRes.status).toBe(200);

    const sweeper = new FileSweeper(sweeperPool, workerStorage);
    const sweepRes = await sweeper.sweepPendingDeletions();
    expect(sweepRes.deleted).toBeGreaterThanOrEqual(1);
    expect(sweepRes.failed).toBe(0);

    // File is actually gone from RustFS (404)
    expect((await fetch(signedUrl)).status).toBe(404);
  });

  it("never overwrites needs_review/approved, creates no duplicate line_items on retry, handles mid-job delete, and enforces retry rules", async () => {
    const png = await makeSharpPng(8);
    const form = new FormData();
    form.append(
      "files",
      new Blob([Uint8Array.from(png)], { type: "image/png" }),
      "retry-test.png"
    );
    const uploadRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: form,
    });
    const billId = ((await uploadRes.json()) as { bill: { id: string } }).bill.id;

    // Wait until needs_review
    let statusAfterUpload = "";
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${billId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const j = (await r.json()) as { bill: { status: string } };
      statusAfterUpload = j.bill.status;
      if (statusAfterUpload === "needs_review") break;
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(statusAfterUpload).toBe("needs_review");

    // Retry endpoint refuses needs_review with 409, and cross-shop with 404
    const conflictRetry = await fetch(`${baseUrl}/v1/bills/${billId}/retry`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(conflictRetry.status).toBe(409);

    const crossRetry = await fetch(`${baseUrl}/v1/bills/${billId}/retry`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(crossRetry.status).toBe(404);

    // Running processor directly on needs_review or approved skips without overwriting
    const skipReview = await processExtractBillJob({
      pool: appPool,
      storage: workerStorage,
      data: { shopId: shopAId, billId },
    });
    expect(skipReview).toEqual({
      outcome: "skipped",
      reason: "already_needs_review",
    });

    await withShopTransaction(appPool, shopAId, async (client) => {
      await client.query("UPDATE bills SET status = 'approved' WHERE id = $1", [
        billId,
      ]);
    });
    const skipApproved = await processExtractBillJob({
      pool: appPool,
      storage: workerStorage,
      data: { shopId: shopAId, billId },
    });
    expect(skipApproved).toEqual({
      outcome: "skipped",
      reason: "already_approved",
    });

    // Simulate failed bill with leftover line_item, retry via API -> zero duplicate line_items
    await withShopTransaction(appPool, shopAId, async (client) => {
      await client.query("UPDATE bills SET status = 'failed' WHERE id = $1", [
        billId,
      ]);
    });
    const okRetry = await fetch(`${baseUrl}/v1/bills/${billId}/retry`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(okRetry.status).toBe(202);

    let retryResult: { status: string; lineItemsCount: number } | undefined;
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${billId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const j = (await r.json()) as {
        bill: { status: string };
        lineItems: unknown[];
      };
      if (j.bill.status === "needs_review") {
        retryResult = { status: j.bill.status, lineItemsCount: j.lineItems.length };
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(retryResult).toEqual({ status: "needs_review", lineItemsCount: 1 });

    // Handle bill deleted while its job is running
    await withShopTransaction(appPool, shopAId, async (client) => {
      await client.query("UPDATE bills SET status = 'uploaded' WHERE id = $1", [
        billId,
      ]);
    });
    const deletingStorage: WorkerStorageProvider = {
      putObject: workerStorage.putObject.bind(workerStorage),
      getObject: async (key) => {
        const bytes = await workerStorage.getObject(key);
        await withShopTransaction(appPool, shopAId, async (client) => {
          await client.query("DELETE FROM bills WHERE id = $1", [billId]);
        });
        return bytes;
      },
      listObjects: workerStorage.listObjects.bind(workerStorage),
      deleteObjects: workerStorage.deleteObjects.bind(workerStorage),
      close: workerStorage.close.bind(workerStorage),
    };

    const midDeleteRes = await processExtractBillJob({
      pool: appPool,
      storage: deletingStorage,
      data: { shopId: shopAId, billId },
    });
    expect(midDeleteRes).toEqual({
      outcome: "skipped",
      reason: "deleted_mid_job",
    });
  });

  it("refuses to start worker in mock mode when NODE_ENV=production", () => {
    expect(() =>
      loadWorkerConfig({
        NODE_ENV: "production",
        DATABASE_URL: TEST_APP_URL,
      })
    ).toThrow(/mock mode/i);
  });

  it("recovers stuck bills via real BullMQ even after a completed job, keeps failed sweeper entries, and enforces orphan check privilege & grace window", async () => {
    // 1. Stuck-job recovery via real BullMQ after an earlier completed job with the same jobId
    const png = await makeSharpPng(10);
    const stuckForm = new FormData();
    stuckForm.append(
      "files",
      new Blob([Uint8Array.from(png)], { type: "image/png" }),
      "stuck-real.png"
    );
    const stuckUpload = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: stuckForm,
    });
    expect(stuckUpload.status).toBe(201);
    const stuckBillId = (
      (await stuckUpload.json()) as { bill: { id: string } }
    ).bill.id;

    let initialStatus = "";
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${stuckBillId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      initialStatus = ((await r.json()) as { bill: { status: string } }).bill.status;
      if (initialStatus === "needs_review") break;
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(initialStatus).toBe("needs_review");

    // Simulate bill stuck in processing with stale updated_at while completed jobId still exists in BullMQ
    await withShopTransaction(appPool, shopAId, async (c) => {
      await c.query(
        `UPDATE bills
         SET status = 'processing',
             updated_at = now() - interval '10 minutes'
         WHERE id = $1`,
        [stuckBillId]
      );
    });

    const realQueueConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    const realQueue = new Queue<ExtractBillJobData>(testQueueName, {
      connection: realQueueConn,
    });
    try {
      const count = await recoverStuckBills(
        appPool,
        (d) => enqueueExtractBillIdempotent(realQueue, d),
        300
      );
      expect(count).toBeGreaterThanOrEqual(1);

      let recoveredStatus = "";
      for (let i = 0; i < 40; i += 1) {
        const r = await fetch(`${baseUrl}/v1/bills/${stuckBillId}`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        });
        recoveredStatus = ((await r.json()) as { bill: { status: string } }).bill.status;
        if (recoveredStatus === "needs_review") break;
        await new Promise((res) => setTimeout(res, 100));
      }
      expect(recoveredStatus).toBe("needs_review");

      // 1b. Stuck-job recovery via real BullMQ after a previously FAILED job with the same jobId
      const failedBillId = await withShopTransaction(appPool, shopAId, async (c) => {
        const b = await c.query<{ id: string }>(
          "INSERT INTO bills (shop_id, status) VALUES ($1, 'uploaded') RETURNING id",
          [shopAId]
        );
        // Point to a non-existent S3 key so the first BullMQ job fails
        await c.query(
          `INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256)
           VALUES ($1, $2, 1, $3, 'image/png', 10, 'sha_missing')`,
          [shopAId, b.rows[0].id, `shops/${shopAId}/bills/${b.rows[0].id}/missing.png`]
        );
        return b.rows[0].id;
      });

      const failedJobId = `extract-${shopAId}-${failedBillId}`;
      await realQueue.add(
        "extract-bill",
        { shopId: shopAId, billId: failedBillId },
        { jobId: failedJobId, attempts: 1 }
      );

      let failedStatus = "";
      for (let i = 0; i < 40; i += 1) {
        const r = await fetch(`${baseUrl}/v1/bills/${failedBillId}`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        });
        failedStatus = ((await r.json()) as { bill: { status: string } }).bill.status;
        if (failedStatus === "failed") break;
        await new Promise((res) => setTimeout(res, 100));
      }
      expect(failedStatus).toBe("failed");

      // Now put the real file in S3 and mark the bill stale in 'processing' while the failed jobId is in BullMQ
      const realKey = `shops/${shopAId}/bills/${failedBillId}/missing.png`;
      await apiStorage.putObject(realKey, png, "image/png");
      await withShopTransaction(appPool, shopAId, async (c) => {
        await c.query(
          `UPDATE bills
           SET status = 'processing',
               updated_at = now() - interval '10 minutes'
           WHERE id = $1`,
          [failedBillId]
        );
      });

      await recoverStuckBills(
        appPool,
        (d) => enqueueExtractBillIdempotent(realQueue, d),
        300
      );

      let recoveredFromFailed = "";
      for (let i = 0; i < 40; i += 1) {
        const r = await fetch(`${baseUrl}/v1/bills/${failedBillId}`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        });
        recoveredFromFailed = ((await r.json()) as { bill: { status: string } }).bill.status;
        if (recoveredFromFailed === "needs_review") break;
        await new Promise((res) => setTimeout(res, 100));
      }
      expect(recoveredFromFailed).toBe("needs_review");
    } finally {
      await realQueue.close();
      await realQueueConn.quit();
    }

    // 2. Sweeper keeps entry with attempts+1 and last_error when S3 delete fails
    const failKey = `shops/${shopAId}/bills/fail-sweep.png`;
    await withShopTransaction(appPool, shopAId, async (c) => {
      await c.query(
        "INSERT INTO pending_file_deletions (shop_id, storage_key) VALUES ($1, $2)",
        [shopAId, failKey]
      );
    });
    const failingSweeper = new FileSweeper(sweeperPool, {
      putObject: workerStorage.putObject.bind(workerStorage),
      getObject: workerStorage.getObject.bind(workerStorage),
      listObjects: workerStorage.listObjects.bind(workerStorage),
      close: workerStorage.close.bind(workerStorage),
      deleteObjects: async () => {
        throw new Error("RustFS temporary 503");
      },
    });
    const failSweep = await failingSweeper.sweepPendingDeletions();
    expect(failSweep.failed).toBeGreaterThanOrEqual(1);

    const keptRow = await sweeperPool.query<{
      attempts: number;
      last_error: string;
    }>(
      "SELECT attempts, last_error FROM pending_file_deletions WHERE storage_key = $1",
      [failKey]
    );
    expect(keptRow.rows[0].attempts).toBe(1);
    expect(keptRow.rows[0].last_error).toContain("RustFS temporary 503");

    // 3. Orphan function privilege: pramaan_app and PUBLIC cannot execute it
    await expect(
      appPool.query("SELECT * FROM sweeper_find_unreferenced_keys($1::text[])", [
        [failKey],
      ])
    ).rejects.toThrow(/permission denied/i);

    const pubPriv = await adminPool.query<{ has_priv: boolean }>(
      "SELECT has_function_privilege('public', 'sweeper_find_unreferenced_keys(text[])', 'EXECUTE') AS has_priv"
    );
    expect(pubPriv.rows[0].has_priv).toBe(false);

    // 4. Orphan sweep respects grace window and keeps referenced files
    const orphanKey = `shops/${shopAId}/bills/orphan-${Date.now()}.png`;
    const refKey = `shops/${shopAId}/bills/ref-${Date.now()}.png`;
    await apiStorage.putObject(orphanKey, Buffer.from("orphan"), "image/png");
    await apiStorage.putObject(refKey, Buffer.from("referenced"), "image/png");

    await withShopTransaction(appPool, shopAId, async (c) => {
      const b = await c.query<{ id: string }>(
        "INSERT INTO bills (shop_id, status) VALUES ($1, 'uploaded') RETURNING id",
        [shopAId]
      );
      await c.query(
        `INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256)
         VALUES ($1, $2, 1, $3, 'image/png', 10, 'sha_ref')`,
        [shopAId, b.rows[0].id, refKey]
      );
    });

    const sweeper = new FileSweeper(sweeperPool, workerStorage);

    // Files younger than grace window (15 min) are NOT removed
    await sweeper.sweepOrphanedObjects(15 * 60 * 1000, Date.now());
    const youngOrphanUrl = await apiStorage.getSignedReadUrl(orphanKey, 30);
    expect((await fetch(youngOrphanUrl)).status).toBe(200);

    // After grace window passes, orphan is deleted while referenced file survives
    const oldSweep = await sweeper.sweepOrphanedObjects(
      15 * 60 * 1000,
      Date.now() + 20 * 60 * 1000
    );
    expect(oldSweep.deleted).toBeGreaterThanOrEqual(1);

    const orphanUrl = await apiStorage.getSignedReadUrl(orphanKey, 30);
    const refUrl = await apiStorage.getSignedReadUrl(refKey, 30);
    expect((await fetch(orphanUrl)).status).toBe(404);
    expect((await fetch(refUrl)).status).toBe(200);
  });

  it("checks DeleteObjects Errors in both storage providers, keeps partially failed keys in pending_file_deletions, and batches >1000 keys", async () => {
    // 1. Batching >1000 keys (2500 -> 1000, 1000, 500) in both providers
    const keys2500 = Array.from({ length: 2500 }, (_, i) => `shops/s/k-${i}.png`);

    for (const provider of [apiStorage, workerStorage]) {
      const clientObj = (
        provider as unknown as {
          client: { send: (cmd: { input: { Delete: { Objects: Array<{ Key: string }> } } }) => Promise<{ Errors?: Array<{ Key?: string; Code?: string }> }> };
        }
      ).client;
      const origSend = clientObj.send.bind(clientObj);
      const batchSizes: number[] = [];
      clientObj.send = async (cmd) => {
        batchSizes.push(cmd.input.Delete.Objects.length);
        return { Errors: [] };
      };
      try {
        await provider.deleteObjects(keys2500);
      } finally {
        clientObj.send = origSend;
      }
      expect(batchSizes).toEqual([1000, 1000, 500]);
    }

    // 2. Partial DeleteObjects failure throws in both providers
    for (const provider of [apiStorage, workerStorage]) {
      const clientObj = (
        provider as unknown as {
          client: { send: () => Promise<{ Deleted: Array<{ Key: string }>; Errors: Array<{ Key: string; Code: string }> }> };
        }
      ).client;
      const origSend = clientObj.send.bind(clientObj);
      clientObj.send = async () => ({
        Deleted: [{ Key: "k1" }],
        Errors: [{ Key: "k2", Code: "AccessDenied" }],
      });
      try {
        await expect(provider.deleteObjects(["k1", "k2"])).rejects.toThrow(
          /k2:AccessDenied/
        );
      } finally {
        clientObj.send = origSend;
      }
    }

    // 3. Sweeper keeps entry in pending_file_deletions when DeleteObjects returns Errors
    const partialKey = `shops/${shopAId}/bills/partial-fail.png`;
    await withShopTransaction(appPool, shopAId, async (c) => {
      await c.query(
        "INSERT INTO pending_file_deletions (shop_id, storage_key) VALUES ($1, $2)",
        [shopAId, partialKey]
      );
    });

    const workerClientObj = (
      workerStorage as unknown as {
        client: { send: () => Promise<{ Errors: Array<{ Key: string; Code: string }> }> };
      }
    ).client;
    const origWorkerSend = workerClientObj.send.bind(workerClientObj);
    workerClientObj.send = async () => ({
      Errors: [{ Key: partialKey, Code: "InternalError" }],
    });
    try {
      const sweeper = new FileSweeper(sweeperPool, workerStorage);
      const res = await sweeper.sweepPendingDeletions();
      expect(res.failed).toBeGreaterThanOrEqual(1);
    } finally {
      workerClientObj.send = origWorkerSend;
    }

    const row = await sweeperPool.query<{ attempts: number; last_error: string }>(
      "SELECT attempts, last_error FROM pending_file_deletions WHERE storage_key = $1",
      [partialKey]
    );
    expect(row.rows[0].attempts).toBe(1);
    expect(row.rows[0].last_error).toContain(`${partialKey}:InternalError`);
  });

  it("Phase 4(b): renders PDF pages to PNG, resizes images <=2048px, protects derived pages from orphan sweep, deletes them with bill/account, and enforces RLS", async () => {
    // 1. Minimal valid 2-page PDF
    const objs = [
      `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`,
      `2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n`,
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] >>\nendobj\n`,
      `4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] >>\nendobj\n`,
    ];
    let pdfBody = "%PDF-1.4\n";
    const offsets = [0];
    for (const o of objs) {
      offsets.push(Buffer.byteLength(pdfBody, "utf8"));
      pdfBody += o;
    }
    const xrefPos = Buffer.byteLength(pdfBody, "utf8");
    pdfBody += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objs.length; i += 1) {
      pdfBody += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    }
    pdfBody += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    const pdfBuf = Buffer.from(pdfBody, "utf8");

    const pdfForm = new FormData();
    pdfForm.append(
      "files",
      new Blob([Uint8Array.from(pdfBuf)], { type: "application/pdf" }),
      "two-pages.pdf"
    );
    const pdfUpload = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: pdfForm,
    });
    expect(pdfUpload.status).toBe(201);
    const pdfBillId = ((await pdfUpload.json()) as { bill: { id: string } }).bill.id;

    type DetailWithRendered = {
      bill: { status: string };
      renderedPages: Array<{
        page: number;
        width: number;
        height: number;
        signedUrl: string;
      }>;
    };
    let pdfDetail: DetailWithRendered | undefined;
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${pdfBillId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const j = (await r.json()) as DetailWithRendered;
      if (j.bill.status === "needs_review") {
        pdfDetail = j;
        break;
      }
      await new Promise((res) => setTimeout(res, 150));
    }
    expect(pdfDetail).toBeDefined();
    expect(pdfDetail!.renderedPages.length).toBe(2);
    expect(pdfDetail!.renderedPages[0].width).toBeLessThanOrEqual(2048);
    expect(pdfDetail!.renderedPages[0].height).toBeLessThanOrEqual(2048);
    const renderedUrl1 = pdfDetail!.renderedPages[0].signedUrl;
    const renderedUrl2 = pdfDetail!.renderedPages[1].signedUrl;
    expect((await fetch(renderedUrl1)).status).toBe(200);
    expect((await fetch(renderedUrl2)).status).toBe(200);

    // 2. Oversized image (3000 x 1500) is resized down to <= 2048px
    const largeImg = await sharp({
      create: {
        width: 3000,
        height: 1500,
        channels: 3,
        background: { r: 240, g: 240, b: 240 },
      },
    })
      .png()
      .toBuffer();
    const imgForm = new FormData();
    imgForm.append(
      "files",
      new Blob([Uint8Array.from(largeImg)], { type: "image/png" }),
      "large.png"
    );
    const imgUpload = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: imgForm,
    });
    expect(imgUpload.status).toBe(201);
    const imgBillId = ((await imgUpload.json()) as { bill: { id: string } }).bill.id;

    let imgDetail: DetailWithRendered | undefined;
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${imgBillId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const j = (await r.json()) as DetailWithRendered;
      if (j.bill.status === "needs_review") {
        imgDetail = j;
        break;
      }
      await new Promise((res) => setTimeout(res, 150));
    }
    expect(imgDetail).toBeDefined();
    expect(imgDetail!.renderedPages[0].width).toBe(2048);
    expect(imgDetail!.renderedPages[0].height).toBe(1024);

    // 3. Cross-shop RLS blocks Shop B from seeing Shop A's bill_rendered_pages or corrections
    const crossDetail = await fetch(`${baseUrl}/v1/bills/${pdfBillId}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(crossDetail.status).toBe(404);

    // 4. Orphan sweep past grace window MUST NOT delete derived pages while bill exists
    const sweeper = new FileSweeper(sweeperPool, workerStorage);
    await sweeper.sweepOrphanedObjects(
      15 * 60 * 1000,
      Date.now() + 20 * 60 * 1000
    );
    expect((await fetch(renderedUrl1)).status).toBe(200);
    expect((await fetch(renderedUrl2)).status).toBe(200);

    // 5. Deleting the PDF bill queues 1 original + 2 derived pages = 3 keys, and sweeper removes them from storage
    const delPdf = await fetch(`${baseUrl}/v1/bills/${pdfBillId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(delPdf.status).toBe(200);
    expect(
      ((await delPdf.json()) as { queuedFileDeletions: number })
        .queuedFileDeletions
    ).toBe(3);

    await sweeper.sweepPendingDeletions();
    expect((await fetch(renderedUrl1)).status).toBe(404);
    expect((await fetch(renderedUrl2)).status).toBe(404);

    // 6. Deleting a shop account also queues & deletes its derived rendered pages
    const acctSignup = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "acct-derived@kirana.in",
        password: "StrongPassword123!",
        shopName: "Derived Acct Kirana",
        sector: "kirana",
      }),
    });
    const acctBody = (await acctSignup.json()) as { accessToken: string };
    const acctForm = new FormData();
    acctForm.append(
      "files",
      new Blob([Uint8Array.from(await makeSharpPng(6))], { type: "image/png" }),
      "acct.png"
    );
    const acctUp = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${acctBody.accessToken}` },
      body: acctForm,
    });
    const acctBillId = ((await acctUp.json()) as { bill: { id: string } }).bill.id;

    let acctRenderedUrl = "";
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${acctBillId}`, {
        headers: { Authorization: `Bearer ${acctBody.accessToken}` },
      });
      const j = (await r.json()) as DetailWithRendered;
      if (j.bill.status === "needs_review") {
        acctRenderedUrl = j.renderedPages[0].signedUrl;
        break;
      }
      await new Promise((res) => setTimeout(res, 150));
    }
    expect(acctRenderedUrl).toBeTruthy();

    const delAcct = await fetch(`${baseUrl}/v1/account`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${acctBody.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        password: "StrongPassword123!",
        confirm: "DELETE",
      }),
    });
    expect(delAcct.status).toBe(204);

    await sweeper.sweepPendingDeletions();
    expect((await fetch(acctRenderedUrl)).status).toBe(404);
  }, 15_000);

  it("Phase 4(b) fixes: unique run keys protect overlapping runs, duplicate reuse creates rendered pages & preserves non-mock flag, and huge PDFs render capped with visible text", async () => {
    // 1. Huge PDF MediaBox [0 0 10000 10000] renders <= 2048px, and text PDF renders non-blank
    const textPdfObjs = [
      `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`,
      `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n`,
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10000 10000] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
      `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`,
      `5 0 obj\n<< /Length 58 >>\nstream\nBT /F1 600 Tf 1000 5000 Td (PRAMAAN BILL 123) Tj ET\nendstream\nendobj\n`,
    ];
    let body = "%PDF-1.4\n";
    const offs = [0];
    for (const o of textPdfObjs) {
      offs.push(Buffer.byteLength(body, "utf8"));
      body += o;
    }
    const xref = Buffer.byteLength(body, "utf8");
    body += `xref\n0 ${textPdfObjs.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= textPdfObjs.length; i += 1) {
      body += `${String(offs[i]).padStart(10, "0")} 00000 n \n`;
    }
    body += `trailer\n<< /Size ${textPdfObjs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

    const renderedHuge = await renderBillFilesToPngPages([
      { mimeType: "application/pdf", bytes: Buffer.from(body, "utf8") },
    ]);
    expect(renderedHuge.length).toBe(1);
    expect(renderedHuge[0].width).toBeLessThanOrEqual(2048);
    expect(renderedHuge[0].height).toBeLessThanOrEqual(2048);
    // Must contain dark ink pixels (not blank white)
    const { data: rawPx } = await sharp(renderedHuge[0].buffer)
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let darkPixels = 0;
    for (let i = 0; i < rawPx.length; i += 1) {
      if (rawPx[i] < 180) darkPixels += 1;
    }
    expect(darkPixels).toBeGreaterThan(50);

    // 2. Overlapping run cleanup does NOT delete first run's recorded bill_rendered_pages
    const png = await makeSharpPng(7);
    const upForm = new FormData();
    upForm.append(
      "files",
      new Blob([Uint8Array.from(png)], { type: "image/png" }),
      "overlap.png"
    );
    const upRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: upForm,
    });
    const overlapBillId = ((await upRes.json()) as { bill: { id: string } }).bill.id;

    let firstUrl = "";
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${overlapBillId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const j = (await r.json()) as {
        bill: { status: string };
        renderedPages: Array<{ signedUrl: string }>;
      };
      if (j.bill.status === "needs_review") {
        firstUrl = j.renderedPages[0]?.signedUrl ?? "";
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(firstUrl).toBeTruthy();

    // Simulate an overlapping second run that was claimed while uploaded, then finds bill already needs_review
    await withShopTransaction(appPool, shopAId, async (c) => {
      await c.query("UPDATE bills SET status = 'processing' WHERE id = $1", [
        overlapBillId,
      ]);
    });
    const overlappingStorage: WorkerStorageProvider = {
      putObject: workerStorage.putObject.bind(workerStorage),
      getObject: async (key) => {
        const b = await workerStorage.getObject(key);
        // First run finishes right before second run commits
        await withShopTransaction(appPool, shopAId, async (c) => {
          await c.query("UPDATE bills SET status = 'needs_review' WHERE id = $1", [
            overlapBillId,
          ]);
        });
        return b;
      },
      listObjects: workerStorage.listObjects.bind(workerStorage),
      deleteObjects: workerStorage.deleteObjects.bind(workerStorage),
      close: workerStorage.close.bind(workerStorage),
    };
    const overlapRes = await processExtractBillJob({
      pool: appPool,
      storage: overlappingStorage,
      data: { shopId: shopAId, billId: overlapBillId },
    });
    expect(overlapRes).toEqual({ outcome: "skipped", reason: "protected" });
    // First run's recorded image must STILL be intact!
    expect((await fetch(firstUrl)).status).toBe(200);

    // 3. Duplicate reuse creates renderedPages AND copies isMock=false from non-mock source run
    await withShopTransaction(appPool, shopAId, async (c) => {
      await c.query(
        `INSERT INTO extraction_runs (shop_id, bill_id, model, prompt_version, parser_version, raw_output, status)
         VALUES ($1, $2, 'gemini-3.5-flash-lite', 'v1', 'v2', '{"isMock":false}'::jsonb, 'ok')`,
        [shopAId, overlapBillId]
      );
    });
    const dupForm = new FormData();
    dupForm.append(
      "files",
      new Blob([Uint8Array.from(png)], { type: "image/png" }),
      "overlap-dup.png"
    );
    dupForm.append("confirmDuplicate", "true");
    const dupUp = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: dupForm,
    });
    expect(dupUp.status).toBe(201);
    const dupId = ((await dupUp.json()) as { bill: { id: string } }).bill.id;

    let dupDetail:
      | {
          bill: { status: string };
          renderedPages: Array<{ signedUrl: string }>;
        }
      | undefined;
    for (let i = 0; i < 40; i += 1) {
      const r = await fetch(`${baseUrl}/v1/bills/${dupId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      const j = (await r.json()) as NonNullable<typeof dupDetail>;
      if (j.bill.status === "needs_review") {
        dupDetail = j;
        break;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(dupDetail).toBeDefined();
    expect(dupDetail!.renderedPages.length).toBe(1);
    expect((await fetch(dupDetail!.renderedPages[0].signedUrl)).status).toBe(200);

    const dupRun = await withShopTransaction(appPool, shopAId, async (c) => {
      const r = await c.query<{ raw_output: { isMock: boolean } }>(
        "SELECT raw_output FROM extraction_runs WHERE bill_id = $1 ORDER BY created_at DESC LIMIT 1",
        [dupId]
      );
      return r.rows[0].raw_output;
    });
    expect(dupRun.isMock).toBe(false);
  }, 15_000);

  it("isolates test queue names so a running dev worker on 'extract-bill' cannot consume test jobs", async () => {
    expect(jobQueue.queueName).toBe(testQueueName);
    expect(jobQueue.queueName).not.toBe("extract-bill");

    const devWorkerConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    let devWorkerConsumed = 0;
    const simulatedDevWorker = new Worker<ExtractBillJobData>(
      "extract-bill",
      async () => {
        devWorkerConsumed += 1;
        throw new Error("Dev worker should never receive test jobs");
      },
      { connection: devWorkerConn, concurrency: 1 }
    );

    try {
      const png = await makeSharpPng(9);
      const form = new FormData();
      form.append(
        "files",
        new Blob([Uint8Array.from(png)], { type: "image/png" }),
        "isolated-queue.png"
      );
      const up = await fetch(`${baseUrl}/v1/bills`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
        body: form,
      });
      expect(up.status).toBe(201);
      const billId = ((await up.json()) as { bill: { id: string } }).bill.id;

      let status = "";
      for (let i = 0; i < 40; i += 1) {
        const d = await fetch(`${baseUrl}/v1/bills/${billId}`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        });
        status = ((await d.json()) as { bill: { status: string } }).bill.status;
        if (status === "needs_review") break;
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(status).toBe("needs_review");
      expect(devWorkerConsumed).toBe(0);
    } finally {
      await simulatedDevWorker.close();
      await devWorkerConn.quit();
    }
  });
});
