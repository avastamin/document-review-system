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
// Each LLM request has its own timeout; the SDK retries as many times as fit
// in the extraction deadline. The worker enforces the deadline itself as well,
// because retry backoff can push the SDK's total past it.
const llm = createLlmClient(process.env, {
  attemptTimeoutMs: config.LLM_ATTEMPT_TIMEOUT_SECONDS * 1000,
  deadlineMs: config.EXTRACTION_DEADLINE_SECONDS * 1000,
});
const fieldDefinitions = await loadFieldDefinitions();
const redis = redisOptionsFromUrl(config.REDIS_URL);
const queue = createExtractionQueue(redis);

// Log the provider, never any key.
console.log(
  `worker starting: llm model=${llm.model}, lease=${config.LEASE_SECONDS}s (heartbeat ${config.HEARTBEAT_SECONDS}s), ` +
    `deadline=${config.EXTRACTION_DEADLINE_SECONDS}s (per LLM request ${config.LLM_ATTEMPT_TIMEOUT_SECONDS}s), ` +
    `reconcile every ${config.RECONCILE_INTERVAL_SECONDS}s, concurrency=${config.WORKER_CONCURRENCY}`,
);

// Work in progress, so a shutdown can abort it and wait for it to hand back its claim.
const inFlight = new Map<AbortController, Promise<unknown>>();
// Versions handed back during shutdown, enqueued only after this worker has
// closed its BullMQ connection; otherwise its own in-flight fetch could take
// the new job and strand it as 'active' until BullMQ's lock expired.
const released: { versionId: string; attempts: number }[] = [];
let shuttingDown = false;

// One job, start to finish, including the wake-ups it sends afterwards.
async function handle(versionId: string, signal: AbortSignal): Promise<void> {
  const result = await processVersion(
    {
      pool,
      llm,
      fieldDefinitions,
      leaseSeconds: config.LEASE_SECONDS,
      heartbeatSeconds: config.HEARTBEAT_SECONDS,
      deadlineSeconds: config.EXTRACTION_DEADLINE_SECONDS,
    },
    versionId,
    signal,
  );
  console.log(`version ${versionId}: ${result.outcome}`);
  if (result.outcome === "released") released.push({ versionId, attempts: result.attempts });
  // Versions of one document run in order: when one finishes, wake the next.
  // Best effort; if Redis is unavailable the reconciler catches up.
  if (result.outcome === "extracted" || result.outcome === "failed") {
    const next = await nextQueuedVersion(pool, result.documentId);
    if (next) await enqueueVersion(queue, next.id, next.attempts);
  }
}

const worker = new Worker<ExtractionJob>(
  EXTRACTION_QUEUE,
  async (job) => {
    // A job fetched just as shutdown began: leave it. The row is still
    // 'queued' in Postgres and the reconciler will enqueue it again.
    if (shuttingDown) return;
    const { versionId } = extractionJobSchema.parse(job.data);
    const controller = new AbortController();
    const done = handle(versionId, controller.signal);
    inFlight.set(controller, done);
    try {
      await done;
    } finally {
      inFlight.delete(controller);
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

// Graceful shutdown (docker compose stop/restart sends SIGTERM, then SIGKILL
// after 10 s): stop taking jobs, abort what is running, and let each aborted
// attempt put its own row back to 'queued'. The next worker can start at once
// instead of waiting for the lease to expire. A SIGKILL skips all of this;
// the lease and the reconciler cover that case.
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: stopping intake, aborting ${inFlight.size} in-flight extraction(s)`);
  clearInterval(timer);
  await worker.pause(true).catch(() => undefined); // true: do not wait for active jobs
  for (const controller of inFlight.keys()) controller.abort();
  // Each aborted attempt releases its claim; give that a few seconds at most.
  const settled = await Promise.race([
    Promise.allSettled([...inFlight.values()]),
    new Promise<PromiseSettledResult<unknown>[]>((r) => setTimeout(() => r([]), 5_000)),
  ]);
  for (const s of settled) {
    if (s.status === "rejected") {
      // Typically Postgres is shutting down at the same moment. The row stays
      // 'extracting' and is recovered when its lease expires.
      console.error("could not hand back a version on shutdown; its lease will expire and the reconciler will requeue it:", s.reason instanceof Error ? s.reason.message : s.reason);
    }
  }
  await worker.close(true).catch(() => undefined);
  // Wake another worker (or our replacement) for each version we gave back.
  // Best effort: if Redis is gone too, the reconciler re-adds them.
  for (const r of released) await enqueueVersion(queue, r.versionId, r.attempts).catch(() => undefined);
  await queue.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  console.log("shutdown complete");
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
