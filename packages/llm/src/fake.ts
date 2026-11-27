import type { ExtractionOutput } from "@drs/shared";
import { parseOutput } from "./output.js";
import { buildPrompt } from "./prompt.js";
import { LlmError, type ExtractionRequest, type ExtractionResult, type LlmClient } from "./types.js";

export const FAKE_FAILURES = ["none", "error", "malformed", "hallucinate"] as const;
export type FakeFailure = (typeof FAKE_FAILURES)[number];

export type FakeLlmOptions = {
  // Gives drills time to kill a container mid-extraction.
  delayMs?: number;
  failure?: FakeFailure;
  // Tests supply canned answers. Default: report every field as not found.
  respond?: (request: ExtractionRequest) => ExtractionOutput;
};

/**
 * For the hallucination drill: the first field pairs a real line of the
 * document with a value that is not in it; every other field quotes text
 * that does not exist. All of them must end up as gaps.
 */
function hallucinate(request: ExtractionRequest): ExtractionOutput {
  const realLine = request.text.split("\n").find((l) => l.trim() !== "") ?? "";
  return {
    fields: request.fields.map((f, i) =>
      i === 0
        ? { field: f.field, value: "NOT-IN-THIS-QUOTE", evidence: realLine, reason: null }
        : { field: f.field, value: "invented", evidence: `This sentence about ${f.field} is not in the document.`, reason: null },
    ),
  };
}

function reportNothing(request: ExtractionRequest): ExtractionOutput {
  return {
    fields: request.fields.map((f) => ({
      field: f.field,
      value: null,
      evidence: null,
      reason: "fake LLM client: returns no values",
    })),
  };
}

/** Deterministic stand-in for a real provider, used by tests and drills. */
export class FakeLlmClient implements LlmClient {
  readonly model = "fake";

  constructor(private readonly options: FakeLlmOptions = {}) {}

  async extract(request: ExtractionRequest): Promise<ExtractionResult> {
    const prompt = JSON.stringify(buildPrompt(request), null, 2);
    const delayMs = this.options.delayMs ?? 0;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));

    switch (this.options.failure ?? "none") {
      case "error":
        throw new LlmError("fake LLM failure (FAKE_LLM_FAILURE=error)", prompt);
      case "malformed": {
        const rawResponse = JSON.stringify({ fields: "not-an-array" });
        // Goes through the same validation as a real response would.
        return { model: this.model, prompt, rawResponse, output: parseOutput(JSON.parse(rawResponse), prompt, rawResponse) };
      }
      case "none":
      case "hallucinate": {
        const respond = this.options.failure === "hallucinate" ? hallucinate : (this.options.respond ?? reportNothing);
        const output = respond(request);
        const rawResponse = JSON.stringify(output);
        return { model: this.model, prompt, rawResponse, output: parseOutput(JSON.parse(rawResponse), prompt, rawResponse) };
      }
    }
  }
}
