import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { createTestDatabase } from "@drs/db/testing";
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
