import pg from "pg";

// Anything we can run a query on: the pool itself or a checked-out client
// inside a transaction. Query helpers accept either.
export type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // An idle client losing its connection (Postgres restarting) emits 'error'
  // on the pool; unhandled, that would crash the process. Queries in flight
  // still reject normally, and the pool reconnects on the next query.
  pool.on("error", (error) => console.error("postgres pool error:", error.message));
  return pool;
}

/** Run fn inside BEGIN/COMMIT on one client; roll back if it throws. */
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Cheap connectivity check for health endpoints. */
export async function ping(db: Queryable): Promise<void> {
  await db.query("SELECT 1");
}
