import { describe, expect, it } from "vitest";
import { decideCarryOver, type BaselineValue, type ComparableValue } from "./carryover.js";

const v1Text = "INVOICE\nInvoice Number: INV-1\nDue Date: 2025-10-14\nTotal Due: $5,230.29";

function base(over: Partial<BaselineValue> = {}): BaselineValue {
  return {
    valueId: "10",
    value: "$5,230.29",
    normalizedValue: "5230.29",
    evidence: "Total Due: $5,230.29",
    gapReason: null,
    latestReviewId: "100",
    ...over,
  };
}
const cur = (over: Partial<ComparableValue> = {}): ComparableValue => ({
  value: "$5,230.29",
  normalizedValue: "5230.29",
  gapReason: null,
  ...over,
});
const gap = (gapReason = "not_found"): ComparableValue => ({ value: null, normalizedValue: null, gapReason });

describe("decideCarryOver", () => {
  it("unchanged: same value, old quote still present -> carries the review", () => {
    expect(decideCarryOver(base(), cur(), v1Text)).toEqual({ outcome: "unchanged", fromValueId: "10", carryReviewId: "100" });
  });

  it("unchanged even when written differently, by normalized form", () => {
    expect(decideCarryOver(base(), cur({ value: "5230.29 USD", normalizedValue: "5230.29" }), v1Text).outcome).toBe("unchanged");
  });

  it("value changed -> pending with the previous value linked", () => {
    const text = "Total Due: $6,126.45";
    expect(decideCarryOver(base(), cur({ value: "$6,126.45", normalizedValue: "6126.45" }), text)).toEqual({
      outcome: "changed",
      previousValueId: "10",
      reason: "value_changed",
    });
  });

  it("value changed even if the old quote is still somewhere in the text", () => {
    const text = `${v1Text}\nPreviously billed: Total Due: $5,230.29\nTotal Due: $6,126.45`;
    expect(decideCarryOver(base(), cur({ value: "$6,126.45", normalizedValue: "6126.45" }), text)).toMatchObject({
      outcome: "changed",
      reason: "value_changed",
    });
  });

  it("evidence changed: value equal but the old quote is gone", () => {
    const text = "Amount payable: $5,230.29";
    expect(decideCarryOver(base(), cur(), text)).toMatchObject({ outcome: "changed", reason: "evidence_changed" });
  });

  it("text shifted by a new header and extra whitespace still counts as unchanged", () => {
    const shifted = "REVISED\n\nThis notice supersedes the earlier one.\n\nInvoice Number: INV-1\nDue Date: 2025-10-14\nTotal   Due:\n$5,230.29";
    expect(decideCarryOver(base(), cur(), shifted).outcome).toBe("unchanged");
  });

  it("falls back to whitespace-collapsed raw values when a normalized form is missing", () => {
    const b = base({ value: "twenty  four", normalizedValue: null, evidence: "Total Due: $5,230.29" });
    expect(decideCarryOver(b, cur({ value: "twenty four", normalizedValue: null }), v1Text).outcome).toBe("unchanged");
    expect(decideCarryOver(b, cur({ value: "twenty five", normalizedValue: null }), v1Text)).toMatchObject({ reason: "value_changed" });
    // One side readable, the other not: compared raw, so "24" vs "twenty four" differ.
    expect(decideCarryOver(b, cur({ value: "24", normalizedValue: "24" }), v1Text)).toMatchObject({ reason: "value_changed" });
  });

  it("an unreviewed baseline is unchanged with nothing to carry", () => {
    expect(decideCarryOver(base({ latestReviewId: null }), cur(), v1Text)).toEqual({
      outcome: "unchanged",
      fromValueId: "10",
      carryReviewId: null,
    });
  });

  it("gap before and gap now, same reason -> carries the review of the gap", () => {
    const b = base({ value: null, normalizedValue: null, evidence: null, gapReason: "not_found" });
    expect(decideCarryOver(b, gap("not_found"), v1Text)).toMatchObject({ outcome: "unchanged", carryReviewId: "100" });
  });

  it("gap before and gap now, different reason -> changed", () => {
    const b = base({ value: null, normalizedValue: null, evidence: null, gapReason: "not_found" });
    expect(decideCarryOver(b, gap("evidence_not_found_in_text"), v1Text)).toMatchObject({ reason: "gap_reason_changed" });
  });

  it("gap becoming a value, and a value becoming a gap -> changed", () => {
    const b = base({ value: null, normalizedValue: null, evidence: null, gapReason: "not_found" });
    expect(decideCarryOver(b, cur(), v1Text)).toMatchObject({ outcome: "changed", reason: "gap_became_value" });
    expect(decideCarryOver(base(), gap(), v1Text)).toMatchObject({ outcome: "changed", reason: "value_became_gap" });
  });

  it("a correction is carried as a review; the LLM values are what is compared", () => {
    // The reviewer corrected $5,230.29 to $5,300.00 (review 100). The new LLM
    // value equals the OLD LLM value, so review 100 (the correction) carries.
    expect(decideCarryOver(base({ latestReviewId: "100" }), cur(), v1Text)).toMatchObject({ outcome: "unchanged", carryReviewId: "100" });
    // A new LLM value that happens to equal the corrected value is still a change.
    const text = "Total Due: $5,300.00";
    expect(decideCarryOver(base(), cur({ value: "$5,300.00", normalizedValue: "5300.00" }), text)).toMatchObject({
      reason: "value_changed",
    });
  });

  it("a field with no baseline row is new", () => {
    expect(decideCarryOver(undefined, cur(), v1Text)).toEqual({ outcome: "new" });
  });
});
