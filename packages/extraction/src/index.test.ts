import { describe, expect, it } from "vitest";
import type { FieldDefinition } from "@drs/shared";
import { buildValueRows } from "./index.js";

const text = "Invoice INV-1\nTotal $10.00";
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
    }, text);
    expect(rows[0]).toMatchObject({ value: "INV-1", evidence: "Invoice INV-1", evidenceStart: 0, evidenceEnd: 13, gapReason: null });
    expect(rows[1]).toMatchObject({ value: "$10.00", normalizedValue: "10.00" });
    expect(rows).toHaveLength(2);
  });

  it("turns a field the model could not find into a gap with its reason", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "invoice_number", value: null, evidence: null, reason: "No number printed" }],
    }, text);
    expect(rows[0]).toMatchObject({ value: null, gapReason: "not_found", gapDetail: "No number printed" });
  });

  it("turns an omitted field into a gap rather than dropping it", () => {
    const rows = buildValueRows(fields, { fields: [] }, text);
    expect(rows.map((r) => r.gapReason)).toEqual(["not_returned", "not_returned"]);
  });

  it("refuses a value with no evidence", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "invoice_number", value: "INV-1", evidence: "  ", reason: null }],
    }, text);
    expect(rows[0]).toMatchObject({ value: null, evidence: null, gapReason: "evidence_missing" });
  });

  it("refuses a field answered twice", () => {
    const answer = { field: "invoice_number", value: "INV-1", evidence: "INV-1", reason: null };
    const rows = buildValueRows(fields, { fields: [answer, { ...answer, value: "INV-2" }] }, text);
    expect(rows[0]).toMatchObject({ value: null, gapReason: "duplicate_field" });
  });

  it("ignores fields that were not asked for", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "made_up", value: "x", evidence: "x", reason: null }],
    }, text);
    expect(rows.map((r) => r.fieldKey)).toEqual(["invoice_number", "total_amount"]);
  });

  it("turns a value whose quote is not in the text into a gap, dropping the value", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "invoice_number", value: "INV-7", evidence: "Invoice INV-7", reason: null }],
    }, text);
    expect(rows[0]).toMatchObject({ value: null, evidence: null, gapReason: "evidence_not_found_in_text" });
  });

  it("turns a value that is not in its (real) quote into a gap", () => {
    const rows = buildValueRows(fields, {
      fields: [{ field: "total_amount", value: "$99.00", evidence: "Total $10.00", reason: null }],
    }, text);
    expect(rows[1]).toMatchObject({ value: null, evidence: null, gapReason: "value_not_in_evidence" });
  });

  it("keeps a value that cannot be read as its type, with no normalized form", () => {
    const rows = buildValueRows([{ field: "total_amount", type: "money" }], {
      fields: [{ field: "total_amount", value: "Total", evidence: "Total", reason: null }],
    }, text);
    expect(rows[0]).toMatchObject({ value: "Total", normalizedValue: null, gapReason: null });
  });
});
