import { describe, expect, it } from "vitest";
import type { DocumentSummary, ValueView } from "@drs/shared";
import { documentAttention, gapReasonText, highlight, shouldPollList, sortDocuments, sortValues, valueBadge } from "./logic.js";

function value(over: Partial<ValueView> = {}): ValueView {
  return {
    id: "1",
    fieldKey: "total_amount",
    fieldType: "money",
    value: "$1.00",
    normalizedValue: "1.00",
    evidence: "Total: $1.00",
    evidenceStart: 0,
    evidenceEnd: 12,
    gapReason: null,
    gapDetail: null,
    reviewStatus: "pending",
    carriedOver: false,
    effectiveValue: "$1.00",
    reviews: [],
    carriedFromVersion: null,
    previous: null,
    ...over,
  };
}
const previous = { valueId: "0", versionNumber: 1, value: "$2.00", evidence: "Total: $2.00", gapReason: null, review: null };

describe("valueBadge", () => {
  it.each([
    [value({ previous }), "changed", "Changed, needs review"],
    [value({ value: null, gapReason: "not_found" }), "missing", "Missing, needs review"],
    [value(), "needs-review", "Needs review"],
    [value({ reviewStatus: "approved", carriedOver: true }), "carried-approved", "Carried over · approved"],
    [value({ reviewStatus: "corrected", carriedOver: true }), "carried-corrected", "Carried over · corrected"],
    [value({ reviewStatus: "approved" }), "approved", "Approved"],
    [value({ reviewStatus: "corrected" }), "corrected", "Corrected"],
  ])("%#: %s", (v, kind, label) => {
    expect(valueBadge(v)).toEqual({ kind, label });
  });

  it("a changed value that was then reviewed no longer says 'changed'", () => {
    expect(valueBadge(value({ previous, reviewStatus: "approved" })).kind).toBe("approved");
  });
});

describe("sortValues", () => {
  it("puts what needs attention first and keeps field order within a group", () => {
    const vs = [
      value({ id: "a", reviewStatus: "approved" }),
      value({ id: "b", reviewStatus: "approved", carriedOver: true }),
      value({ id: "c" }),
      value({ id: "d", value: null, gapReason: "not_found" }),
      value({ id: "e", previous }),
      value({ id: "f" }),
    ];
    expect(sortValues(vs).map((v) => v.id)).toEqual(["e", "d", "c", "f", "b", "a"]);
  });
});

function doc(over: Partial<DocumentSummary>): DocumentSummary {
  return {
    id: "x",
    type: "invoice",
    title: "x",
    currentVersion: 1,
    status: "extracted",
    error: null,
    updatedAt: "",
    progress: { pending: 0, approved: 0, corrected: 0, carriedOver: 0, total: 0 },
    ...over,
  };
}
const progress = (pending: number) => ({ pending, approved: 0, corrected: 0, carriedOver: 0, total: 5 });

describe("documents", () => {
  it("classifies what a document needs", () => {
    expect(documentAttention(doc({ status: "failed" }))).toEqual({ kind: "retry" });
    expect(documentAttention(doc({ status: "extracting" }))).toEqual({ kind: "working" });
    expect(documentAttention(doc({ progress: progress(2) }))).toEqual({ kind: "review", count: 2 });
    expect(documentAttention(doc({}))).toEqual({ kind: "done" });
  });

  it("orders failed, then most pending, then in progress, then done", () => {
    const docs = [
      doc({ id: "done", title: "a" }),
      doc({ id: "few", title: "b", progress: progress(1) }),
      doc({ id: "working", title: "c", status: "queued" }),
      doc({ id: "failed", title: "d", status: "failed" }),
      doc({ id: "many", title: "e", progress: progress(4) }),
    ];
    expect(sortDocuments(docs).map((d) => d.id)).toEqual(["failed", "many", "few", "working", "done"]);
  });

  it("polls only while something is queued or extracting", () => {
    expect(shouldPollList([doc({}), doc({ status: "failed" })])).toBe(false);
    expect(shouldPollList([doc({}), doc({ status: "extracting" })])).toBe(true);
  });
});

describe("helpers", () => {
  it("highlights a valid range and ignores a bad one", () => {
    expect(highlight("abcdef", 1, 3)).toEqual({ before: "a", match: "bc", after: "def" });
    expect(highlight("abc", null, 2)).toBeNull();
    expect(highlight("abc", 2, 9)).toBeNull();
  });

  it("words gap reasons for people, falling back to the code", () => {
    expect(gapReasonText("evidence_not_found_in_text")).toMatch(/possible hallucination/);
    expect(gapReasonText("something_new")).toBe("something_new");
  });
});
