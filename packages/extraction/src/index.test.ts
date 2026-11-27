import { describe, expect, it } from "vitest";
import type { FieldDefinition } from "@drs/shared";
import { buildValueRows } from "./index.js";

const fields: FieldDefinition[] = [
  { field: "invoice_number", type: "string" },
  { field: "total_amount", type: "money" },
];

describe("buildValueRows", () => {
  it("keeps a value that has evidence", () => {
    const rows = buildValueRows(fields, {
      fields: [
        { field: "invoice_number", value: " INV-1 ", evidence: "Invoice INV-1", reason: null },
        { field: "total_amount", value: "$10.00", evidence: "Total $10.00", reason: null },
      ],
    });
    expect(rows[0]).toMatchObject({ value: "INV-1", evidence: "Invoice INV-1", gapReason: null });
    expect(rows).toHaveLength(2);
  });

  it("turns a field the model could not find into a gap with its reason", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "invoice_number", value: null, evidence: null, reason: "No number printed" }],
    });
    expect(rows[0]).toMatchObject({ value: null, gapReason: "not_found", gapDetail: "No number printed" });
  });

  it("turns an omitted field into a gap rather than dropping it", () => {
    const rows = buildValueRows(fields, { fields: [] });
    expect(rows.map((r) => r.gapReason)).toEqual(["not_returned", "not_returned"]);
  });

  it("refuses a value with no evidence", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "invoice_number", value: "INV-1", evidence: "  ", reason: null }],
    });
    expect(rows[0]).toMatchObject({ value: null, evidence: null, gapReason: "evidence_missing" });
  });

  it("refuses a field answered twice", () => {
    const answer = { field: "invoice_number", value: "INV-1", evidence: "INV-1", reason: null };
    const rows = buildValueRows(fields, { fields: [answer, { ...answer, value: "INV-2" }] });
    expect(rows[0]).toMatchObject({ value: null, gapReason: "duplicate_field" });
  });

  it("ignores fields that were not asked for", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "made_up", value: "x", evidence: "x", reason: null }],
    });
    expect(rows.map((r) => r.fieldKey)).toEqual(["invoice_number", "total_amount"]);
  });
});
