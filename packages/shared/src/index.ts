// Browser-safe shared types and schemas. Nothing in this file may touch Node
// APIs, because the web app imports it too. Node-only helpers live in node.ts.
import { z } from "zod";

export const VERSION_STATUSES = ["queued", "extracting", "extracted", "failed"] as const;
export const versionStatusSchema = z.enum(VERSION_STATUSES);
export type VersionStatus = z.infer<typeof versionStatusSchema>;

export const FIELD_TYPES = ["string", "date", "money", "number", "percent"] as const;
export const fieldTypeSchema = z.enum(FIELD_TYPES);
export type FieldType = z.infer<typeof fieldTypeSchema>;

// Shape of fixtures/expected-fields.json: document type -> list of fields.
export const fieldDefinitionSchema = z.object({
  field: z.string().min(1),
  type: fieldTypeSchema,
});
export type FieldDefinition = z.infer<typeof fieldDefinitionSchema>;

export const fieldDefinitionsSchema = z.record(z.string().min(1), z.array(fieldDefinitionSchema).min(1));
export type FieldDefinitions = z.infer<typeof fieldDefinitionsSchema>;

// Shape of fixtures/documents.json.
export const manifestSchema = z.array(
  z.object({
    id: z.string().min(1),
    type: z.string().min(1),
    title: z.string().min(1),
    versions: z
      .array(
        z.object({
          version: z.number().int().positive(),
          file: z.string().min(1),
          note: z.string().optional(),
        }),
      )
      .min(1),
  }),
);
export type Manifest = z.infer<typeof manifestSchema>;

// --- Queue contract shared by the API (producer) and the worker (consumer) ---

export const EXTRACTION_QUEUE = "extraction";

// Postgres bigint ids arrive from `pg` as strings; we keep them as strings
// end to end instead of risking precision loss by converting to number.
export const idSchema = z.string().regex(/^\d+$/);

export const extractionJobSchema = z.object({ versionId: idSchema });
export type ExtractionJob = z.infer<typeof extractionJobSchema>;

// The job id includes the attempt count so that re-enqueuing a version after
// a retry or recovery is never silently dropped by BullMQ as a duplicate,
// while two enqueues for the *same* attempt collapse into one job.
// BullMQ reserves ":" in ids, hence "-".
export function extractionJobId(versionId: string, attempts: number): string {
  return `v${versionId}-a${attempts}`;
}

// --- LLM output contract ---
// What every LLM client must return after validation. Values are strings as
// written in the document; typed comparison happens later, per field type.
export const extractedFieldSchema = z.object({
  field: z.string(),
  value: z.string().nullable(),
  evidence: z.string().nullable(),
  // When the value is null: the model's explanation of why.
  reason: z.string().nullable(),
});
export type ExtractedField = z.infer<typeof extractedFieldSchema>;

export const extractionOutputSchema = z.object({ fields: z.array(extractedFieldSchema) });
export type ExtractionOutput = z.infer<typeof extractionOutputSchema>;

// Machine-readable reasons for a gap (value: null). The model's own words, if
// any, go in a separate free-text detail column.
export const GAP_REASONS = [
  "not_found", // the model said the field is not in the document
  "not_returned", // the model's response omitted the field entirely
  "duplicate_field", // the model returned the field more than once
  "evidence_missing", // a value came back without a supporting quote
  "evidence_empty", // the quote was only whitespace
  "evidence_not_found_in_text", // the quote is not in this version's text: likely hallucinated
  "value_not_in_evidence", // the quote is real but does not contain the value
] as const;
export type GapReason = (typeof GAP_REASONS)[number];
