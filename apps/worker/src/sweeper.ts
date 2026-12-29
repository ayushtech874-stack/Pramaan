import type pg from "pg";
import type { WorkerStorageProvider } from "./storage.js";

export interface SweepResult {
  deleted: number;
  failed: number;
}

/**
 * Runs as the least-privilege `pramaan_file_sweeper` PostgreSQL role.
 * - `sweepPendingDeletions`: deletes queued keys from object storage and removes the DB row
 *   only after S3 confirms deletion; keeps the row with `attempts + 1` and `last_error` on failure.
 * - `sweepOrphanedObjects`: finds S3 objects under `shops/` older than `graceWindowMs` that have
 *   no matching row in `bill_files` (via `sweeper_find_unreferenced_keys`) and deletes them.
 */
export class FileSweeper {
  constructor(
    private readonly sweeperPool: pg.Pool,
    private readonly storage: WorkerStorageProvider
  ) {}

  async sweepPendingDeletions(limit = 50): Promise<SweepResult> {
    const rows = await this.sweeperPool.query<{
      id: string;
      storage_key: string;
    }>(
      `SELECT id, storage_key
       FROM pending_file_deletions
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit]
    );

    let deleted = 0;
    let failed = 0;

    for (const row of rows.rows) {
      try {
        await this.storage.deleteObjects([row.storage_key]);
        await this.sweeperPool.query(
          "DELETE FROM pending_file_deletions WHERE id = $1",
          [row.id]
        );
        deleted += 1;
      } catch (err) {
        failed += 1;
        const msg = err instanceof Error ? err.message : String(err);
        await this.sweeperPool.query(
          `UPDATE pending_file_deletions
           SET attempts = attempts + 1,
               last_error = $2
           WHERE id = $1`,
          [row.id, msg.slice(0, 500)]
        );
      }
    }

    return { deleted, failed };
  }

  async sweepOrphanedObjects(
    graceWindowMs = 15 * 60 * 1000,
    nowMs = Date.now()
  ): Promise<{ checked: number; deleted: number }> {
    const objects = await this.storage.listObjects("shops/");
    const candidates = objects
      .filter((obj) => nowMs - obj.lastModified.getTime() >= graceWindowMs)
      .map((obj) => obj.key);

    if (candidates.length === 0) {
      return { checked: 0, deleted: 0 };
    }

    const res = await this.sweeperPool.query<{ storage_key: string }>(
      "SELECT storage_key FROM sweeper_find_unreferenced_keys($1::text[])",
      [candidates]
    );
    const unreferenced = res.rows.map((r) => r.storage_key);

    if (unreferenced.length > 0) {
      await this.storage.deleteObjects(unreferenced);
    }

    return { checked: candidates.length, deleted: unreferenced.length };
  }
}
