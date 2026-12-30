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

describe("Phase 5(a): Migration 007 (pg_trgm, Categories, Brands, Products, Aliases, RLS & Line Match Reset)", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl: string;
  let shopAId: string;
  let userAId: string;
  let tokenA: string;
  let shopBId: string;
  let userBId: string;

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

    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
    });

    const app = createApp({
      pool: appPool,
      config,
      storage: dummyStorage,
      jobQueue: dummyQueue,
      authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });

    const signupA = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "cat-a@kirana.in",
        password: "StrongPassword123!",
        shopName: "Kirana A",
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

    const signupB = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "cat-b@pharmacy.in",
        password: "StrongPassword123!",
        shopName: "Pharmacy B",
        sector: "pharmacy",
      }),
    });
    const bodyB = (await signupB.json()) as {
      user: { id: string; shopId: string };
    };
    userBId = bodyB.user.id;
    shopBId = bodyB.user.shopId;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((r) => server.close(() => r()));
    }
    await appPool?.end();
    await adminPool?.end();
  });

  it("seeds default categories per sector on signup and installs pg_trgm", async () => {
    const ext = await appPool.query<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'"
    );
    expect(ext.rowCount).toBe(1);

    const kiranaCats = await withShopTransaction(appPool, shopAId, async (c) => {
      const r = await c.query<{ name: string }>(
        "SELECT name FROM categories ORDER BY name"
      );
      return r.rows.map((x) => x.name);
    });
    expect(kiranaCats).toContain("Staples & Grains");
    expect(kiranaCats).toContain("Oil & Ghee");

    const pharmacyCats = await withShopTransaction(appPool, shopBId, async (c) => {
      const r = await c.query<{ name: string }>(
        "SELECT name FROM categories ORDER BY name"
      );
      return r.rows.map((x) => x.name);
    });
    expect(pharmacyCats).toContain("Tablets & Capsules");
    expect(pharmacyCats).not.toContain("Staples & Grains");

    // Atomic signup: if auth_signup_shop fails (e.g. invalid sector), no user or shop is left behind
    await expect(
      appPool.query("SELECT * FROM auth_signup_shop($1, $2, $3, $4)", [
        "atomic-fail@kirana.in",
        "hash",
        "Fail Shop",
        "invalid_sector",
      ])
    ).rejects.toThrow();
    const orphanUser = await adminPool.query(
      "SELECT id FROM users WHERE email = 'atomic-fail@kirana.in'"
    );
    expect(orphanUser.rowCount).toBe(0);
  });

  it("enforces RLS, composite FKs, base_unit enum, and ON DELETE SET NULL (product_id)", async () => {
    // 0 rows when app.current_shop_id is unset
    const unsetCats = await appPool.query("SELECT id FROM categories");
    expect(unsetCats.rowCount).toBe(0);

    // Seed brand, category, product, supplier, alias, bill, and line_item in Shop A
    const seeded = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const cat = await c.query<{ id: string }>(
          "SELECT id FROM categories LIMIT 1"
        );
        const brand = await c.query<{ id: string }>(
          "INSERT INTO brands (shop_id, name, normalized_name) VALUES ($1, 'Amul', 'amul') RETURNING id",
          [shopAId]
        );
        const prod = await c.query<{ id: string }>(
          `INSERT INTO products (shop_id, category_id, brand_id, name, normalized_name, pack_size, base_unit)
           VALUES ($1, $2, $3, 'Amul Taaza 500ml', 'amul taaza', 500, 'ml')
           RETURNING id`,
          [shopAId, cat.rows[0].id, brand.rows[0].id]
        );
        const sup = await c.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name) VALUES ($1, 'Dairy Dist') RETURNING id",
          [shopAId]
        );
        await c.query(
          `INSERT INTO product_aliases (shop_id, supplier_id, product_id, alias, normalized_alias, pack_size, base_unit, created_by)
           VALUES ($1, $2, $3, 'AMUL TAAZA 500ML', 'amul taaza', 500, 'ml', $4)`,
          [shopAId, sup.rows[0].id, prod.rows[0].id, userAId]
        );
        const bill = await c.query<{ id: string }>(
          "INSERT INTO bills (shop_id, status, created_by) VALUES ($1, 'needs_review', $2) RETURNING id",
          [shopAId, userAId]
        );
        const line = await c.query<{ id: string }>(
          `INSERT INTO line_items (shop_id, bill_id, row_index, product_id, raw_name)
           VALUES ($1, $2, 0, $3, 'AMUL TAAZA 500ML')
           RETURNING id`,
          [shopAId, bill.rows[0].id, prod.rows[0].id]
        );
        return {
          catId: cat.rows[0].id,
          brandId: brand.rows[0].id,
          prodId: prod.rows[0].id,
          supId: sup.rows[0].id,
          billId: bill.rows[0].id,
          lineId: line.rows[0].id,
        };
      },
      userAId
    );

    // Invalid base_unit ('kg' instead of 'g') must fail CHECK constraint
    await expect(
      withShopTransaction(appPool, shopAId, async (c) => {
        await c.query(
          `INSERT INTO products (shop_id, name, normalized_name, pack_size, base_unit)
           VALUES ($1, 'Bad Unit', 'bad unit', 1, 'kg')`,
          [shopAId]
        );
      })
    ).rejects.toThrow();

    // Shop B cannot read or update Shop A's products/brands/aliases, nor reference Shop A's category via composite FK
    await withShopTransaction(
      appPool,
      shopBId,
      async (c) => {
        expect((await c.query("SELECT id FROM products")).rowCount).toBe(0);
        expect((await c.query("SELECT id FROM brands")).rowCount).toBe(0);
        expect((await c.query("SELECT id FROM product_aliases")).rowCount).toBe(0);

        const upd = await c.query(
          "UPDATE products SET name = 'Hacked' WHERE id = $1",
          [seeded.prodId]
        );
        expect(upd.rowCount).toBe(0);

        await expect(
          c.query(
            `INSERT INTO products (shop_id, category_id, name, normalized_name)
             VALUES ($1, $2, 'Cross Shop', 'cross shop')`,
            [shopBId, seeded.catId]
          )
        ).rejects.toThrow();
      },
      userBId
    );

    // Deleting product in Shop A sets line_items.product_id = NULL without clearing shop_id
    await withShopTransaction(appPool, shopAId, async (c) => {
      await c.query("DELETE FROM products WHERE id = $1", [seeded.prodId]);
      const lineAfter = await c.query<{ shop_id: string; product_id: string | null }>(
        "SELECT shop_id, product_id FROM line_items WHERE id = $1",
        [seeded.lineId]
      );
      expect(lineAfter.rows[0].shop_id).toBe(shopAId);
      expect(lineAfter.rows[0].product_id).toBeNull();
    });
  });

  it("clears line_items.product_id when raw_name changes in PATCH /v1/bills/:id, and preserves it when unchanged", async () => {
    const setup = await withShopTransaction(
      appPool,
      shopAId,
      async (c) => {
        const prod = await c.query<{ id: string }>(
          `INSERT INTO products (shop_id, name, normalized_name, pack_size, base_unit)
           VALUES ($1, 'Tata Salt 1kg', 'tata salt', 1000, 'g')
           RETURNING id`,
          [shopAId]
        );
        const bill = await c.query<{ id: string; updated_at: string }>(
          `INSERT INTO bills (shop_id, number, bill_date, taxable, total, status, created_by)
           VALUES ($1, 'SALT-1', '2026-12-20', 25.00, 25.00, 'needs_review', $2)
           RETURNING id, updated_at::text`,
          [shopAId, userAId]
        );
        const line = await c.query<{ id: string }>(
          `INSERT INTO line_items (shop_id, bill_id, row_index, product_id, raw_name, quantity, rate, amount, metadata)
           VALUES ($1, $2, 0, $3, 'Tata Salt 1kg', 1, 25.00, 25.00, '{"matchStatus":"matched","matchedBy":"alias"}')
           RETURNING id`,
          [shopAId, bill.rows[0].id, prod.rows[0].id]
        );
        return {
          prodId: prod.rows[0].id,
          billId: bill.rows[0].id,
          updatedAt: bill.rows[0].updated_at,
          lineId: line.rows[0].id,
        };
      },
      userAId
    );

    // 1. Editing quantity without changing raw_name preserves product_id
    const patchSameName = await fetch(`${baseUrl}/v1/bills/${setup.billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: setup.updatedAt,
        lineItems: [
          {
            id: setup.lineId,
            rowIndex: 0,
            rawName: "Tata Salt 1kg",
            quantity: "2",
            rate: "25.00",
            amount: "50.00",
          },
        ],
      }),
    });
    expect(patchSameName.status).toBe(200);
    const sameRes = (await patchSameName.json()) as {
      bill: { updated_at: string };
      lineItems: Array<{ id: string; product_id: string | null }>;
    };
    expect(sameRes.lineItems[0].id).toBe(setup.lineId);
    expect(sameRes.lineItems[0].product_id).toBe(setup.prodId);

    // 2. Changing raw_name clears product_id and marks matchStatus: 'needs_rematch'
    const patchNewName = await fetch(`${baseUrl}/v1/bills/${setup.billId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expectedUpdatedAt: sameRes.bill.updated_at,
        lineItems: [
          {
            id: setup.lineId,
            rowIndex: 0,
            rawName: "Tata Sampann Besan 1kg",
            quantity: "2",
            rate: "25.00",
            amount: "50.00",
          },
        ],
      }),
    });
    expect(patchNewName.status).toBe(200);
    const newRes = (await patchNewName.json()) as {
      lineItems: Array<{
        id: string;
        product_id: string | null;
        metadata: { matchStatus?: string };
      }>;
    };
    expect(newRes.lineItems[0].id).toBe(setup.lineId);
    expect(newRes.lineItems[0].product_id).toBeNull();
    expect(newRes.lineItems[0].metadata.matchStatus).toBe("needs_rematch");
  });
});
