// Entry point of the one-shot `migrate` compose service: migrate, then seed.
// Exits non-zero on failure so dependent services do not start.
import { createPool, runMigrations, seedFixtures } from "../index.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const pool = createPool(url);
try {
  const migrations = await runMigrations(pool);
  console.log(`migrations applied: ${migrations.length ? migrations.join(", ") : "none (up to date)"}`);
  const seeded = await seedFixtures(pool);
  console.log(`documents seeded: ${seeded.length ? seeded.join(", ") : "none (already present)"}`);
} catch (error) {
  console.error("setup failed:", error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
