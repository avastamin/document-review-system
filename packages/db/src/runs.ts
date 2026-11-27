import type { Queryable } from "./pool.js";

// extraction_runs is a debugging log of each attempt (prompt, raw response,
// error). It is written outside the result transaction on purpose, so the log
// survives even when the result write is rejected or fails.

export async function startRun(db: Queryable, versionId: string, attempt: number): Promise<void> {
  await db.query(
    `INSERT INTO extraction_runs (version_id, attempt) VALUES ($1, $2)
     ON CONFLICT (version_id, attempt) DO NOTHING`,
    [versionId, attempt],
  );
}

export type RunOutcome = {
  model: string | null;
  prompt: string | null;
  rawResponse: string | null;
  error: string | null;
};

export async function finishRun(db: Queryable, versionId: string, attempt: number, outcome: RunOutcome): Promise<void> {
  await db.query(
    `UPDATE extraction_runs
        SET model = $3, prompt = $4, raw_response = $5, error = $6, finished_at = now()
      WHERE version_id = $1 AND attempt = $2`,
    [versionId, attempt, outcome.model, outcome.prompt, outcome.rawResponse, outcome.error],
  );
}
