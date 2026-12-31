import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool } from "../src/db/pool.js";
import { BullMqBillJobQueue } from "../src/modules/bills/queue.js";
import { S3StorageProvider } from "../src/storage/provider.js";

const TEST_ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ??
  "postgres://postgres:postgres@localhost:5433/pramaan_test";
const TEST_APP_PASSWORD =
  process.env.TEST_PRAMAAN_APP_PASSWORD ?? "pramaan_app_test_pw";
const TEST_APP_URL =
  process.env.TEST_DATABASE_URL ??
  `postgres://pramaan_app:${encodeURIComponent(TEST_APP_PASSWORD)}@localhost:5433/pramaan_test`;
const TEST_S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://localhost:9000";
const TEST_REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing destructive reset on non-test database "${dbName}"`);
  }
}

function extractRefreshCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("Expected set-cookie header");
  const match = setCookie.match(/pramaan_refresh=([^;]+)/);
  if (!match) throw new Error(`Missing pramaan_refresh in ${setCookie}`);
  return `pramaan_refresh=${match[1]}`;
}

describe("Phase 10(b): Security Headers, Refresh & Export Rate Limits, and Safe Download Headers", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let storage: S3StorageProvider;
  let jobQueue: BullMqBillJobQueue;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl = "";
  let config: AppConfig;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    assertTestDatabaseName(TEST_ADMIN_URL);
    adminPool = new pg.Pool({ connectionString: TEST_ADMIN_URL });

    await adminPool.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT ALL ON SCHEMA public TO postgres;
    `);
    await runMigrations(TEST_ADMIN_URL, TEST_APP_PASSWORD);
    appPool = createAppPool(TEST_APP_URL);

    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
      REDIS_URL: TEST_REDIS_URL,
      S3_ENDPOINT: TEST_S3_ENDPOINT,
      S3_BUCKET: "pramaan-bills",
      S3_ACCESS_KEY: process.env.S3_ACCESS_KEY ?? "rustfsadmin",
      S3_SECRET_KEY: process.env.S3_SECRET_KEY ?? "rustfsadmin",
    });

    storage = new S3StorageProvider({
      endpoint: config.s3Endpoint,
      region: config.s3Region,
      bucket: config.s3Bucket,
      accessKeyId: config.s3AccessKey,
      secretAccessKey: config.s3SecretKey,
    });
    await storage.ensureBucket();

    jobQueue = new BullMqBillJobQueue(
      config.redisUrl,
      `extract-bill-sec-${Date.now()}`
    );

    const app = createApp({
      pool: appPool,
      config,
      storage,
      jobQueue,
      authRateLimit: { windowMs: 60_000, maxAttempts: 20, maxRefreshAttempts: 2 },
      exportRateLimit: { windowMs: 60_000, maxAttempts: 3 },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (createdKeys.length > 0 && storage) {
      await storage.deleteObjects(createdKeys).catch(() => {});
    }
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await jobQueue?.close();
    await storage?.close();
    await appPool?.end();
    await adminPool?.end();
  });

  it("sets strict security headers without blocking S3 bill images or fonts", async () => {
    const res = await fetch(`${baseUrl}/v1/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-powered-by")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-site");

    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("font-src 'self' data:");
    expect(csp).toContain(`img-src 'self' data: blob: ${new URL(TEST_S3_ENDPOINT).origin}`);
  });

  it("enforces rate limits on /v1/auth/refresh", async () => {
    const signup = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "sec-refresh@example.com",
        password: "Password123!",
        shopName: "Refresh Sec Shop",
        sector: "kirana",
      }),
    });
    expect(signup.status).toBe(201);
    let cookie = extractRefreshCookie(signup);

    const r1 = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "X-Requested-With": "XMLHttpRequest",
        Origin: "http://localhost:3000",
      },
    });
    expect(r1.status).toBe(200);
    cookie = extractRefreshCookie(r1);

    const r2 = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "X-Requested-With": "XMLHttpRequest",
        Origin: "http://localhost:3000",
      },
    });
    expect(r2.status).toBe(200);
    cookie = extractRefreshCookie(r2);

    const r3 = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "X-Requested-With": "XMLHttpRequest",
        Origin: "http://localhost:3000",
      },
    });
    expect(r3.status).toBe(429);
  });

  it("enforces rate limits and safe download headers on exports and S3 signed URLs", async () => {
    const signup = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "sec-export@example.com",
        password: "Password123!",
        shopName: "Export Sec Shop",
        sector: "kirana",
      }),
    });
    expect(signup.status).toBe(201);
    const { accessToken } = (await signup.json()) as { accessToken: string };

    // Test RustFS signed URL pins safe ResponseContentType & ResponseContentDisposition
    const pngKey = `shops/sec-test/${Date.now()}-sample.png`;
    createdKeys.push(pngKey);
    await storage.putObject(pngKey, Buffer.from("89504e470d0a1a0a", "hex"), "image/png");

    const signedImgUrl = await storage.getSignedReadUrl(pngKey, 60, {
      contentType: "image/png",
      disposition: "inline",
      filename: 'bill"1.png',
    });
    const s3ImgRes = await fetch(signedImgUrl);
    expect(s3ImgRes.status).toBe(200);
    expect(s3ImgRes.headers.get("content-type")).toBe("image/png");
    expect(s3ImgRes.headers.get("content-disposition")).toBe('inline; filename="bill_1.png"');

    // Unsafe MIME like text/html must be forced to application/octet-stream
    const unsafeSignedUrl = await storage.getSignedReadUrl(pngKey, 60, {
      contentType: "text/html",
      disposition: "attachment",
      filename: "evil.html",
    });
    const s3UnsafeRes = await fetch(unsafeSignedUrl);
    expect(s3UnsafeRes.status).toBe(200);
    expect(s3UnsafeRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(s3UnsafeRes.headers.get("content-disposition")).toBe('attachment; filename="evil.html"');

    // CSV & ZIP export headers + export rate limiting (max 3 per window)
    const exp1 = await fetch(`${baseUrl}/v1/exports/bills.csv`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(exp1.status).toBe(200);
    expect(exp1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(exp1.headers.get("cache-control")).toBe("no-store");
    expect(exp1.headers.get("content-disposition")).toBe('attachment; filename="pramaan-bills.csv"');

    const exp2 = await fetch(`${baseUrl}/v1/exports/items.csv`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(exp2.status).toBe(200);
    expect(exp2.headers.get("x-content-type-options")).toBe("nosniff");
    expect(exp2.headers.get("cache-control")).toBe("no-store");

    const exp3 = await fetch(`${baseUrl}/v1/exports/bills.zip`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(exp3.status).toBe(200);
    expect(exp3.headers.get("x-content-type-options")).toBe("nosniff");
    expect(exp3.headers.get("cache-control")).toBe("no-store");
    expect(exp3.headers.get("content-disposition")).toBe('attachment; filename="pramaan-bills.zip"');

    const exp4 = await fetch(`${baseUrl}/v1/exports/bills.csv`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(exp4.status).toBe(429);
  });
});
