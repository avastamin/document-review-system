import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { createDocument, sha256 } from "@drs/db";
import { createTestDatabase } from "@drs/db/testing";
import { FakeLlmClient, type ExtractionRequest } from "@drs/llm";
import { fixturesDir, loadFieldDefinitions } from "@drs/shared/node";
import type { ExtractionOutput, FieldDefinitions } from "@drs/shared";
import { processVersion } from "./process.js";

let pool: pg.Pool;
let fieldDefinitions: FieldDefinitions;
let invoicePdf: Buffer;

beforeAll(async () => {
  pool = await createTestDatabase("drs_test_worker");
  fieldDefinitions = await loadFieldDefinitions();
  invoicePdf = await readFile(path.join(fixturesDir(), "documents/invoice-001.pdf"));
});
afterAll(async () => {
  await pool?.end();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE reviews, extracted_values, extraction_runs, document_versions, documents RESTART IDENTITY CASCADE`);
});

async function queuedInvoice(pdf: Buffer = invoicePdf): Promise<string> {
  const created = await createDocument(pool, { id: "doc-x", type: "invoice", title: "x", pdf, contentHash: sha256(pdf) });
  return created!.versionId;
}

// A canned model: one real quote, one hallucinated quote, the rest not found.
function respond(req: ExtractionRequest): ExtractionOutput {
  return {
    fields: req.fields.map((f) => {
      if (f.field === "total_amount") return { field: f.field, value: "$5,230.29", evidence: "Total Due: $5,230.29", reason: null };
      if (f.field === "invoice_number") return { field: f.field, value: "INV-9", evidence: "Invoice Number: INV-9", reason: null };
      return { field: f.field, value: null, evidence: null, reason: "absent" };
    }),
  };
}

describe("processVersion", () => {
  it("parses the PDF, validates evidence against its text, and writes one row per field", async () => {
    const versionId = await queuedInvoice();
    const deps = { pool, llm: new FakeLlmClient({ respond }), fieldDefinitions, leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 90 };
    expect((await processVersion(deps, versionId)).outcome).toBe("extracted");

    const version = await pool.query(`SELECT parsed_text FROM document_versions WHERE id = $1`, [versionId]);
    const text: string = version.rows[0].parsed_text;
    expect(text).toContain("Total Due: $5,230.29");

    const values = await pool.query(
      `SELECT field_key, value, normalized_value, evidence_start, evidence_end, gap_reason FROM extracted_values ORDER BY field_key`,
    );
    expect(values.rows).toHaveLength(fieldDefinitions.invoice!.length);
    const byKey = Object.fromEntries(values.rows.map((r) => [r.field_key, r]));
    expect(byKey.total_amount).toMatchObject({ value: "$5,230.29", normalized_value: "5230.29", gap_reason: null });
    expect(text.slice(byKey.total_amount.evidence_start, byKey.total_amount.evidence_end)).toBe("Total Due: $5,230.29");
    // The quote "Invoice Number: INV-9" is not in the PDF, so the value is dropped.
    expect(byKey.invoice_number).toMatchObject({ value: null, gap_reason: "evidence_not_found_in_text" });
    expect(byKey.due_date).toMatchObject({ value: null, gap_reason: "not_found" });

    const run = await pool.query(`SELECT prompt, raw_response FROM extraction_runs`);
    expect(run.rows[0].prompt).toContain("<document>");
    expect(run.rows[0].raw_response).toContain("INV-9");
  });

  it("of eight concurrent jobs for one version, exactly one does the work", async () => {
    const versionId = await queuedInvoice();
    const deps = { pool, llm: new FakeLlmClient(), fieldDefinitions, leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 90 };
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => processVersion(deps, versionId)));
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(["extracted", ...Array(7).fill("not-claimed")]);
    const count = await pool.query(`SELECT count(*)::int AS n FROM extracted_values`);
    expect(count.rows[0].n).toBe(fieldDefinitions.invoice!.length);
  });

  it("fails a version whose PDF cannot be read, with the reason", async () => {
    const versionId = await queuedInvoice(Buffer.from("%PDF-1.4 truncated garbage"));
    const deps = { pool, llm: new FakeLlmClient(), fieldDefinitions, leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 90 };
    expect((await processVersion(deps, versionId)).outcome).toBe("failed");
    const v = await pool.query(`SELECT status, error FROM document_versions`);
    expect(v.rows[0].status).toBe("failed");
    expect(v.rows[0].error).toMatch(/could not read PDF/);
  });

  it("turns an LLM error into a failed version with a reason, keeping the prompt and parsed text", async () => {
    const versionId = await queuedInvoice();
    const deps = { pool, llm: new FakeLlmClient({ failure: "error" }), fieldDefinitions, leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 90 };
    expect((await processVersion(deps, versionId)).outcome).toBe("failed");
    const v = await pool.query(`SELECT status, error, lease_expires_at, parsed_text FROM document_versions`);
    expect(v.rows[0]).toMatchObject({ status: "failed", lease_expires_at: null });
    expect(v.rows[0].error).toMatch(/fake LLM failure/);
    expect(v.rows[0].parsed_text).toContain("INV-2025-0847");
    const run = await pool.query(`SELECT prompt, error FROM extraction_runs`);
    expect(run.rows[0].prompt).toContain("<document>");
    expect(await pool.query(`SELECT 1 FROM extracted_values`)).toHaveProperty("rowCount", 0);
  });

  it("records malformed LLM output as a failure with the raw response", async () => {
    const versionId = await queuedInvoice();
    const deps = { pool, llm: new FakeLlmClient({ failure: "malformed" }), fieldDefinitions, leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 90 };
    expect((await processVersion(deps, versionId)).outcome).toBe("failed");
    const run = await pool.query(`SELECT raw_response, error FROM extraction_runs`);
    expect(run.rows[0].raw_response).toContain("not-an-array");
    expect(run.rows[0].error).toMatch(/failed validation/);
  });

  it("fails a hung extraction when its deadline passes, independently of the lease", async () => {
    const versionId = await queuedInvoice();
    // A provider that never answers; a lease (60 s) far longer than the deadline (1 s).
    const deps = { pool, llm: new FakeLlmClient({ failure: "hang" }), fieldDefinitions, leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 1 };
    const started = Date.now();
    expect((await processVersion(deps, versionId)).outcome).toBe("failed");
    expect(Date.now() - started).toBeLessThan(3_000);
    const v = await pool.query(`SELECT status, error, lease_expires_at, expired_leases FROM document_versions`);
    expect(v.rows[0]).toMatchObject({ status: "failed", lease_expires_at: null, expired_leases: 0 });
    expect(v.rows[0].error).toMatch(/extraction deadline of 1 s exceeded/);
    const run = await pool.query(`SELECT error, finished_at FROM extraction_runs`);
    expect(run.rows[0].error).toMatch(/deadline/);
    expect(run.rows[0].finished_at).not.toBeNull();
  });

  it("keeps renewing the lease while a slow extraction is still inside its deadline", async () => {
    const versionId = await queuedInvoice();
    // Lease 2 s, heartbeat 1 s, extraction 3.5 s: without renewals the lease would expire mid-way.
    const deps = { pool, llm: new FakeLlmClient({ delayMs: 3_500 }), fieldDefinitions, leaseSeconds: 2, heartbeatSeconds: 1, deadlineSeconds: 30 };
    const work = processVersion(deps, versionId);
    await new Promise((r) => setTimeout(r, 2_500));
    const mid = await pool.query(`SELECT status, lease_expires_at > now() AS lease_live FROM document_versions WHERE id = $1`, [versionId]);
    expect(mid.rows[0]).toEqual({ status: "extracting", lease_live: true });
    expect((await work).outcome).toBe("extracted");
  });
});
