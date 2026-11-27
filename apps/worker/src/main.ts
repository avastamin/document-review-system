import { Queue, Worker } from "bullmq";
import { createPool } from "@drs/db";
import { createLlmClient } from "@drs/llm";
import { EXTRACTION_QUEUE, extractionJobSchema, type ExtractionJob } from "@drs/shared";
import { loadFieldDefinitions, redisOptionsFromUrl } from "@drs/shared/node";
import { loadConfig } from "./config.js";
import { processVersion } from "./process.js";
import { enqueueQueuedVersions } from "./sweep.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
// An LLM call, retries included, must finish well inside the lease, so a hung
// request can never outlive the claim (heartbeats arrive in M3).
const llm = createLlmClient(process.env, { maxDurationMs: config.LEASE_SECONDS * 1000 * 0.75 });
const fieldDefinitions = await loadFieldDefinitions();
const redis = redisOptionsFromUrl(config.REDIS_URL);

// Log the provider, never any key.
console.log(`worker starting: llm model=${llm.model}, concurrency=${config.WORKER_CONCURRENCY}`);

const queue = new Queue<ExtractionJob>(EXTRACTION_QUEUE, {
  connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});
queue.on("error", (error) => console.error("queue error:", error.message));

const worker = new Worker<ExtractionJob>(
  EXTRACTION_QUEUE,
  async (job) => {
    const { versionId } = extractionJobSchema.parse(job.data);
    const outcome = await processVersion({ pool, llm, fieldDefinitions, leaseSeconds: config.LEASE_SECONDS }, versionId);
    console.log(`version ${versionId}: ${outcome}`);
  },
  // BullMQ workers block on Redis, so they need maxRetriesPerRequest: null.
  { connection: { ...redis, maxRetriesPerRequest: null }, concurrency: config.WORKER_CONCURRENCY },
);
worker.on("error", (error) => console.error("worker error:", error.message));
worker.on("failed", (job, error) => console.error(`job ${job?.id} failed:`, error.message));

const enqueued = await enqueueQueuedVersions(pool, queue);
console.log(`boot sweep: enqueued ${enqueued} queued version(s)`);

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  // close() waits for in-flight jobs; an abrupt kill is covered by leases (M3).
  await worker.close();
  await queue.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
