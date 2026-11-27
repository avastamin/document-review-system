// Pure extraction logic: no database, network or LLM access, so all of it is
// unit-testable. The worker calls into this; it never decides gaps itself.
import type { ExtractionOutput, FieldDefinition, FieldType, GapReason } from "@drs/shared";
import { validateEvidence, valueInEvidence } from "./evidence.js";
import { normalizeValue } from "./normalize.js";

export { normalizeWhitespace, validateEvidence, valueInEvidence, type EvidenceCheck, type NormalizedText } from "./evidence.js";
export {
  decideCarryOver,
  sameValue,
  type BaselineValue,
  type CarryOverDecision,
  type ChangeReason,
  type ComparableValue,
} from "./carryover.js";
export {
  normalizeValue,
  normalizeString,
  normalizeNumber,
  normalizeMoney,
  normalizePercent,
  normalizeDate,
} from "./normalize.js";

export type ValueRow = {
  fieldKey: string;
  fieldType: FieldType;
  // Either a value with evidence, or a gap with a reason (value null).
  // The database enforces the same rule.
  value: string | null;
  // The value normalized for its type; null if it cannot be read as that type.
  normalizedValue: string | null;
  evidence: string | null;
  // Where the evidence sits in the version's parsed text: [start, end).
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: GapReason | null;
  gapDetail: string | null;
};

function gap(def: FieldDefinition, gapReason: GapReason, gapDetail: string | null = null): ValueRow {
  return {
    fieldKey: def.field,
    fieldType: def.type,
    value: null,
    normalizedValue: null,
    evidence: null,
    evidenceStart: null,
    evidenceEnd: null,
    gapReason,
    gapDetail,
  };
}

function blank(s: string | null): boolean {
  return s === null || s.trim() === "";
}

/**
 * Turn a validated LLM response into exactly one row per expected field,
 * checking every quote against `documentText` (this version's parsed text).
 * The expected fields drive the loop, so a field the model skipped becomes a
 * visible gap instead of silently disappearing, and fields we did not ask for
 * are ignored.
 */
export function buildValueRows(fields: FieldDefinition[], output: ExtractionOutput, documentText: string): ValueRow[] {
  return fields.map((def) => {
    const matches = output.fields.filter((f) => f.field === def.field);
    if (matches.length === 0) return gap(def, "not_returned");
    // Two answers for one field: we cannot know which is right, so neither is kept.
    if (matches.length > 1) return gap(def, "duplicate_field");

    const answer = matches[0]!;
    if (blank(answer.value)) return gap(def, "not_found", answer.reason);
    if (blank(answer.evidence)) return gap(def, "evidence_missing");

    const check = validateEvidence(documentText, answer.evidence!);
    if (!check.found) {
      // The value is dropped, never kept. The rejected quote stays in the
      // extraction run's raw response for debugging.
      return gap(def, check.reason, "the quoted evidence does not appear in the document text");
    }

    const value = answer.value!.trim();
    if (!valueInEvidence(value, answer.evidence!)) {
      return gap(def, "value_not_in_evidence", "the value does not appear in its quoted evidence");
    }
    return {
      fieldKey: def.field,
      fieldType: def.type,
      value,
      normalizedValue: normalizeValue(def.type, value),
      evidence: answer.evidence,
      evidenceStart: check.start,
      evidenceEnd: check.end,
      gapReason: null,
      gapDetail: null,
    };
  });
}
