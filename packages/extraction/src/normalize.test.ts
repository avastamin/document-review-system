import { describe, expect, it } from "vitest";
import { normalizeDate, normalizeMoney, normalizeNumber, normalizePercent, normalizeString, normalizeValue } from "./normalize.js";

describe("normalizeMoney", () => {
  it("treats $4,200.00, 4200 and 4,200 as equal", () => {
    expect(normalizeMoney("$4,200.00")).toBe("4200.00");
    expect(normalizeMoney("4200")).toBe("4200.00");
    expect(normalizeMoney("4,200")).toBe("4200.00");
    expect(normalizeMoney("USD 5,230.29")).toBe("5230.29");
  });
  it("returns null for text that is not an amount", () => {
    expect(normalizeMoney("five thousand")).toBeNull();
    expect(normalizeMoney("$")).toBeNull();
  });
  it("refuses to pick between two amounts", () => {
    expect(normalizeMoney("$2,356.00 or $1,650.00")).toBeNull();
  });
});

describe("normalizeDate", () => {
  it.each([
    ["2025-09-14", "2025-09-14"],
    ["September 14, 2025", "2025-09-14"],
    ["Sep 14 2025", "2025-09-14"],
    ["Sept. 14, 2025", "2025-09-14"],
    ["14 September 2025", "2025-09-14"],
    ["March 1st, 2025", "2025-03-01"],
    ["09/14/2025", "2025-09-14"],
  ])("reads %s as %s", (raw, iso) => {
    expect(normalizeDate(raw)).toBe(iso);
  });
  it("rejects impossible or unreadable dates instead of guessing", () => {
    expect(normalizeDate("February 30, 2025")).toBeNull();
    expect(normalizeDate("2025-13-01")).toBeNull();
    expect(normalizeDate("next Tuesday")).toBeNull();
    expect(normalizeDate("Q3 2025")).toBeNull();
  });
});

describe("normalizePercent", () => {
  it("compares percentages as numbers", () => {
    expect(normalizePercent("4.2%")).toBe("4.2");
    expect(normalizePercent("4.20 %")).toBe("4.2");
    expect(normalizePercent("3.8 percent")).toBe("3.8");
    expect(normalizePercent("about four")).toBeNull();
    expect(normalizePercent("4.2%, down from 4.9%")).toBeNull();
  });
});

describe("normalizeNumber", () => {
  it("compares numbers numerically", () => {
    expect(normalizeNumber("24")).toBe("24");
    expect(normalizeNumber("1,200")).toBe("1200");
    expect(normalizeNumber("24.0")).toBe("24");
    expect(normalizeNumber("twenty-four")).toBeNull();
  });
  it("reads the digits next to a spelled-out number", () => {
    expect(normalizeNumber("twenty-four (24)")).toBe("24");
    expect(normalizeNumber("24 months")).toBe("24");
    expect(normalizeNumber("12 to 24")).toBeNull();
  });
});

describe("normalizeString", () => {
  it("trims and collapses whitespace but keeps case", () => {
    expect(normalizeString("  Dana \n Okafor ")).toBe("Dana Okafor");
    expect(normalizeString("dana okafor")).not.toBe(normalizeString("Dana Okafor"));
    expect(normalizeString("   ")).toBeNull();
  });
});

describe("normalizeValue", () => {
  it("dispatches on field type", () => {
    expect(normalizeValue("money", "$1,985")).toBe("1985.00");
    expect(normalizeValue("date", "March 1, 2025")).toBe("2025-03-01");
  });
});
