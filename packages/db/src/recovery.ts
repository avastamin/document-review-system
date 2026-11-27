import type { Queryable } from "./pool.js";
import type { ClaimedVersion } from "./versions.js";

/**
 * Extend the lease while work is in progress. Fenced like every other write:
 * it only matches while this worker's attempt is still current. Returns false
 * once the claim has been superseded.
 */
export async function heartbeat(db: Queryable, claim: Pick<ClaimedVersion, "id" | "attempt">, leaseSeconds: number): Promise<boolean> {
  const result = await db.query(
    `UPDATE document_versions SET lease_expires_at = now() + make_interval(secs => $3)
      WHERE id = $1 AND status = 'extracting' AND attempts = $2`,
    [claim.id, claim.attempt, leaseSeconds],
  );
  return result.rowCount === 1;
}

/**
 * Give a claim back on graceful shutdown: 'extracting' -> 'queued', lease
 * cleared. Fenced on the attempt number, which identifies exactly one claim,
 * so a worker can only release the row it is working on, never one that has
 * since been requeued and claimed by another worker. Deliberately leaves
 * expired_leases alone: a clean shutdown is not a crash.
 */
export async function releaseClaim(db: Queryable, claim: Pick<ClaimedVersion, "id" | "attempt">): Promise<boolean> {
  const result = await db.query(
    `UPDATE document_versions SET status = 'queued', lease_expires_at = NULL, updated_at = now()
      WHERE id = $1 AND status = 'extracting' AND attempts = $2`,
    [claim.id, claim.attempt],
  );
  return result.rowCount === 1;
}

export type ExpiredLease = { id: string; documentId: string; attempt: number; status: "queued" | "failed" };

/**
 * Recover every version whose worker stopped renewing its lease. Each goes
 * back to 'queued', or to 'failed' with a reason once `maxExpiredLeases`
 * attempts in a row have expired. The attempt's run log is closed in the same
 * statement. Safe to run from several workers at once: a row that another
 * reconciler already moved no longer matches the WHERE clause.
 */
export async function recoverExpiredLeases(db: Queryable, maxExpiredLeases: number): Promise<ExpiredLease[]> {
  const result = await db.query<ExpiredLease>(
    `WITH expired AS (
       UPDATE document_versions
          SET expired_leases = expired_leases + 1,
              status = CASE WHEN expired_leases + 1 >= $1 THEN 'failed' ELSE 'queued' END,
              error = CASE WHEN expired_leases + 1 >= $1
                        THEN format('gave up after %s attempts in a row where the worker stopped responding (lease expired); retry to try again', expired_leases + 1)
                        ELSE NULL END,
              lease_expires_at = NULL,
              updated_at = now()
        WHERE status = 'extracting' AND lease_expires_at < now()
        RETURNING id, document_id, attempts, status
     ), closed_runs AS (
       UPDATE extraction_runs r
          SET error = 'lease expired: the worker stopped responding', finished_at = now()
         FROM expired e
        WHERE r.version_id = e.id AND r.attempt = e.attempts AND r.finished_at IS NULL
     )
     SELECT id, document_id AS "documentId", attempts AS "attempt", status FROM expired`,
    [maxExpiredLeases],
  );
  return result.rows;
}

export type RetryResult =
  | { kind: "not-found" }
  | { kind: "conflict"; status: string }
  | { kind: "queued"; versionId: string; attempts: number };

/**
 * Put the document's current version back in the queue, but only if it is
 * 'failed'. One conditional UPDATE, so two simultaneous retries cannot both
 * succeed: the second sees status 'queued' and gets a conflict.
 */
export async function retryCurrentVersion(db: Queryable, documentId: string): Promise<RetryResult> {
  const updated = await db.query<{ id: string; attempts: number }>(
    `UPDATE document_versions v
        SET status = 'queued', error = NULL, expired_leases = 0, updated_at = now()
       FROM documents d
      WHERE d.id = $1 AND v.id = d.current_version_id AND v.status = 'failed'
    RETURNING v.id, v.attempts`,
    [documentId],
  );
  const row = updated.rows[0];
  if (row) return { kind: "queued", versionId: row.id, attempts: row.attempts };

  const current = await db.query<{ status: string }>(
    `SELECT v.status FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = $1`,
    [documentId],
  );
  const status = current.rows[0]?.status;
  return status === undefined ? { kind: "not-found" } : { kind: "conflict", status };
}

/** The oldest queued version of a document, to start once the previous one finishes. */
export async function nextQueuedVersion(db: Queryable, documentId: string): Promise<{ id: string; attempts: number } | null> {
  const result = await db.query<{ id: string; attempts: number }>(
    `SELECT id, attempts FROM document_versions
      WHERE document_id = $1 AND status = 'queued'
      ORDER BY version_no LIMIT 1`,
    [documentId],
  );
  return result.rows[0] ?? null;
}
