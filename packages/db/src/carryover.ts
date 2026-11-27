import type pg from "pg";
import { decideCarryOver, type BaselineValue } from "@drs/extraction";

export type CarryOverSummary = {
  baselineVersionId: string | null;
  unchanged: number;
  changed: number;
  reviewsCarried: number;
};

/**
 * Link a freshly extracted version to its baseline and inherit reviews.
 * Called inside completeExtraction's transaction, after the values exist.
 * Idempotent: link columns are simply set again, and carried reviews go
 * through ON CONFLICT DO NOTHING against a one-per-value unique index.
 */
export async function applyCarryOver(client: pg.PoolClient, versionId: string): Promise<CarryOverSummary> {
  const summary: CarryOverSummary = { baselineVersionId: null, unchanged: 0, changed: 0, reviewsCarried: 0 };
  const version = await client.query<{ document_id: string; version_no: number; parsed_text: string | null }>(
    `SELECT document_id, version_no, parsed_text FROM document_versions WHERE id = $1`,
    [versionId],
  );
  const v = version.rows[0];
  if (!v) return summary;

  // Baseline: the latest earlier version that reached 'extracted'. Versions
  // run in order, so it is final by the time this version completes.
  const baseline = await client.query<{ id: string }>(
    `SELECT id FROM document_versions
      WHERE document_id = $1 AND version_no < $2 AND status = 'extracted'
      ORDER BY version_no DESC LIMIT 1`,
    [v.document_id, v.version_no],
  );
  const baselineId = baseline.rows[0]?.id;
  if (!baselineId) return summary;
  summary.baselineVersionId = baselineId;

  // FOR UPDATE: a review being added to a baseline value takes a key-share
  // lock on that row, so it either commits before we read (and is carried) or
  // waits until we commit (and stays on the old version). Never half and half.
  const oldRows = await client.query<{
    id: string;
    field_key: string;
    value: string | null;
    normalized_value: string | null;
    evidence: string | null;
    gap_reason: string | null;
    latest_review_id: string | null;
  }>(
    `SELECT e.id, e.field_key, e.value, e.normalized_value, e.evidence, e.gap_reason,
            (SELECT r.id FROM reviews r WHERE r.value_id = e.id ORDER BY r.id DESC LIMIT 1) AS latest_review_id
       FROM extracted_values e
      WHERE e.version_id = $1
        FOR UPDATE OF e`,
    [baselineId],
  );
  const byField = new Map<string, BaselineValue>(
    oldRows.rows.map((r) => [
      r.field_key,
      {
        valueId: r.id,
        value: r.value,
        normalizedValue: r.normalized_value,
        evidence: r.evidence,
        gapReason: r.gap_reason,
        latestReviewId: r.latest_review_id,
      },
    ]),
  );

  const newRows = await client.query<{
    id: string;
    field_key: string;
    value: string | null;
    normalized_value: string | null;
    gap_reason: string | null;
  }>(`SELECT id, field_key, value, normalized_value, gap_reason FROM extracted_values WHERE version_id = $1`, [versionId]);

  for (const row of newRows.rows) {
    const decision = decideCarryOver(
      byField.get(row.field_key),
      { value: row.value, normalizedValue: row.normalized_value, gapReason: row.gap_reason },
      v.parsed_text ?? "",
    );
    if (decision.outcome === "unchanged") {
      summary.unchanged++;
      await client.query(`UPDATE extracted_values SET carried_from_value_id = $2 WHERE id = $1`, [row.id, decision.fromValueId]);
      if (decision.carryReviewId) {
        // Copy the review as it stands (an approval stays an approval, a
        // correction stays a correction), marked as carried over.
        const carried = await client.query(
          `INSERT INTO reviews (value_id, action, corrected_value, note, source, carried_from_review_id)
           SELECT $1, action, corrected_value, note, 'carried_over', id FROM reviews WHERE id = $2
           ON CONFLICT (value_id) WHERE source = 'carried_over' DO NOTHING`,
          [row.id, decision.carryReviewId],
        );
        summary.reviewsCarried += carried.rowCount ?? 0;
      }
    } else if (decision.outcome === "changed") {
      summary.changed++;
      await client.query(`UPDATE extracted_values SET previous_value_id = $2 WHERE id = $1`, [row.id, decision.previousValueId]);
    }
  }
  return summary;
}
