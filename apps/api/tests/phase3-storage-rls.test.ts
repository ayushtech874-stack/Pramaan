import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool, withShopTransaction } from "../src/db/pool.js";
import { S3StorageProvider } from "../src/storage/provider.js";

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

const S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://localhost:9000";
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY ?? "rustfsadmin";
const S3_SECRET_KEY = process.env.S3_SECRET_KEY ?? "rustfsadmin";

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing destructive reset on non-test database "${dbName}"`);
  }
}

describe("Phase 3(a): RustFS Storage, Migration 004, Composite FKs & RLS", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let sweeperPool: pg.Pool;
  let storage: S3StorageProvider;
  let shopAId: string;
  let ownerAId: string;
  let shopBId: string;
  let ownerBId: string;
  let supplierAId: string;
  let supplierBId: string;
  let billAId: string;
  let billBId: string;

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
    expect(applied).toContain("004_bills_files_jobs.sql");

    appPool = createAppPool(TEST_APP_URL);
    sweeperPool = new pg.Pool({ connectionString: TEST_SWEEPER_URL });

    storage = new S3StorageProvider({
      endpoint: S3_ENDPOINT,
      region: "us-east-1",
      bucket: "pramaan-test-bills",
      accessKeyId: S3_ACCESS_KEY,
      secretAccessKey: S3_SECRET_KEY,
    });
    await storage.ensureBucket();

    const resA = await appPool.query<{ user_id: string; shop_id: string }>(
      "SELECT user_id, shop_id FROM auth_signup_shop($1, $2, $3, $4)",
      ["p3-owner-a@kirana.in", "hash_a", "Phase3 Kirana A", "kirana"]
    );
    ownerAId = resA.rows[0].user_id;
    shopAId = resA.rows[0].shop_id;

    const resB = await appPool.query<{ user_id: string; shop_id: string }>(
      "SELECT user_id, shop_id FROM auth_signup_shop($1, $2, $3, $4)",
      ["p3-owner-b@kirana.in", "hash_b", "Phase3 Kirana B", "kirana"]
    );
    ownerBId = resB.rows[0].user_id;
    shopBId = resB.rows[0].shop_id;

    // Seed Shop A supplier, bill, file, line_item (with JSONB boxes), and extraction_run
    const seededA = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        const sup = await client.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name, gstin) VALUES ($1, 'Supplier A', '27AABCU9603R1ZM') RETURNING id",
          [shopAId]
        );
        const b = await client.query<{ id: string }>(
          "INSERT INTO bills (shop_id, supplier_id, status, total, created_by) VALUES ($1, $2, 'uploaded', 100.00, $3) RETURNING id",
          [shopAId, sup.rows[0].id, ownerAId]
        );
        await client.query(
          "INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256) VALUES ($1, $2, 1, $3, 'image/png', 128, 'sha_a')",
          [shopAId, b.rows[0].id, `shops/${shopAId}/bills/${b.rows[0].id}/p1.png`]
        );
        await client.query(
          `INSERT INTO line_items (shop_id, bill_id, row_index, raw_name, boxes) VALUES ($1, $2, 0, 'ITEM A', '{"page":1,"box":[10,20,30,40]}'::jsonb)`,
          [shopAId, b.rows[0].id]
        );
        await client.query(
          "INSERT INTO extraction_runs (shop_id, bill_id, model, prompt_version, parser_version, status) VALUES ($1, $2, 'mock', 'v1', 'v2', 'ok')",
          [shopAId, b.rows[0].id]
        );
        return { supplierId: sup.rows[0].id, billId: b.rows[0].id };
      },
      ownerAId
    );
    supplierAId = seededA.supplierId;
    billAId = seededA.billId;

    // Seed Shop B supplier, bill, and extraction_run
    const seededB = await withShopTransaction(
      appPool,
      shopBId,
      async (client) => {
        const sup = await client.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name, gstin) VALUES ($1, 'Supplier B', '09AAACM4154G1Z5') RETURNING id",
          [shopBId]
        );
        const b = await client.query<{ id: string }>(
          "INSERT INTO bills (shop_id, supplier_id, status, total, created_by) VALUES ($1, $2, 'uploaded', 200.00, $3) RETURNING id",
          [shopBId, sup.rows[0].id, ownerBId]
        );
        await client.query(
          "INSERT INTO extraction_runs (shop_id, bill_id, model, prompt_version, parser_version, status) VALUES ($1, $2, 'mock', 'v1', 'v2', 'ok')",
          [shopBId, b.rows[0].id]
        );
        return { supplierId: sup.rows[0].id, billId: b.rows[0].id };
      },
      ownerBId
    );
    supplierBId = seededB.supplierId;
    billBId = seededB.billId;
  });

  afterAll(async () => {
    await storage?.close();
    await sweeperPool?.end();
    await appPool?.end();
    await adminPool?.end();
  });

  it("uploads, reads via signed URL, rejects expired signed URL, and deletes in RustFS", async () => {
    const key = `test-objects/sample-${Date.now()}.bin`;
    const payload = Buffer.from("pramaan-synthetic-bill-bytes");

    await storage.putObject(key, payload, "application/octet-stream");

    const validUrl = await storage.getSignedReadUrl(key, 30);
    const okRes = await fetch(validUrl);
    expect(okRes.status).toBe(200);
    expect(Buffer.from(await okRes.arrayBuffer())).toEqual(payload);

    const shortUrl = await storage.getSignedReadUrl(key, 1);
    await new Promise((r) => setTimeout(r, 2100));
    const expiredRes = await fetch(shortUrl);
    expect(expiredRes.status).toBe(403);

    await storage.deleteObjects([key]);
    const afterDeleteRes = await fetch(await storage.getSignedReadUrl(key, 30));
    expect(afterDeleteRes.status).toBe(404);
  });

  it("enforces RLS on suppliers, bills, bill_files, line_items, and extraction_runs (reads and updates)", async () => {
    const noShop = await appPool.query("SELECT id FROM bills");
    expect(noShop.rowCount).toBe(0);

    const crossCheck = await withShopTransaction(appPool, shopAId, async (c) => {
      const readSuppliers = await c.query(
        "SELECT id FROM suppliers WHERE id = $1",
        [supplierBId]
      );
      const updSupplier = await c.query(
        "UPDATE suppliers SET name = 'Hacked' WHERE id = $1",
        [supplierBId]
      );
      const readRuns = await c.query(
        "SELECT id FROM extraction_runs WHERE bill_id = $1",
        [billBId]
      );
      const readBills = await c.query("SELECT id FROM bills WHERE id = $1", [
        billBId,
      ]);
      const updBill = await c.query(
        "UPDATE bills SET status = 'failed' WHERE id = $1",
        [billBId]
      );
      return {
        readSuppliers: readSuppliers.rowCount,
        updSupplier: updSupplier.rowCount,
        readRuns: readRuns.rowCount,
        readBills: readBills.rowCount,
        updBill: updBill.rowCount,
      };
    });

    expect(crossCheck).toEqual({
      readSuppliers: 0,
      updSupplier: 0,
      readRuns: 0,
      readBills: 0,
      updBill: 0,
    });

    const privs = await adminPool.query<{ has_priv: boolean }>(`
      SELECT has_table_privilege('public', 'bills', 'SELECT') AS has_priv
    `);
    expect(privs.rows[0].has_priv).toBe(false);
  });

  it("enforces composite foreign keys and storage_key prefix checks", async () => {
    // Shop A cannot insert line_item pointing to Shop B's bill
    await expect(
      withShopTransaction(appPool, shopAId, async (client) => {
        return client.query(
          "INSERT INTO line_items (shop_id, bill_id, row_index, raw_name) VALUES ($1, $2, 1, 'CROSS_SHOP_ITEM')",
          [shopAId, billBId]
        );
      })
    ).rejects.toThrow(/violates foreign key constraint/i);

    // Shop A cannot insert bill_file pointing to Shop B's bill
    await expect(
      withShopTransaction(appPool, shopAId, async (client) => {
        return client.query(
          "INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256) VALUES ($1, $2, 2, $3, 'image/png', 10, 'sha_evil')",
          [shopAId, billBId, `shops/${shopAId}/bills/evil.png`]
        );
      })
    ).rejects.toThrow(/violates foreign key constraint/i);

    // Shop A cannot insert bill pointing to Shop B's supplier
    await expect(
      withShopTransaction(appPool, shopAId, async (client) => {
        return client.query(
          "INSERT INTO bills (shop_id, supplier_id, status) VALUES ($1, $2, 'uploaded')",
          [shopAId, supplierBId]
        );
      })
    ).rejects.toThrow(/violates foreign key constraint/i);

    // storage_key must start with shops/<shop_id>/
    await expect(
      withShopTransaction(appPool, shopAId, async (client) => {
        return client.query(
          "INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256) VALUES ($1, $2, 2, $3, 'image/png', 10, 'sha_bad_key')",
          [shopAId, billAId, `shops/${shopBId}/bills/spoof.png`]
        );
      })
    ).rejects.toThrow(/violates check constraint/i);
  });

  it("supports deleting a supplier and deleting an original bill with a duplicate without clearing shop_id", async () => {
    const dupBillId = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        const orig = await client.query<{ id: string }>(
          "INSERT INTO bills (shop_id, supplier_id, status) VALUES ($1, $2, 'needs_review') RETURNING id",
          [shopAId, supplierAId]
        );
        const dup = await client.query<{ id: string }>(
          "INSERT INTO bills (shop_id, supplier_id, duplicate_of_bill_id, status) VALUES ($1, $2, $3, 'uploaded') RETURNING id",
          [shopAId, supplierAId, orig.rows[0].id]
        );

        // Delete supplier -> bills remain with supplier_id = NULL and shop_id intact
        await client.query("DELETE FROM suppliers WHERE id = $1", [supplierAId]);
        const afterSup = await client.query<{
          shop_id: string;
          supplier_id: string | null;
        }>("SELECT shop_id, supplier_id FROM bills WHERE id = $1", [
          dup.rows[0].id,
        ]);
        expect(afterSup.rows[0]).toEqual({ shop_id: shopAId, supplier_id: null });

        // Delete original bill -> duplicate remains with duplicate_of_bill_id = NULL and shop_id intact
        await client.query("DELETE FROM bills WHERE id = $1", [orig.rows[0].id]);
        const afterOrig = await client.query<{
          shop_id: string;
          duplicate_of_bill_id: string | null;
        }>("SELECT shop_id, duplicate_of_bill_id FROM bills WHERE id = $1", [
          dup.rows[0].id,
        ]);
        expect(afterOrig.rows[0]).toEqual({
          shop_id: shopAId,
          duplicate_of_bill_id: null,
        });

        return dup.rows[0].id;
      },
      ownerAId
    );
    expect(dupBillId).toBeTruthy();
  });

  it("isolates pending_file_deletions by shop for pramaan_app and restricts sweeping to pramaan_file_sweeper", async () => {
    // Shop B queues a pending deletion
    await withShopTransaction(appPool, shopBId, async (client) => {
      await client.query(
        "INSERT INTO pending_file_deletions (shop_id, storage_key) VALUES ($1, $2)",
        [shopBId, `shops/${shopBId}/bills/b1.png`]
      );
    });

    // pramaan_app scoped to Shop A cannot see Shop B's pending deletion or delete rows
    await withShopTransaction(appPool, shopAId, async (client) => {
      const seen = await client.query("SELECT * FROM pending_file_deletions");
      expect(seen.rowCount).toBe(0);
    });
    await expect(
      withShopTransaction(appPool, shopBId, async (client) => {
        return client.query("DELETE FROM pending_file_deletions");
      })
    ).rejects.toThrow(/permission denied/i);

    // Delete Shop A account (which has bill_files + duplicate-linked bills)
    await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        const res = await client.query<{ auth_delete_shop_account: boolean }>(
          "SELECT auth_delete_shop_account()"
        );
        expect(res.rows[0].auth_delete_shop_account).toBe(true);
      },
      ownerAId
    );

    // sweeperPool (pramaan_file_sweeper) can read and delete queued keys, but has 0 access to bills
    const sweeperRows = await sweeperPool.query<{ storage_key: string }>(
      "SELECT storage_key FROM pending_file_deletions ORDER BY storage_key"
    );
    expect(sweeperRows.rows.map((r) => r.storage_key)).toContain(
      `shops/${shopAId}/bills/${billAId}/p1.png`
    );

    await expect(
      sweeperPool.query("SELECT id FROM bills")
    ).rejects.toThrow(/permission denied/i);

    await sweeperPool.query(
      "DELETE FROM pending_file_deletions WHERE shop_id = $1",
      [shopAId]
    );
  });

  it("deletes a shop account that still has active supplier links, duplicate-bill links, and bill_files", async () => {
    const resC = await appPool.query<{ user_id: string; shop_id: string }>(
      "SELECT user_id, shop_id FROM auth_signup_shop($1, $2, $3, $4)",
      ["p3-owner-c@kirana.in", "hash_c", "Phase3 Kirana C", "kirana"]
    );
    const ownerCId = resC.rows[0].user_id;
    const shopCId = resC.rows[0].shop_id;
    const fileKey = `shops/${shopCId}/bills/orig-p1.png`;

    await withShopTransaction(
      appPool,
      shopCId,
      async (client) => {
        const sup = await client.query<{ id: string }>(
          "INSERT INTO suppliers (shop_id, name) VALUES ($1, 'Supplier C') RETURNING id",
          [shopCId]
        );
        const orig = await client.query<{ id: string }>(
          "INSERT INTO bills (shop_id, supplier_id, status, created_by) VALUES ($1, $2, 'needs_review', $3) RETURNING id",
          [shopCId, sup.rows[0].id, ownerCId]
        );
        await client.query(
          "INSERT INTO bill_files (shop_id, bill_id, page, storage_key, mime_type, size_bytes, sha256) VALUES ($1, $2, 1, $3, 'image/png', 64, 'sha_c')",
          [shopCId, orig.rows[0].id, fileKey]
        );
        await client.query(
          "INSERT INTO bills (shop_id, supplier_id, duplicate_of_bill_id, status, created_by) VALUES ($1, $2, $3, 'uploaded', $4)",
          [shopCId, sup.rows[0].id, orig.rows[0].id, ownerCId]
        );

        // Delete account WITHOUT deleting supplier or original bill first
        const delRes = await client.query<{ auth_delete_shop_account: boolean }>(
          "SELECT auth_delete_shop_account()"
        );
        expect(delRes.rows[0].auth_delete_shop_account).toBe(true);
      },
      ownerCId
    );

    const orphaned = await adminPool.query<{
      shops_cnt: string;
      users_cnt: string;
      suppliers_cnt: string;
      bills_cnt: string;
    }>(
      `SELECT
        (SELECT count(*) FROM shops WHERE id = $1) AS shops_cnt,
        (SELECT count(*) FROM users WHERE id = $2) AS users_cnt,
        (SELECT count(*) FROM suppliers WHERE shop_id = $1) AS suppliers_cnt,
        (SELECT count(*) FROM bills WHERE shop_id = $1) AS bills_cnt`,
      [shopCId, ownerCId]
    );
    expect(orphaned.rows[0]).toEqual({
      shops_cnt: "0",
      users_cnt: "0",
      suppliers_cnt: "0",
      bills_cnt: "0",
    });

    const sweeperRows = await sweeperPool.query<{ storage_key: string }>(
      "SELECT storage_key FROM pending_file_deletions WHERE shop_id = $1",
      [shopCId]
    );
    expect(sweeperRows.rows.map((r) => r.storage_key)).toEqual([fileKey]);

    await sweeperPool.query(
      "DELETE FROM pending_file_deletions WHERE shop_id = $1",
      [shopCId]
    );
  });
});
