import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  // How long a claim lasts without a heartbeat. The worker renews it every
  // third of this; if the worker dies, the reconciler requeues the version
  // once it runs out.
  LEASE_SECONDS: z.coerce.number().int().min(3).default(60),
  RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().positive().default(30),
  // Consecutive expired leases before a version is failed instead of requeued.
  MAX_EXPIRED_LEASES: z.coerce.number().int().positive().default(3),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
});
export type WorkerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return schema.parse(env);
}
