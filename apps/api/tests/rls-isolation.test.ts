import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool, withShopTransaction } from "../src/db/pool.js";

const TEST_ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ??
  "postgres://postgres:postgres@localhost:5433/pramaan_test";
const TEST_APP_PASSWORD =
  process.env.TEST_PRAMAAN_APP_PASSWORD ?? "pramaan_app_test_pw";
const TEST_APP_URL =
  process.env.TEST_DATABASE_URL ??
  `postgres://pramaan_app:${encodeURIComponent(TEST_APP_PASSWORD)}@localhost:5433/pramaan_test`;

function assertTestDatabaseName(connectionString: string): string {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `Refusing destructive test reset on non-test database "${dbName}". Database name must end with "_test".`
    );
  }
  return dbName;
}

describe("Phase 1(b): Migrations, Roles, RLS & Shop Isolation", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let shopAId: string;
  let ownerAId: string;
  let staffAId: string;
  let shopBId: string;
  let ownerBId: string;

  beforeAll(async () => {
    const expectedDb = assertTestDatabaseName(TEST_ADMIN_URL);
    adminPool = new pg.Pool({ connectionString: TEST_ADMIN_URL });

    const dbCheck = await adminPool.query<{ current_database: string }>(
      "SELECT current_database()"
    );
    if (
      dbCheck.rows[0].current_database !== expectedDb ||
      !dbCheck.rows[0].current_database.endsWith("_test")
    ) {
      throw new Error(
        `Refusing destructive test reset on "${dbCheck.rows[0].current_database}".`
      );
    }

    // Reset public schema without granting CREATE to PUBLIC (matches production least privilege)
    await adminPool.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT ALL ON SCHEMA public TO postgres;
    `);

    const applied = await runMigrations(TEST_ADMIN_URL, TEST_APP_PASSWORD);
    expect(applied).toContain("001_init_auth_rls.sql");

    // Re-running migrations on an already-migrated DB should be a no-op
    const secondRun = await runMigrations(TEST_ADMIN_URL, TEST_APP_PASSWORD);
    expect(secondRun).toEqual([]);

    appPool = createAppPool(TEST_APP_URL);

    // Seed two separate shops via the SECURITY DEFINER signup function as pramaan_app
    const resA = await appPool.query<{
      user_id: string;
      shop_id: string;
      role: string;
    }>("SELECT * FROM auth_signup_shop($1, $2, $3, $4)", [
      "owner-a@kirana.in",
      "argon2id_dummy_hash_a",
      "Shop A Kirana",
      "kirana",
    ]);
    ownerAId = resA.rows[0].user_id;
    shopAId = resA.rows[0].shop_id;

    // Seed one staff member in Shop A using shop + acting-user transaction context
    const staffRes = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ user_id: string }>(
          "SELECT user_id FROM auth_create_staff_member($1, $2)",
          ["staff-a@kirana.in", "argon2id_dummy_hash_staff_a"]
        );
      },
      ownerAId
    );
    staffAId = staffRes.rows[0].user_id;

    const resB = await appPool.query<{
      user_id: string;
      shop_id: string;
      role: string;
    }>("SELECT * FROM auth_signup_shop($1, $2, $3, $4)", [
      "owner-b@pharmacy.in",
      "argon2id_dummy_hash_b",
      "Shop B Pharmacy",
      "pharmacy",
    ]);
    ownerBId = resB.rows[0].user_id;
    shopBId = resB.rows[0].shop_id;
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("connects as pramaan_app with no superuser or BYPASSRLS and cannot create objects in public", async () => {
    const res = await appPool.query<{
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(`
      SELECT
        current_user,
        r.rolsuper,
        r.rolbypassrls
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);

    expect(res.rows[0].current_user).toBe("pramaan_app");
    expect(res.rows[0].rolsuper).toBe(false);
    expect(res.rows[0].rolbypassrls).toBe(false);

    await expect(
      appPool.query("CREATE TABLE public.rogue_table (id int)")
    ).rejects.toThrow(/permission denied for schema public/i);
  });

  it("returns 0 rows from shops, memberships, and users when app.current_shop_id is unset", async () => {
    const shops = await appPool.query("SELECT id, name FROM shops");
    const memberships = await appPool.query("SELECT id, shop_id FROM memberships");
    const users = await appPool.query("SELECT id, email FROM users");

    expect(shops.rowCount).toBe(0);
    expect(memberships.rowCount).toBe(0);
    expect(users.rowCount).toBe(0);
  });

  it("scopes shops, memberships, and users strictly to app.current_shop_id and blocks cross-shop writes", async () => {
    const shopAData = await withShopTransaction(appPool, shopAId, async (client) => {
      const shops = await client.query<{ id: string; name: string }>(
        "SELECT id, name FROM shops"
      );
      const memberships = await client.query<{ user_id: string; shop_id: string }>(
        "SELECT user_id, shop_id FROM memberships ORDER BY role"
      );
      const users = await client.query<{ id: string; email: string }>(
        "SELECT id, email FROM users ORDER BY email"
      );
      return { shops: shops.rows, memberships: memberships.rows, users: users.rows };
    });

    expect(shopAData.shops).toEqual([{ id: shopAId, name: "Shop A Kirana" }]);
    expect(shopAData.memberships).toHaveLength(2);
    expect(shopAData.users.map((u) => u.email)).toEqual([
      "owner-a@kirana.in",
      "staff-a@kirana.in",
    ]);

    const crossShopAttempt = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        const shops = await client.query("SELECT id FROM shops WHERE id = $1", [
          shopBId,
        ]);
        const users = await client.query("SELECT id FROM users WHERE id = $1", [
          ownerBId,
        ]);
        const updateOtherShop = await client.query(
          "UPDATE shops SET name = 'Hacked' WHERE id = $1",
          [shopBId]
        );
        return {
          shops: shops.rowCount,
          users: users.rowCount,
          updated: updateOtherShop.rowCount,
        };
      }
    );

    expect(crossShopAttempt.shops).toBe(0);
    expect(crossShopAttempt.users).toBe(0);
    expect(crossShopAttempt.updated).toBe(0);
  });

  it("blocks pramaan_app from reading users.password_hash or touching refresh_tokens", async () => {
    await expect(
      withShopTransaction(appPool, shopAId, async (client) => {
        return client.query("SELECT password_hash FROM users");
      })
    ).rejects.toThrow(/permission denied/i);

    await expect(
      appPool.query("SELECT * FROM refresh_tokens")
    ).rejects.toThrow(/permission denied/i);

    await expect(
      appPool.query(
        "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')",
        [ownerAId, "direct_insert_attempt"]
      )
    ).rejects.toThrow(/permission denied/i);
  });

  it("owns SECURITY DEFINER auth functions with pramaan_auth_definer and revokes EXECUTE from PUBLIC", async () => {
    const res = await adminPool.query<{
      proname: string;
      owner: string;
      public_can_exec: boolean;
      app_can_exec: boolean;
    }>(`
      SELECT
        p.proname,
        pg_get_userbyid(p.proowner) AS owner,
        has_function_privilege('public', p.oid, 'EXECUTE') AS public_can_exec,
        has_function_privilege('pramaan_app', p.oid, 'EXECUTE') AS app_can_exec
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname LIKE 'auth_%'
      ORDER BY p.proname
    `);

    expect(res.rowCount).toBe(10);
    for (const row of res.rows) {
      expect(row.owner).toBe("pramaan_auth_definer");
      expect(row.public_can_exec).toBe(false);
      expect(row.app_can_exec).toBe(true);
    }
  });

  it("scopes auth_get_user_password_hash and auth_change_password via transaction-local shop and user context", async () => {
    await expect(
      appPool.query("SELECT auth_get_user_password_hash()")
    ).rejects.toThrow(/shop and user context required/i);

    // Owner B in Shop A's context returns NULL / false
    const crossHash = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ auth_get_user_password_hash: string | null }>(
          "SELECT auth_get_user_password_hash()"
        );
      },
      ownerBId
    );
    expect(crossHash.rows[0].auth_get_user_password_hash).toBeNull();

    const crossChange = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ auth_change_password: boolean }>(
          "SELECT auth_change_password($1)",
          ["hijacked_hash"]
        );
      },
      ownerBId
    );
    expect(crossChange.rows[0].auth_change_password).toBe(false);

    // Owner A in Shop A's context reads their own hash
    const ownHash = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ auth_get_user_password_hash: string | null }>(
          "SELECT auth_get_user_password_hash()"
        );
      },
      ownerAId
    );
    expect(ownHash.rows[0].auth_get_user_password_hash).toBe(
      "argon2id_dummy_hash_a"
    );
  });

  it("prevents staff or cross-shop owners from misusing member and account functions", async () => {
    // Staff cannot create staff
    await expect(
      withShopTransaction(
        appPool,
        shopAId,
        async (client) => {
          return client.query("SELECT * FROM auth_create_staff_member($1, $2)", [
            "rogue@kirana.in",
            "hash",
          ]);
        },
        staffAId
      )
    ).rejects.toThrow(/owner role required/i);

    // Shop B's owner cannot create staff in Shop A
    await expect(
      withShopTransaction(
        appPool,
        shopAId,
        async (client) => {
          return client.query("SELECT * FROM auth_create_staff_member($1, $2)", [
            "rogue2@kirana.in",
            "hash",
          ]);
        },
        ownerBId
      )
    ).rejects.toThrow(/owner role required/i);

    // Staff cannot delete staff
    await expect(
      withShopTransaction(
        appPool,
        shopAId,
        async (client) => {
          return client.query("SELECT auth_delete_staff_member($1)", [staffAId]);
        },
        staffAId
      )
    ).rejects.toThrow(/owner role required/i);

    // Owner of Shop B cannot delete Shop A's staff (even under Shop B's context or Shop A's context)
    const crossDeleteUnderB = await withShopTransaction(
      appPool,
      shopBId,
      async (client) => {
        return client.query<{ auth_delete_staff_member: boolean }>(
          "SELECT auth_delete_staff_member($1)",
          [staffAId]
        );
      },
      ownerBId
    );
    expect(crossDeleteUnderB.rows[0].auth_delete_staff_member).toBe(false);

    await expect(
      withShopTransaction(
        appPool,
        shopAId,
        async (client) => {
          return client.query("SELECT auth_delete_staff_member($1)", [staffAId]);
        },
        ownerBId
      )
    ).rejects.toThrow(/owner role required/i);

    // Shop A's owner cannot delete Shop A's owner via auth_delete_staff_member
    const deleteOwnerRes = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ auth_delete_staff_member: boolean }>(
          "SELECT auth_delete_staff_member($1)",
          [ownerAId]
        );
      },
      ownerAId
    );
    expect(deleteOwnerRes.rows[0].auth_delete_staff_member).toBe(false);

    // Staff cannot delete the shop account
    await expect(
      withShopTransaction(
        appPool,
        shopAId,
        async (client) => {
          return client.query("SELECT auth_delete_shop_account()");
        },
        staffAId
      )
    ).rejects.toThrow(/owner role required/i);

    // Shop B's owner cannot delete Shop A's account
    await expect(
      withShopTransaction(
        appPool,
        shopAId,
        async (client) => {
          return client.query("SELECT auth_delete_shop_account()");
        },
        ownerBId
      )
    ).rejects.toThrow(/owner role required/i);
  });

  it("handles refresh token rotation, expiry, reuse revocation, and parallel refresh safely", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const past = new Date(Date.now() - 60 * 1000).toISOString();

    // 1. Expired token returns 'expired'
    await appPool.query("SELECT auth_issue_refresh_token($1, $2, $3)", [
      ownerAId,
      "tok_expired",
      past,
    ]);
    const expRes = await appPool.query<{ status: string }>(
      "SELECT status FROM auth_rotate_refresh_token($1, $2, $3)",
      ["tok_expired", "tok_unused", future]
    );
    expect(expRes.rows[0].status).toBe("expired");

    // 2. Valid rotation succeeds
    await appPool.query("SELECT auth_issue_refresh_token($1, $2, $3)", [
      ownerAId,
      "tok_1",
      future,
    ]);
    const rot1 = await appPool.query<{ status: string; user_id: string }>(
      "SELECT status, user_id FROM auth_rotate_refresh_token($1, $2, $3)",
      ["tok_1", "tok_2", future]
    );
    expect(rot1.rows[0]).toEqual({ status: "ok", user_id: ownerAId });

    // 3. Two parallel refreshes on tok_2: exactly one succeeds ('ok'), the other sees 'reused'
    const [p1, p2] = await Promise.all([
      appPool.query<{ status: string }>(
        "SELECT status FROM auth_rotate_refresh_token($1, $2, $3)",
        ["tok_2", "tok_3a", future]
      ),
      appPool.query<{ status: string }>(
        "SELECT status FROM auth_rotate_refresh_token($1, $2, $3)",
        ["tok_2", "tok_3b", future]
      ),
    ]);
    const statuses = [p1.rows[0].status, p2.rows[0].status].sort();
    expect(statuses).toEqual(["ok", "reused"]);

    // 4. Because reuse was detected on tok_2, all active tokens (including tok_3a/tok_3b) are now revoked
    const afterReuse = await appPool.query<{ status: string }>(
      "SELECT status FROM auth_rotate_refresh_token($1, $2, $3)",
      ["tok_3a", "tok_4", future]
    );
    const afterReuseB = await appPool.query<{ status: string }>(
      "SELECT status FROM auth_rotate_refresh_token($1, $2, $3)",
      ["tok_3b", "tok_4", future]
    );
    expect([afterReuse.rows[0].status, afterReuseB.rows[0].status]).toContain(
      "reused"
    );
  });

  it("deletes staff cleanly (allowing email reuse) and deletes shop account with zero orphaned users", async () => {
    // Issue a refresh token for staffA to verify cascade deletion
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await appPool.query("SELECT auth_issue_refresh_token($1, $2, $3)", [
      staffAId,
      "staff_tok_1",
      future,
    ]);

    // Valid staff deletion
    const delStaff = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ auth_delete_staff_member: boolean }>(
          "SELECT auth_delete_staff_member($1)",
          [staffAId]
        );
      },
      ownerAId
    );
    expect(delStaff.rows[0].auth_delete_staff_member).toBe(true);

    // Email can be reused immediately for a new staff member
    const recreated = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ user_id: string }>(
          "SELECT user_id FROM auth_create_staff_member($1, $2)",
          ["staff-a@kirana.in", "argon2id_dummy_hash_staff_a_new"]
        );
      },
      ownerAId
    );
    expect(recreated.rows[0].user_id).not.toBe(staffAId);

    // Delete Shop A account completely
    const delAccount = await withShopTransaction(
      appPool,
      shopAId,
      async (client) => {
        return client.query<{ auth_delete_shop_account: boolean }>(
          "SELECT auth_delete_shop_account()"
        );
      },
      ownerAId
    );
    expect(delAccount.rows[0].auth_delete_shop_account).toBe(true);

    // Verify with adminPool: 0 shops, 0 memberships, 0 users, 0 refresh_tokens remain for Shop A
    const remainingShops = await adminPool.query(
      "SELECT id FROM shops WHERE id = $1",
      [shopAId]
    );
    const remainingMemberships = await adminPool.query(
      "SELECT id FROM memberships WHERE shop_id = $1",
      [shopAId]
    );
    const remainingUsers = await adminPool.query(
      "SELECT id FROM users WHERE email IN ($1, $2)",
      ["owner-a@kirana.in", "staff-a@kirana.in"]
    );
    const remainingTokens = await adminPool.query(
      "SELECT id FROM refresh_tokens WHERE user_id IN ($1, $2)",
      [ownerAId, recreated.rows[0].user_id]
    );

    expect(remainingShops.rowCount).toBe(0);
    expect(remainingMemberships.rowCount).toBe(0);
    expect(remainingUsers.rowCount).toBe(0);
    expect(remainingTokens.rowCount).toBe(0);

    // Shop B is completely untouched
    const shopBStillExists = await adminPool.query(
      "SELECT id FROM shops WHERE id = $1",
      [shopBId]
    );
    expect(shopBStillExists.rowCount).toBe(1);
  });
});
