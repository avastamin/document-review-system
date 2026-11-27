import { Queue } from "bullmq";
import { EXTRACTION_QUEUE, extractionJobId, type ExtractionJob } from "@drs/shared";
import { redisOptionsFromUrl } from "@drs/shared/node";

export type Enqueue = (versionId: string, attempts: number) => Promise<void>;

// Never let a slow or absent Redis hold up an upload response.
const ENQUEUE_TIMEOUT_MS = 1000;

/**
 * Producer side of the extraction queue. The job is only a wake-up call for a
 * worker; the version row in Postgres is the work item. If this fails the row
 * stays 'queued' and the worker's sweep enqueues it later.
 */
export function createEnqueue(redisUrl: string): { enqueue: Enqueue; close: () => Promise<void> } {
  const queue = new Queue<ExtractionJob>(EXTRACTION_QUEUE, {
    connection: { ...redisOptionsFromUrl(redisUrl), enableOfflineQueue: false },
    defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
  });
  // Without a listener, a lost Redis connection crashes the process.
  queue.on("error", (error) => console.error("queue error:", error.message));

  const enqueue: Enqueue = async (versionId, attempts) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("enqueue timed out")), ENQUEUE_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        queue.add("extract", { versionId }, { jobId: extractionJobId(versionId, attempts) }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { enqueue, close: () => queue.close() };
}
