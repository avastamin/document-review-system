import type { ExtractedField, FieldDefinition } from "@drs/shared";
import { z } from "zod";

/**
 * JSON schema for the model's answer: one required property per expected
 * field. Keying by field name (rather than a free-form list) means the API's
 * structured output guarantees every field is answered exactly once.
 *
 * No nullable (union) types: the API caps a schema at 16 union-typed
 * parameters, which a nullable value/evidence/reason per field exceeds at six
 * fields. An explicit `found` flag plus plain strings works for any count.
 */
export function outputJsonSchema(fields: FieldDefinition[]) {
  const entry = {
    type: "object",
    properties: {
      found: { type: "boolean" },
      value: { type: "string" },
      evidence: { type: "string" },
      reason: { type: "string" },
    },
    required: ["found", "value", "evidence", "reason"],
    additionalProperties: false,
  };
  return {
    type: "object",
    properties: Object.fromEntries(fields.map((f) => [f.field, entry])),
    required: fields.map((f) => f.field),
    additionalProperties: false,
  };
}

const answerObjectSchema = z.record(
  z.string(),
  z.object({ found: z.boolean(), value: z.string(), evidence: z.string(), reason: z.string() }),
);

const orNull = (s: string) => (s.trim() === "" ? null : s);

/**
 * Convert the keyed answer object into the provider-neutral list shape.
 * found: false always becomes a null value, whatever else the model wrote.
 * Returns null if the object does not have the expected shape.
 */
export function answerObjectToFields(json: unknown): ExtractedField[] | null {
  const parsed = answerObjectSchema.safeParse(json);
  if (!parsed.success) return null;
  return Object.entries(parsed.data).map(([field, a]) =>
    a.found
      ? { field, value: orNull(a.value), evidence: orNull(a.evidence), reason: null }
      : { field, value: null, evidence: null, reason: orNull(a.reason) },
  );
}
