// Per-type value normalization. Two values are "the same" when their
// normalized forms are equal, so "$4,200.00", "4200" and "4,200" all match
// for money. Used to compare versions (carry-over) and shown to reviewers.
// Returns null when the raw value cannot be read as its type; the raw value
// is still stored, it just never counts as equal to anything.
import type { FieldType } from "@drs/shared";

const collapse = (s: string) => s.trim().replace(/\s+/g, " ");

// A number with optional sign, thousands commas and decimals: 1,234.50
const NUMBER_TOKEN = /[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g;

/**
 * Read the one number in a value: "1,234.50" -> 1234.5, "twenty-four (24)"
 * -> 24, "24 months" -> 24. Documents often spell a number out next to its
 * digits, and the model is told to copy values as written. If the value holds
 * no number, or more than one, return null rather than pick one.
 */
function parseSingleNumber(s: string): number | null {
  const tokens = s.match(NUMBER_TOKEN) ?? [];
  if (tokens.length !== 1) return null;
  return Number(tokens[0]!.replace(/,/g, ""));
}

export function normalizeString(raw: string): string | null {
  const s = collapse(raw);
  return s === "" ? null : s;
}

export function normalizeNumber(raw: string): string | null {
  const n = parseSingleNumber(raw);
  return n === null ? null : String(n);
}

// Currency symbols and codes are ignored: amounts compare as numbers. A field
// that mixes currencies across versions would compare equal; the documents in
// scope are single-currency.
export function normalizeMoney(raw: string): string | null {
  const n = parseSingleNumber(raw);
  return n === null ? null : n.toFixed(2);
}

export function normalizePercent(raw: string): string | null {
  const n = parseSingleNumber(raw);
  return n === null ? null : String(n);
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

// Full name ("September"), three-letter abbreviation ("Sep", "Sep."), or "Sept".
function monthIndex(name: string): number | null {
  const lower = name.toLowerCase().replace(/\.$/, "");
  const i = MONTHS.findIndex((m) => lower === m || lower === m.slice(0, 3) || (lower === "sept" && m === "september"));
  return i === -1 ? null : i + 1;
}

function isoDate(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  // Rejects impossible dates such as February 30, which Date would roll over.
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * Accepts ISO (2025-09-14), month-name forms (September 14, 2025 / Sep 14 2025
 * / 14 September 2025) and US numeric (09/14/2025). Numeric dates are read as
 * month/day/year; anything else is left unparsed rather than guessed.
 */
export function normalizeDate(raw: string): string | null {
  const s = collapse(raw).replace(/(\d)(st|nd|rd|th)\b/gi, "$1");
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return isoDate(Number(m[3]), Number(m[1]), Number(m[2]));
  m = /^([A-Za-z]+\.?) (\d{1,2}),? (\d{4})$/.exec(s);
  if (m) {
    const month = monthIndex(m[1]!);
    return month === null ? null : isoDate(Number(m[3]), month, Number(m[2]));
  }
  m = /^(\d{1,2}) ([A-Za-z]+\.?),? (\d{4})$/.exec(s);
  if (m) {
    const month = monthIndex(m[2]!);
    return month === null ? null : isoDate(Number(m[3]), month, Number(m[1]));
  }
  return null;
}

export function normalizeValue(type: FieldType, raw: string): string | null {
  switch (type) {
    case "string":
      return normalizeString(raw);
    case "number":
      return normalizeNumber(raw);
    case "money":
      return normalizeMoney(raw);
    case "percent":
      return normalizePercent(raw);
    case "date":
      return normalizeDate(raw);
  }
}
