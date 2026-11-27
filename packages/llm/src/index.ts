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
// SDK retries on 429, 5xx and connection errors.
const MAX_RETRIES = 2;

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
  // Upper bound on one extract() call including retries. The worker passes a
  // value below its lease so a hung call can never outlive the claim.
  maxDurationMs: number;
};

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
    maxRetries: MAX_RETRIES,
    timeoutMs: Math.floor(options.maxDurationMs / (MAX_RETRIES + 1)),
  });
}
