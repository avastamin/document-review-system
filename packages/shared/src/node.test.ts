import { describe, expect, it } from "vitest";
import { loadFieldDefinitions, loadManifest } from "./node.js";
import { extractionJobId, fieldDefinitionsSchema } from "./index.js";

describe("fixture loading", () => {
  it("parses the real expected-fields.json", async () => {
    const defs = await loadFieldDefinitions();
    expect(Object.keys(defs).sort()).toEqual(["invoice", "lease", "market_report"]);
    expect(defs.invoice?.map((f) => f.field)).toContain("total_amount");
  });

  it("parses the real documents.json", async () => {
    const manifest = await loadManifest();
    expect(manifest.map((d) => d.id)).toEqual(["doc-invoice-001", "doc-lease-001", "doc-report-001"]);
  });

  it("rejects an unknown field type", () => {
    const result = fieldDefinitionsSchema.safeParse({ invoice: [{ field: "x", type: "currency" }] });
    expect(result.success).toBe(false);
  });
});

describe("extractionJobId", () => {
  it("differs per attempt and avoids ':'", () => {
    expect(extractionJobId("7", 0)).not.toBe(extractionJobId("7", 1));
    expect(extractionJobId("7", 0)).not.toContain(":");
  });
});

describe("redisOptionsFromUrl", () => {
  it("parses host, port and db", async () => {
    const { redisOptionsFromUrl } = await import("./node.js");
    expect(redisOptionsFromUrl("redis://redis:6379/2")).toEqual({ host: "redis", port: 6379, db: 2 });
    expect(redisOptionsFromUrl("redis://localhost")).toEqual({ host: "localhost", port: 6379 });
  });
});
