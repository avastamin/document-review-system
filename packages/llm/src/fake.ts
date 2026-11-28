import type { ExtractionOutput } from "@drs/shared";
import { parseOutput } from "./output.js";
import { buildPrompt } from "./prompt.js";
import { LlmError, type ExtractOptions, type ExtractionRequest, type ExtractionResult, type LlmClient } from "./types.js";

export const FAKE_FAILURES = ["none", "error", "malformed", "hallucinate", "hang"] as const;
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

// Waits like a slow provider would, but stops at once when aborted.
function abortableDelay(ms: number, signal: AbortSignal | undefined, prompt: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LlmError("fake LLM call aborted", prompt));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new LlmError("fake LLM call aborted", prompt));
      },
      { once: true },
    );
  });
}

// No timer: Node caps setTimeout at about 24.8 days and treats larger delays
// as 1 ms, so "wait forever" must be a promise only the abort can settle.
function untilAborted(signal: AbortSignal | undefined, prompt: string): Promise<never> {
  return new Promise((_, reject) => {
    const abort = () => reject(new LlmError("fake LLM call aborted (it was hanging)", prompt));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Deterministic stand-in for a real provider, used by tests and drills. */
export class FakeLlmClient implements LlmClient {
  readonly model = "fake";

  constructor(private readonly options: FakeLlmOptions = {}) {}

  async extract(request: ExtractionRequest, options: ExtractOptions = {}): Promise<ExtractionResult> {
    const prompt = JSON.stringify(buildPrompt(request), null, 2);
    const delayMs = this.options.delayMs ?? 0;
    // "hang": a provider that never answers. Only an abort (the worker's
    // deadline, or a shutdown) ends the call.
    if (this.options.failure === "hang") await untilAborted(options.signal, prompt);
    if (delayMs > 0) await abortableDelay(delayMs, options.signal, prompt);

    switch (this.options.failure ?? "none") {
      case "error":
        throw new LlmError("fake LLM failure (FAKE_LLM_FAILURE=error)", prompt);
      case "malformed": {
        const rawResponse = JSON.stringify({ fields: "not-an-array" });
        // Goes through the same validation as a real response would.
        return { model: this.model, prompt, rawResponse, output: parseOutput(JSON.parse(rawResponse), prompt, rawResponse) };
      }
      case "none":
      case "hang":
      case "hallucinate": {
        const respond = this.options.failure === "hallucinate" ? hallucinate : (this.options.respond ?? reportNothing);
        const output = respond(request);
        const rawResponse = JSON.stringify(output);
        return { model: this.model, prompt, rawResponse, output: parseOutput(JSON.parse(rawResponse), prompt, rawResponse) };
      }
    }
  }
}
