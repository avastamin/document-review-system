// Evidence validation: the hallucination defence. A quote counts only if it
// appears verbatim in the version's own parsed text.
//
// The one allowance is whitespace: PDFs break lines in arbitrary places, and
// the model may quote "twenty-four (24)\nmonths" as "twenty-four (24) months".
// So both sides are normalized the same way: line breaks unified, every run of
// whitespace collapsed to one space, ends trimmed. Nothing else changes: no
// case folding, no punctuation or quote-style rewriting, no fuzzy matching.

export type NormalizedText = {
  text: string;
  // offsets[i] is the index in the original string of normalized character i.
  offsets: number[];
};

// \s in JavaScript covers spaces, tabs, line breaks and Unicode spaces such as
// the non-breaking space (U+00A0), which PDF text often contains.
const WHITESPACE = /\s/;

export function normalizeWhitespace(original: string): NormalizedText {
  let text = "";
  const offsets: number[] = [];
  let pendingSpaceAt = -1; // index of the first whitespace char of the current run
  for (let i = 0; i < original.length; i++) {
    const ch = original[i]!;
    if (WHITESPACE.test(ch)) {
      if (pendingSpaceAt === -1) pendingSpaceAt = i;
      continue;
    }
    // Emit one space for the run just ended, unless it was leading whitespace.
    if (pendingSpaceAt !== -1 && text.length > 0) {
      text += " ";
      offsets.push(pendingSpaceAt);
    }
    pendingSpaceAt = -1;
    text += ch;
    offsets.push(i);
  }
  return { text, offsets };
}

export type EvidenceCheck =
  | { found: true; start: number; end: number } // [start, end) in the original text
  | { found: false; reason: "evidence_empty" | "evidence_not_found_in_text" };

/**
 * Check that `evidence` appears in `documentText` after whitespace
 * normalization, and map the match back to offsets in the original text so
 * the UI can highlight it. If the quote occurs more than once, the first
 * occurrence is used; any occurrence proves the quote is real.
 */
export function validateEvidence(documentText: string, evidence: string): EvidenceCheck {
  const quote = normalizeWhitespace(evidence).text;
  if (quote === "") return { found: false, reason: "evidence_empty" };

  const doc = normalizeWhitespace(documentText);
  const at = doc.text.indexOf(quote);
  if (at === -1) return { found: false, reason: "evidence_not_found_in_text" };

  // The quote starts and ends on non-whitespace (it was trimmed), so both ends
  // map to real characters of the original text.
  const start = doc.offsets[at]!;
  const end = doc.offsets[at + quote.length - 1]! + 1;
  return { found: true, start, end };
}

/**
 * Second check: the value as written must be part of its own quote, so a real
 * quote cannot be paired with a value that is not in it. Same whitespace-only
 * normalization, plain substring match.
 */
export function valueInEvidence(value: string, evidence: string): boolean {
  const v = normalizeWhitespace(value).text;
  return v !== "" && normalizeWhitespace(evidence).text.includes(v);
}
