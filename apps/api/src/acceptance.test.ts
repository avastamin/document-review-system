// Acceptance test against the LIVE stack and the real LLM: the revised invoice
// must leave exactly the two changed fields (due_date, total_amount) to
// re-review, with everything else carried over.
//
// Skipped unless ACCEPTANCE_BASE_URL is set (e.g. http://localhost:3000). It
// talks only HTTP; the API key stays inside the worker container. If the
// worker has no key, extraction fails with that reason and the test skips.
//   ACCEPTANCE_SEEDED=1  use the seeded doc-invoice-001 (run once per fresh stack)
//   otherwise            upload a fresh copy of the v1 PDF as a new document
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DocumentDetail } from "@drs/shared";
import { fixturesDir } from "@drs/shared/node";

const base = process.env.ACCEPTANCE_BASE_URL;
const CHANGED = ["due_date", "total_amount"];

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${base}${url}`, init);
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}
function pdfForm(file: Buffer, fields: Record<string, string> = {}): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append("file", new Blob([new Uint8Array(file)], { type: "application/pdf" }), "invoice.pdf");
  return form;
}
async function waitForCurrent(documentId: string, versionNo: number): Promise<DocumentDetail> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const doc = await api<DocumentDetail>(`/documents/${documentId}`);
    if (doc.currentVersion === versionNo && (doc.version.status === "extracted" || doc.version.status === "failed")) return doc;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${documentId} v${versionNo}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe.skipIf(!base)("acceptance: revised invoice, real LLM", () => {
  it("leaves exactly due_date and total_amount pending; the rest is carried over", async (ctx) => {
    const fixtures = path.join(fixturesDir(), "documents");
    let documentId = "doc-invoice-001";
    if (process.env.ACCEPTANCE_SEEDED !== "1") {
      const v1 = await readFile(path.join(fixtures, "invoice-001.pdf"));
      documentId = (await api<{ documentId: string }>("/documents", { method: "POST", body: pdfForm(v1, { type: "invoice", title: "Acceptance copy of invoice v1" }) })).documentId;
    }

    const v1 = await waitForCurrent(documentId, 1);
    if (v1.version.status === "failed" && /ANTHROPIC_API_KEY is not set/.test(v1.version.error ?? "")) {
      ctx.skip(); // no key in the stack: nothing to test against
    }
    expect(v1.version.status, v1.version.error ?? "").toBe("extracted");
    const gaps = v1.values.filter((v) => v.value === null).map((v) => v.fieldKey);
    expect(gaps, "v1 should have no gaps; is the worker on the real LLM?").toEqual([]);

    for (const value of v1.values) await api(`/values/${value.id}/review`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "approve" }) });

    const v2Pdf = await readFile(path.join(fixtures, "invoice-001.v2.pdf"));
    await api(`/documents/${documentId}/versions`, { method: "POST", body: pdfForm(v2Pdf) });
    const v2 = await waitForCurrent(documentId, 2);
    expect(v2.version.status, v2.version.error ?? "").toBe("extracted");

    console.log(`\n${documentId} v2 (progress ${JSON.stringify(v2.progress)}):`);
    console.table(
      v2.values.map((v) => ({
        field: v.fieldKey,
        status: v.carriedOver ? `carried_over (${v.reviewStatus})` : v.reviewStatus,
        value: v.value,
        previous: v.previous ? `v${v.previous.versionNumber}: ${v.previous.value}` : "",
        previousReview: v.previous?.review ? `${v.previous.review.action} (${v.previous.review.source})` : "",
      })),
    );

    const pending = v2.values.filter((v) => v.reviewStatus === "pending").map((v) => v.fieldKey).sort();
    expect(pending).toEqual(CHANGED);
    for (const v of v2.values) {
      if (CHANGED.includes(v.fieldKey)) {
        expect(v.previous, v.fieldKey).toMatchObject({ versionNumber: 1, review: { action: "approve", source: "reviewer" } });
        expect(v.previous?.value).not.toBe(v.value);
      } else {
        expect(v, v.fieldKey).toMatchObject({ carriedOver: true, reviewStatus: "approved", carriedFromVersion: 1, previous: null });
      }
    }
    expect(v2.progress).toEqual({ pending: 2, approved: 0, corrected: 0, carriedOver: 3, total: 5 });
  }, 300_000);
});
