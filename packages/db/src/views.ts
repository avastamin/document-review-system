// Read models for the API. Plain SQL, assembled into the shapes in @drs/shared.
import type { DocumentDetail, DocumentSummary, FieldType, Progress, ReviewView, ValueView, VersionStatus } from "@drs/shared";
import type { Queryable } from "./pool.js";

// Progress for one version, as a lateral subquery over `version_id`. Each value
// is classified by its latest review only, so the buckets never overlap.
const PROGRESS_SQL = `
  SELECT count(*) FILTER (WHERE lr.id IS NULL)::int AS pending,
         count(*) FILTER (WHERE lr.source = 'reviewer' AND lr.action = 'approve')::int AS approved,
         count(*) FILTER (WHERE lr.source = 'reviewer' AND lr.action = 'correct')::int AS corrected,
         count(*) FILTER (WHERE lr.source = 'carried_over')::int AS "carriedOver",
         count(*)::int AS total
    FROM extracted_values e
    LEFT JOIN LATERAL (
      SELECT r.id, r.action, r.source FROM reviews r WHERE r.value_id = e.id ORDER BY r.id DESC LIMIT 1
    ) lr ON true`;

export async function versionProgress(db: Queryable, versionId: string): Promise<Progress> {
  const r = await db.query<Progress>(`${PROGRESS_SQL} WHERE e.version_id = $1`, [versionId]);
  return r.rows[0]!;
}

/** Progress of the document's current version, or null if the document does not exist. */
export async function documentProgress(db: Queryable, documentId: string): Promise<(Progress & { versionNumber: number }) | null> {
  const r = await db.query<{ id: string; version_no: number }>(
    `SELECT v.id, v.version_no FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = $1`,
    [documentId],
  );
  const v = r.rows[0];
  if (!v) return null;
  return { versionNumber: v.version_no, ...(await versionProgress(db, v.id)) };
}

export async function listDocuments(db: Queryable): Promise<DocumentSummary[]> {
  const r = await db.query<Omit<DocumentSummary, "progress"> & Progress>(
    `SELECT d.id, d.type, d.title, v.version_no AS "currentVersion", v.status, v.error,
            v.updated_at AS "updatedAt", p.*
       FROM documents d
       JOIN document_versions v ON v.id = d.current_version_id
       LEFT JOIN LATERAL (${PROGRESS_SQL} WHERE e.version_id = v.id) p ON true
      ORDER BY d.created_at DESC, d.id`,
  );
  return r.rows.map(({ pending, approved, corrected, carriedOver, total, ...doc }) => ({
    ...doc,
    updatedAt: new Date(doc.updatedAt).toISOString(),
    progress: { pending, approved, corrected, carriedOver, total },
  }));
}

type ReviewRow = {
  id: string;
  value_id: string;
  action: "approve" | "correct";
  corrected_value: string | null;
  note: string | null;
  source: "reviewer" | "carried_over";
  carried_from_review_id: string | null;
  created_at: Date;
};
const toReview = (r: ReviewRow): ReviewView => ({
  id: r.id,
  action: r.action,
  correctedValue: r.corrected_value,
  note: r.note,
  source: r.source,
  carriedFromReviewId: r.carried_from_review_id,
  createdAt: r.created_at.toISOString(),
});

/**
 * One version of a document with its own text, values, review history and,
 * for changed values, what the previous version said. `versionNo` omitted
 * means the current version. Returns null for an unknown document or version.
 */
export async function getDocumentDetail(db: Queryable, documentId: string, versionNo?: number): Promise<DocumentDetail | null> {
  const doc = await db.query<{ id: string; type: string; title: string; current_version_no: number }>(
    `SELECT d.id, d.type, d.title, v.version_no AS current_version_no
       FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = $1`,
    [documentId],
  );
  const d = doc.rows[0];
  if (!d) return null;

  const versions = await db.query<{ id: string; version_no: number; status: VersionStatus; created_at: Date; error: string | null; parsed_text: string | null }>(
    `SELECT id, version_no, status, created_at, error, parsed_text FROM document_versions WHERE document_id = $1 ORDER BY version_no`,
    [documentId],
  );
  const wanted = versionNo ?? d.current_version_no;
  const v = versions.rows.find((row) => row.version_no === wanted);
  if (!v) return null;

  const values = await db.query<{
    id: string;
    field_key: string;
    field_type: FieldType;
    value: string | null;
    normalized_value: string | null;
    evidence: string | null;
    evidence_start: number | null;
    evidence_end: number | null;
    gap_reason: string | null;
    gap_detail: string | null;
    carried_from_version: number | null;
    previous_value_id: string | null;
  }>(
    `SELECT e.id, e.field_key, e.field_type, e.value, e.normalized_value, e.evidence, e.evidence_start, e.evidence_end,
            e.gap_reason, e.gap_detail, e.previous_value_id, cv.version_no AS carried_from_version
       FROM extracted_values e
       LEFT JOIN extracted_values c ON c.id = e.carried_from_value_id
       LEFT JOIN document_versions cv ON cv.id = c.version_id
      WHERE e.version_id = $1
      ORDER BY e.id`,
    [v.id],
  );

  const previousIds = values.rows.map((r) => r.previous_value_id).filter((id): id is string => id !== null);
  const valueIds = [...values.rows.map((r) => r.id), ...previousIds];
  const reviews = await db.query<ReviewRow>(
    `SELECT id, value_id, action, corrected_value, note, source, carried_from_review_id, created_at
       FROM reviews WHERE value_id = ANY($1::bigint[]) ORDER BY id`,
    [valueIds],
  );
  const reviewsByValue = new Map<string, ReviewView[]>();
  for (const r of reviews.rows) {
    const list = reviewsByValue.get(r.value_id) ?? [];
    list.push(toReview(r));
    reviewsByValue.set(r.value_id, list);
  }

  const previous = await db.query<{ id: string; version_no: number; value: string | null; evidence: string | null; gap_reason: string | null }>(
    `SELECT e.id, v.version_no, e.value, e.evidence, e.gap_reason
       FROM extracted_values e JOIN document_versions v ON v.id = e.version_id WHERE e.id = ANY($1::bigint[])`,
    [previousIds],
  );
  const previousById = new Map(previous.rows.map((p) => [p.id, p]));

  const valueViews: ValueView[] = values.rows.map((r) => {
    const history = reviewsByValue.get(r.id) ?? [];
    const latest = history.at(-1) ?? null;
    const prev = r.previous_value_id ? previousById.get(r.previous_value_id) : undefined;
    return {
      id: r.id,
      fieldKey: r.field_key,
      fieldType: r.field_type,
      value: r.value,
      normalizedValue: r.normalized_value,
      evidence: r.evidence,
      evidenceStart: r.evidence_start,
      evidenceEnd: r.evidence_end,
      gapReason: r.gap_reason,
      gapDetail: r.gap_detail,
      reviewStatus: latest === null ? "pending" : latest.action === "approve" ? "approved" : "corrected",
      carriedOver: latest?.source === "carried_over",
      effectiveValue: latest?.action === "correct" ? latest.correctedValue : r.value,
      reviews: history,
      carriedFromVersion: r.carried_from_version,
      previous: prev
        ? {
            valueId: prev.id,
            versionNumber: prev.version_no,
            value: prev.value,
            evidence: prev.evidence,
            gapReason: prev.gap_reason,
            review: reviewsByValue.get(prev.id)?.at(-1) ?? null,
          }
        : null,
    };
  });

  const summary = (row: (typeof versions.rows)[number]) => ({
    number: row.version_no,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    error: row.error,
  });
  return {
    id: d.id,
    type: d.type,
    title: d.title,
    currentVersion: d.current_version_no,
    versions: versions.rows.map(summary),
    version: { ...summary(v), isCurrent: v.version_no === d.current_version_no, parsedText: v.parsed_text },
    progress: await versionProgress(db, v.id),
    values: valueViews,
  };
}
