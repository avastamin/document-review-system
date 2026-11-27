import { createPool } from "@drs/db";
import { loadFieldDefinitions } from "@drs/shared/node";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createEnqueue } from "./queue.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const queue = createEnqueue(config.REDIS_URL);
const app = buildApp({
  pool,
  enqueue: queue.enqueue,
  fieldDefinitions: await loadFieldDefinitions(),
  maxUploadBytes: config.MAX_UPLOAD_BYTES,
  logger: true,
});

async function shutdown(signal: string) {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await queue.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ port: config.PORT, host: config.HOST });
