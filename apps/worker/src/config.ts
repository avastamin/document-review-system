import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  // How long a claim is valid. M3 adds a heartbeat that extends it and a
  // reconciler that requeues versions whose lease has run out.
  LEASE_SECONDS: z.coerce.number().int().positive().default(120),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
});
export type WorkerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return schema.parse(env);
}
