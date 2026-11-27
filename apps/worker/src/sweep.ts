import type { Queue } from "bullmq";
import type { Queryable } from "@drs/db";
import { listQueuedVersions } from "@drs/db";
import { extractionJobId, type ExtractionJob } from "@drs/shared";

/**
 * Put a job in Redis for every version Postgres says is 'queued'. Covers rows
 * the seed inserted, uploads whose enqueue failed, and a flushed Redis.
 * Job ids make this safe to repeat: an existing job with the same id is not
 * added twice, and the claim makes a stray extra job harmless anyway.
 * M3 grows this into the reconciler (on an interval, plus expired leases).
 */
export async function enqueueQueuedVersions(db: Queryable, queue: Queue<ExtractionJob>): Promise<number> {
  const queued = await listQueuedVersions(db);
  if (queued.length === 0) return 0;
  await queue.addBulk(
    queued.map((v) => ({
      name: "extract",
      data: { versionId: v.id },
      opts: { jobId: extractionJobId(v.id, v.attempts) },
    })),
  );
  return queued.length;
}
