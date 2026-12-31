import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config/env.js";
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

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing destructive reset on non-test database "${dbName}"`);
  }
}

function extractRefreshCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) {
    throw new Error("Expected set-cookie header");
  }
  const match = setCookie.match(/pramaan_refresh=([^;]+)/);
  if (!match) {
    throw new Error(`pramaan_refresh cookie not found in: ${setCookie}`);
  }
  return `pramaan_refresh=${match[1]}`;
}

describe("Phase 1(d): Members, Account Deletion & Migration 002 Lock", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let baseUrl = "";
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let config: AppConfig;

  beforeAll(async () => {
    assertTestDatabaseName(TEST_ADMIN_URL);
    adminPool = new pg.Pool({ connectionString: TEST_ADMIN_URL });

    await adminPool.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT ALL ON SCHEMA public TO postgres;
    `);
    const applied = await runMigrations(TEST_ADMIN_URL, TEST_APP_PASSWORD);
    expect(applied).toEqual([
      "001_init_auth_rls.sql",
      "002_lock_shop_for_account_and_staff.sql",
      "003_lock_user_on_refresh_and_password_change.sql",
      "004_bills_files_jobs.sql",
      "005_sweeper_orphan_and_stuck_jobs.sql",
      "006_derived_pages_and_corrections.sql",
      "007_products_categories_aliases.sql",
      "008_atomic_signup_categories.sql",
      "009_schema_migrations_read_grant.sql",
    ]);

    appPool = createAppPool(TEST_APP_URL);
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
    });

    const app = createApp({
      pool: appPool,
      config,
      authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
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
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await appPool?.end();
    await adminPool?.end();
  });

  it("allows owner to add, list, and remove staff (revoking access at once and freeing email)", async () => {
    // Owner A signs up
    const signupA = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner-m1@kirana.in",
        password: "ownerpassword1",
        shopName: "Member Test Kirana",
        sector: "kirana",
      }),
    });
    expect(signupA.status).toBe(201);
    const ownerABody = (await signupA.json()) as {
      accessToken: string;
      user: { id: string; shopId: string };
    };

    // Owner B signs up (for cross-shop tests)
    const signupB = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner-m2@pharmacy.in",
        password: "ownerpassword2",
        shopName: "Member Test Pharmacy",
        sector: "pharmacy",
      }),
    });
    expect(signupB.status).toBe(201);
    const ownerBBody = (await signupB.json()) as { accessToken: string };

    // Short temporary password rejected
    const shortStaff = await fetch(`${baseUrl}/v1/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerABody.accessToken}`,
      },
      body: JSON.stringify({
        email: "staff-m1@kirana.in",
        temporaryPassword: "short",
      }),
    });
    expect(shortStaff.status).toBe(400);
    const shortStaffBody = (await shortStaff.json()) as {
      error: string;
      details: Record<string, string[]>;
    };
    expect(shortStaffBody.error).toBe("Validation failed");
    expect(Array.isArray(shortStaffBody.details.temporaryPassword)).toBe(true);
    expect(shortStaffBody.details.temporaryPassword.length).toBeGreaterThan(0);

    // Owner A adds staff
    const createStaff = await fetch(`${baseUrl}/v1/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerABody.accessToken}`,
      },
      body: JSON.stringify({
        email: "staff-m1@kirana.in",
        temporaryPassword: "temppassword1",
      }),
    });
    expect(createStaff.status).toBe(201);
    const staffCreated = (await createStaff.json()) as {
      member: { userId: string; email: string; role: string; mustChangePassword: boolean };
    };
    expect(staffCreated.member.role).toBe("staff");
    expect(staffCreated.member.mustChangePassword).toBe(true);

    // Duplicate email rejected with 409
    const dupStaff = await fetch(`${baseUrl}/v1/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerABody.accessToken}`,
      },
      body: JSON.stringify({
        email: "staff-m1@kirana.in",
        temporaryPassword: "temppassword1",
      }),
    });
    expect(dupStaff.status).toBe(409);

    // Owner A lists members (sees 2)
    const listRes = await fetch(`${baseUrl}/v1/members`, {
      headers: { authorization: `Bearer ${ownerABody.accessToken}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { members: Array<{ email: string }> };
    expect(listBody.members.map((m) => m.email)).toEqual([
      "owner-m1@kirana.in",
      "staff-m1@kirana.in",
    ]);

    // Staff logs in, changes password, and is blocked from owner-only endpoints
    const staffLogin = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "staff-m1@kirana.in",
        password: "temppassword1",
      }),
    });
    const staffLoginBody = (await staffLogin.json()) as { accessToken: string };
    const staffChange = await fetch(`${baseUrl}/v1/auth/change-password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${staffLoginBody.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: "temppassword1",
        newPassword: "staffnewpass1",
      }),
    });
    const staffCookie = extractRefreshCookie(staffChange);
    const staffChangeBody = (await staffChange.json()) as { accessToken: string };

    // Staff gets 403 on /members and DELETE /account
    const staffList = await fetch(`${baseUrl}/v1/members`, {
      headers: { authorization: `Bearer ${staffChangeBody.accessToken}` },
    });
    expect(staffList.status).toBe(403);

    const staffDeleteAcc = await fetch(`${baseUrl}/v1/account`, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${staffChangeBody.accessToken}`,
      },
      body: JSON.stringify({ password: "staffnewpass1", confirm: "DELETE" }),
    });
    expect(staffDeleteAcc.status).toBe(403);

    // Owner B cannot delete Shop A's staff -> 404
    const crossDelete = await fetch(
      `${baseUrl}/v1/members/${staffCreated.member.userId}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerBBody.accessToken}` },
      }
    );
    expect(crossDelete.status).toBe(404);

    // Owner A deletes staff -> 204
    const delRes = await fetch(
      `${baseUrl}/v1/members/${staffCreated.member.userId}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerABody.accessToken}` },
      }
    );
    expect(delRes.status).toBe(204);

    // Staff's unexpired access token fails immediately on next request
    const staffMeAfter = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { authorization: `Bearer ${staffChangeBody.accessToken}` },
    });
    expect(staffMeAfter.status).toBe(401);

    // Staff's refresh token fails too
    const staffRefreshAfter = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: { cookie: staffCookie, "x-requested-with": "XMLHttpRequest" },
    });
    expect(staffRefreshAfter.status).toBe(401);

    // Deleted staff email can be reused immediately
    const reuseEmail = await fetch(`${baseUrl}/v1/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerABody.accessToken}`,
      },
      body: JSON.stringify({
        email: "staff-m1@kirana.in",
        temporaryPassword: "temppassword2",
      }),
    });
    expect(reuseEmail.status).toBe(201);
  }, 15_000);

  it("requires password + DELETE confirmation on DELETE /v1/account and leaves zero orphaned users", async () => {
    const signup = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner-del@kirana.in",
        password: "deletepass1",
        shopName: "Delete Me Kirana",
        sector: "kirana",
      }),
    });
    const cookie = extractRefreshCookie(signup);
    const body = (await signup.json()) as {
      accessToken: string;
      user: { id: string; shopId: string };
    };

    // Add a staff member to verify whole-shop deletion
    const addStaff = await fetch(`${baseUrl}/v1/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${body.accessToken}`,
      },
      body: JSON.stringify({
        email: "staff-del@kirana.in",
        temporaryPassword: "staffdelpass1",
      }),
    });
    expect(addStaff.status).toBe(201);

    // Missing/wrong confirmation -> 400
    const badConfirm = await fetch(`${baseUrl}/v1/account`, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${body.accessToken}`,
      },
      body: JSON.stringify({ password: "deletepass1", confirm: "NO" }),
    });
    expect(badConfirm.status).toBe(400);
    const badConfirmBody = (await badConfirm.json()) as {
      error: string;
      details: Record<string, string[]>;
    };
    expect(badConfirmBody.error).toBe("Validation failed");
    expect(Array.isArray(badConfirmBody.details.confirm)).toBe(true);
    expect(badConfirmBody.details.confirm.length).toBeGreaterThan(0);

    // Wrong password -> 401
    const badPw = await fetch(`${baseUrl}/v1/account`, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${body.accessToken}`,
      },
      body: JSON.stringify({ password: "wrongpassword1", confirm: "DELETE" }),
    });
    expect(badPw.status).toBe(401);

    // Valid DELETE /v1/account -> 204
    const delOk = await fetch(`${baseUrl}/v1/account`, {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${body.accessToken}`,
      },
      body: JSON.stringify({ password: "deletepass1", confirm: "DELETE" }),
    });
    expect(delOk.status).toBe(204);

    // Refresh cookie no longer works
    const refreshAfter = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
    });
    expect(refreshAfter.status).toBe(401);

    // Verify 0 shops, 0 memberships, 0 users remain for this shop
    const shops = await adminPool.query("SELECT id FROM shops WHERE id = $1", [
      body.user.shopId,
    ]);
    const users = await adminPool.query(
      "SELECT id FROM users WHERE email IN ($1, $2)",
      ["owner-del@kirana.in", "staff-del@kirana.in"]
    );
    expect(shops.rowCount).toBe(0);
    expect(users.rowCount).toBe(0);
  });

  it("serializes concurrent staff creation and shop account deletion with zero orphaned users (migration 002)", async () => {
    const signup = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner-race@kirana.in",
        password: "racepassword1",
        shopName: "Race Test Kirana",
        sector: "kirana",
      }),
    });
    const body = (await signup.json()) as {
      user: { id: string; shopId: string };
    };

    // Run concurrent add-staff and delete-account transactions against the same shop
    const [staffAttempt, deleteAttempt] = await Promise.allSettled([
      withShopTransaction(
        appPool,
        body.user.shopId,
        async (client) => {
          return client.query("SELECT * FROM auth_create_staff_member($1, $2)", [
            "staff-race@kirana.in",
            "dummy_hash",
          ]);
        },
        body.user.id
      ),
      withShopTransaction(
        appPool,
        body.user.shopId,
        async (client) => {
          return client.query("SELECT auth_delete_shop_account()");
        },
        body.user.id
      ),
    ]);

    expect(deleteAttempt.status).toBe("fulfilled");
    // Regardless of which transaction acquired the shop lock first, 0 users or shops may remain
    const remainingUsers = await adminPool.query(
      "SELECT id FROM users WHERE email IN ($1, $2)",
      ["owner-race@kirana.in", "staff-race@kirana.in"]
    );
    const remainingShops = await adminPool.query(
      "SELECT id FROM shops WHERE id = $1",
      [body.user.shopId]
    );
    expect(remainingUsers.rowCount).toBe(0);
    expect(remainingShops.rowCount).toBe(0);
    // And if delete won first, staffAttempt rejected; if staff won first, delete removed it too
    expect(["fulfilled", "rejected"]).toContain(staffAttempt.status);
  });

  it("rate limits DELETE /v1/account per user", async () => {
    const limitedApp = createApp({
      pool: appPool,
      config,
      authRateLimit: { windowMs: 60_000, maxAttempts: 2 },
    });

    let limitedUrl = "";
    const limitedServer = await new Promise<
      ReturnType<typeof limitedApp.listen>
    >((resolve) => {
      const s = limitedApp.listen(0, "127.0.0.1", () => {
        const addr = s.address() as AddressInfo;
        limitedUrl = `http://127.0.0.1:${addr.port}`;
        resolve(s);
      });
    });

    try {
      const signup = await fetch(`${limitedUrl}/v1/auth/signup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "del-limit@kirana.in",
          password: "deletepass1",
          shopName: "Delete Limit Kirana",
          sector: "kirana",
        }),
      });
      const { accessToken } = (await signup.json()) as { accessToken: string };

      const guessDelete = () =>
        fetch(`${limitedUrl}/v1/account`, {
          method: "DELETE",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            password: "wrongpassword1",
            confirm: "DELETE",
          }),
        });

      expect((await guessDelete()).status).toBe(401);
      expect((await guessDelete()).status).toBe(401);
      expect((await guessDelete()).status).toBe(429);
    } finally {
      await new Promise<void>((resolve, reject) => {
        limitedServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
