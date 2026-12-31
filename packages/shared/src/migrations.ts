import fs from "node:fs/promises";
import path from "node:path";

export const MIGRATION_APPLY_COMMAND =
  "node --env-file=.env --import tsx apps/api/src/db/migrate.ts";

export interface MigrationQueryPool {
  query(sql: string): Promise<{ rows: Array<{ filename: string }> }>;
}

export interface PendingMigrationsResult {
  pending: string[];
  reason?: "schema_migrations_missing" | "permission_denied";
}

export class PendingMigrationsError extends Error {
  readonly pending: string[];

  constructor(message: string, pending: string[]) {
    super(message);
    this.name = "PendingMigrationsError";
    this.pending = pending;
  }
}

/**
 * Lists numbered SQL migration filenames in sorted order.
 */
export async function listMigrationFiles(
  migrationsDir: string
): Promise<string[]> {
  const files = await fs.readdir(migrationsDir);
  return files.filter((f) => f.endsWith(".sql")).sort();
}

/**
 * Resolves the workspace's `apps/api/migrations` directory from any workspace root or nested file.
 */
export function resolveMigrationsDir(fromDir: string): string {
  return path.resolve(fromDir, "apps/api/migrations");
}

/**
 * Checks whether any SQL migration files on disk have not been recorded in `schema_migrations`.
 * Never creates tables or applies migrations automatically.
 */
export async function checkPendingMigrations(
  pool: MigrationQueryPool,
  migrationsDir: string
): Promise<PendingMigrationsResult> {
  const expectedFiles = await listMigrationFiles(migrationsDir);

  let appliedRows: Array<{ filename: string }>;
  try {
    const res = await pool.query("SELECT filename FROM schema_migrations");
    appliedRows = res.rows;
  } catch (err) {
    const pgCode =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (pgCode === "42P01") {
      return {
        pending: expectedFiles,
        reason: "schema_migrations_missing",
      };
    }
    if (pgCode === "42501") {
      const grantFile = expectedFiles.filter((f) => f >= "009_");
      return {
        pending: grantFile.length > 0 ? grantFile : expectedFiles,
        reason: "permission_denied",
      };
    }
    throw err;
  }

  const applied = new Set(appliedRows.map((r) => r.filename));
  const pending = expectedFiles.filter((f) => !applied.has(f));
  return { pending };
}

/**
 * Refuses startup when any database migration is pending, with a clear message
 * explaining how to apply pending migrations manually.
 */
export async function assertNoPendingMigrations(
  pool: MigrationQueryPool,
  migrationsDir: string,
  serviceName = "Service"
): Promise<void> {
  const result = await checkPendingMigrations(pool, migrationsDir);
  if (result.pending.length === 0 && !result.reason) {
    return;
  }

  const pendingList =
    result.pending.length > 0 ? result.pending.join(", ") : "unknown";
  const detail =
    result.reason === "schema_migrations_missing"
      ? "schema_migrations table does not exist (database is not initialized)."
      : result.reason === "permission_denied"
        ? "schema_migrations is missing SELECT grant for pramaan_app (migration 009+ pending)."
        : `pending file(s): ${pendingList}.`;

  throw new PendingMigrationsError(
    `${serviceName} refused to start because database migrations are pending (${detail})\n` +
      `Apply pending migrations manually before starting (never auto-applied):\n` +
      `  ${MIGRATION_APPLY_COMMAND}\n` +
      `(or: npm run migrate --workspace=@pramaan/api)`,
    result.pending
  );
}
