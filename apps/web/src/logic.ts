// Pure UI logic: what a value or document needs, how to label it, and in what
// order to show things. No React here, so it is unit-tested directly.
import type { DocumentDetail, DocumentSummary, ValueView, VersionStatus } from "@drs/shared";

export const STATUS_LABEL: Record<VersionStatus, string> = {
  queued: "Queued",
  extracting: "Extracting",
  extracted: "Extracted",
  failed: "Failed",
};

export const isInProgress = (status: VersionStatus) => status === "queued" || status === "extracting";

// --- values ---

export type ValueBadgeKind = "changed" | "missing" | "needs-review" | "carried-approved" | "carried-corrected" | "corrected" | "approved";

export function valueBadge(v: ValueView): { kind: ValueBadgeKind; label: string } {
  if (v.reviewStatus === "pending") {
    if (v.previous) return { kind: "changed", label: "Changed, needs review" };
    if (v.value === null) return { kind: "missing", label: "Missing, needs review" };
    return { kind: "needs-review", label: "Needs review" };
  }
  if (v.carriedOver) {
    return v.reviewStatus === "corrected"
      ? { kind: "carried-corrected", label: "Carried over · corrected" }
      : { kind: "carried-approved", label: "Carried over · approved" };
  }
  return v.reviewStatus === "corrected" ? { kind: "corrected", label: "Corrected" } : { kind: "approved", label: "Approved" };
}

export const needsAttention = (v: ValueView) => v.reviewStatus === "pending";

// What needs a person most comes first; settled values sink to the bottom.
const VALUE_RANK: Record<ValueBadgeKind, number> = {
  changed: 0,
  missing: 1,
  "needs-review": 2,
  "carried-corrected": 3,
  "carried-approved": 4,
  corrected: 5,
  approved: 6,
};

/** Stable sort by attention rank, keeping field order within a rank. */
export function sortValues(values: ValueView[]): ValueView[] {
  return values
    .map((v, i) => ({ v, i, rank: VALUE_RANK[valueBadge(v).kind] }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.v);
}

const GAP_REASONS: Record<string, string> = {
  not_found: "Not found in the document",
  not_returned: "The model did not return this field",
  duplicate_field: "The model returned this field twice",
  evidence_missing: "The model gave no supporting quote",
  evidence_empty: "The supporting quote was empty",
  evidence_not_found_in_text: "The quote is not in the document (possible hallucination)",
  value_not_in_evidence: "The value is not in its quote",
};
export const gapReasonText = (reason: string | null) => (reason ? (GAP_REASONS[reason] ?? reason) : "Missing");

/** "due_date" -> "Due date" */
export const fieldLabel = (key: string) => key.charAt(0).toUpperCase() + key.slice(1).replaceAll("_", " ");

/** Split text around [start, end) for highlighting, or null if the range is unusable. */
export function highlight(text: string, start: number | null, end: number | null): { before: string; match: string; after: string } | null {
  if (start === null || end === null || start < 0 || end > text.length || start >= end) return null;
  return { before: text.slice(0, start), match: text.slice(start, end), after: text.slice(end) };
}

// --- documents ---

export type Attention = { kind: "retry" } | { kind: "review"; count: number } | { kind: "working" } | { kind: "done" };

export function documentAttention(d: Pick<DocumentSummary, "status" | "progress">): Attention {
  if (d.status === "failed") return { kind: "retry" };
  if (isInProgress(d.status)) return { kind: "working" };
  if (d.progress.pending > 0) return { kind: "review", count: d.progress.pending };
  return { kind: "done" };
}

const DOC_RANK: Record<Attention["kind"], number> = { retry: 0, review: 1, working: 2, done: 3 };

/** Failed first, then most pending values, then in progress, then done; ties by title. */
export function sortDocuments(docs: DocumentSummary[]): DocumentSummary[] {
  return [...docs].sort((a, b) => {
    const x = documentAttention(a);
    const y = documentAttention(b);
    const byRank = DOC_RANK[x.kind] - DOC_RANK[y.kind];
    if (byRank !== 0) return byRank;
    if (x.kind === "review" && y.kind === "review" && x.count !== y.count) return y.count - x.count;
    return a.title.localeCompare(b.title);
  });
}

// --- polling ---

export const shouldPollList = (docs: DocumentSummary[]) => docs.some((d) => isInProgress(d.status));
export const shouldPollDocument = (d: DocumentDetail) => d.versions.some((v) => isInProgress(v.status));
