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

describe("Phase 5(b): Matching Rules, Hard Negatives, Mock Suggestions & Catalogue API", () => {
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
        email: "match-a@kirana.in",
        password: "StrongPassword123!",
        shopName: "Match Kirana A",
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
        email: "match-b@kirana.in",
        password: "StrongPassword123!",
        shopName: "Match Kirana B",
        sector: "kirana",
      }),
    });
    tokenB = ((await signupB.json()) as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    if (devServer) await new Promise<void>((r) => devServer.close(() => r()));
    if (prodServer) await new Promise<void>((r) => prodServer.close(() => r()));
    await appPool?.end();
    await adminPool?.end();
  });

  it("enforces hard negatives (Amul Gold vs Taaza, 1kg vs 500g), never auto-matches without pack size or saved alias, and auto-matches confirmed aliases", async () => {
    // Create category + products: Amul Taaza 500ml & Tata Salt 1kg
    const catRes = await fetch(`${devUrl}/v1/categories`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Fresh Milk" }),
    });
    expect(catRes.status).toBe(201);
    const catId = ((await catRes.json()) as { category: { id: string } }).category.id;

    const prodTaaza = await fetch(`${devUrl}/v1/products`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Amul Taaza 500ml",
        categoryId: catId,
        brandName: "Amul",
      }),
    });
    expect(prodTaaza.status).toBe(201);
    const taazaId = ((await prodTaaza.json()) as { product: { id: string } }).product.id;

    await fetch(`${devUrl}/v1/products`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Tata Salt 1kg",
        brandName: "Tata",
      }),
    });

    // Seed a bill with:
    // 0: "Amul Gold 500ml" -> hard negative! Must NOT auto-match Amul Taaza 500ml
    // 1: "Tata Salt 500g" -> pack size mismatch! Must NOT match Tata Salt 1kg
    // 2: "Loose Sugar" -> missing pack size! Must NEVER auto-match
    // 3: "आशीर्वाद आटा 5 किलो" -> unknown Hindi item -> gets labelled mock suggestion (not saved)
    const seeded = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const sup = await c.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name) VALUES ($1, 'Metro Cash') RETURNING id",
          [shopAId]
        );
        const bill = await c.query<{ id: string }>(
          `INSERT INTO bills (shop_id, supplier_id, number, bill_date, total, status, created_by)
           VALUES ($1, $2, 'M-101', '2026-12-21', 500.00, 'needs_review', $3)
           RETURNING id`,
          [shopAId, sup.rows[0].id, userAId]
        );
        const names = [
          "Amul Gold 500ml",
          "Tata Salt 500g",
          "Loose Sugar",
          "आशीर्वाद आटा 5 किलो",
        ];
        const ids: string[] = [];
        for (let i = 0; i < names.length; i++) {
          const r = await c.query<{ id: string }>(
            `INSERT INTO line_items (shop_id, bill_id, row_index, raw_name, quantity, free_quantity, unit, amount)
             VALUES ($1, $2, $3, $4, 4, 1, 'pkt', 100.00)
             RETURNING id`,
            [shopAId, bill.rows[0].id, i, names[i]]
          );
          ids.push(r.rows[0].id);
        }
        return { billId: bill.rows[0].id, supId: sup.rows[0].id, lineIds: ids };
      },
      userAId
    );

    const matchRes = await fetch(`${devUrl}/v1/bills/${seeded.billId}/match`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(matchRes.status).toBe(200);
    const matchJson = (await matchRes.json()) as {
      outcomes: Array<{
        lineItemId: string;
        matchStatus: string;
        productId: string | null;
        suggestions: Array<{ productId: string }>;
        mockSuggestion: { isMock: boolean; label: string } | null;
      }>;
      lineItems: Array<{ id: string; category_name: string }>;
    };

    // Row 0 ("Amul Gold 500ml"): NOT auto-matched to Taaza; only suggested for user confirmation
    expect(matchJson.outcomes[0].productId).toBeNull();
    expect(matchJson.outcomes[0].matchStatus).toBe("needs_confirmation");

    // Row 1 ("Tata Salt 500g"): pack mismatch -> does NOT suggest Tata Salt 1kg
    expect(matchJson.outcomes[1].productId).toBeNull();
    expect(matchJson.outcomes[1].suggestions).toHaveLength(0);

    // Row 2 ("Loose Sugar"): missing pack size -> never auto-matches
    expect(matchJson.outcomes[2].productId).toBeNull();

    // Row 3 ("आशीर्वाद आटा 5 किलो"): mock suggestion clearly labelled, not saved to products/line_items
    expect(matchJson.outcomes[3].productId).toBeNull();
    expect(matchJson.outcomes[3].mockSuggestion?.isMock).toBe(true);
    expect(matchJson.outcomes[3].mockSuggestion?.label).toBe(
      "Mock suggestion — confirm before saving"
    );

    // Unmatched items display as "Uncategorised"
    expect(matchJson.lineItems.every((l) => l.category_name === "Uncategorised")).toBe(true);

    // Confirm row 3 (creating new product) + confirm row 0 as a NEW "Amul Gold 500ml" product
    const confirmHindi = await fetch(
      `${devUrl}/v1/bills/${seeded.billId}/items/${seeded.lineIds[3]}/confirm-match`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          newProduct: {
            name: "Aashirvaad Atta 5kg",
            packSize: "5000",
            baseUnit: "g",
          },
        }),
      }
    );
    expect(confirmHindi.status).toBe(200);
    const hindiLine = (await confirmHindi.json()) as {
      lineItem: { product_id: string; base_quantity: string };
    };
    // (4 qty + 1 free) * 5000g = 25000g
    expect(hindiLine.lineItem.base_quantity).toBe("25000.0000");

    // Second bill from the same supplier with "आशीर्वाद आटा 5 किलो" auto-matches via saved alias!
    const bill2Id = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const b = await c.query<{ id: string }>(
          `INSERT INTO bills (shop_id, supplier_id, number, bill_date, total, status, created_by)
           VALUES ($1, $2, 'M-102', '2026-12-22', 200.00, 'needs_review', $3)
           RETURNING id`,
          [shopAId, seeded.supId, userAId]
        );
        await c.query(
          `INSERT INTO line_items (shop_id, bill_id, row_index, raw_name, quantity, free_quantity, unit, amount)
           VALUES ($1, $2, 0, 'आशीर्वाद आटा 5 किलो', 2, 0, 'pkt', 200.00)`,
          [shopAId, b.rows[0].id]
        );
        return b.rows[0].id;
      },
      userAId
    );

    const match2 = await fetch(`${devUrl}/v1/bills/${bill2Id}/match`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const match2Json = (await match2.json()) as {
      outcomes: Array<{
        matchStatus: string;
        matchedBy: string | null;
        productId: string | null;
        baseQuantity: string | null;
      }>;
    };
    expect(match2Json.outcomes[0].matchStatus).toBe("matched");
    expect(match2Json.outcomes[0].matchedBy).toBe("alias");
    expect(match2Json.outcomes[0].productId).toBe(hindiLine.lineItem.product_id);
    expect(match2Json.outcomes[0].baseQuantity).toBe("10000");

    // Confirming again replaces a wrong alias; deleting alias removes it
    const replaceRes = await fetch(
      `${devUrl}/v1/bills/${seeded.billId}/items/${seeded.lineIds[3]}/confirm-match`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ productId: taazaId }),
      }
    );
    expect(replaceRes.status).toBe(200);

    const aliasesRes = await fetch(`${devUrl}/v1/aliases`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const aliasesJson = (await aliasesRes.json()) as {
      aliases: Array<{ id: string; product_id: string; normalized_alias: string }>;
    };
    const hindiAlias = aliasesJson.aliases.find(
      (a) => a.normalized_alias === "आशीर्वाद आटा"
    );
    expect(hindiAlias?.product_id).toBe(taazaId);

    const delAlias = await fetch(`${devUrl}/v1/aliases/${hindiAlias!.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(delAlias.status).toBe(204);
  });

  it("allows matching on approved bills without changing bill values, disables mock suggestions in production, and isolates catalogue by shop", async () => {
    const approvedBillId = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const b = await c.query<{ id: string }>(
          `INSERT INTO bills (shop_id, number, bill_date, taxable, total, status, created_by, approved_by, approved_at)
           VALUES ($1, 'APP-M1', '2026-12-20', 100.00, 100.00, 'approved', $2, $2, now())
           RETURNING id`,
          [shopAId, userAId]
        );
        const li = await c.query<{ id: string }>(
          `INSERT INTO line_items (shop_id, bill_id, row_index, raw_name, quantity, unit, amount)
           VALUES ($1, $2, 0, 'Unknown Widget 250g', 1, 'pkt', 100.00)
           RETURNING id`,
          [shopAId, b.rows[0].id]
        );
        return { billId: b.rows[0].id, lineId: li.rows[0].id };
      },
      userAId
    );

    // Production mode disables mock suggestions, while still allowing matching on approved bills
    const prodMatch = await fetch(
      `${prodUrl}/v1/bills/${approvedBillId.billId}/match`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
      }
    );
    expect(prodMatch.status).toBe(200);
    const prodJson = (await prodMatch.json()) as {
      outcomes: Array<{ mockSuggestion: unknown }>;
    };
    expect(prodJson.outcomes[0].mockSuggestion).toBeNull();

    // Confirm match on approved bill -> succeeds without changing bill total or status
    const confirmApproved = await fetch(
      `${prodUrl}/v1/bills/${approvedBillId.billId}/items/${approvedBillId.lineId}/confirm-match`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          newProduct: { name: "Widget 250g", packSize: "250", baseUnit: "g" },
        }),
      }
    );
    expect(confirmApproved.status).toBe(200);

    const detailAfter = await fetch(
      `${prodUrl}/v1/bills/${approvedBillId.billId}`,
      {
        headers: { Authorization: `Bearer ${tokenA}` },
      }
    );
    const detailJson = (await detailAfter.json()) as {
      bill: { total: string; status: string };
    };
    expect(detailJson.bill.total).toBe("100.00");
    expect(detailJson.bill.status).toBe("approved");

    // Cross-shop isolation: Shop B cannot see Shop A's products or match Shop A's bill
    const crossProducts = await fetch(`${devUrl}/v1/products`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    const crossProdJson = (await crossProducts.json()) as { products: unknown[] };
    expect(crossProdJson.products).toHaveLength(0);

    const crossMatch = await fetch(
      `${devUrl}/v1/bills/${approvedBillId.billId}/match`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenB}` },
      }
    );
    expect(crossMatch.status).toBe(404);
  });

  it("auto-matches loose goods alias only for same supplier & unit type, and keeps 1.5L, 15L, and 1L aliases separate", async () => {
    const seeded = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const sup1 = await c.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name) VALUES ($1, 'Grain Co 1') RETURNING id",
          [shopAId]
        );
        const sup2 = await c.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name) VALUES ($1, 'Grain Co 2') RETURNING id",
          [shopAId]
        );
        const prodSugar = await c.query<{ id: string }>(
          `INSERT INTO products (shop_id, name, normalized_name, pack_size, base_unit)
           VALUES ($1, 'Loose Sugar (kg)', 'loose sugar', NULL, 'g')
           RETURNING id`,
          [shopAId]
        );
        const prodOil15L = await c.query<{ id: string }>(
          `INSERT INTO products (shop_id, name, normalized_name, pack_size, base_unit)
           VALUES ($1, 'Fortune Oil 1.5L', 'fortune oil', 1500, 'ml')
           RETURNING id`,
          [shopAId]
        );
        // Confirm loose sugar alias for sup1 + base_unit='g', pack_size=NULL
        await c.query(
          `INSERT INTO product_aliases (shop_id, supplier_id, product_id, alias, normalized_alias, pack_size, base_unit)
           VALUES ($1, $2, $3, 'Loose Sugar', 'loose sugar', NULL, 'g')`,
          [shopAId, sup1.rows[0].id, prodSugar.rows[0].id]
        );
        // Confirm Fortune Oil 1.5L alias for sup1
        await c.query(
          `INSERT INTO product_aliases (shop_id, supplier_id, product_id, alias, normalized_alias, pack_size, base_unit)
           VALUES ($1, $2, $3, 'Fortune Oil 1.5L', 'fortune oil', 1500, 'ml')`,
          [shopAId, sup1.rows[0].id, prodOil15L.rows[0].id]
        );

        // Bill 1 from sup1: Loose Sugar in kg (matches!), Loose Sugar in pcs (different unit type -> NO match!),
        // Fortune Oil 1.5L (matches!), Fortune Oil 15L & 1L (must NOT match 1.5L alias!)
        const b1 = await c.query<{ id: string }>(
          `INSERT INTO bills (shop_id, supplier_id, number, bill_date, total, status, created_by)
           VALUES ($1, $2, 'LOOSE-1', '2026-12-23', 500.00, 'needs_review', $3)
           RETURNING id`,
          [shopAId, sup1.rows[0].id, userAId]
        );
        const items1 = [
          { name: "Loose Sugar", unit: "kg", qty: "10", free: "1" },
          { name: "Loose Sugar", unit: "pcs", qty: "2", free: "0" },
          { name: "Fortune Oil 1.5L", unit: "btl", qty: "2", free: "0" },
          { name: "Fortune Oil 15L", unit: "tin", qty: "1", free: "0" },
          { name: "Fortune Oil 1L", unit: "btl", qty: "1", free: "0" },
        ];
        for (let i = 0; i < items1.length; i++) {
          await c.query(
            `INSERT INTO line_items (shop_id, bill_id, row_index, raw_name, quantity, free_quantity, unit, amount)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 100.00)`,
            [shopAId, b1.rows[0].id, i, items1[i].name, items1[i].qty, items1[i].free, items1[i].unit]
          );
        }

        // Bill 2 from sup2: Loose Sugar in kg -> different supplier, must NOT auto-match!
        const b2 = await c.query<{ id: string }>(
          `INSERT INTO bills (shop_id, supplier_id, number, bill_date, total, status, created_by)
           VALUES ($1, $2, 'LOOSE-2', '2026-12-23', 100.00, 'needs_review', $3)
           RETURNING id`,
          [shopAId, sup2.rows[0].id, userAId]
        );
        await c.query(
          `INSERT INTO line_items (shop_id, bill_id, row_index, raw_name, quantity, unit, amount)
           VALUES ($1, $2, 0, 'Loose Sugar', 5, 'kg', 100.00)`,
          [shopAId, b2.rows[0].id]
        );

        return {
          bill1Id: b1.rows[0].id,
          bill2Id: b2.rows[0].id,
          prodSugarId: prodSugar.rows[0].id,
          prodOil15LId: prodOil15L.rows[0].id,
        };
      },
      userAId
    );

    const m1 = await fetch(`${devUrl}/v1/bills/${seeded.bill1Id}/match`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const j1 = (await m1.json()) as {
      outcomes: Array<{
        matchStatus: string;
        productId: string | null;
        baseQuantity: string | null;
      }>;
    };
    // 0: Loose Sugar (kg, sup1) -> matched! 10+1 kg = 11000g
    expect(j1.outcomes[0].matchStatus).toBe("matched");
    expect(j1.outcomes[0].productId).toBe(seeded.prodSugarId);
    expect(j1.outcomes[0].baseQuantity).toBe("11000");
    // 1: Loose Sugar (pcs, sup1) -> different unit type -> NOT matched!
    expect(j1.outcomes[1].productId).toBeNull();
    // 2: Fortune Oil 1.5L -> matched! 2 * 1500ml = 3000ml
    expect(j1.outcomes[2].productId).toBe(seeded.prodOil15LId);
    expect(j1.outcomes[2].baseQuantity).toBe("3000");
    // 3 & 4: Fortune Oil 15L & 1L -> must NOT match 1.5L alias!
    expect(j1.outcomes[3].productId).toBeNull();
    expect(j1.outcomes[4].productId).toBeNull();

    const m2 = await fetch(`${devUrl}/v1/bills/${seeded.bill2Id}/match`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const j2 = (await m2.json()) as {
      outcomes: Array<{ productId: string | null }>;
    };
    // Different supplier -> loose goods alias must NOT auto-match
    expect(j2.outcomes[0].productId).toBeNull();
  });

  it("skips line items that already have a product_id when re-running matching", async () => {
    const seeded = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const prod = await c.query<{ id: string }>(
          `INSERT INTO products (shop_id, name, normalized_name, pack_size, base_unit)
           VALUES ($1, 'Eggs', 'eggs', NULL, 'pcs')
           RETURNING id`,
          [shopAId]
        );
        const bill = await c.query<{ id: string }>(
          `INSERT INTO bills (shop_id, number, bill_date, total, status, created_by)
           VALUES ($1, 'SKIP-1', '2026-12-24', 120.00, 'approved', $2)
           RETURNING id`,
          [shopAId, userAId]
        );
        const li = await c.query<{ id: string }>(
          `INSERT INTO line_items (shop_id, bill_id, row_index, product_id, raw_name, quantity, unit, base_quantity, amount, metadata)
           VALUES ($1, $2, 0, $3, 'Eggs', 2, 'dozen', 24.0000, 120.00, '{"matchStatus":"matched","matchedBy":"user"}')
           RETURNING id`,
          [shopAId, bill.rows[0].id, prod.rows[0].id]
        );
        return { billId: bill.rows[0].id, lineId: li.rows[0].id, prodId: prod.rows[0].id };
      },
      userAId
    );

    // Re-running match on the bill must NOT disturb the already-matched item
    const rerun = await fetch(`${devUrl}/v1/bills/${seeded.billId}/match`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(rerun.status).toBe(200);
    const json = (await rerun.json()) as {
      outcomes: Array<{
        matchStatus: string;
        productId: string | null;
        baseQuantity: string | null;
      }>;
      lineItems: Array<{
        product_id: string | null;
        base_quantity: string | null;
        metadata: { matchStatus?: string; matchedBy?: string };
      }>;
    };
    expect(json.outcomes[0].matchStatus).toBe("matched");
    expect(json.outcomes[0].productId).toBe(seeded.prodId);
    expect(json.lineItems[0].product_id).toBe(seeded.prodId);
    expect(json.lineItems[0].base_quantity).toBe("24.0000");
    expect(json.lineItems[0].metadata.matchStatus).toBe("matched");
    expect(json.lineItems[0].metadata.matchedBy).toBe("user");
  });
});
