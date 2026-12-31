import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool, withShopTransaction } from "../src/db/pool.js";
import type { BillJobQueue } from "../src/modules/bills/queue.js";
import { makeSafeBillCsvFilename } from "../src/modules/reports/exports.js";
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

/**
 * Minimal ZIP reader for test verification: parses local file headers & inflates UTF-8 entries.
 */
function readZipEntries(zipBuf: Buffer): Array<{ filename: string; content: string }> {
  const entries: Array<{ filename: string; content: string }> = [];
  let offset = 0;
  while (offset + 4 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const filename = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const compressed = zipBuf.subarray(dataStart, dataStart + compSize);
    const content = zlib.inflateRawSync(compressed).toString("utf8");
    entries.push({ filename, content });
    offset = dataStart + compSize;
  }
  return entries;
}

describe("Phase 7(b): Full Bill Display, Item Count & Per-Bill / All-Items / ZIP Exports", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl: string;
  let ownerTokenA: string;
  let staffTokenA: string;
  let ownerTokenB: string;
  let shopAId: string;
  let userAId: string;
  const shopABillIds: string[] = [];
  let hindiBillId: string;
  let emptyBillId: string;
  let synDemoBillId: string;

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

    const cfg = loadConfig({
      NODE_ENV: "test",
      PORT: "4000",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-access-secret-with-at-least-32-chars",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
    });

    const app = createApp({
      pool: appPool,
      config: cfg,
      storage: dummyStorage,
      jobQueue: dummyQueue,
      authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
      uploadRateLimit: { windowMs: 60_000, maxAttempts: 100 },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // Signup Shop A + Staff A + Shop B
    const sA = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "exp-owner-a@test.local",
        password: "Password123!",
        shopName: "Export Kirana A",
        sector: "kirana",
      }),
    });
    const jA = (await sA.json()) as {
      accessToken: string;
      user: { id: string; shopId: string };
    };
    ownerTokenA = jA.accessToken;
    shopAId = jA.user.shopId;
    userAId = jA.user.id;

    await fetch(`${baseUrl}/v1/members`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerTokenA}`,
      },
      body: JSON.stringify({
        email: "exp-staff-a@test.local",
        temporaryPassword: "StaffTempPassword123!",
      }),
    });
    const loginStaff = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "exp-staff-a@test.local",
        password: "StaffTempPassword123!",
      }),
    });
    const stJson = (await loginStaff.json()) as { accessToken: string };
    await fetch(`${baseUrl}/v1/auth/change-password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${stJson.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: "StaffTempPassword123!",
        newPassword: "StaffNewPassword123!",
      }),
    });
    const reloginStaff = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "exp-staff-a@test.local",
        password: "StaffNewPassword123!",
      }),
    });
    staffTokenA = ((await reloginStaff.json()) as { accessToken: string }).accessToken;

    const sB = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "exp-owner-b@test.local",
        password: "Password123!",
        shopName: "Export Kirana B",
        sector: "kirana",
      }),
    });
    ownerTokenB = ((await sB.json()) as { accessToken: string }).accessToken;

    // Seed 10 bills in Shop A:
    // - #1: Hindi supplier + Hindi item + formula-like text + negative round_off + batch/expiry
    // - #2: Empty bill with 0 items
    // - #3: Synthetic demo bill with product & category match
    // - #4..#10: 7 varied bills (colliding numbers, special chars)
    await withShopTransaction(appPool, shopAId, async (c) => {
      const cat = await c.query<{ id: string }>(
        "SELECT id FROM categories WHERE shop_id = $1 LIMIT 1",
        [shopAId]
      );
      const prod = await c.query<{ id: string }>(
        `INSERT INTO products (shop_id, category_id, name, normalized_name, base_unit, pack_size)
         VALUES ($1, $2, 'Tata Salt 1kg', 'tata salt 1kg', 'g', 1000) RETURNING id`,
        [shopAId, cat.rows[0]?.id ?? null]
      );

      const supHindi = await c.query<{ id: string }>(
        `INSERT INTO suppliers (shop_id, name, gstin)
         VALUES ($1, 'शांति किराना भंडार', '27AABCS1234R1Z5') RETURNING id`,
        [shopAId]
      );
      const supEng = await c.query<{ id: string }>(
        `INSERT INTO suppliers (shop_id, name, gstin)
         VALUES ($1, 'Mahalaxmi Provision Mart', '27AABCM1234R1Z5') RETURNING id`,
        [shopAId]
      );

      // Bill 1: Hindi + formula injection test + negative round_off
      hindiBillId = crypto.randomUUID();
      await c.query(
        `INSERT INTO bills (
           id, shop_id, supplier_id, number, bill_date,
           taxable, cgst, sgst, igst, other, round_off, total, status, created_by
         ) VALUES (
           $1, $2, $3, '=HIN/001', '2026-11-10',
           200.00, 5.00, 5.00, 0.00, 0.00, -0.50, 209.50, 'approved', $4
         )`,
        [hindiBillId, shopAId, supHindi.rows[0].id, userAId]
      );
      await c.query(
        `INSERT INTO line_items (
           shop_id, bill_id, row_index, raw_name, quantity, free_quantity, unit,
           rate, discount, tax_rate, tax_amount, amount, batch, expiry
         ) VALUES
         ($1, $2, 0, 'आशीर्वाद आटा 5 किलो', 1, 0, 'bag', 200.00, 0.00, 5.00, 10.00, 210.00, 'B-101', '2027-06-30')`,
        [shopAId, hindiBillId]
      );
      shopABillIds.push(hindiBillId);

      // Bill 2: 0 items bill
      emptyBillId = crypto.randomUUID();
      await c.query(
        `INSERT INTO bills (
           id, shop_id, number, bill_date, total, status, created_by
         ) VALUES ($1, $2, 'EMPTY-02', '2026-11-11', 0.00, 'needs_review', $3)`,
        [emptyBillId, shopAId, userAId]
      );
      shopABillIds.push(emptyBillId);

      // Bill 3: Synthetic demo bill with 2 items & matched product/category
      synDemoBillId = crypto.randomUUID();
      await c.query(
        `INSERT INTO bills (
           id, shop_id, supplier_id, number, bill_date,
           taxable, cgst, sgst, total, status, created_by
         ) VALUES (
           $1, $2, $3, 'SYN-17', '2026-10-03',
           560.00, 20.45, 20.45, 600.90, 'needs_review', $4
         )`,
        [synDemoBillId, shopAId, supEng.rows[0].id, userAId]
      );
      await c.query(
        `INSERT INTO extraction_runs (
           shop_id, bill_id, model, prompt_version, parser_version, raw_output, status
         ) VALUES ($1, $2, 'gemini-3.5-flash-lite', 'v1', 'v2', $3, 'ok')`,
        [
          shopAId,
          synDemoBillId,
          JSON.stringify({ isMock: false, isSyntheticAllowlisted: true }),
        ]
      );
      await c.query(
        `INSERT INTO line_items (
           shop_id, bill_id, product_id, row_index, raw_name, quantity, unit,
           base_quantity, rate, tax_rate, amount
         ) VALUES
         ($1, $2, $3, 0, 'TATA SALT 1 KG', 4, 'bag', 4000, 25.00, 0.00, 100.00),
         ($1, $2, NULL, 1, 'FORTUNE SOYA OIL 1 LTR', 2, 'pcs', NULL, 145.00, 5.00, 290.00)`,
        [shopAId, synDemoBillId, prod.rows[0].id]
      );
      shopABillIds.push(synDemoBillId);

      // Bills 4..10 (7 more bills, some sharing identical number '../DUP/1' to test safe unique filenames)
      for (let i = 4; i <= 10; i++) {
        const bId = crypto.randomUUID();
        const num = i <= 5 ? "../DUP/1" : `BILL-${i}`;
        await c.query(
          `INSERT INTO bills (
             id, shop_id, supplier_id, number, bill_date, total, status, created_by
           ) VALUES ($1, $2, $3, $4, '2026-11-12', 50.00, 'approved', $5)`,
          [bId, shopAId, supEng.rows[0].id, num, userAId]
        );
        await c.query(
          `INSERT INTO line_items (
             shop_id, bill_id, row_index, raw_name, quantity, unit, rate, amount
           ) VALUES ($1, $2, 0, $3, 2, 'pcs', 25.00, 50.00)`,
          [shopAId, bId, `Item #${i}`]
        );
        shopABillIds.push(bId);
      }
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await appPool?.end();
    await adminPool?.end();
  });

  it("returns item_count in bills list and full item fields in bill detail", async () => {
    const listRes = await fetch(`${baseUrl}/v1/bills?limit=20`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      bills: Array<{
        id: string;
        item_count: number;
        is_synthetic_demo: boolean;
      }>;
    };
    expect(listJson.bills).toHaveLength(10);
    const emptyBill = listJson.bills.find((b) => b.id === emptyBillId)!;
    const synBill = listJson.bills.find((b) => b.id === synDemoBillId)!;
    expect(emptyBill.item_count).toBe(0);
    expect(synBill.item_count).toBe(2);
    expect(synBill.is_synthetic_demo).toBe(true);

    const detailRes = await fetch(`${baseUrl}/v1/bills/${hindiBillId}`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      lineItems: Array<{
        raw_name: string;
        tax_amount: string | null;
        batch: string | null;
        expiry: string | null;
        category_name: string;
      }>;
    };
    expect(detail.lineItems[0].raw_name).toBe("आशीर्वाद आटा 5 किलो");
    expect(detail.lineItems[0].tax_amount).toBe("10.00");
    expect(detail.lineItems[0].batch).toBe("B-101");
    expect(detail.lineItems[0].expiry).toBe("2027-06-30");
    expect(detail.lineItems[0].category_name).toBe("Uncategorised");
  });

  it("exports per-bill CSV with bill details, item table, totals, Hindi BOM, formula guard & 0-item handling", async () => {
    // 1. Hindi + formula + negative round_off bill
    const res1 = await fetch(`${baseUrl}/v1/bills/${hindiBillId}/export.csv`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(res1.status).toBe(200);
    const buf1 = Buffer.from(await res1.arrayBuffer());
    expect(buf1.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const text1 = buf1.toString("utf8");
    expect(text1).toContain("शांति किराना भंडार");
    expect(text1).toContain("आशीर्वाद आटा 5 किलो");
    expect(text1).toContain("'=HIN/001"); // formula guard on bill number text
    expect(text1).toContain("-0.50"); // numeric negative round_off NOT guarded
    expect(text1).toContain("209.50");
    expect(text1).toContain("B-101");
    expect(text1).toContain("2027-06-30");

    // 2. 0-item bill still exports details and totals cleanly
    const res2 = await fetch(`${baseUrl}/v1/bills/${emptyBillId}/export.csv`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(res2.status).toBe(200);
    const text2 = await res2.text();
    expect(text2).toContain("EMPTY-02");
    expect(text2).toContain("row_index,raw_name");
    expect(text2).toContain("totals,");
  });

  it("exports all-items CSV (no repeated bill totals) and 10 separate CSVs in one ZIP with safe unique filenames", async () => {
    // 1. All items CSV across 10 bills: 1 (Hindi) + 0 (empty) + 2 (SYN-17) + 7 = 10 item rows + 1 header row
    const itemsRes = await fetch(`${baseUrl}/v1/exports/items.csv`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(itemsRes.status).toBe(200);
    const itemsText = await itemsRes.text();
    const lines = itemsText.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
    expect(lines).toHaveLength(11);
    expect(lines[0]).toContain("source_label");
    expect(lines[0]).not.toContain("taxable"); // bill totals not repeated on item rows
    expect(itemsText).toContain("Synthetic demo");
    expect(itemsText).toContain("आशीर्वाद आटा 5 किलो");
    expect(itemsText).toContain("Tata Salt 1kg");

    // 2. Separate files ZIP across 10 bills -> 10 CSV files inside ZIP
    const zipRes = await fetch(`${baseUrl}/v1/exports/bills.zip`, {
      headers: { Authorization: `Bearer ${ownerTokenA}` },
    });
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toContain("application/zip");
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const entries = readZipEntries(zipBuf);
    expect(entries).toHaveLength(10);

    const filenames = entries.map((e) => e.filename);
    expect(new Set(filenames).size).toBe(10); // all unique even with colliding '../DUP/1'
    for (const f of filenames) {
      expect(f).not.toContain("..");
      expect(f).not.toContain("/");
      expect(f).toMatch(/\.csv$/);
    }

    const hindiEntry = entries.find((e) => e.content.includes("आशीर्वाद आटा 5 किलो"));
    expect(hindiEntry).toBeTruthy();
    const emptyEntry = entries.find((e) => e.content.includes("EMPTY-02"));
    expect(emptyEntry).toBeTruthy();

    // Unit test for collision/traversal filename sanitizer
    const used = new Set<string>();
    const f1 = makeSafeBillCsvFilename(
      { id: "11111111-aaaa-bbbb-cccc-111111111111", number: "../../etc/passwd", bill_date: null },
      used
    );
    const f2 = makeSafeBillCsvFilename(
      { id: "11111111-aaaa-bbbb-cccc-111111111111", number: "../../etc/passwd", bill_date: null },
      used
    );
    expect(f1).not.toContain("..");
    expect(f1).not.toBe(f2);
  });

  it("enforces owner-only (staff gets 403) and shop isolation across all export endpoints", async () => {
    // Staff gets 403 on all 3 new endpoints
    const st1 = await fetch(`${baseUrl}/v1/bills/${synDemoBillId}/export.csv`, {
      headers: { Authorization: `Bearer ${staffTokenA}` },
    });
    expect(st1.status).toBe(403);

    const st2 = await fetch(`${baseUrl}/v1/exports/items.csv`, {
      headers: { Authorization: `Bearer ${staffTokenA}` },
    });
    expect(st2.status).toBe(403);

    const st3 = await fetch(`${baseUrl}/v1/exports/bills.zip`, {
      headers: { Authorization: `Bearer ${staffTokenA}` },
    });
    expect(st3.status).toBe(403);

    // Shop B gets 404 on Shop A bill and 0 Shop A rows in items/zip exports
    const crossBill = await fetch(`${baseUrl}/v1/bills/${synDemoBillId}/export.csv`, {
      headers: { Authorization: `Bearer ${ownerTokenB}` },
    });
    expect(crossBill.status).toBe(404);

    const crossItems = await fetch(`${baseUrl}/v1/exports/items.csv`, {
      headers: { Authorization: `Bearer ${ownerTokenB}` },
    });
    expect(crossItems.status).toBe(200);
    const crossItemsText = await crossItems.text();
    expect(crossItemsText).not.toContain("SYN-17");
    expect(crossItemsText).not.toContain("आशीर्वाद आटा");

    const crossZip = await fetch(`${baseUrl}/v1/exports/bills.zip`, {
      headers: { Authorization: `Bearer ${ownerTokenB}` },
    });
    expect(crossZip.status).toBe(200);
    expect(readZipEntries(Buffer.from(await crossZip.arrayBuffer()))).toHaveLength(0);
  });
});
