import { extractionOutputSchema, type ExtractionOutput } from "@drs/shared";
import { LlmError } from "./types.js";

// Every client funnels the model's answer through this, so malformed output is
// a normal, recorded failure and never reaches the database.
export function parseOutput(raw: unknown, prompt: string, rawResponse: string): ExtractionOutput {
  const result = extractionOutputSchema.safeParse(raw);
  if (!result.success) {
    // One readable line for the version's error column, e.g. "fields: Invalid input: expected array".
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new LlmError(`LLM output failed validation: ${issues}`, prompt, rawResponse);
  }
  return result.data;
}
