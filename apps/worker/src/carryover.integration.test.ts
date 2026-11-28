// Carry-over end to end through processVersion, against a real Postgres, with
// a fake LLM that reads values out of the real invoice text (test helper only).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import {
  addReview,
  applyCarryOver,
  claimVersion,
  completeExtraction,
  createDocument,
  createVersion,
  getDocumentDetail,
  nextQueuedVersion,
  sha256,
  withTransaction,
} from "@drs/db";
import { createTestDatabase } from "@drs/db/testing";
import { FakeLlmClient, type ExtractionRequest } from "@drs/llm";
import { fixturesDir, loadFieldDefinitions } from "@drs/shared/node";
import type { ExtractionOutput, FieldDefinitions } from "@drs/shared";
import { processVersion } from "./process.js";

let pool: pg.Pool;
let fieldDefinitions: FieldDefinitions;
let v1Pdf: Buffer;
let v2Pdf: Buffer;

beforeAll(async () => {
  pool = await createTestDatabase("drs_test_carryover");
  fieldDefinitions = await loadFieldDefinitions();
  v1Pdf = await readFile(path.join(fixturesDir(), "documents/invoice-001.pdf"));
  v2Pdf = await readFile(path.join(fixturesDir(), "documents/invoice-001.v2.pdf"));
});
afterAll(async () => {
  await pool?.end();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE reviews, extracted_values, extraction_runs, document_versions, documents RESTART IDENTITY CASCADE`);
});

// Reads each invoice field from the line that starts with its label, quoting
// that whole line as evidence, like a well-behaved model would.
const LABELS: Record<string, string> = {
  invoice_number: "Invoice Number: ",
  issue_date: "Issue Date: ",
  due_date: "Due Date: ",
  total_amount: "Total Due: ",
};
function readInvoice(req: ExtractionRequest, overrides: Record<string, null> = {}): ExtractionOutput {
  const lines = req.text.split("\n");
  return {
    fields: req.fields.map((f) => {
      if (f.field in overrides) return { field: f.field, value: null, evidence: null, reason: "not stated" };
      if (f.field === "vendor_name") return { field: f.field, value: lines[0]!, evidence: lines[0]!, reason: null };
      const line = lines.find((l) => l.startsWith(LABELS[f.field]!))!;
      return { field: f.field, value: line.slice(LABELS[f.field]!.length), evidence: line, reason: null };
    }),
  };
}
const deps = (overrides: Record<string, null> = {}) => ({
  pool,
  llm: new FakeLlmClient({ respond: (req) => readInvoice(req, overrides) }),
  fieldDefinitions,
  leaseSeconds: 60,
  heartbeatSeconds: 20,
  deadlineSeconds: 90,
});

async function extractedV1(overrides: Record<string, null> = {}) {
  const created = (await createDocument(pool, { id: "doc-inv", type: "invoice", title: "inv", pdf: v1Pdf, contentHash: sha256(v1Pdf) }))!;
  expect((await processVersion(deps(overrides), created.versionId)).outcome).toBe("extracted");
  return created;
}
async function approveAll(versionNo: number) {
  const detail = (await getDocumentDetail(pool, "doc-inv", versionNo))!;
  for (const v of detail.values) await addReview(pool, v.id, { action: "approve" });
}
async function newVersion(pdf: Buffer, overrides: Record<string, null> = {}) {
  const created = (await createVersion(pool, "doc-inv", { pdf, contentHash: sha256(pdf) }))!;
  expect((await processVersion(deps(overrides), created.versionId)).outcome).toBe("extracted");
  return created;
}
const statusByField = async (versionNo: number) =>
  Object.fromEntries(
    (await getDocumentDetail(pool, "doc-inv", versionNo))!.values.map((v) => [
      v.fieldKey,
      v.carriedOver ? `carried_over:${v.reviewStatus}` : v.reviewStatus,
    ]),
  );

describe("carry-over through the extraction transaction", () => {
  it("revised invoice: exactly the two changed fields go back to pending, with previous value and review", async () => {
    await extractedV1();
    await approveAll(1);
    await newVersion(v2Pdf);

    expect(await statusByField(2)).toEqual({
      invoice_number: "carried_over:approved",
      issue_date: "carried_over:approved",
      due_date: "pending",
      vendor_name: "carried_over:approved",
      total_amount: "pending",
    });
    const detail = (await getDocumentDetail(pool, "doc-inv", 2))!;
    const due = detail.values.find((v) => v.fieldKey === "due_date")!;
    expect(due.value).toBe("2025-11-13");
    expect(due.previous).toMatchObject({ versionNumber: 1, value: "2025-10-14", evidence: "Due Date: 2025-10-14" });
    expect(due.previous?.review).toMatchObject({ action: "approve", source: "reviewer" });
    const total = detail.values.find((v) => v.fieldKey === "total_amount")!;
    expect(total.previous).toMatchObject({ value: "$5,230.29" });
    expect(detail.progress).toEqual({ pending: 2, approved: 0, corrected: 0, carriedOver: 3, total: 5 });

    // Version 1 is untouched and still readable with its own text and reviews.
    const v1 = (await getDocumentDetail(pool, "doc-inv", 1))!;
    expect(v1.version.parsedText).toContain("Due Date: 2025-10-14");
    expect(v1.progress).toEqual({ pending: 0, approved: 5, corrected: 0, carriedOver: 0, total: 5 });
  });

  it("an identical file uploaded as a new version carries every review over", async () => {
    await extractedV1();
    await approveAll(1);
    await newVersion(v1Pdf);
    expect(Object.values(await statusByField(2))).toEqual(Array(5).fill("carried_over:approved"));
  });

  it("carries a correction as a correction, and compares LLM values, not the corrected one", async () => {
    await extractedV1();
    const v1 = (await getDocumentDetail(pool, "doc-inv", 1))!;
    const vendor = v1.values.find((v) => v.fieldKey === "vendor_name")!;
    await addReview(pool, vendor.id, { action: "correct", value: "Meridian Office Supplies, LLC", note: "legal name" });
    await newVersion(v1Pdf);

    const carried = (await getDocumentDetail(pool, "doc-inv", 2))!.values.find((v) => v.fieldKey === "vendor_name")!;
    expect(carried).toMatchObject({
      reviewStatus: "corrected",
      carriedOver: true,
      value: "MERIDIAN OFFICE SUPPLIES LLC",
      effectiveValue: "Meridian Office Supplies, LLC",
      carriedFromVersion: 1,
    });
    expect(carried.reviews.at(-1)).toMatchObject({ source: "carried_over", note: "legal name" });
  });

  it("carries the review of a gap that is still a gap for the same reason", async () => {
    await extractedV1({ due_date: null });
    await approveAll(1); // includes approving the gap: "confirmed missing"
    await newVersion(v1Pdf, { due_date: null });
    expect((await statusByField(2)).due_date).toBe("carried_over:approved");
  });

  it("a gap that becomes a value goes back to pending with the gap shown as previous", async () => {
    await extractedV1({ due_date: null });
    await approveAll(1);
    await newVersion(v1Pdf);
    const due = (await getDocumentDetail(pool, "doc-inv", 2))!.values.find((v) => v.fieldKey === "due_date")!;
    expect(due).toMatchObject({ reviewStatus: "pending", carriedOver: false, value: "2025-10-14" });
    expect(due.previous).toMatchObject({ value: null, gapReason: "not_found" });
  });

  it("uses the latest extracted version as baseline, skipping a failed one", async () => {
    await extractedV1();
    await approveAll(1);
    const failed = (await createVersion(pool, "doc-inv", { pdf: Buffer.from("%PDF-1.4 broken"), contentHash: "x" }))!;
    expect((await processVersion(deps(), failed.versionId)).outcome).toBe("failed");
    await newVersion(v2Pdf);
    const s = await statusByField(3);
    expect(s.invoice_number).toBe("carried_over:approved");
    expect(s.due_date).toBe("pending");
  });

  it("is idempotent: running carry-over again adds no second carried review", async () => {
    await extractedV1();
    await approveAll(1);
    const v2 = await newVersion(v1Pdf);
    const again = await withTransaction(pool, (client) => applyCarryOver(client, v2.versionId));
    expect(again).toMatchObject({ unchanged: 5, reviewsCarried: 0 });
    const count = await pool.query(`SELECT count(*)::int AS n FROM reviews WHERE source = 'carried_over'`);
    expect(count.rows[0].n).toBe(5);

    // And the database itself refuses a second carried-over review for a value.
    const one = await pool.query(`SELECT value_id, carried_from_review_id FROM reviews WHERE source = 'carried_over' LIMIT 1`);
    await expect(
      pool.query(
        `INSERT INTO reviews (value_id, action, source, carried_from_review_id) VALUES ($1, 'approve', 'carried_over', $2)`,
        [one.rows[0].value_id, one.rows[0].carried_from_review_id],
      ),
    ).rejects.toThrow(/reviews_one_carried_over_per_value/);
  });

  it("a carried-over value counts as reviewed by a person once someone reviews it again", async () => {
    await extractedV1();
    await approveAll(1);
    await newVersion(v1Pdf);
    const v2 = (await getDocumentDetail(pool, "doc-inv", 2))!;
    await addReview(pool, v2.values[0]!.id, { action: "correct", value: "INV-X" });
    await addReview(pool, v2.values[1]!.id, { action: "approve" });
    expect((await getDocumentDetail(pool, "doc-inv", 2))!.progress).toEqual({
      pending: 0,
      approved: 1,
      corrected: 1,
      carriedOver: 3,
      total: 5,
    });
  });

  it("a version uploaded during extraction waits its turn, then runs against the right baseline", async () => {
    const v1 = (await createDocument(pool, { id: "doc-inv", type: "invoice", title: "inv", pdf: v1Pdf, contentHash: sha256(v1Pdf) }))!;
    const claim = (await claimVersion(pool, v1.versionId, 60))!; // v1 is now 'extracting'

    // v2 arrives mid-extraction: accepted, queued, and made current at once.
    const v2 = (await createVersion(pool, "doc-inv", { pdf: v2Pdf, contentHash: sha256(v2Pdf) }))!;
    expect(v2.versionNo).toBe(2);
    expect((await getDocumentDetail(pool, "doc-inv"))!.currentVersion).toBe(2);
    // A worker picking up v2's job now must not start it.
    expect((await processVersion(deps(), v2.versionId)).outcome).toBe("not-claimed");
    expect(await nextQueuedVersion(pool, "doc-inv")).toEqual({ id: v2.versionId, attempts: 0 });

    // v1 finishes (here with no values, as a fake run), then v2 can run.
    expect(await completeExtraction(pool, claim, [])).toBe(true);
    expect((await processVersion(deps(), v2.versionId)).outcome).toBe("extracted");
    expect(await nextQueuedVersion(pool, "doc-inv")).toBeNull();
    const detail = (await getDocumentDetail(pool, "doc-inv"))!;
    expect(detail.versions.map((v) => [v.number, v.status])).toEqual([
      [1, "extracted"],
      [2, "extracted"],
    ]);
  });
});
