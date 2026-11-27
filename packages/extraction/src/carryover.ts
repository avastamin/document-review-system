// Carry-over: decide whether a value in a new version is "the same" as the
// baseline's, so its review can be inherited. Pure logic, no database.
//
// Unchanged means BOTH:
//   1. the LLM's value is equal after per-type normalization (or, if either
//      side has no normalized form, after whitespace collapsing), and
//   2. the baseline's evidence quote still appears verbatim in the new text.
// Offsets and whole-document hashes are never compared, so a document whose
// text shifts (new header, reflowed lines) still carries its reviews over.
// The comparison is LLM value to LLM value: a reviewer's correction is
// carried as a review, never used as the value being compared.
import { normalizeWhitespace, validateEvidence } from "./evidence.js";

export type ComparableValue = {
  value: string | null;
  normalizedValue: string | null;
  gapReason: string | null;
};

export type BaselineValue = ComparableValue & {
  valueId: string;
  evidence: string | null;
  // The baseline value's current review (latest row), if it was ever reviewed.
  latestReviewId: string | null;
};

export type ChangeReason =
  | "value_changed"
  | "evidence_changed" // value equal, but the old quote is no longer in the text
  | "gap_reason_changed"
  | "gap_became_value"
  | "value_became_gap";

export type CarryOverDecision =
  | { outcome: "new" } // no baseline row for this field
  | { outcome: "unchanged"; fromValueId: string; carryReviewId: string | null }
  | { outcome: "changed"; previousValueId: string; reason: ChangeReason };

const isGap = (v: ComparableValue) => v.value === null;

/** Equal by normalized form when both have one, else by whitespace-collapsed raw value. */
export function sameValue(a: ComparableValue, b: ComparableValue): boolean {
  if (a.normalizedValue !== null && b.normalizedValue !== null) return a.normalizedValue === b.normalizedValue;
  return normalizeWhitespace(a.value ?? "").text === normalizeWhitespace(b.value ?? "").text;
}

export function decideCarryOver(
  baseline: BaselineValue | undefined,
  current: ComparableValue,
  newText: string,
): CarryOverDecision {
  if (!baseline) return { outcome: "new" };
  const changed = (reason: ChangeReason): CarryOverDecision => ({ outcome: "changed", previousValueId: baseline.valueId, reason });
  const unchanged: CarryOverDecision = { outcome: "unchanged", fromValueId: baseline.valueId, carryReviewId: baseline.latestReviewId };

  if (isGap(baseline) && isGap(current)) {
    // A reviewed gap ("confirmed missing") carries over if it is missing for the same reason.
    return baseline.gapReason === current.gapReason ? unchanged : changed("gap_reason_changed");
  }
  if (isGap(baseline)) return changed("gap_became_value");
  if (isGap(current)) return changed("value_became_gap");

  if (!sameValue(baseline, current)) return changed("value_changed");
  if (baseline.evidence === null || !validateEvidence(newText, baseline.evidence).found) return changed("evidence_changed");
  return unchanged;
}
