// PDF -> plain text. The text produced here is stored per version and is the
// only text evidence is checked against, so it must be deterministic.
import { createRequire } from "node:module";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

// pdf.js wants its bundled standard fonts even when only reading text;
// without them it logs a warning for every document.
// pdf.js expects a directory path with a trailing separator.
const pdfjsRoot = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const standardFontDataUrl = path.join(pdfjsRoot, "standard_fonts") + path.sep;

export class PdfTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfTextError";
  }
}

/**
 * Extract the text layer, page by page. Text items are joined in the order
 * pdf.js reports them; an item flagged as ending a line gets a newline, and
 * pages are separated by a blank line. No OCR: a scanned PDF with no text
 * layer is an error, not an empty document.
 */
export async function extractPdfText(pdf: Uint8Array): Promise<string> {
  let doc;
  try {
    // pdf.js takes ownership of the buffer it is given, so pass a copy.
    doc = await getDocument({ data: new Uint8Array(pdf), standardFontDataUrl, isEvalSupported: false, verbosity: 0 }).promise;
  } catch (error) {
    throw new PdfTextError(`could not read PDF: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const pages: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if (!("str" in item)) continue; // marked-content markers carry no text
        text += item.str;
        if (item.hasEOL) text += "\n";
      }
      pages.push(text.trimEnd());
    }
    const text = pages.join("\n\n");
    if (text.trim() === "") throw new PdfTextError("no_text_layer: the PDF has no extractable text (scanned image?)");
    return text;
  } finally {
    await doc.destroy();
  }
}
