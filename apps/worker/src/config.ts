import { z } from "zod";

// Two separate clocks:
// - the LEASE only proves the worker is alive. It is short and renewed by a
//   heartbeat; if the worker dies, renewals stop and the reconciler requeues
//   the version soon after.
// - the EXTRACTION DEADLINE bounds one attempt's work (mostly the LLM call).
//   A hung call is aborted by the worker itself and the version is marked
//   failed, however healthy the worker's heartbeat is.
const schema = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    LEASE_SECONDS: z.coerce.number().int().min(2).default(20),
    HEARTBEAT_SECONDS: z.coerce.number().int().min(1).default(7),
    RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().positive().default(10),
    // Consecutive expired leases before a version is failed instead of requeued.
    MAX_EXPIRED_LEASES: z.coerce.number().int().positive().default(3),
    // Total time one extraction attempt may take, LLM retries included.
    EXTRACTION_DEADLINE_SECONDS: z.coerce.number().int().positive().default(90),
    // Timeout for a single LLM HTTP request; the SDK retries within the deadline.
    LLM_ATTEMPT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  })
  // At least two heartbeats per lease, so one slow renewal does not lose the claim.
  .refine((c) => c.HEARTBEAT_SECONDS * 2 <= c.LEASE_SECONDS, {
    message: "HEARTBEAT_SECONDS must be at most half of LEASE_SECONDS",
  })
  .refine((c) => c.LLM_ATTEMPT_TIMEOUT_SECONDS <= c.EXTRACTION_DEADLINE_SECONDS, {
    message: "LLM_ATTEMPT_TIMEOUT_SECONDS must not exceed EXTRACTION_DEADLINE_SECONDS",
  });
export type WorkerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return schema.parse(env);
}
