import type pg from "pg";
import type { ValueRow } from "@drs/extraction";
import { applyCarryOver } from "./carryover.js";
import { withTransaction, type Queryable } from "./pool.js";

export type ClaimedVersion = {
  id: string;
  documentId: string;
  documentType: string;
  versionNo: number;
  // The attempt number this claim holds. Every later write must present it.
  attempt: number;
  pdf: Buffer;
};

/**
 * Atomically move one version from 'queued' to 'extracting' and take a lease.
 * Returns null when there is nothing to do: another worker claimed it first,
 * it is no longer queued, or an earlier version of the same document is still
 * queued or extracting (versions of one document run in order).
 * Two concurrent claims on one row serialize on the row lock; the second
 * re-checks status = 'queued', finds 'extracting', and updates nothing.
 */
export async function claimVersion(db: Queryable, versionId: string, leaseSeconds: number): Promise<ClaimedVersion | null> {
  const result = await db.query<ClaimedVersion>(
    `UPDATE document_versions v
        SET status = 'extracting',
            attempts = v.attempts + 1,
            lease_expires_at = now() + make_interval(secs => $2),
            error = NULL,
            updated_at = now()
       FROM documents d
      WHERE v.id = $1
        AND d.id = v.document_id
        AND v.status = 'queued'
        AND NOT EXISTS (
              SELECT 1 FROM document_versions e
               WHERE e.document_id = v.document_id
                 AND e.version_no < v.version_no
                 AND e.status IN ('queued', 'extracting'))
    RETURNING v.id, v.document_id AS "documentId", d.type AS "documentType",
              v.version_no AS "versionNo", v.attempts AS "attempt", v.pdf`,
    [versionId, leaseSeconds],
  );
  return result.rows[0] ?? null;
}

/**
 * Store this version's parsed text as soon as it is known, under the same
 * fence as every other write. Saved before the LLM call so a failed run still
 * shows what text it worked from. Returns false if the claim was superseded.
 */
export async function saveParsedText(
  db: Queryable,
  claim: Pick<ClaimedVersion, "id" | "attempt">,
  parsedText: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE document_versions SET parsed_text = $3, updated_at = now()
      WHERE id = $1 AND status = 'extracting' AND attempts = $2`,
    [claim.id, claim.attempt, parsedText],
  );
  return result.rowCount === 1;
}

/**
 * Write the values, mark the version 'extracted', and run carry-over from the
 * baseline version, all in one transaction.
 * The status update is the fence: it only matches while this worker's attempt
 * is still the current one. If the lease expired and the version was handed to
 * someone else, nothing is written and this returns false.
 * The unique key on (version_id, field_key) is the last line of defence
 * against a second set of values.
 */
export async function completeExtraction(
  pool: pg.Pool,
  claim: Pick<ClaimedVersion, "id" | "attempt">,
  rows: ValueRow[],
): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const fenced = await client.query(
      `UPDATE document_versions
          SET status = 'extracted', lease_expires_at = NULL, error = NULL, updated_at = now()
        WHERE id = $1 AND status = 'extracting' AND attempts = $2`,
      [claim.id, claim.attempt],
    );
    if (fenced.rowCount === 0) {
      return false;
    }
    await client.query(
      `INSERT INTO extracted_values
         (version_id, field_key, field_type, value, normalized_value, evidence, evidence_start, evidence_end, gap_reason, gap_detail)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::int[], $9::text[], $10::text[])
       ON CONFLICT (version_id, field_key) DO NOTHING`,
      [
        claim.id,
        rows.map((r) => r.fieldKey),
        rows.map((r) => r.fieldType),
        rows.map((r) => r.value),
        rows.map((r) => r.normalizedValue),
        rows.map((r) => r.evidence),
        rows.map((r) => r.evidenceStart),
        rows.map((r) => r.evidenceEnd),
        rows.map((r) => r.gapReason),
        rows.map((r) => r.gapDetail),
      ],
    );
    await applyCarryOver(client, claim.id);
    return true;
  });
}

/** Mark the version 'failed' with a reason, under the same fence as above. */
export async function failExtraction(
  db: Queryable,
  claim: Pick<ClaimedVersion, "id" | "attempt">,
  error: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE document_versions
        SET status = 'failed', error = $3, lease_expires_at = NULL, updated_at = now()
      WHERE id = $1 AND status = 'extracting' AND attempts = $2`,
    [claim.id, claim.attempt, error],
  );
  return result.rowCount === 1;
}

export type QueuedVersion = {
  id: string;
  attempts: number;
  // How long the row has been waiting in 'queued', in milliseconds.
  queuedForMs: number;
};

/** Every queued version, oldest first per document. Used to (re)fill the queue. */
export async function listQueuedVersions(db: Queryable): Promise<QueuedVersion[]> {
  const result = await db.query<QueuedVersion>(
    `SELECT id, attempts, (extract(epoch FROM now() - updated_at) * 1000)::float8 AS "queuedForMs"
       FROM document_versions
      WHERE status = 'queued'
      ORDER BY document_id, version_no`,
  );
  return result.rows;
}
