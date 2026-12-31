import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool, withShopTransaction } from "../src/db/pool.js";
import { hashPassword } from "../src/modules/auth/crypto.js";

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

describe("Phase 1(c): Auth Endpoints, Cookies, CSRF, Rate Limit & DB Checks", () => {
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
    await runMigrations(TEST_ADMIN_URL, TEST_APP_PASSWORD);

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
      authRateLimit: { windowMs: 60_000, maxAttempts: 50 },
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
    await new Promise<void>((resolve, reject) => {
      server?.close((err) => (err ? reject(err) : resolve()));
    });
    await appPool?.end();
    await adminPool?.end();
  });

  it("fails at startup if JWT_ACCESS_SECRET is missing or too short", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: TEST_APP_URL,
      })
    ).toThrow(/JWT_ACCESS_SECRET/i);

    expect(() =>
      loadConfig({
        DATABASE_URL: TEST_APP_URL,
        JWT_ACCESS_SECRET: "too-short",
      })
    ).toThrow(/JWT_ACCESS_SECRET/i);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        COOKIE_SECURE: "false",
        DATABASE_URL: TEST_APP_URL,
        JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      })
    ).toThrow(/COOKIE_SECURE/i);
  });

  it("enforces minimum password length on signup and rejects duplicate email", async () => {
    const shortRes = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "short@kirana.in",
        password: "1234567",
        shopName: "Short PW Shop",
        sector: "kirana",
      }),
    });
    expect(shortRes.status).toBe(400);
    const shortBody = (await shortRes.json()) as {
      error: string;
      details: Record<string, string[]>;
    };
    expect(shortBody.error).toBe("Validation failed");
    expect(Array.isArray(shortBody.details.password)).toBe(true);
    expect(shortBody.details.password.length).toBeGreaterThan(0);

    // Bad email/shopName/sector must still return 400 with exact field error keys
    const badSignupRes = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "not-an-email",
        password: "",
        shopName: "   ",
        sector: "invalid-sector",
      }),
    });
    expect(badSignupRes.status).toBe(400);
    const badSignupBody = (await badSignupRes.json()) as {
      error: string;
      details: Record<string, string[]>;
    };
    expect(badSignupBody.error).toBe("Validation failed");
    expect(Object.keys(badSignupBody.details).sort()).toEqual([
      "email",
      "password",
      "sector",
      "shopName",
    ]);

    const okRes = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner1@kirana.in",
        password: "securepassword1",
        shopName: "Kirana One",
        sector: "kirana",
      }),
    });
    expect(okRes.status).toBe(201);

    const setCookie = okRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("pramaan_refresh=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");

    const okBody = (await okRes.json()) as Record<string, unknown>;
    expect(typeof okBody.accessToken).toBe("string");
    expect(okBody).not.toHaveProperty("refreshToken");

    // Duplicate email returns 409
    const dupRes = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "OWNER1@kirana.in",
        password: "securepassword1",
        shopName: "Duplicate Shop",
        sector: "kirana",
      }),
    });
    expect(dupRes.status).toBe(409);
  });

  it("returns identical 401 error for unknown email and wrong password", async () => {
    const unknownRes = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "nobody@kirana.in",
        password: "securepassword1",
      }),
    });
    expect(unknownRes.status).toBe(401);
    const unknownBody = await unknownRes.json();

    const wrongPwRes = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner1@kirana.in",
        password: "wrongpassword1",
      }),
    });
    expect(wrongPwRes.status).toBe(401);
    const wrongPwBody = await wrongPwRes.json();

    expect(unknownBody).toEqual(wrongPwBody);
    expect(unknownBody).toEqual({ error: "Invalid email or password" });
  });

  it("enforces CSRF checks, rotates refresh tokens, and revokes on token reuse", async () => {
    const loginRes = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner1@kirana.in",
        password: "securepassword1",
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie1 = extractRefreshCookie(loginRes);

    // Missing CSRF header -> 403
    const noCsrfRes = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: { cookie: cookie1 },
    });
    expect(noCsrfRes.status).toBe(403);

    // Mismatched Origin -> 403
    const badOriginRes = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: {
        cookie: cookie1,
        "x-requested-with": "XMLHttpRequest",
        origin: "https://evil.example.com",
      },
    });
    expect(badOriginRes.status).toBe(403);

    // Valid refresh rotates cookie1 -> cookie2
    const refresh1 = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: {
        cookie: cookie1,
        "x-requested-with": "XMLHttpRequest",
        origin: "http://localhost:3000",
      },
    });
    expect(refresh1.status).toBe(200);
    const cookie2 = extractRefreshCookie(refresh1);
    expect(cookie2).not.toBe(cookie1);

    // Reusing cookie1 -> 401 AND revokes cookie2 too
    const reuseRes = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: {
        cookie: cookie1,
        "x-requested-with": "XMLHttpRequest",
      },
    });
    expect(reuseRes.status).toBe(401);

    const afterReuse = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: {
        cookie: cookie2,
        "x-requested-with": "XMLHttpRequest",
      },
    });
    expect(afterReuse.status).toBe(401);
  });

  it("handles two parallel refresh requests safely (only one succeeds)", async () => {
    const loginRes = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner1@kirana.in",
        password: "securepassword1",
      }),
    });
    const cookie = extractRefreshCookie(loginRes);

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/v1/auth/refresh`, {
        method: "POST",
        headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      }),
      fetch(`${baseUrl}/v1/auth/refresh`, {
        method: "POST",
        headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 401]);
  });

  it("revokes refresh token on logout", async () => {
    const loginRes = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner1@kirana.in",
        password: "securepassword1",
      }),
    });
    const cookie = extractRefreshCookie(loginRes);

    const logoutRes = await fetch(`${baseUrl}/v1/auth/logout`, {
      method: "POST",
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
    });
    expect(logoutRes.status).toBe(204);

    const refreshAfterLogout = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
    });
    expect(refreshAfterLogout.status).toBe(401);
  });

  it("blocks must_change_password users until password is changed, and checks DB membership on every request", async () => {
    // Create a shop owner and a staff user (with must_change_password = true)
    const signupRes = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "owner2@kirana.in",
        password: "ownerpassword1",
        shopName: "Kirana Two",
        sector: "kirana",
      }),
    });
    const signupBody = (await signupRes.json()) as {
      user: { id: string; shopId: string };
    };

    const tempHash = await hashPassword("temppass123");
    const staffRow = await withShopTransaction(
      appPool,
      signupBody.user.shopId,
      async (client) => {
        return client.query<{ user_id: string }>(
          "SELECT user_id FROM auth_create_staff_member($1, $2)",
          ["staff2@kirana.in", tempHash]
        );
      },
      signupBody.user.id
    );
    const staffUserId = staffRow.rows[0].user_id;

    // Staff logs in -> mustChangePassword = true
    const staffLogin = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "staff2@kirana.in",
        password: "temppass123",
      }),
    });
    expect(staffLogin.status).toBe(200);
    const staffCookie = extractRefreshCookie(staffLogin);
    const staffBody = (await staffLogin.json()) as {
      accessToken: string;
      user: { mustChangePassword: boolean };
    };
    expect(staffBody.user.mustChangePassword).toBe(true);

    // Blocked from /v1/auth/me while must_change_password = true
    const blockedMe = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { authorization: `Bearer ${staffBody.accessToken}` },
    });
    expect(blockedMe.status).toBe(403);
    const blockedJson = (await blockedMe.json()) as { code: string };
    expect(blockedJson.code).toBe("MUST_CHANGE_PASSWORD");

    // Staff cannot reuse the same temporary password as the new password
    const samePwRes = await fetch(`${baseUrl}/v1/auth/change-password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${staffBody.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: "temppass123",
        newPassword: "temppass123",
      }),
    });
    expect(samePwRes.status).toBe(400);

    // Staff changes password
    const changeRes = await fetch(`${baseUrl}/v1/auth/change-password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${staffBody.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: "temppass123",
        newPassword: "newstaffpassword1",
      }),
    });
    expect(changeRes.status).toBe(200);
    const changeBody = (await changeRes.json()) as {
      accessToken: string;
      user: { mustChangePassword: boolean };
    };
    expect(changeBody.user.mustChangePassword).toBe(false);

    // Old refresh token was revoked by change-password
    const oldRefresh = await fetch(`${baseUrl}/v1/auth/refresh`, {
      method: "POST",
      headers: { cookie: staffCookie, "x-requested-with": "XMLHttpRequest" },
    });
    expect(oldRefresh.status).toBe(401);

    // Now /v1/auth/me succeeds
    const allowedMe = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { authorization: `Bearer ${changeBody.accessToken}` },
    });
    expect(allowedMe.status).toBe(200);

    // Remove staff in DB -> existing unexpired accessToken is rejected immediately on next request
    await withShopTransaction(
      appPool,
      signupBody.user.shopId,
      async (client) => {
        await client.query("SELECT auth_delete_staff_member($1)", [staffUserId]);
      },
      signupBody.user.id
    );

    const afterRemoval = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { authorization: `Bearer ${changeBody.accessToken}` },
    });
    expect(afterRemoval.status).toBe(401);
  }, 15_000);

  it("rate limits signup and login", async () => {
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
      const attempt = () =>
        fetch(`${limitedUrl}/v1/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "nobody@kirana.in",
            password: "wrongpassword1",
          }),
        });

      expect((await attempt()).status).toBe(401);
      expect((await attempt()).status).toBe(401);
      expect((await attempt()).status).toBe(429);
    } finally {
      await new Promise<void>((resolve, reject) => {
        limitedServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("rate limits change-password per user", async () => {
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
          email: "cp-limit@kirana.in",
          password: "securepassword1",
          shopName: "CP Limit Kirana",
          sector: "kirana",
        }),
      });
      const { accessToken } = (await signup.json()) as { accessToken: string };

      const guess = () =>
        fetch(`${limitedUrl}/v1/auth/change-password`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            currentPassword: "wrongpassword1",
            newPassword: "newpassword123",
          }),
        });

      expect((await guess()).status).toBe(401);
      expect((await guess()).status).toBe(401);
      expect((await guess()).status).toBe(429);
    } finally {
      await new Promise<void>((resolve, reject) => {
        limitedServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("ensures no token from a concurrent refresh survives a password change (migration 003)", async () => {
    const signup = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "race-cp@kirana.in",
        password: "racepassword1",
        shopName: "Race CP Kirana",
        sector: "kirana",
      }),
    });
    const { user } = (await signup.json()) as {
      user: { id: string; shopId: string };
    };

    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await appPool.query("SELECT auth_issue_refresh_token($1, $2, $3)", [
      user.id,
      "race_tok_initial",
      future,
    ]);

    const newHash = await hashPassword("racepassword2");

    // Run refresh rotation and password change concurrently
    await Promise.all([
      appPool.query("SELECT * FROM auth_rotate_refresh_token($1, $2, $3)", [
        "race_tok_initial",
        "race_tok_rotated",
        future,
      ]),
      withShopTransaction(
        appPool,
        user.shopId,
        async (client) => {
          return client.query("SELECT auth_change_password($1)", [newHash]);
        },
        user.id
      ),
    ]);

    // Regardless of which acquired the user row lock first, 0 active tokens may remain
    const activeTokens = await adminPool.query(
      "SELECT id FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL",
      [user.id]
    );
    expect(activeTokens.rowCount).toBe(0);
  });
});
