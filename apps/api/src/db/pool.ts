import pg from "pg";

/**
 * Creates a PostgreSQL connection pool for the non-superuser runtime role (`pramaan_app`).
 */
export function createAppPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString });
}

/**
 * Runs a callback inside a transaction with `app.current_shop_id` and (optionally)
 * `app.current_user_id` set transaction-locally so PostgreSQL Row-Level Security
 * and `SECURITY DEFINER` auth functions scope every query to the acting shop and user.
 */
export async function withShopTransaction<T>(
  pool: pg.Pool,
  shopId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
  userId?: string
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_shop_id', $1, true)", [
      shopId,
    ]);
    if (userId) {
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [
        userId,
      ]);
    }
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
