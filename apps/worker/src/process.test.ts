import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createDocument, sha256 } from "@drs/db";
import { createTestDatabase } from "@drs/db/testing";
import { FakeLlmClient } from "@drs/llm";
import { loadFieldDefinitions } from "@drs/shared/node";
import type { FieldDefinitions } from "@drs/shared";
import { processVersion } from "./process.js";

let pool: pg.Pool;
let fieldDefinitions: FieldDefinitions;

beforeAll(async () => {
  pool = await createTestDatabase("drs_test_worker");
  fieldDefinitions = await loadFieldDefinitions();
});
afterAll(async () => {
  await pool?.end();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE reviews, extracted_values, extraction_runs, document_versions, documents RESTART IDENTITY CASCADE`);
});

async function queuedInvoice(): Promise<string> {
  const pdf = Buffer.from("%PDF-1.4");
  const created = await createDocument(pool, { id: "doc-x", type: "invoice", title: "x", pdf, contentHash: sha256(pdf) });
  return created!.versionId;
}

describe("processVersion", () => {
  it("writes one row per expected field and marks the version extracted", async () => {
    const versionId = await queuedInvoice();
    const llm = new FakeLlmClient({
      respond: (req) => ({
        fields: req.fields.map((f) =>
          f.field === "invoice_number"
            ? { field: f.field, value: "INV-9", evidence: "Invoice INV-9", reason: null }
            : { field: f.field, value: null, evidence: null, reason: "absent" },
        ),
      }),
    });
    expect(await processVersion({ pool, llm, fieldDefinitions, leaseSeconds: 60 }, versionId)).toBe("extracted");

    const values = await pool.query(`SELECT field_key, value FROM extracted_values WHERE value IS NOT NULL`);
    expect(values.rows).toEqual([{ field_key: "invoice_number", value: "INV-9" }]);
    const count = await pool.query(`SELECT count(*)::int AS n FROM extracted_values`);
    expect(count.rows[0].n).toBe(fieldDefinitions.invoice!.length);
    const run = await pool.query(`SELECT model, prompt, raw_response, finished_at FROM extraction_runs`);
    expect(run.rows[0].prompt).toContain("<document>");
    expect(run.rows[0].raw_response).toContain("INV-9");
  });

  it("a second job for the same version does nothing", async () => {
    const versionId = await queuedInvoice();
    const deps = { pool, llm: new FakeLlmClient(), fieldDefinitions, leaseSeconds: 60 };
    const outcomes = await Promise.all([processVersion(deps, versionId), processVersion(deps, versionId)]);
    expect(outcomes.sort()).toEqual(["extracted", "not-claimed"]);
    const count = await pool.query(`SELECT count(*)::int AS n FROM extracted_values`);
    expect(count.rows[0].n).toBe(fieldDefinitions.invoice!.length);
  });

  it("turns an LLM error into a failed version with a reason, keeping the prompt", async () => {
    const versionId = await queuedInvoice();
    const deps = { pool, llm: new FakeLlmClient({ failure: "error" }), fieldDefinitions, leaseSeconds: 60 };
    expect(await processVersion(deps, versionId)).toBe("failed");
    const v = await pool.query(`SELECT status, error, lease_expires_at FROM document_versions`);
    expect(v.rows[0]).toMatchObject({ status: "failed", lease_expires_at: null });
    expect(v.rows[0].error).toMatch(/fake LLM failure/);
    const run = await pool.query(`SELECT prompt, error FROM extraction_runs`);
    expect(run.rows[0].prompt).toContain("<document>");
    expect(await pool.query(`SELECT 1 FROM extracted_values`)).toHaveProperty("rowCount", 0);
  });

  it("records malformed LLM output as a failure with the raw response", async () => {
    const versionId = await queuedInvoice();
    const deps = { pool, llm: new FakeLlmClient({ failure: "malformed" }), fieldDefinitions, leaseSeconds: 60 };
    expect(await processVersion(deps, versionId)).toBe("failed");
    const run = await pool.query(`SELECT raw_response, error FROM extraction_runs`);
    expect(run.rows[0].raw_response).toContain("not-an-array");
    expect(run.rows[0].error).toMatch(/failed validation/);
  });
});
