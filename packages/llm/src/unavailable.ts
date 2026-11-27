import { LlmError, type LlmClient } from "./types.js";

/**
 * Used when no working provider is configured (for example a missing API key).
 * The stack still starts; each extraction fails with a clear reason and can be
 * retried once the configuration is fixed.
 */
export class UnavailableLlmClient implements LlmClient {
  readonly model = "unavailable";

  constructor(private readonly reason: string) {}

  async extract(): Promise<never> {
    throw new LlmError(this.reason);
  }
}
