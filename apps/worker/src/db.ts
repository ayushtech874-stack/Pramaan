import pg from "pg";

/**
 * Runs a callback inside a PostgreSQL transaction scoped to `shopId` via `app.current_shop_id`.
 */
export async function withShopTransaction<T>(
  pool: pg.Pool,
  shopId: string,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_shop_id', $1, true)", [
      shopId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
