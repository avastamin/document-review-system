// Pure extraction logic: no database, network or LLM access, so all of it is
// unit-testable. The worker calls into this; it never decides gaps itself.
import type { ExtractionOutput, FieldDefinition, FieldType, GapReason } from "@drs/shared";

export type ValueRow = {
  fieldKey: string;
  fieldType: FieldType;
  // Exactly one of these two shapes holds; the database enforces it too.
  value: string | null;
  evidence: string | null;
  gapReason: GapReason | null;
  gapDetail: string | null;
};

function gap(def: FieldDefinition, gapReason: GapReason, gapDetail: string | null = null): ValueRow {
  return { fieldKey: def.field, fieldType: def.type, value: null, evidence: null, gapReason, gapDetail };
}

function blank(s: string | null): boolean {
  return s === null || s.trim() === "";
}

/**
 * Turn a validated LLM response into exactly one row per expected field.
 * The expected fields drive the loop, so a field the model skipped becomes a
 * visible gap instead of silently disappearing, and fields we did not ask for
 * are ignored.
 */
export function buildValueRows(fields: FieldDefinition[], output: ExtractionOutput): ValueRow[] {
  return fields.map((def) => {
    const matches = output.fields.filter((f) => f.field === def.field);
    if (matches.length === 0) return gap(def, "not_returned");
    // Two answers for one field: we cannot know which is right, so neither is kept.
    if (matches.length > 1) return gap(def, "duplicate_field");

    const answer = matches[0]!;
    if (blank(answer.value)) return gap(def, "not_found", answer.reason);
    if (blank(answer.evidence)) return gap(def, "evidence_missing");

    return {
      fieldKey: def.field,
      fieldType: def.type,
      value: answer.value!.trim(),
      evidence: answer.evidence,
      gapReason: null,
      gapDetail: null,
    };
  });
}
