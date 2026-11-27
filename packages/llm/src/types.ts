import type { ExtractionOutput, FieldDefinition } from "@drs/shared";

export type ExtractionRequest = {
  documentType: string;
  fields: FieldDefinition[];
  text: string;
};

export type ExtractionResult = {
  model: string;
  prompt: string;
  // Exactly what the provider sent back, before validation, for debugging.
  rawResponse: string;
  output: ExtractionOutput;
};

export type ExtractOptions = {
  // Aborts the call, e.g. when the worker is shutting down.
  signal?: AbortSignal;
};

export interface LlmClient {
  readonly model: string;
  extract(request: ExtractionRequest, options?: ExtractOptions): Promise<ExtractionResult>;
}

/**
 * Any failure of an extraction call. Carries the prompt and raw response when
 * we have them, so the run log keeps them even for failed runs.
 */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly prompt: string | null = null,
    readonly rawResponse: string | null = null,
  ) {
    super(message);
    this.name = "LlmError";
  }
}
