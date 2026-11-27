import { z } from "zod";
import { FAKE_FAILURES, FakeLlmClient } from "./fake.js";
import type { LlmClient } from "./types.js";
import { UnavailableLlmClient } from "./unavailable.js";

export * from "./types.js";
export { buildPrompt } from "./prompt.js";
export { parseOutput } from "./output.js";
export { FakeLlmClient, FAKE_FAILURES, type FakeFailure, type FakeLlmOptions } from "./fake.js";
export { UnavailableLlmClient } from "./unavailable.js";

const envSchema = z.object({
  LLM_PROVIDER: z.enum(["fake", "anthropic"]).default("fake"),
  FAKE_LLM_DELAY_MS: z.coerce.number().int().min(0).default(0),
  FAKE_LLM_FAILURE: z.enum(FAKE_FAILURES).default("none"),
});

/** Pick the client from environment variables. Never throws on bad config. */
export function createLlmClient(env: NodeJS.ProcessEnv = process.env): LlmClient {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    return new UnavailableLlmClient(`Invalid LLM configuration: ${parsed.error.message}`);
  }
  const config = parsed.data;
  if (config.LLM_PROVIDER === "fake") {
    return new FakeLlmClient({ delayMs: config.FAKE_LLM_DELAY_MS, failure: config.FAKE_LLM_FAILURE });
  }
  // The Anthropic client is milestone M2.
  return new UnavailableLlmClient("LLM_PROVIDER=anthropic is not available until milestone M2");
}
