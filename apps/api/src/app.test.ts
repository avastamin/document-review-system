import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { claimVersion, completeExtraction, saveParsedText } from "@drs/db";
import { createTestDatabase } from "@drs/db/testing";
import { buildValueRows } from "@drs/extraction";
import { loadFieldDefinitions } from "@drs/shared/node";
import { buildApp } from "./app.js";

let pool: pg.Pool;
let app: ReturnType<typeof buildApp>;
const enqueue = vi.fn(async (_versionId: string, _attempts: number) => {});

beforeAll(async () => {
  pool = await createTestDatabase("drs_test_api");
  app = buildApp({ pool, enqueue, fieldDefinitions: await loadFieldDefinitions(), maxUploadBytes: 1024 });
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
});

// Build a multipart body by hand so the test has no extra dependencies.
function multipart(parts: Array<{ name: string; value: string | Buffer; filename?: string }>) {
  const boundary = "----test-boundary";
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const disposition = p.filename
      ? `form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/pdf`
      : `form-data; name="${p.name}"`;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n\r\n`));
    chunks.push(Buffer.isBuffer(p.value) ? p.value : Buffer.from(p.value));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

const pdf = Buffer.from("%PDF-1.4 tiny");

describe("POST /documents", () => {
  it("stores a queued version 1, enqueues it, and responds 202", async () => {
    enqueue.mockClear();
    const res = await app.inject({
      method: "POST",
      url: "/documents",
      ...multipart([
        { name: "type", value: "invoice" },
        { name: "file", value: pdf, filename: "inv.pdf" },
      ]),
    });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toMatchObject({ versionNo: 1, status: "queued" });
    expect(res.headers.location).toBe(`/documents/${body.documentId}`);

    const row = await pool.query(
      `SELECT d.title, v.status, v.content_hash FROM documents d JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = $1`,
      [body.documentId],
    );
    expect(row.rows[0]).toMatchObject({ title: "inv.pdf", status: "queued" });
    expect(enqueue).toHaveBeenCalledWith(body.versionId, 0);
  });

  it("still responds 202 when Redis is unavailable; the row stays queued", async () => {
    enqueue.mockRejectedValueOnce(new Error("redis down"));
    const res = await app.inject({
      method: "POST",
      url: "/documents",
      ...multipart([
        { name: "type", value: "lease" },
        { name: "file", value: pdf, filename: "l.pdf" },
      ]),
    });
    expect(res.statusCode).toBe(202);
    const row = await pool.query(`SELECT status FROM document_versions WHERE id = $1`, [res.json().versionId]);
    expect(row.rows[0].status).toBe("queued");
  });

  it.each([
    ["an unknown type", [{ name: "type", value: "receipt" }, { name: "file", value: pdf, filename: "a.pdf" }], /type must be one of/],
    ["a missing file", [{ name: "type", value: "invoice" }], /missing 'file'/],
    ["a non-PDF file", [{ name: "type", value: "invoice" }, { name: "file", value: Buffer.from("hello"), filename: "a.pdf" }], /not a PDF/],
  ])("rejects %s with 400", async (_label, parts, message) => {
    const res = await app.inject({ method: "POST", url: "/documents", ...multipart(parts) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(message);
  });

  it("rejects a request that is not multipart with 400", async () => {
    const res = await app.inject({ method: "POST", url: "/documents", payload: { type: "invoice" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/multipart/);
  });

  it("rejects a file over the size limit with 413", async () => {
    const big = Buffer.concat([pdf, Buffer.alloc(2048)]);
    const res = await app.inject({
      method: "POST",
      url: "/documents",
      ...multipart([
        { name: "type", value: "invoice" },
        { name: "file", value: big, filename: "big.pdf" },
      ]),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({ error: "request file too large" });
  });
});

describe("POST /documents/:id/retry", () => {
  async function failedDocument(): Promise<{ documentId: string; versionId: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/documents",
      ...multipart([
        { name: "type", value: "invoice" },
        { name: "file", value: pdf, filename: "r.pdf" },
      ]),
    });
    const { documentId, versionId } = res.json();
    await pool.query(`UPDATE document_versions SET status = 'failed', error = 'LLM down', attempts = 1 WHERE id = $1`, [versionId]);
    return { documentId, versionId };
  }

  it("requeues a failed current version and enqueues it", async () => {
    const { documentId, versionId } = await failedDocument();
    enqueue.mockClear();
    const res = await app.inject({ method: "POST", url: `/documents/${documentId}/retry` });
    expect(res.statusCode).toBe(202);
    const row = await pool.query(`SELECT status, error FROM document_versions WHERE id = $1`, [versionId]);
    expect(row.rows[0]).toEqual({ status: "queued", error: null });
    expect(enqueue).toHaveBeenCalledWith(versionId, 1);
  });

  it("accepts exactly one of two simultaneous retries", async () => {
    const { documentId } = await failedDocument();
    const codes = await Promise.all([
      app.inject({ method: "POST", url: `/documents/${documentId}/retry` }),
      app.inject({ method: "POST", url: `/documents/${documentId}/retry` }),
    ]);
    expect(codes.map((r) => r.statusCode).sort()).toEqual([202, 409]);
  });

  it("returns 409 for a version that is not failed, and changes nothing", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/documents",
      ...multipart([
        { name: "type", value: "invoice" },
        { name: "file", value: pdf, filename: "q.pdf" },
      ]),
    });
    const retry = await app.inject({ method: "POST", url: `/documents/${res.json().documentId}/retry` });
    expect(retry.statusCode).toBe(409);
    expect(retry.json().error).toMatch(/current version is 'queued'/);
  });

  it("returns 404 for an unknown document", async () => {
    const res = await app.inject({ method: "POST", url: "/documents/doc-nope/retry" });
    expect(res.statusCode).toBe(404);
  });
});

describe("error handler", () => {
  // A pool stand-in whose every query fails the given way, plus a log sink.
  async function appWithFailingDb(error: Error & { code?: string }) {
    const lines: string[] = [];
    const failing = { query: async () => Promise.reject(error) } as unknown as pg.Pool;
    const instance = buildApp({
      pool: failing,
      enqueue,
      fieldDefinitions: await loadFieldDefinitions(),
      maxUploadBytes: 1024,
      logger: { level: "error", stream: { write: (line: string) => void lines.push(line) } },
    });
    return { instance, lines };
  }

  it("turns an unreachable database into a generic 503, logging the details", async () => {
    const error = Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), { code: "ECONNREFUSED" });
    const { instance, lines } = await appWithFailingDb(error);
    const res = await instance.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "service temporarily unavailable, please retry", requestId: expect.any(String) });
    expect(res.body).not.toMatch(/10\.1\.2\.3|ECONNREFUSED|5432/);
    // The server log has the full error, under the same request id.
    expect(lines.join("")).toContain("connect ECONNREFUSED 10.1.2.3:5432");
    expect(lines.join("")).toContain(res.json().requestId);
    await instance.close();
  });

  it("treats a dropped Postgres connection as unavailable too", async () => {
    const { instance } = await appWithFailingDb(
      Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }),
    );
    expect((await instance.inject({ method: "GET", url: "/health" })).statusCode).toBe(503);
    await instance.close();
  });

  it("turns any other internal error into a generic 500 with no SQL in the body", async () => {
    const error = Object.assign(new Error('relation "documents" does not exist: SELECT * FROM documents WHERE id = $1'), {
      code: "42P01",
    });
    const { instance, lines } = await appWithFailingDb(error);
    const res = await instance.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "internal server error", requestId: expect.any(String) });
    expect(res.body).not.toMatch(/relation|SELECT|documents|42P01/);
    expect(lines.join("")).toContain('relation \\"documents\\" does not exist');
    await instance.close();
  });
});

// --- M4: versions, reviews, read models ---

const TEXT = "Invoice Number: INV-1\nIssue Date: 2025-09-14\nDue Date: 2025-10-14\nACME LLC\nTotal Due: $100.00";
const ANSWERS: Record<string, [string, string]> = {
  invoice_number: ["INV-1", "Invoice Number: INV-1"],
  issue_date: ["2025-09-14", "Issue Date: 2025-09-14"],
  due_date: ["2025-10-14", "Due Date: 2025-10-14"],
  vendor_name: ["ACME LLC", "ACME LLC"],
  total_amount: ["$100.00", "Total Due: $100.00"],
};

/** Stand in for the worker: claim, store text, write values (and carry-over) for a version. */
async function extract(versionId: string, text = TEXT, answers = ANSWERS) {
  const defs = (await loadFieldDefinitions()).invoice!;
  const claim = (await claimVersion(pool, versionId, 60))!;
  await saveParsedText(pool, claim, text);
  const output = {
    fields: Object.entries(answers).map(([field, [value, evidence]]) =>
      text.includes(evidence) ? { field, value, evidence, reason: null } : { field, value: null, evidence: null, reason: "absent" },
    ),
  };
  await completeExtraction(pool, claim, buildValueRows(defs, output, text));
}

async function uploadInvoice(file: Buffer = pdf) {
  const res = await app.inject({
    method: "POST",
    url: "/documents",
    ...multipart([
      { name: "type", value: "invoice" },
      { name: "file", value: file, filename: "inv.pdf" },
    ]),
  });
  return res.json() as { documentId: string; versionId: string };
}
const uploadVersion = (documentId: string, file: Buffer = pdf) =>
  app.inject({ method: "POST", url: `/documents/${documentId}/versions`, ...multipart([{ name: "file", value: file, filename: "v.pdf" }]) });
const getDoc = async (url: string) => (await app.inject({ method: "GET", url })).json();
const review = (valueId: string, body: unknown) => app.inject({ method: "POST", url: `/values/${valueId}/review`, payload: body as object });

describe("POST /documents/:id/versions", () => {
  it("queues the next version, moves the current version, and allows an identical file", async () => {
    const { documentId } = await uploadInvoice();
    enqueue.mockClear();
    const v2 = await uploadVersion(documentId); // the same bytes as version 1
    expect(v2.statusCode).toBe(202);
    expect(v2.json()).toMatchObject({ documentId, versionNo: 2, status: "queued" });
    expect(enqueue).toHaveBeenCalledWith(v2.json().versionId, 0);
    const v3 = await uploadVersion(documentId);
    expect(v3.json().versionNo).toBe(3);
    const doc = await getDoc(`/documents/${documentId}`);
    expect(doc.currentVersion).toBe(3);
    expect(doc.versions.map((v: { number: number; status: string }) => [v.number, v.status])).toEqual([
      [1, "queued"],
      [2, "queued"],
      [3, "queued"],
    ]);
  });

  it("returns 404 for an unknown document and validates the file like POST /documents", async () => {
    expect((await uploadVersion("doc-nope")).statusCode).toBe(404);
    const { documentId } = await uploadInvoice();
    const notPdf = await uploadVersion(documentId, Buffer.from("hello"));
    expect(notPdf.statusCode).toBe(400);
    expect(notPdf.json().error).toMatch(/not a PDF/);
    const tooBig = await uploadVersion(documentId, Buffer.concat([pdf, Buffer.alloc(2048)]));
    expect(tooBig.statusCode).toBe(413);
  });
});

describe("POST /values/:id/review", () => {
  it("approves, corrects (latest wins), and returns the value and current progress", async () => {
    const { documentId, versionId } = await uploadInvoice();
    await extract(versionId);
    const [first, second] = (await getDoc(`/documents/${documentId}`)).values;

    const approved = await review(first.id, { action: "approve" });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().value).toMatchObject({ id: first.id, reviewStatus: "approved", carriedOver: false });
    expect(approved.json().progress).toMatchObject({ versionNumber: 1, pending: 4, approved: 1, total: 5 });

    const corrected = await review(first.id, { action: "correct", value: " INV-2 ", note: "typo on the PDF" });
    expect(corrected.json().value).toMatchObject({ reviewStatus: "corrected", effectiveValue: "INV-2", value: "INV-1" });
    expect(corrected.json().value.reviews.map((r: { action: string }) => r.action)).toEqual(["approve", "correct"]);
    expect(corrected.json().progress).toMatchObject({ pending: 4, approved: 0, corrected: 1 });

    await review(second.id, { action: "approve", note: "checked" });
    const progress = (await app.inject({ method: "GET", url: `/documents/${documentId}/progress` })).json();
    expect(progress).toEqual({ versionNumber: 1, pending: 3, approved: 1, corrected: 1, carriedOver: 0, total: 5 });
  });

  it("rejects a correction without a value, and unknown values", async () => {
    const { documentId, versionId } = await uploadInvoice();
    await extract(versionId);
    const [first] = (await getDoc(`/documents/${documentId}`)).values;
    const empty = await review(first.id, { action: "correct", value: "   " });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toMatch(/non-empty value/);
    expect((await review(first.id, { action: "delete" })).statusCode).toBe(400);
    expect((await review("999999", { action: "approve" })).statusCode).toBe(404);
    expect((await review("abc", { action: "approve" })).statusCode).toBe(404);
    // A body that is not JSON at all: a 400 with our error shape, not a crash.
    const garbled = await app.inject({
      method: "POST",
      url: `/values/${first.id}/review`,
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(garbled.statusCode).toBe(400);
    expect(Object.keys(garbled.json())).toEqual(["error"]);
  });

  it("works on a value of an older version and does not change the current version's progress", async () => {
    const { documentId, versionId } = await uploadInvoice();
    await extract(versionId);
    const v2 = (await uploadVersion(documentId)).json();
    await extract(v2.versionId);
    const oldValue = (await getDoc(`/documents/${documentId}?version=1`)).values[0];
    const res = await review(oldValue.id, { action: "approve" });
    expect(res.statusCode).toBe(200);
    expect(res.json().value.reviewStatus).toBe("approved");
    expect(res.json().progress).toMatchObject({ versionNumber: 2, pending: 5 });
  });
});

describe("GET /documents/:id", () => {
  it("returns each version with its own text, and changed values with what the previous version said", async () => {
    const { documentId, versionId } = await uploadInvoice();
    await extract(versionId);
    for (const v of (await getDoc(`/documents/${documentId}`)).values) await review(v.id, { action: "approve" });
    const v2 = (await uploadVersion(documentId)).json();
    const shifted = `REVISED\n${TEXT.replace("$100.00", "$120.00")}`;
    await extract(v2.versionId, shifted, { ...ANSWERS, total_amount: ["$120.00", "Total Due: $120.00"] });

    const current = await getDoc(`/documents/${documentId}`);
    expect(current.version).toMatchObject({ number: 2, isCurrent: true, status: "extracted", parsedText: shifted });
    expect(current.progress).toEqual({ pending: 1, approved: 0, corrected: 0, carriedOver: 4, total: 5 });
    const total = current.values.find((v: { fieldKey: string }) => v.fieldKey === "total_amount");
    expect(total).toMatchObject({ reviewStatus: "pending", carriedOver: false, value: "$120.00", evidence: "Total Due: $120.00" });
    expect(shifted.slice(total.evidenceStart, total.evidenceEnd)).toBe("Total Due: $120.00");
    expect(total.previous).toMatchObject({ versionNumber: 1, value: "$100.00", evidence: "Total Due: $100.00", review: { action: "approve" } });
    const invoice = current.values.find((v: { fieldKey: string }) => v.fieldKey === "invoice_number");
    expect(invoice).toMatchObject({ reviewStatus: "approved", carriedOver: true, carriedFromVersion: 1, previous: null });

    const v1 = await getDoc(`/documents/${documentId}?version=1`);
    expect(v1.version).toMatchObject({ number: 1, isCurrent: false, parsedText: TEXT });
    expect(v1.progress).toMatchObject({ approved: 5, pending: 0 });
  });

  it("returns 404 for an unknown document or version, and 400 for a bad version", async () => {
    const { documentId } = await uploadInvoice();
    expect((await app.inject({ method: "GET", url: "/documents/doc-nope" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/documents/${documentId}?version=7` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/documents/${documentId}?version=zero` })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/documents/doc-nope/progress" })).statusCode).toBe(404);
  });
});

describe("GET /documents", () => {
  it("lists documents with status, current version number and progress that adds up", async () => {
    const { documentId, versionId } = await uploadInvoice();
    await extract(versionId);
    const [first] = (await getDoc(`/documents/${documentId}`)).values;
    await review(first.id, { action: "approve" });
    const list = await getDoc("/documents");
    const entry = list.find((d: { id: string }) => d.id === documentId);
    expect(entry).toMatchObject({ type: "invoice", currentVersion: 1, status: "extracted", error: null });
    expect(entry.progress).toEqual({ pending: 4, approved: 1, corrected: 0, carriedOver: 0, total: 5 });
    for (const d of list) {
      const p = d.progress;
      expect(p.pending + p.approved + p.corrected + p.carriedOver).toBe(p.total);
    }
  });
});
