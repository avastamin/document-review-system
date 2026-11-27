import { listQueuedVersions, recoverExpiredLeases, type Queryable } from "@drs/db";
import { ensureJob, type ExtractionQueue } from "./queue.js";

export type ReconcileDeps = {
  db: Queryable;
  queue: ExtractionQueue;
  maxExpiredLeases: number;
  leaseSeconds: number;
};

export type ReconcileSummary = {
  requeued: number; // expired leases put back to 'queued'
  failed: number; // expired leases that hit the limit
  jobsAdded: number; // queued rows that had no job in Redis
  orphansReAdded: number;
};

/**
 * Bring Redis back in line with Postgres. Postgres is the record; this only
 * makes sure every version that should run has a job to wake a worker.
 * Runs at worker boot and on an interval. Rebuilds everything after a Redis
 * FLUSHALL, and is the only recovery path for a killed worker: BullMQ's
 * stalled-job handling is never relied on.
 */
export async function reconcile(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const expired = await recoverExpiredLeases(deps.db, deps.maxExpiredLeases);
  const summary: ReconcileSummary = {
    requeued: expired.filter((e) => e.status === "queued").length,
    failed: expired.filter((e) => e.status === "failed").length,
    jobsAdded: 0,
    orphansReAdded: 0,
  };
  for (const version of await listQueuedVersions(deps.db)) {
    const result = await ensureJob(deps.queue, version, deps.leaseSeconds * 1000);
    if (result === "added") summary.jobsAdded++;
    if (result === "re-added-orphan") summary.orphansReAdded++;
  }
  return summary;
}
