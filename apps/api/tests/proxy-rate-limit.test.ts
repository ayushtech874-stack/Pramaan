import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool } from "../src/db/pool.js";

const TEST_ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ??
  "postgres://postgres:postgres@localhost:5433/pramaan_test";
const TEST_APP_PASSWORD =
  process.env.TEST_PRAMAAN_APP_PASSWORD ?? "pramaan_app_test_pw";
const TEST_APP_URL =
  process.env.TEST_DATABASE_URL ??
  `postgres://pramaan_app:${encodeURIComponent(TEST_APP_PASSWORD)}@localhost:5433/pramaan_test`;

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing destructive reset on non-test database "${dbName}"`);
  }
}

describe("Phase 4(a): Proxy Trust & Per-Client-IP Rate Limiting", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let directServer: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let directUrl: string;
  let proxiedServer: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let proxiedUrl: string;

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

    const directConfig = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
    });
    expect(directConfig.trustProxy).toBe(0);

    const directApp = createApp({
      pool: appPool,
      config: directConfig,
      authRateLimit: { windowMs: 60_000, maxAttempts: 2 },
    });

    await new Promise<void>((resolve) => {
      directServer = directApp.listen(0, "127.0.0.1", () => {
        const addr = directServer.address() as AddressInfo;
        directUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const proxiedConfig = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
      TRUST_PROXY: "1",
    });
    expect(proxiedConfig.trustProxy).toBe(1);

    const proxiedApp = createApp({
      pool: appPool,
      config: proxiedConfig,
      authRateLimit: { windowMs: 60_000, maxAttempts: 2 },
    });

    await new Promise<void>((resolve) => {
      proxiedServer = proxiedApp.listen(0, "127.0.0.1", () => {
        const addr = proxiedServer.address() as AddressInfo;
        proxiedUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (directServer) {
      await new Promise<void>((resolve, reject) => {
        directServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
    if (proxiedServer) {
      await new Promise<void>((resolve, reject) => {
        proxiedServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await appPool?.end();
    await adminPool?.end();
  });

  it("ignores faked X-Forwarded-For headers when TRUST_PROXY is off (default 0)", async () => {
    const attemptDirect = (fakeIp: string) =>
      fetch(`${directUrl}/v1/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": fakeIp,
        },
        body: JSON.stringify({
          email: "nobody@kirana.in",
          password: "WrongPassword123!",
        }),
      });

    expect((await attemptDirect("10.0.0.1")).status).toBe(401);
    expect((await attemptDirect("10.0.0.2")).status).toBe(401);
    // Changing X-Forwarded-For does NOT bypass the limit when TRUST_PROXY=0
    expect((await attemptDirect("10.0.0.3")).status).toBe(429);
  });

  it("rate limits by X-Forwarded-For client IP when TRUST_PROXY=1 behind a known proxy", async () => {
    const attemptProxied = (ip: string) =>
      fetch(`${proxiedUrl}/v1/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": ip,
        },
        body: JSON.stringify({
          email: "nobody@kirana.in",
          password: "WrongPassword123!",
        }),
      });

    // Client A exhausts its 2-attempt limit
    expect((await attemptProxied("10.0.0.1")).status).toBe(401);
    expect((await attemptProxied("10.0.0.1")).status).toBe(401);
    expect((await attemptProxied("10.0.0.1")).status).toBe(429);

    // Client B behind the same proxy still gets its own fresh bucket
    expect((await attemptProxied("10.0.0.2")).status).toBe(401);
  });
});
