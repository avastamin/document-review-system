import { describe, expect, it } from "vitest";
import { normalizeWhitespace, validateEvidence, valueInEvidence } from "./evidence.js";

const doc = "Invoice Number: INV-2025-0847\nIssue Date: 2025-09-14\nThe initial term shall be twenty-four (24)\nmonths, commencing on March 1, 2025.";

describe("validateEvidence", () => {
  it("accepts an exact quote and maps it to original offsets", () => {
    const check = validateEvidence(doc, "Invoice Number: INV-2025-0847");
    expect(check).toEqual({ found: true, start: 0, end: 29 });
  });

  it("maps offsets back correctly for a quote later in the text", () => {
    const check = validateEvidence(doc, "Issue Date: 2025-09-14");
    expect(check.found).toBe(true);
    if (check.found) expect(doc.slice(check.start, check.end)).toBe("Issue Date: 2025-09-14");
  });

  it("accepts a quote that differs only in whitespace and line breaks", () => {
    const check = validateEvidence(doc, "twenty-four (24) months,");
    expect(check.found).toBe(true);
    if (check.found) expect(doc.slice(check.start, check.end)).toBe("twenty-four (24)\nmonths,");
  });

  it("treats tabs, CRLF and non-breaking spaces as whitespace on either side", () => {
    expect(validateEvidence("Total Due: $5,230.29", "Total Due: $5,230.29").found).toBe(true);
    expect(validateEvidence("Total\r\n\tDue: $5,230.29", "  Total Due:   $5,230.29 ").found).toBe(true);
  });

  it("rejects a hallucinated quote", () => {
    expect(validateEvidence(doc, "Invoice Number: INV-2025-0848")).toEqual({
      found: false,
      reason: "evidence_not_found_in_text",
    });
  });

  it("does no fuzzy matching: case, punctuation and quote style must match", () => {
    expect(validateEvidence(doc, "invoice number: INV-2025-0847").found).toBe(false);
    expect(validateEvidence(doc, "Invoice Number INV-2025-0847").found).toBe(false);
    expect(validateEvidence('He said "hi"', "He said “hi”").found).toBe(false);
  });

  it("does not let whitespace be inserted inside a word", () => {
    expect(validateEvidence(doc, "INV-2025- 0847").found).toBe(false);
  });

  it("rejects an empty or whitespace-only quote", () => {
    expect(validateEvidence(doc, "")).toEqual({ found: false, reason: "evidence_empty" });
    expect(validateEvidence(doc, " \n\t ")).toEqual({ found: false, reason: "evidence_empty" });
  });
});

describe("normalizeWhitespace", () => {
  it("collapses runs, trims ends and keeps an offset per character", () => {
    const n = normalizeWhitespace("  a \n\n b\tc  ");
    expect(n.text).toBe("a b c");
    expect(n.offsets).toEqual([2, 3, 7, 8, 9]);
  });
});

describe("valueInEvidence", () => {
  it("accepts a value that appears in its quote", () => {
    expect(valueInEvidence("$5,230.29", "Total Due: $5,230.29")).toBe(true);
  });

  it("rejects a value that is not in its quote", () => {
    expect(valueInEvidence("$6,126.45", "Total Due: $5,230.29")).toBe(false);
    // Reformatted values do not count: the value must be as written.
    expect(valueInEvidence("2025-03-01", "commencing on March 1, 2025")).toBe(false);
    expect(valueInEvidence("dana okafor", "and Dana Okafor (\"Tenant\")")).toBe(false);
  });

  it("ignores whitespace differences on either side", () => {
    expect(valueInEvidence("twenty-four (24) months", "term shall be twenty-four (24)\nmonths,")).toBe(true);
    expect(valueInEvidence("Dana\u00a0 Okafor", "and Dana Okafor (")).toBe(true);
  });

  it("rejects an empty value", () => {
    expect(valueInEvidence("  ", "anything")).toBe(false);
  });
});
