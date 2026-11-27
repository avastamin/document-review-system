import type pg from "pg";
import {
  claimVersion,
  completeExtraction,
  failExtraction,
  finishRun,
  saveParsedText,
  startRun,
  type RunOutcome,
} from "@drs/db";
import { buildValueRows } from "@drs/extraction";
import { LlmError, type LlmClient } from "@drs/llm";
import type { FieldDefinitions } from "@drs/shared";
import { extractPdfText } from "./pdf.js";

export type ProcessDeps = {
  pool: pg.Pool;
  llm: LlmClient;
  fieldDefinitions: FieldDefinitions;
  leaseSeconds: number;
};

export type ProcessOutcome =
  | "not-claimed" // someone else has it, it is not queued, or an earlier version is pending
  | "extracted"
  | "failed"
  | "lost-lease"; // our claim was superseded; our results were discarded

/**
 * Do one extraction attempt for one version: claim, parse the PDF, ask the
 * LLM, validate every quote against this version's text, then write values
 * and status together. The job that triggered this is only a hint: the claim
 * in Postgres decides whether there is work, and every outcome is written to
 * Postgres before returning.
 */
export async function processVersion(deps: ProcessDeps, versionId: string): Promise<ProcessOutcome> {
  const claim = await claimVersion(deps.pool, versionId, deps.leaseSeconds);
  if (!claim) return "not-claimed";

  await startRun(deps.pool, claim.id, claim.attempt);
  const run: RunOutcome = { model: deps.llm.model, prompt: null, rawResponse: null, error: null };

  try {
    const fields = deps.fieldDefinitions[claim.documentType];
    if (!fields) throw new Error(`no field definitions for document type "${claim.documentType}"`);

    // Parsing happens here, not at upload, so the upload stays instant.
    // A PDF that cannot be read fails the version with the reason.
    const text = await extractPdfText(claim.pdf);
    if (!(await saveParsedText(deps.pool, claim, text))) return "lost-lease";

    const result = await deps.llm.extract({ documentType: claim.documentType, fields, text });
    run.model = result.model;
    run.prompt = result.prompt;
    run.rawResponse = result.rawResponse;

    // Evidence is checked against the exact text saved for this version.
    const rows = buildValueRows(fields, result.output, text);
    await finishRun(deps.pool, claim.id, claim.attempt, run);
    return (await completeExtraction(deps.pool, claim, rows)) ? "extracted" : "lost-lease";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof LlmError) {
      run.prompt = error.prompt ?? run.prompt;
      run.rawResponse = error.rawResponse ?? run.rawResponse;
    }
    // The run log is best effort; the version status below is what matters.
    await finishRun(deps.pool, claim.id, claim.attempt, { ...run, error: message }).catch(() => undefined);
    // If this write itself fails (say Postgres is down), the error propagates
    // and the version stays 'extracting' until its lease expires; recovery of
    // expired leases is the reconciler's job (M3).
    return (await failExtraction(deps.pool, claim, message)) ? "failed" : "lost-lease";
  }
}
