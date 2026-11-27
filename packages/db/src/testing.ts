// Helpers for integration tests. Tests run against a real Postgres (the one
// from docker compose, published on localhost:55432), never a mock.
import pg from "pg";
import { createPool } from "./pool.js";
import { runMigrations } from "./migrate.js";

const DEFAULT_ADMIN_URL = "postgres://drs:drs@localhost:55432/postgres";

/**
 * Give a test suite its own freshly migrated database. Each package passes a
 * distinct name, because Turbo runs packages' tests in parallel.
 */
export async function createTestDatabase(name: string): Promise<pg.Pool> {
  if (!/^[a-z_]+$/.test(name)) throw new Error(`invalid test database name: ${name}`);
  const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_URL;
  const admin = new pg.Client({ connectionString: adminUrl });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Integration tests need Postgres at ${new URL(adminUrl).host}. Start it with: docker compose up -d postgres`,
      { cause: error },
    );
  }
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString());
  await runMigrations(pool);
  return pool;
}
