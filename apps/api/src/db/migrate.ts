import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listMigrationFiles } from "@pramaan/shared";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(__dirname, "../../migrations");

/**
 * Escapes a PostgreSQL string literal safely for DDL statements that do not accept $1 parameters
 * (such as `ALTER ROLE ... PASSWORD '...'`).
 */
function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Runs all unapplied SQL migrations in `apps/api/migrations` inside transactions,
 * recording applied filenames in `schema_migrations`, and sets `pramaan_app`'s password
 * from `appPassword` (never hardcoded in SQL migrations).
 */
export async function runMigrations(
  adminConnectionString: string,
  appPassword?: string,
  sweeperPassword?: string
): Promise<string[]> {
  const pool = new pg.Pool({ connectionString: adminConnectionString });
  const appliedNow: string[] = [];

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const files = await listMigrationFiles(MIGRATIONS_DIR);

    for (const file of files) {
      const existing = await pool.query(
        "SELECT 1 FROM schema_migrations WHERE filename = $1",
        [file]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        continue;
      }

      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1)",
          [file]
        );
        await client.query("COMMIT");
        appliedNow.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }

    if (appPassword) {
      await pool.query(
        `ALTER ROLE pramaan_app WITH LOGIN PASSWORD ${quoteLiteral(appPassword)}`
      );
    }

    if (sweeperPassword) {
      await pool.query(
        `ALTER ROLE pramaan_file_sweeper WITH LOGIN PASSWORD ${quoteLiteral(sweeperPassword)}`
      );
    }

    return appliedNow;
  } finally {
    await pool.end();
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const adminUrl =
    process.env.DATABASE_ADMIN_URL ??
    "postgres://postgres:postgres@localhost:5432/pramaan";
  const appPassword = process.env.PRAMAAN_APP_PASSWORD;

  if (!appPassword) {
    console.error("PRAMAAN_APP_PASSWORD environment variable is required.");
    process.exit(1);
  }

  runMigrations(adminUrl, appPassword, process.env.PRAMAAN_SWEEPER_PASSWORD)
    .then((applied) => {
      console.log(
        applied.length > 0
          ? `Applied migrations: ${applied.join(", ")}`
          : "No pending migrations."
      );
    })
    .catch((err) => {
      console.error("Migration failed:", err);
      process.exit(1);
    });
}
