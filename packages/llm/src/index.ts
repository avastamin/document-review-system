import { z } from "zod";
import { AnthropicLlmClient } from "./anthropic.js";
import { FAKE_FAILURES, FakeLlmClient } from "./fake.js";
import type { LlmClient } from "./types.js";
import { UnavailableLlmClient } from "./unavailable.js";

export * from "./types.js";
export { buildPrompt, type Prompt } from "./prompt.js";
export { parseOutput } from "./output.js";
export { outputJsonSchema, answerObjectToFields } from "./schema.js";
export { AnthropicLlmClient, type AnthropicOptions } from "./anthropic.js";
export { FakeLlmClient, FAKE_FAILURES, type FakeFailure, type FakeLlmOptions } from "./fake.js";
export { UnavailableLlmClient } from "./unavailable.js";

export const DEFAULT_MODEL = "claude-sonnet-5-5";

const envSchema = z.object({
  // The real client is the default; the fake is opt-in for tests and drills.
  LLM_PROVIDER: z.enum(["anthropic", "fake"]).default("anthropic"),
  LLM_MODEL: z.string().trim().min(1).default(DEFAULT_MODEL),
  LLM_EFFORT: z.enum(["low", "medium", "high"]).default("medium"),
  ANTHROPIC_API_KEY: z.string().optional(),
  FAKE_LLM_DELAY_MS: z.coerce.number().int().min(0).default(0),
  FAKE_LLM_FAILURE: z.enum(FAKE_FAILURES).default("none"),
});

export type CreateLlmOptions = {
  // Timeout for one HTTP request to the provider.
  attemptTimeoutMs: number;
  // Total budget for one extract() call. The SDK gets as many retries (on 429,
  // 5xx, connection errors and timeouts) as whole attempts fit in it; the
  // caller still enforces the deadline itself, since backoff adds time.
  deadlineMs: number;
};

/** How many SDK retries fit after the first attempt: 90 s / 30 s -> 3 attempts -> 2 retries. */
export function retriesWithin(deadlineMs: number, attemptTimeoutMs: number): number {
  return Math.max(0, Math.floor(deadlineMs / attemptTimeoutMs) - 1);
}

/** Pick the client from environment variables. Never throws on bad config. */
export function createLlmClient(env: NodeJS.ProcessEnv, options: CreateLlmOptions): LlmClient {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    return new UnavailableLlmClient(`invalid LLM configuration: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  }
  const config = parsed.data;
  if (config.LLM_PROVIDER === "fake") {
    return new FakeLlmClient({ delayMs: config.FAKE_LLM_DELAY_MS, failure: config.FAKE_LLM_FAILURE });
  }
  const apiKey = config.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    return new UnavailableLlmClient("ANTHROPIC_API_KEY is not set. Add it to .env (see .env.example), restart the worker, then retry.");
  }
  return new AnthropicLlmClient({
    apiKey,
    model: config.LLM_MODEL,
    effort: config.LLM_EFFORT,
    maxRetries: retriesWithin(options.deadlineMs, options.attemptTimeoutMs),
    timeoutMs: options.attemptTimeoutMs,
  });
}
