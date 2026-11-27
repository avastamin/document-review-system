import { Worker } from "bullmq";
import { createPool, nextQueuedVersion } from "@drs/db";
import { createLlmClient } from "@drs/llm";
import { EXTRACTION_QUEUE, extractionJobSchema, type ExtractionJob } from "@drs/shared";
import { loadFieldDefinitions, redisOptionsFromUrl } from "@drs/shared/node";
import { loadConfig } from "./config.js";
import { processVersion } from "./process.js";
import { createExtractionQueue, enqueueVersion } from "./queue.js";
import { reconcile } from "./reconciler.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
// An LLM call, retries included, must finish well inside the lease, so a hung
// request can never outlive the claim even if heartbeats keep it alive.
const llm = createLlmClient(process.env, { maxDurationMs: config.LEASE_SECONDS * 1000 * 0.75 });
const fieldDefinitions = await loadFieldDefinitions();
const redis = redisOptionsFromUrl(config.REDIS_URL);
const queue = createExtractionQueue(redis);

// Log the provider, never any key.
console.log(
  `worker starting: llm model=${llm.model}, lease=${config.LEASE_SECONDS}s, ` +
    `reconcile every ${config.RECONCILE_INTERVAL_SECONDS}s, concurrency=${config.WORKER_CONCURRENCY}`,
);

const worker = new Worker<ExtractionJob>(
  EXTRACTION_QUEUE,
  async (job) => {
    const { versionId } = extractionJobSchema.parse(job.data);
    const result = await processVersion({ pool, llm, fieldDefinitions, leaseSeconds: config.LEASE_SECONDS }, versionId);
    console.log(`version ${versionId}: ${result.outcome}`);
    // Versions of one document run in order: when one finishes, wake the next.
    // Best effort; if this fails, the reconciler enqueues it on its next pass.
    if (result.outcome === "extracted" || result.outcome === "failed") {
      const next = await nextQueuedVersion(pool, result.documentId);
      if (next) await enqueueVersion(queue, next.id, next.attempts);
    }
  },
  // BullMQ workers block on Redis, so they need maxRetriesPerRequest: null.
  { connection: { ...redis, maxRetriesPerRequest: null }, concurrency: config.WORKER_CONCURRENCY },
);
worker.on("error", (error) => console.error("worker error:", error.message));
worker.on("failed", (job, error) => console.error(`job ${job?.id} failed:`, error.message));

let reconciling = false;
async function runReconcile(when: string) {
  if (reconciling) return; // a slow pass is still running; skip this tick
  reconciling = true;
  try {
    const s = await reconcile({ db: pool, queue, maxExpiredLeases: config.MAX_EXPIRED_LEASES, leaseSeconds: config.LEASE_SECONDS });
    if (when === "boot" || s.requeued || s.failed || s.jobsAdded || s.orphansReAdded) {
      console.log(
        `reconcile (${when}): requeued ${s.requeued} expired, failed ${s.failed}, ` +
          `added ${s.jobsAdded} missing job(s), re-added ${s.orphansReAdded} orphan(s)`,
      );
    }
  } catch (error) {
    // Postgres or Redis may be briefly down; the next tick tries again.
    console.error(`reconcile (${when}) failed:`, error instanceof Error ? error.message : error);
  } finally {
    reconciling = false;
  }
}

await runReconcile("boot");
const timer = setInterval(() => void runReconcile("interval"), config.RECONCILE_INTERVAL_SECONDS * 1000);

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  clearInterval(timer);
  // close() waits for in-flight jobs; an abrupt kill is covered by leases.
  await worker.close();
  await queue.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
