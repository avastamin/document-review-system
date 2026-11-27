import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

// packages/db/dist -> packages/db/migrations
const defaultDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

// Arbitrary constant. Holding this advisory lock means two migrate processes
// started at once run one after the other instead of racing.
const MIGRATION_LOCK_ID = 727_001;

const FILE_PATTERN = /^\d{3}_[\w-]+\.sql$/;

/**
 * Apply every migrations/NNN_name.sql file not yet recorded in
 * schema_migrations, in name order, each in its own transaction.
 * Returns the names applied by this call.
 */
export async function runMigrations(pool: pg.Pool, dir = defaultDir): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const done = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const applied = new Set(done.rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => FILE_PATTERN.test(f)).sort();

    const newlyApplied: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(path.join(dir, file), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`, { cause: error });
      }
      newlyApplied.push(file);
    }
    return newlyApplied;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
  }
}
