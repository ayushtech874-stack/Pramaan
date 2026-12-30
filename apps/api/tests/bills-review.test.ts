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
  getSignedReadUrl: async (key) => `http://localhost:9000/${key}`,
  listObjects: async () => [],
  deleteObjects: async () => undefined,
  close: async () => undefined,
};

const dummyQueue: BillJobQueue = {
  enqueueExtractBill: async () => undefined,
  close: async () => undefined,
};

describe("Phase 4(c): Bill Edit (PATCH), Approve, Concurrency, Corrections & Production Mock Block", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let devServer: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let devUrl: string;
  let prodServer: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let prodUrl: string;
  let tokenA: string;
  let shopAId: string;
  let userAId: string;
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

    const devApp = createApp({
      pool: appPool,
      config: devConfig,
      storage: dummyStorage,
      jobQueue: dummyQueue,
      authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
    });
    const prodApp = createApp({
      pool: appPool,
      config: prodConfig,
      storage: dummyStorage,
      jobQueue: dummyQueue,
      authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
    });

    await new Promise<void>((resolve) => {
      devServer = devApp.listen(0, "127.0.0.1", () => {
        devUrl = `http://127.0.0.1:${(devServer.address() as AddressInfo).port}`;
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      prodServer = prodApp.listen(0, "127.0.0.1", () => {
        prodUrl = `http://127.0.0.1:${(prodServer.address() as AddressInfo).port}`;
        resolve();
      });
    });

    const signupA = await fetch(`${devUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "review-a@kirana.in",
        password: "StrongPassword123!",
        shopName: "Review Kirana A",
        sector: "kirana",
      }),
    });
    const bodyA = (await signupA.json()) as {
      accessToken: string;
      user: { id: string; shopId: string };
    };
    tokenA = bodyA.accessToken;
    userAId = bodyA.user.id;
    shopAId = bodyA.user.shopId;

    const signupB = await fetch(`${devUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "review-b@kirana.in",
        password: "StrongPassword123!",
        shopName: "Review Kirana B",
        sector: "kirana",
      }),
    });
    tokenB = ((await signupB.json()) as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    if (devServer) {
      await new Promise<void>((r) => devServer.close(() => r()));
    }
    if (prodServer) {
      await new Promise<void>((r) => prodServer.close(() => r()));
    }
    await appPool?.end();
    await adminPool?.end();
  });

  async function seedNeedsReviewBill(opts: {
    isMock: boolean;
    number?: string;
    reusedFromBillId?: string;
  }) {
    return withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        const b = await client.query<{ id: string; updated_at: string }>(
          `INSERT INTO bills (
             shop_id, number, bill_date, taxable, cgst, sgst, igst, other, round_off, total, status, created_by
           ) VALUES (
             $1, $2, '2026-12-20', 100.00, 2.50, 2.50, 0.00, 0.00, 0.00, 105.00, 'needs_review', $3
           ) RETURNING id, updated_at::text`,
          [shopAId, opts.number ?? "INV-100", userAId]
        );
        const billId = b.rows[0].id;
        await client.query(
          `INSERT INTO line_items (
             shop_id, bill_id, row_index, raw_name, quantity, unit, base_quantity, rate, tax_rate, tax_amount, amount, batch
           ) VALUES ($1, $2, 0, 'Sugar 1kg', 2, 'kg', 2.000, 50.00, 5.00, 5.00, 100.00, 'B1')`,
          [shopAId, billId]
        );
        await client.query(
          `INSERT INTO extraction_runs (
             shop_id, bill_id, model, prompt_version, parser_version, raw_output, status
           ) VALUES ($1, $2, $3, 'v1', 'v2', $4, 'ok')`,
          [
            shopAId,
            billId,
            opts.reusedFromBillId
              ? "gemini-3.5-flash-lite"
              : opts.isMock
                ? "mock-phase3"
                : "gemini-3.5-flash-lite",
            JSON.stringify({
              isMock: opts.isMock,
              ...(opts.reusedFromBillId
                ? { reusedFromBillId: opts.reusedFromBillId }
                : {}),
            }),
          ]
        );
        return billId;
      },
      userAId
    );
  }

  it("saves edits, creates/links supplier, logs corrections, recomputes checks, and blocks stale overwrites", async () => {
    const billId = await seedNeedsReviewBill({ isMock: false, number: "INV-EDIT-1" });

    // 1. GET detail returns checksSummary + updated_at
    const get1 = await fetch(`${devUrl}/v1/bills/${billId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(get1.status).toBe(200);
    const detail1 = (await get1.json()) as {
      bill: { updated_at: string };
      checksSummary: { hasFailures: boolean };
    };
    const oldUpdatedAt = detail1.bill.updated_at;

    // 2. PATCH edits supplier + sets a wrong line amount -> logs corrections + flags LINE_AMOUNT fail
    const patch1 = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: oldUpdatedAt,
        supplierName: "Shree Traders",
        supplierGstin: "27AABCU9603R1ZM",
        lineItems: [
          {
            rowIndex: 0,
            rawName: "Sugar 1kg",
            quantity: "2",
            rate: "50.00",
            amount: "120.00", // wrong!
          },
        ],
      }),
    });
    expect(patch1.status).toBe(200);
    const patched = (await patch1.json()) as {
      bill: { supplier_id: string | null; updated_at: string };
      checksSummary: { hasFailures: boolean };
    };
    expect(patched.bill.supplier_id).toBeTruthy();
    expect(patched.checksSummary.hasFailures).toBe(true);

    // Verify corrections logged
    const corrRows = await withShopTransaction(appPool, shopAId, async (c) => {
      const r = await c.query<{ field: string; new_value: string | null }>(
        "SELECT field, new_value FROM corrections WHERE bill_id = $1 ORDER BY field",
        [billId]
      );
      return r.rows;
    });
    expect(corrRows.some((r) => r.field === "supplier_name")).toBe(true);
    expect(corrRows.some((r) => r.field === "lineItems[0].amount" && r.new_value === "120.00")).toBe(true);

    // 3. Stale PATCH using oldUpdatedAt is refused with 409 STALE_EDIT
    const stalePatch = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: oldUpdatedAt,
        number: "HIJACKED",
      }),
    });
    expect(stalePatch.status).toBe(409);
    expect(((await stalePatch.json()) as { error: string }).error).toBe(
      "STALE_EDIT"
    );

    // 4. Cross-shop PATCH & approve return 404
    const crossPatch = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenB}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedUpdatedAt: patched.bill.updated_at }),
    });
    expect(crossPatch.status).toBe(404);
  });

  it("requires confirmation when checks fail/warn/cannot_check, serializes concurrent approvals, and locks approved bills", async () => {
    const billId = await seedNeedsReviewBill({ isMock: false, number: "INV-APP-1" });

    const getRes = await fetch(`${devUrl}/v1/bills/${billId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const detail = (await getRes.json()) as {
      bill: { updated_at: string };
    };

    // Missing supplier GSTIN -> GSTIN_FORMAT is 'cannot_check' -> 409 CONFIRMATION_REQUIRED without confirmWarnings
    const unconfirmed = await fetch(`${devUrl}/v1/bills/${billId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedUpdatedAt: detail.bill.updated_at }),
    });
    expect(unconfirmed.status).toBe(409);
    expect(((await unconfirmed.json()) as { error: string }).error).toBe(
      "CONFIRMATION_REQUIRED"
    );

    // Two concurrent approvals at once: only ONE succeeds (200), the other gets 409
    const [a1, a2] = await Promise.all([
      fetch(`${devUrl}/v1/bills/${billId}/approve`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          expectedUpdatedAt: detail.bill.updated_at,
          confirmWarnings: true,
        }),
      }),
      fetch(`${devUrl}/v1/bills/${billId}/approve`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          expectedUpdatedAt: detail.bill.updated_at,
          confirmWarnings: true,
        }),
      }),
    ]);
    const statuses = [a1.status, a2.status].sort((x, y) => x - y);
    expect(statuses).toEqual([200, 409]);

    // Once approved, PATCH is refused with 409 INVALID_BILL_STATUS
    const editAfterApprove = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: detail.bill.updated_at,
        number: "AFTER-APPROVE",
      }),
    });
    expect(editAfterApprove.status).toBe(409);
    expect(((await editAfterApprove.json()) as { error: string }).error).toBe(
      "INVALID_BILL_STATUS"
    );
  });

  it("blocks mock bill approval in production using extraction_runs even after re-editing lines, and flags metadata duplicates", async () => {
    const mockBillId = await seedNeedsReviewBill({ isMock: true, number: "DUP-99" });
    const dupMetaBillId = await seedNeedsReviewBill({ isMock: false, number: "DUP-99" });

    // Metadata duplicate check: both bills share number 'DUP-99' & bill_date '2026-12-20'
    const getDup = await fetch(`${devUrl}/v1/bills/${dupMetaBillId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const dupJson = (await getDup.json()) as {
      possibleDuplicates: Array<{ id: string }>;
    };
    expect(dupJson.possibleDuplicates.some((d) => d.id === mockBillId)).toBe(true);

    // Re-edit the mock bill's line item (replacing line_items does NOT erase extraction_runs!)
    const getMock = await fetch(`${prodUrl}/v1/bills/${mockBillId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const mockDetail = (await getMock.json()) as {
      bill: { updated_at: string };
      isMock: boolean;
    };
    expect(mockDetail.isMock).toBe(true);

    const editMock = await fetch(`${prodUrl}/v1/bills/${mockBillId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: mockDetail.bill.updated_at,
        supplierGstin: "27AABCU9603R1ZM",
        lineItems: [
          {
            rowIndex: 0,
            rawName: "Edited Item",
            quantity: "2",
            rate: "50.00",
            amount: "100.00",
          },
        ],
      }),
    });
    expect(editMock.status).toBe(200);
    const editedMock = (await editMock.json()) as {
      bill: { updated_at: string };
    };

    // Production refuses approval of mock bill with 409 MOCK_APPROVAL_BLOCKED
    const prodApproveMock = await fetch(`${prodUrl}/v1/bills/${mockBillId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: editedMock.bill.updated_at,
        confirmWarnings: true,
      }),
    });
    expect(prodApproveMock.status).toBe(409);
    expect(((await prodApproveMock.json()) as { error: string }).error).toBe(
      "MOCK_APPROVAL_BLOCKED"
    );

    // Non-mock bill CAN be approved in production
    const getReal = await fetch(`${prodUrl}/v1/bills/${dupMetaBillId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const realDetail = (await getReal.json()) as {
      bill: { updated_at: string };
    };
    const prodApproveReal = await fetch(
      `${prodUrl}/v1/bills/${dupMetaBillId}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          expectedUpdatedAt: realDetail.bill.updated_at,
          confirmWarnings: true,
        }),
      }
    );
    expect(prodApproveReal.status).toBe(200);
  });

  it("preserves unsent line fields & base_quantity, logs all edited/added/removed row corrections, rejects duplicate rowIndex with 400, and blocks reused mock duplicates in production", async () => {
    const billId = await seedNeedsReviewBill({ isMock: false, number: "INV-CORR-1" });
    const get1 = await fetch(`${devUrl}/v1/bills/${billId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const detail1 = (await get1.json()) as { bill: { updated_at: string } };

    // 1. Duplicate rowIndex must return 400, not 500
    const dupRowRes = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: detail1.bill.updated_at,
        lineItems: [
          { rowIndex: 0, rawName: "Row A", amount: "50.00" },
          { rowIndex: 0, rawName: "Row B", amount: "50.00" },
        ],
      }),
    });
    expect(dupRowRes.status).toBe(400);

    // 2. Edit row 0 omitting unit/batch/taxRate/taxAmount, and add row 1 with freeQuantity/discount/expiry
    const patchAdd = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: detail1.bill.updated_at,
        lineItems: [
          {
            rowIndex: 0,
            rawName: "Sugar 1kg",
            quantity: "2",
            rate: "50.00",
            amount: "100.00",
            // unit, batch, taxRate, taxAmount intentionally omitted -> must be preserved along with base_quantity!
          },
          {
            rowIndex: 1,
            rawName: "Paracetamol 500mg",
            quantity: "10",
            freeQuantity: "2",
            unit: "strip",
            rate: "20.00",
            discount: "5.00",
            taxRate: "12.00",
            taxAmount: "23.40",
            amount: "195.00",
            batch: "BATCH-9",
            expiry: "2027-06-30",
          },
        ],
      }),
    });
    expect(patchAdd.status).toBe(200);
    const addedJson = (await patchAdd.json()) as {
      bill: { updated_at: string };
      lineItems: Array<{
        row_index: number;
        base_quantity: string | null;
        unit: string | null;
        batch: string | null;
        tax_rate: string | null;
      }>;
    };
    const row0 = addedJson.lineItems.find((r) => r.row_index === 0)!;
    expect(row0.base_quantity).toBe("2.0000");
    expect(row0.unit).toBe("kg");
    expect(row0.batch).toBe("B1");
    expect(row0.tax_rate).toBe("5.00");

    // Verify added row corrections (including non-name/qty/rate/amount fields)
    const corrAfterAdd = await withShopTransaction(appPool, shopAId, async (c) => {
      const r = await c.query<{ field: string; old_value: string | null; new_value: string | null }>(
        "SELECT field, old_value, new_value FROM corrections WHERE bill_id = $1",
        [billId]
      );
      return r.rows;
    });
    expect(
      corrAfterAdd.some(
        (r) => r.field === "lineItems[1].free_quantity" && r.old_value === null && r.new_value === "2"
      )
    ).toBe(true);
    expect(
      corrAfterAdd.some(
        (r) => r.field === "lineItems[1].batch" && r.old_value === null && r.new_value === "BATCH-9"
      )
    ).toBe(true);
    expect(
      corrAfterAdd.some(
        (r) => r.field === "lineItems[1].expiry" && r.old_value === null && r.new_value === "2027-06-30"
      )
    ).toBe(true);

    // 3. Remove row 1 and edit batch on row 0 -> must log removed row fields + batch edit
    const patchRemove = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: addedJson.bill.updated_at,
        lineItems: [
          {
            rowIndex: 0,
            rawName: "Sugar 1kg",
            batch: "B2",
          },
        ],
      }),
    });
    expect(patchRemove.status).toBe(200);

    const corrAfterRemove = await withShopTransaction(appPool, shopAId, async (c) => {
      const r = await c.query<{ field: string; old_value: string | null; new_value: string | null }>(
        "SELECT field, old_value, new_value FROM corrections WHERE bill_id = $1",
        [billId]
      );
      return r.rows;
    });
    expect(
      corrAfterRemove.some(
        (r) => r.field === "lineItems[0].batch" && r.old_value === "B1" && r.new_value === "B2"
      )
    ).toBe(true);
    expect(
      corrAfterRemove.some(
        (r) =>
          r.field === "lineItems[1].raw_name" &&
          r.old_value === "Paracetamol 500mg" &&
          r.new_value === null
      )
    ).toBe(true);
    expect(
      corrAfterRemove.some(
        (r) => r.field === "lineItems[1].expiry" && r.old_value === "2027-06-30" && r.new_value === null
      )
    ).toBe(true);

    // 4. Reused duplicate of a mock bill is also blocked in production
    const sourceMockId = await seedNeedsReviewBill({ isMock: true, number: "MOCK-ORIG" });
    const reusedMockId = await seedNeedsReviewBill({
      isMock: true,
      number: "MOCK-REUSE",
      reusedFromBillId: sourceMockId,
    });
    const getReused = await fetch(`${prodUrl}/v1/bills/${reusedMockId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const reusedDetail = (await getReused.json()) as { bill: { updated_at: string } };
    const prodApproveReused = await fetch(`${prodUrl}/v1/bills/${reusedMockId}/approve`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: reusedDetail.bill.updated_at,
        confirmWarnings: true,
      }),
    });
    expect(prodApproveReused.status).toBe(409);
    expect(((await prodApproveReused.json()) as { error: string }).error).toBe(
      "MOCK_APPROVAL_BLOCKED"
    );
  });

  it("compares numbers by value in corrections and preserves line_items.id across edits/reorders", async () => {
    const billId = await seedNeedsReviewBill({ isMock: false, number: "INV-STABLE-1" });
    const get1 = await fetch(`${devUrl}/v1/bills/${billId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const detail1 = (await get1.json()) as {
      bill: { updated_at: string };
      lineItems: Array<{ id: string; row_index: number; raw_name: string }>;
    };
    const originalLineId = detail1.lineItems[0].id;

    // 1. Send equivalent numeric strings ("2" vs "2.0000", "50" vs "50.0000", "105" vs "105.00")
    //    and keep the same line item id -> must log 0 corrections and keep line_items.id!
    const patchSameVal = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: detail1.bill.updated_at,
        total: "105",
        lineItems: [
          {
            id: originalLineId,
            rowIndex: 0,
            rawName: "Sugar 1kg",
            quantity: "2",
            rate: "50",
            amount: "100",
          },
        ],
      }),
    });
    expect(patchSameVal.status).toBe(200);
    const sameJson = (await patchSameVal.json()) as {
      bill: { updated_at: string };
      lineItems: Array<{ id: string; row_index: number }>;
    };
    expect(sameJson.lineItems[0].id).toBe(originalLineId);

    const corrCount = await withShopTransaction(appPool, shopAId, async (c) => {
      const r = await c.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM corrections WHERE bill_id = $1",
        [billId]
      );
      return Number(r.rows[0].count);
    });
    expect(corrCount).toBe(0);

    // 2. Reorder original row from rowIndex 0 -> 1 and insert a new row at rowIndex 0
    const patchReorder = await fetch(`${devUrl}/v1/bills/${billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: sameJson.bill.updated_at,
        lineItems: [
          {
            rowIndex: 0,
            rawName: "Salt 1kg",
            quantity: "1",
            rate: "20.00",
            amount: "20.00",
          },
          {
            id: originalLineId,
            rowIndex: 1,
            rawName: "Sugar 1kg",
            quantity: "2",
            rate: "50.00",
            amount: "100.00",
          },
        ],
      }),
    });
    expect(patchReorder.status).toBe(200);
    const reorderedJson = (await patchReorder.json()) as {
      lineItems: Array<{ id: string; row_index: number; raw_name: string }>;
    };
    const movedSugar = reorderedJson.lineItems.find((r) => r.raw_name === "Sugar 1kg");
    expect(movedSugar?.id).toBe(originalLineId);
    expect(movedSugar?.row_index).toBe(1);

    // 3. Reject a line item id that belongs to another bill (400 INVALID_LINE_ITEM_ID)
    const otherBillId = await seedNeedsReviewBill({ isMock: false, number: "INV-OTHER-LINE" });
    const otherGet = await fetch(`${devUrl}/v1/bills/${otherBillId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const otherDetail = (await otherGet.json()) as {
      bill: { updated_at: string };
    };
    const foreignLineRes = await fetch(`${devUrl}/v1/bills/${otherBillId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: otherDetail.bill.updated_at,
        lineItems: [
          {
            id: originalLineId,
            rowIndex: 0,
            rawName: "Hijacked Line",
          },
        ],
      }),
    });
    expect(foreignLineRes.status).toBe(400);
    expect(((await foreignLineRes.json()) as { error: string }).error).toBe(
      "INVALID_LINE_ITEM_ID"
    );
  });
});
