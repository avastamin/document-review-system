import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import type { ValueRow } from "@drs/extraction";
import {
  claimVersion,
  completeExtraction,
  createDocument,
  failExtraction,
  listQueuedVersions,
  runMigrations,
  saveParsedText,
  seedFixtures,
  sha256,
} from "./index.js";
import { createTestDatabase } from "./testing.js";

let pool: pg.Pool;

beforeAll(async () => {
  pool = await createTestDatabase("drs_test_db");
});
afterAll(async () => {
  await pool?.end();
});
beforeEach(async () => {
  await pool.query(
    `TRUNCATE reviews, extracted_values, extraction_runs, document_versions, documents RESTART IDENTITY CASCADE`,
  );
});

const pdf = Buffer.from("%PDF-1.4 test");
async function newDocument(id = "doc-a") {
  const created = await createDocument(pool, { id, type: "invoice", title: "A", pdf, contentHash: sha256(pdf) });
  if (!created) throw new Error("expected a new document");
  return created;
}
async function addVersion(documentId: string, versionNo: number): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO document_versions (document_id, version_no, content_hash, pdf) VALUES ($1, $2, 'h', $3) RETURNING id`,
    [documentId, versionNo, pdf],
  );
  return r.rows[0]!.id;
}
const rows: ValueRow[] = [
  {
    fieldKey: "invoice_number",
    fieldType: "string",
    value: "INV-1",
    normalizedValue: "INV-1",
    evidence: "Invoice INV-1",
    evidenceStart: 0,
    evidenceEnd: 13,
    gapReason: null,
    gapDetail: null,
  },
  {
    fieldKey: "due_date",
    fieldType: "date",
    value: null,
    normalizedValue: null,
    evidence: null,
    evidenceStart: null,
    evidenceEnd: null,
    gapReason: "not_found",
    gapDetail: "absent",
  },
];

describe("migrations and seed", () => {
  it("re-running migrations applies nothing", async () => {
    expect(await runMigrations(pool)).toEqual([]);
  });

  it("seeds version 1 of each manifest document, idempotently", async () => {
    expect(await seedFixtures(pool)).toEqual(["doc-invoice-001", "doc-lease-001", "doc-report-001"]);
    expect(await seedFixtures(pool)).toEqual([]);
    const versions = await pool.query(`SELECT document_id, version_no, status FROM document_versions ORDER BY document_id`);
    expect(versions.rows).toEqual([
      { document_id: "doc-invoice-001", version_no: 1, status: "queued" },
      { document_id: "doc-lease-001", version_no: 1, status: "queued" },
      { document_id: "doc-report-001", version_no: 1, status: "queued" },
    ]);
  });
});

describe("claimVersion", () => {
  it("lets exactly one of many concurrent claims win", async () => {
    const { versionId } = await newDocument();
    const claims = await Promise.all(Array.from({ length: 10 }, () => claimVersion(pool, versionId, 60)));
    expect(claims.filter((c) => c !== null)).toHaveLength(1);
    expect(claims.find((c) => c)?.attempt).toBe(1);
  });

  it("does not claim version 2 while version 1 is queued or extracting", async () => {
    const { versionId: v1 } = await newDocument();
    const v2 = await addVersion("doc-a", 2);
    expect(await claimVersion(pool, v2, 60)).toBeNull();
    const claim = await claimVersion(pool, v1, 60);
    expect(await claimVersion(pool, v2, 60)).toBeNull();
    await completeExtraction(pool, claim!, rows);
    expect(await claimVersion(pool, v2, 60)).not.toBeNull();
  });
});

describe("completeExtraction", () => {
  it("writes the values and the status together", async () => {
    const { versionId } = await newDocument();
    const claim = (await claimVersion(pool, versionId, 60))!;
    expect(await completeExtraction(pool, claim, rows)).toBe(true);
    const status = await pool.query(`SELECT status, lease_expires_at FROM document_versions WHERE id = $1`, [versionId]);
    expect(status.rows[0]).toEqual({ status: "extracted", lease_expires_at: null });
    const values = await pool.query(
      `SELECT field_key, value, normalized_value, evidence_start, evidence_end, gap_reason FROM extracted_values ORDER BY field_key`,
    );
    expect(values.rows).toEqual([
      { field_key: "due_date", value: null, normalized_value: null, evidence_start: null, evidence_end: null, gap_reason: "not_found" },
      { field_key: "invoice_number", value: "INV-1", normalized_value: "INV-1", evidence_start: 0, evidence_end: 13, gap_reason: null },
    ]);
    expect(await listQueuedVersions(pool)).toEqual([]);
  });

  it("rejects a stale worker whose attempt is no longer current", async () => {
    const { versionId } = await newDocument();
    const stale = (await claimVersion(pool, versionId, 60))!;
    // Simulate recovery handing the version to a second worker.
    await pool.query(`UPDATE document_versions SET status = 'queued' WHERE id = $1`, [versionId]);
    const fresh = (await claimVersion(pool, versionId, 60))!;
    expect(fresh.attempt).toBe(2);

    expect(await saveParsedText(pool, stale, "stale text")).toBe(false);
    expect(await completeExtraction(pool, stale, rows)).toBe(false);
    expect(await failExtraction(pool, stale, "late")).toBe(false);
    const count = await pool.query(`SELECT count(*)::int AS n FROM extracted_values`);
    expect(count.rows[0].n).toBe(0);
    expect(await completeExtraction(pool, fresh, rows)).toBe(true);
  });

  it("cannot store a second set of values for one version", async () => {
    const { versionId } = await newDocument();
    await expect(
      pool.query(
        `INSERT INTO extracted_values (version_id, field_key, field_type, value, evidence)
         VALUES ($1, 'x', 'string', 'a', 'a'), ($1, 'x', 'string', 'b', 'b')`,
        [versionId],
      ),
    ).rejects.toThrow(/duplicate key/);
  });

  it("refuses a value without evidence at the database level", async () => {
    const { versionId } = await newDocument();
    await expect(
      pool.query(
        `INSERT INTO extracted_values (version_id, field_key, field_type, value) VALUES ($1, 'x', 'string', 'a')`,
        [versionId],
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

describe("failExtraction", () => {
  it("records failure as a state with a reason", async () => {
    const { versionId } = await newDocument();
    const claim = (await claimVersion(pool, versionId, 60))!;
    expect(await failExtraction(pool, claim, "LLM unavailable")).toBe(true);
    const r = await pool.query(`SELECT status, error FROM document_versions WHERE id = $1`, [versionId]);
    expect(r.rows[0]).toEqual({ status: "failed", error: "LLM unavailable" });
  });
});
