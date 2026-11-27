import { Queue } from "bullmq";
import type { QueuedVersion } from "@drs/db";
import { EXTRACTION_QUEUE, extractionJobId, type ExtractionJob } from "@drs/shared";
import type { redisOptionsFromUrl } from "@drs/shared/node";

export type ExtractionQueue = Queue<ExtractionJob>;

export function createExtractionQueue(connection: ReturnType<typeof redisOptionsFromUrl>, name = EXTRACTION_QUEUE): ExtractionQueue {
  const queue = new Queue<ExtractionJob>(name, {
    connection,
    // Finished jobs are removed: a job is only a wake-up call, and its outcome
    // lives in Postgres. This also means a re-add with the same id is never
    // swallowed by an old completed job.
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  });
  queue.on("error", (error) => console.error("queue error:", error.message));
  return queue;
}

export type EnsureResult = "present" | "added" | "re-added-orphan";

/**
 * Make sure Redis holds a job that will wake a worker for this queued version.
 * - No job with the expected id (never added, flushed, or lost): add it.
 * - A job is 'active' but the row has been queued for longer than
 *   `orphanAfterMs`: the worker that took it died before claiming. Add a job
 *   under a fresh id rather than waiting for BullMQ's stalled-job recovery.
 * Extra jobs are harmless: the atomic claim lets only one of them do work.
 */
export async function ensureJob(queue: ExtractionQueue, version: QueuedVersion, orphanAfterMs: number): Promise<EnsureResult> {
  const jobId = extractionJobId(version.id, version.attempts);
  const data = { versionId: version.id };
  const job = await queue.getJob(jobId);
  if (!job) {
    await queue.add("extract", data, { jobId });
    return "added";
  }
  if (version.queuedForMs > orphanAfterMs && (await job.getState()) === "active") {
    await queue.add("extract", data, { jobId: `${jobId}-r${Date.now()}` });
    return "re-added-orphan";
  }
  return "present";
}

/** Wake a worker for a version right away (best effort; the reconciler is the backstop). */
export async function enqueueVersion(queue: ExtractionQueue, versionId: string, attempts: number): Promise<void> {
  await queue.add("extract", { versionId }, { jobId: extractionJobId(versionId, attempts) });
}
