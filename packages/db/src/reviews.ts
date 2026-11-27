import type { ReviewRequest } from "@drs/shared";
import type { Queryable } from "./pool.js";

/**
 * Append a reviewer's decision. Reviews are append-only (a trigger forbids
 * UPDATE and DELETE); the newest row is the current review. Works on values of
 * any version, current or not. Returns where the value lives, or null if the
 * value does not exist.
 */
export async function addReview(
  db: Queryable,
  valueId: string,
  review: ReviewRequest,
): Promise<{ documentId: string; versionNo: number } | null> {
  const result = await db.query<{ version_no: number; document_id: string }>(
    `WITH inserted AS (
       INSERT INTO reviews (value_id, action, corrected_value, note, source)
       SELECT e.id, $2, $3, $4, 'reviewer' FROM extracted_values e WHERE e.id = $1
       RETURNING value_id
     )
     SELECT v.version_no, v.document_id
       FROM inserted i JOIN extracted_values e ON e.id = i.value_id JOIN document_versions v ON v.id = e.version_id`,
    [valueId, review.action, review.action === "correct" ? review.value : null, review.note ?? null],
  );
  const row = result.rows[0];
  return row ? { documentId: row.document_id, versionNo: row.version_no } : null;
}
