import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool, withShopTransaction } from "../src/db/pool.js";
import type { BillJobQueue } from "../src/modules/bills/queue.js";
import type { StorageProvider } from "../src/storage/provider.js";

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

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing destructive reset on non-test database "${dbName}"`);
  }
}

const dummyStorage: StorageProvider = {
  ensureBucket: async () => undefined,
  putObject: async () => undefined,
  getObject: async () => Buffer.alloc(0),
  getSignedReadUrl: async (key) => `http://localhost:9000/signed/${key}`,
  listObjects: async () => [],
  deleteObjects: async () => undefined,
  close: async () => undefined,
};

const dummyQueue: BillJobQueue = {
  enqueueExtractBill: async () => undefined,
  close: async () => undefined,
};

describe("Phase 6(a): History Filters, Owner-Only Spend Reports & CSV Export", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let devServer: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let devUrl: string;
  let prodServer: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let prodUrl: string;
  let ownerTokenA: string;
  let staffTokenA: string;
  let shopAId: string;
  let userAId: string;
  let ownerTokenB: string;

  beforeAll(async () => {
    assertTestDatabaseName(TEST_ADMIN_URL);
    adminPool = new pg.Pool({ connectionString: TEST_ADMIN_URL });

    await adminPool.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT ALL ON SCHEMA public TO postgres;
    `);
    await runMigrations(TEST_ADMIN_URL, TEST_APP_PASSWORD, TEST_SWEEPER_PASSWORD);
    appPool = createAppPool(TEST_APP_URL);

    const devConfig = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
    });

    const prodConfig = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "https://pramaan.example.com",
      COOKIE_SECURE: "true",
      S3_ACCESS_KEY: "prod-access-key",
      S3_SECRET_KEY: "prod-secret-key",
    });

    devServer = await new Promise((resolve) => {
      const s = createApp({
        pool: appPool,
        config: devConfig,
        storage: dummyStorage,
        jobQueue: dummyQueue,
        authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
      }).listen(0, "127.0.0.1", () => {
        devUrl = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
        resolve(s);
      });
    });

    prodServer = await new Promise((resolve) => {
      const s = createApp({
        pool: appPool,
        config: prodConfig,
        storage: dummyStorage,
        jobQueue: dummyQueue,
        authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
      }).listen(0, "127.0.0.1", () => {
        prodUrl = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
        resolve(s);
      });
    });

    const signupA = await fetch(`${devUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "rep-owner-a@kirana.in",
        password: "StrongPassword123!",
        shopName: "Report Kirana A",
        sector: "kirana",
      }),
    });
    const bodyA = (await signupA.json()) as {
      accessToken: string;
      user: { id: string; shopId: string };
    };
    ownerTokenA = bodyA.accessToken;
    userAId = bodyA.user.id;
    shopAId = bodyA.user.shopId;

    // Add a staff member in Shop A and log them in
    await fetch(`${devUrl}/v1/members`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerTokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: "rep-staff-a@kirana.in",
        temporaryPassword: "TempPassword123!",
      }),
    });
    const staffLogin = await fetch(`${devUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "rep-staff-a@kirana.in",
        password: "TempPassword123!",
      }),
    });
    const tempStaffTok = ((await staffLogin.json()) as { accessToken: string }).accessToken;
    const chgRes = await fetch(`${devUrl}/v1/auth/change-password`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tempStaffTok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        currentPassword: "TempPassword123!",
        newPassword: "StaffStrongPassword123!",
      }),
    });
    staffTokenA = ((await chgRes.json()) as { accessToken: string }).accessToken;

    const signupB = await fetch(`${devUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "rep-owner-b@kirana.in",
        password: "StrongPassword123!",
        shopName: "Report Kirana B",
        sector: "kirana",
      }),
    });
    ownerTokenB = ((await signupB.json()) as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    if (devServer) await new Promise<void>((r) => devServer.close(() => r()));
    if (prodServer) await new Promise<void>((r) => prodServer.close(() => r()));
    await appPool?.end();
    await adminPool?.end();
  });

  it("enforces owner-only access (staff gets 403), cross-shop isolation, prod mock exclusion, and reconciled spend warnings", async () => {
    await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const sup = await c.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name) VALUES ($1, '=CMD|\"/C calc\"!A0 किराना') RETURNING id",
          [shopAId]
        );
        // 1. Real approved bill in 2026-12 with negative round_off (-0.50) and no taxable amount
        const b1 = await c.query<{ id: string }>(
          `INSERT INTO bills (
             shop_id, supplier_id, number, bill_date, taxable, cgst, sgst, igst, other, round_off, total,
             status, created_by, approved_by, approved_at
           ) VALUES (
             $1, $2, '+SUM(1,2)', '2026-12-10', NULL, 5.00, 5.00, 0.00, 0.00, -0.50, 109.50,
             'approved', $3, $3, now()
           ) RETURNING id`,
          [shopAId, sup.rows[0].id, userAId]
        );
        await c.query(
          `INSERT INTO line_items (shop_id, bill_id, row_index, raw_name, quantity, rate, amount)
           VALUES ($1, $2, 0, 'Sugar 2kg', 2, 50.00, 100.00)`,
          [shopAId, b1.rows[0].id]
        );
        await c.query(
          `INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256)
           VALUES ($1, $2, 1, $3, 'image/png', 100, 'abc')`,
          [shopAId, b1.rows[0].id, `shops/${shopAId}/bills/${b1.rows[0].id}/p1.png`]
        );

        // 2. Mock approved bill in 2026-12 (must be excluded in production!)
        const bMock = await c.query<{ id: string }>(
          `INSERT INTO bills (
             shop_id, supplier_id, number, bill_date, taxable, total, status, created_by, approved_by, approved_at
           ) VALUES (
             $1, $2, 'MOCK-DEC', '2026-12-12', 500.00, 500.00, 'approved', $3, $3, now()
           ) RETURNING id`,
          [shopAId, sup.rows[0].id, userAId]
        );
        await c.query(
          `INSERT INTO extraction_runs (shop_id, bill_id, model, prompt_version, parser_version, raw_output, status)
           VALUES ($1, $2, 'mock-phase3', 'v1', 'v2', '{"isMock":true}', 'ok')`,
          [shopAId, bMock.rows[0].id]
        );

        // 3. Undated approved bill & missing-total approved bill
        await c.query(
          `INSERT INTO bills (shop_id, number, bill_date, total, status, created_by, approved_by, approved_at)
           VALUES ($1, 'UNDATED-1', NULL, 200.00, 'approved', $2, $2, now())`,
          [shopAId, userAId]
        );
        await c.query(
          `INSERT INTO bills (shop_id, number, bill_date, total, status, created_by, approved_by, approved_at)
           VALUES ($1, 'NOTOTAL-1', '2026-12-18', NULL, 'approved', $2, $2, now())`,
          [shopAId, userAId]
        );

        // 4. Unapproved bill (needs_review) must NEVER be counted in spend
        await c.query(
          `INSERT INTO bills (shop_id, number, bill_date, total, status, created_by)
           VALUES ($1, 'PENDING-1', '2026-12-19', 999.00, 'needs_review', $2)`,
          [shopAId, userAId]
        );
      },
      userAId
    );

    // Staff gets 403 on spend & CSV export
    const staffSpend = await fetch(`${devUrl}/v1/reports/spend?month=2026-12`, {
      headers: { Authorization: `Bearer ${staffTokenA}` },
    });
    expect(staffSpend.status).toBe(403);

    const staffCsv = await fetch(`${devUrl}/v1/exports/bills.csv`, {
      headers: { Authorization: `Bearer ${staffTokenA}` },
    });
    expect(staffCsv.status).toBe(403);

    // Owner spend in production excludes mock bill (grandTotal = 109.50, not 609.50)
    const prodSpend = await fetch(`${prodUrl}/v1/reports/spend?month=2026-12`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(prodSpend.status).toBe(200);
    const prodJson = (await prodSpend.json()) as {
      summary: {
        itemSpend: string;
        taxTotal: string;
        roundOff: string;
        grandTotal: string;
        unexplainedDifference: string;
      };
      warnings: {
        undatedApprovedCount: number;
        missingTotalApprovedCount: number;
        includesMockData: boolean;
      };
    };
    expect(prodJson.summary.itemSpend).toBe("100.00");
    expect(prodJson.summary.taxTotal).toBe("10.00");
    expect(prodJson.summary.roundOff).toBe("-0.50");
    expect(prodJson.summary.grandTotal).toBe("109.50");
    expect(prodJson.summary.unexplainedDifference).toBe("0.00");
    expect(prodJson.warnings.undatedApprovedCount).toBe(1);
    expect(prodJson.warnings.missingTotalApprovedCount).toBe(1);
    expect(prodJson.warnings.includesMockData).toBe(false);

    // Paginated GET /v1/bills (limit=1 returns 1 bill, total=5, with original_image_url)
    const page1 = await fetch(`${devUrl}/v1/bills?status=approved&limit=1&offset=0`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(page1.status).toBe(200);
    const page1Json = (await page1.json()) as {
      bills: Array<{ original_image_url: string | null }>;
      pagination: { total: number; limit: number; offset: number };
    };
    expect(page1Json.bills).toHaveLength(1);
    expect(page1Json.pagination.total).toBe(4);

    // Search filter + original_image_url
    const filteredList = await fetch(`${devUrl}/v1/bills?q=%2BSUM`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    const filteredJson = (await filteredList.json()) as {
      bills: Array<{ number: string; original_image_url: string | null }>;
    };
    expect(filteredJson.bills).toHaveLength(1);
    expect(filteredJson.bills[0].original_image_url).toContain("http://localhost:9000/signed/");

    // CSV export includes ALL filtered bills (not paginated!), UTF-8 BOM, is_mock column,
    // formula guard on text cells ('=CMD..., '+SUM...), and leaves negative numeric -0.50 untouched!
    const csvRes = await fetch(`${devUrl}/v1/exports/bills.csv?status=approved`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(csvRes.status).toBe(200);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    expect(csvBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const csvText = csvBuf.subarray(3).toString("utf8");
    expect(csvText).toContain("is_mock");
    expect(csvText).toContain("'+SUM(1,2)");
    expect(csvText).toContain("'=CMD|");
    expect(csvText).toContain("किराना");
    // Negative round-off must stay -0.50, NOT '-0.50
    expect(csvText).toContain(",-0.50,109.50,false");
    expect(csvText).not.toContain(",'-0.50,");
    // All 4 approved bills present in CSV (header + 4 rows)
    expect(csvText.trim().split(/\r?\n/)).toHaveLength(5);

    // Leading tab or carriage return followed by ordinary text must ALSO be guarded
    const tabBillId = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const b = await c.query<{ id: string }>(
          `INSERT INTO bills (shop_id, number, bill_date, total, status, created_by)
           VALUES ($1, E'\tHello', '2026-12-20', 10.00, 'approved', $2)
           RETURNING id`,
          [shopAId, userAId]
        );
        return b.rows[0].id;
      },
      userAId
    );
    const tabCsv = await fetch(`${devUrl}/v1/exports/bills.csv?q=Hello`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    const tabCsvText = Buffer.from(await tabCsv.arrayBuffer()).subarray(3).toString("utf8");
    expect(tabCsvText).toContain(`'\tHello`);
    expect(tabCsvText).toContain(tabBillId);

    // Cross-shop isolation: Shop B sees 0 bills, 0.00 spend, and header-only CSV
    const bSpend = await fetch(`${devUrl}/v1/reports/spend?month=2026-12`, {
      headers: { Authorization: `Bearer ${ownerTokenB}` },
    });
    const bSpendJson = (await bSpend.json()) as { summary: { grandTotal: string } };
    expect(bSpendJson.summary.grandTotal).toBe("0.00");

    const bCsv = await fetch(`${devUrl}/v1/exports/bills.csv`, {
      headers: { Authorization: `Bearer ${ownerTokenB}` },
    });
    const bCsvText = await bCsv.text();
    expect(bCsvText.trim().split(/\r?\n/)).toHaveLength(1);
  });
});
