import type pg from "pg";
import {
  claimVersion,
  completeExtraction,
  failExtraction,
  finishRun,
  heartbeat,
  releaseClaim,
  saveParsedText,
  startRun,
  type ClaimedVersion,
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
  heartbeatSeconds: number;
  // Hard cap on one attempt; when it passes the work is aborted and the version fails.
  deadlineSeconds: number;
};

export type ProcessOutcome =
  | { outcome: "not-claimed" } // someone else has it, it is not queued, or an earlier version is pending
  | { outcome: "extracted" | "failed"; documentId: string }
  | { outcome: "lost-lease"; documentId: string } // our claim was superseded; our results were discarded
  | { outcome: "released"; documentId: string; attempts: number }; // aborted on shutdown; row is 'queued' again

/**
 * Do one extraction attempt for one version: claim, parse the PDF, ask the
 * LLM, validate every quote against this version's text, then write values
 * and status together. The job that triggered this is only a hint: the claim
 * in Postgres decides whether there is work, and every outcome is written to
 * Postgres before returning.
 */
export async function processVersion(deps: ProcessDeps, versionId: string, signal?: AbortSignal): Promise<ProcessOutcome> {
  const claim = await claimVersion(deps.pool, versionId, deps.leaseSeconds);
  if (!claim) return { outcome: "not-claimed" };
  const documentId = claim.documentId;

  // Keep the lease alive while we work. If this worker dies, renewals stop and
  // the reconciler requeues the version once the lease runs out.
  const renew = setInterval(() => {
    heartbeat(deps.pool, claim, deps.leaseSeconds).catch((error: unknown) => {
      console.error(`version ${claim.id}: heartbeat failed:`, error instanceof Error ? error.message : error);
    });
  }, deps.heartbeatSeconds * 1000);

  try {
    const outcome = await attempt(deps, claim, signal);
    if (outcome === "released") return { outcome, documentId, attempts: claim.attempt };
    return { outcome, documentId };
  } finally {
    clearInterval(renew);
  }
}

async function attempt(
  deps: ProcessDeps,
  claim: ClaimedVersion,
  shutdown: AbortSignal | undefined,
): Promise<"extracted" | "failed" | "lost-lease" | "released"> {
  // Two reasons to stop early, kept apart so the outcome is right: a shutdown
  // gives the version back; a missed deadline fails it.
  const deadline = AbortSignal.timeout(deps.deadlineSeconds * 1000);
  const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;
  await startRun(deps.pool, claim.id, claim.attempt);
  const run: RunOutcome = { model: deps.llm.model, prompt: null, rawResponse: null, error: null };

  try {
    const fields = deps.fieldDefinitions[claim.documentType];
    if (!fields) throw new Error(`no field definitions for document type "${claim.documentType}"`);

    // Parsing happens here, not at upload, so the upload stays instant.
    // A PDF that cannot be read fails the version with the reason.
    const text = await extractPdfText(claim.pdf);
    if (!(await saveParsedText(deps.pool, claim, text))) return "lost-lease";

    signal.throwIfAborted();
    const result = await deps.llm.extract({ documentType: claim.documentType, fields, text }, { signal });
    // From here on the answer is in hand: write it even if a shutdown starts,
    // rather than throw away a paid-for result.
    run.model = result.model;
    run.prompt = result.prompt;
    run.rawResponse = result.rawResponse;

    // Evidence is checked against the exact text saved for this version.
    const rows = buildValueRows(fields, result.output, text);
    await finishRun(deps.pool, claim.id, claim.attempt, run);
    return (await completeExtraction(deps.pool, claim, rows)) ? "extracted" : "lost-lease";
  } catch (error) {
    if (shutdown?.aborted) {
      // Shutting down: not a failure of the document. Give the claim back so
      // the next worker starts at once instead of waiting for the lease.
      await finishRun(deps.pool, claim.id, claim.attempt, {
        ...run,
        error: "aborted: the worker shut down and returned the version to the queue",
      }).catch(() => undefined);
      return (await releaseClaim(deps.pool, claim)) ? "released" : "lost-lease";
    }
    const message = deadline.aborted
      ? `extraction deadline of ${deps.deadlineSeconds} s exceeded: no result from the LLM in time (aborted); retry to try again`
      : error instanceof Error
        ? error.message
        : String(error);
    if (error instanceof LlmError) {
      run.prompt = error.prompt ?? run.prompt;
      run.rawResponse = error.rawResponse ?? run.rawResponse;
    }
    // The run log is best effort; the version status below is what matters.
    await finishRun(deps.pool, claim.id, claim.attempt, { ...run, error: message }).catch(() => undefined);
    // If this write itself fails (say Postgres is down), the error propagates,
    // heartbeats stop, and the reconciler requeues the version once its lease
    // expires.
    return (await failExtraction(deps.pool, claim, message)) ? "failed" : "lost-lease";
  }
}
