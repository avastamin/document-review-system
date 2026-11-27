import Anthropic from "@anthropic-ai/sdk";
import { parseOutput } from "./output.js";
import { buildPrompt } from "./prompt.js";
import { answerObjectToFields, outputJsonSchema } from "./schema.js";
import { LlmError, type ExtractOptions, type ExtractionRequest, type ExtractionResult, type LlmClient } from "./types.js";

export type AnthropicOptions = {
  apiKey: string;
  model: string;
  // Per HTTP attempt. The SDK retries, so the worst case is
  // timeoutMs * (maxRetries + 1); the caller keeps that below the lease.
  timeoutMs: number;
  maxRetries: number;
  effort: "low" | "medium" | "high";
};

function describeError(error: unknown, timeoutMs: number): string {
  // Most specific first: a timeout is a kind of connection error.
  if (error instanceof Anthropic.APIUserAbortError) return "Anthropic request aborted";
  if (error instanceof Anthropic.APIConnectionTimeoutError) return `Anthropic request timed out after ${timeoutMs} ms`;
  if (error instanceof Anthropic.APIConnectionError) return `could not reach the Anthropic API: ${error.message}`;
  if (error instanceof Anthropic.APIError) return `Anthropic API error ${error.status ?? "?"}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Real extraction through the Anthropic Messages API. Structured output
 * (output_config.format with a JSON schema) makes the API return JSON that
 * matches the schema; we still validate it with zod before trusting it.
 * No temperature is sent: current Claude models reject sampling parameters.
 */
export class AnthropicLlmClient implements LlmClient {
  readonly model: string;
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicOptions) {
    this.model = options.model;
    this.client = new Anthropic({ apiKey: options.apiKey, timeout: options.timeoutMs, maxRetries: options.maxRetries });
  }

  async extract(request: ExtractionRequest, options: ExtractOptions = {}): Promise<ExtractionResult> {
    const { system, user } = buildPrompt(request);
    const params = {
      model: this.options.model,
      max_tokens: 16000,
      system,
      messages: [{ role: "user" as const, content: user }],
      output_config: {
        effort: this.options.effort,
        format: { type: "json_schema" as const, schema: outputJsonSchema(request.fields) },
      },
    };
    // The full request body (no credentials in it) is the stored "prompt".
    const prompt = JSON.stringify(params, null, 2);

    let response: Anthropic.Message;
    try {
      response = await this.client.messages.create(params, { signal: options.signal });
    } catch (error) {
      throw new LlmError(describeError(error, this.options.timeoutMs), prompt);
    }
    const rawResponse = JSON.stringify(response, null, 2);

    if (response.stop_reason === "refusal") {
      throw new LlmError("the model declined to answer (stop_reason: refusal)", prompt, rawResponse);
    }
    if (response.stop_reason === "max_tokens") {
      throw new LlmError("the model's answer was cut off (stop_reason: max_tokens)", prompt, rawResponse);
    }
    const text = response.content.find((block) => block.type === "text");
    if (!text || text.type !== "text") throw new LlmError("the model returned no text block", prompt, rawResponse);

    let json: unknown;
    try {
      json = JSON.parse(text.text);
    } catch {
      throw new LlmError("the model's answer is not valid JSON", prompt, rawResponse);
    }
    const fields = answerObjectToFields(json);
    if (!fields) throw new LlmError("the model's answer does not match the expected shape", prompt, rawResponse);
    return { model: response.model, prompt, rawResponse, output: parseOutput({ fields }, prompt, rawResponse) };
  }
}
