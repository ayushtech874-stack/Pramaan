import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  MIGRATION_APPLY_COMMAND,
  PendingMigrationsError,
  assertNoPendingMigrations,
} from "@pramaan/shared";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, runMigrations } from "../src/db/migrate.js";
import { createAppPool } from "../src/db/pool.js";

const execFileAsync = promisify(execFile);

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

async function runStartupScript(
  scriptRelPath: string,
  extraEnv: Record<string, string>
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", path.resolve(process.cwd(), scriptRelPath)],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ...extraEnv,
        },
        timeout: 15_000,
      }
    );
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("Phase 7(b): Pending Migration Startup Guard (API & Worker)", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;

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
    expect(applied).toContain("009_schema_migrations_read_grant.sql");
    appPool = createAppPool(TEST_APP_URL);
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it("allows startup when all migrations are applied and restricts pramaan_app to read-only on schema_migrations", async () => {
    await expect(
      assertNoPendingMigrations(appPool, MIGRATIONS_DIR, "Pramaan API")
    ).resolves.toBeUndefined();

    await expect(
      appPool.query("INSERT INTO schema_migrations (filename) VALUES ('999_hack.sql')")
    ).rejects.toThrow(/permission denied/i);
  });

  it("throws PendingMigrationsError for missing schema_migrations (42P01) or revoked grant (42501)", async () => {
    // 42P01 empty DB
    const emptyPool = {
      query: async () => {
        const e = new Error('relation "schema_migrations" does not exist') as Error & {
          code: string;
        };
        e.code = "42P01";
        throw e;
      },
    };
    await expect(
      assertNoPendingMigrations(emptyPool, MIGRATIONS_DIR, "Pramaan API")
    ).rejects.toThrow(PendingMigrationsError);

    // 42501 when migration 009 grant is missing
    await adminPool.query("REVOKE SELECT ON TABLE schema_migrations FROM pramaan_app");
    try {
      await expect(
        assertNoPendingMigrations(appPool, MIGRATIONS_DIR, "Pramaan worker")
      ).rejects.toThrow(/migrate\.ts/);
    } finally {
      await adminPool.query("GRANT SELECT ON TABLE schema_migrations TO pramaan_app");
    }
  });

  it("refuses to start both API and worker subprocesses when a migration is pending and never auto-applies it", async () => {
    await adminPool.query(
      "DELETE FROM schema_migrations WHERE filename = '008_atomic_signup_categories.sql'"
    );

    try {
      const apiRes = await runStartupScript("apps/api/src/server.ts", {
        NODE_ENV: "test",
        PORT: "4099",
        DATABASE_URL: TEST_APP_URL,
        JWT_ACCESS_SECRET: "test-access-secret-with-at-least-32-chars",
        CORS_ORIGIN: "http://localhost:3000",
        COOKIE_SECURE: "false",
      });
      expect(apiRes.code).not.toBe(0);
      expect(apiRes.stderr).toContain("Pramaan API refused to start");
      expect(apiRes.stderr).toContain("008_atomic_signup_categories.sql");
      expect(apiRes.stderr).toContain(MIGRATION_APPLY_COMMAND);

      const workerRes = await runStartupScript("apps/worker/src/index.ts", {
        NODE_ENV: "test",
        DATABASE_URL: TEST_APP_URL,
      });
      expect(workerRes.code).not.toBe(0);
      expect(workerRes.stderr).toContain("Pramaan worker refused to start");
      expect(workerRes.stderr).toContain("008_atomic_signup_categories.sql");
      expect(workerRes.stderr).toContain(MIGRATION_APPLY_COMMAND);

      // Must NEVER auto-apply the pending migration
      const checkRow = await adminPool.query(
        "SELECT 1 FROM schema_migrations WHERE filename = '008_atomic_signup_categories.sql'"
      );
      expect(checkRow.rowCount).toBe(0);
    } finally {
      await adminPool.query(
        "INSERT INTO schema_migrations (filename) VALUES ('008_atomic_signup_categories.sql') ON CONFLICT DO NOTHING"
      );
    }
  });
});
