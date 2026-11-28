// Recovery against real Postgres and real Redis: expired leases, a flushed
// Redis, orphaned jobs and the crash limit. Redis is the compose one, on its
// own database index (15) and queue name, so the running stack is untouched.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { claimVersion, completeExtraction, createDocument, heartbeat, sha256 } from "@drs/db";
import { createTestDatabase } from "@drs/db/testing";
import { FakeLlmClient } from "@drs/llm";
import { extractionJobId, type FieldDefinitions } from "@drs/shared";
import { fixturesDir, loadFieldDefinitions } from "@drs/shared/node";
import { processVersion } from "./process.js";
import { createExtractionQueue, ensureJob, type ExtractionQueue } from "./queue.js";
import { reconcile } from "./reconciler.js";

const redisOptions = { host: "localhost", port: Number(process.env.TEST_REDIS_PORT ?? 56379), db: 15 };
const QUEUE = "extraction-test";

let pool: pg.Pool;
let redis: Redis;
let queue: ExtractionQueue;
let fieldDefinitions: FieldDefinitions;
let pdf: Buffer;

beforeAll(async () => {
  pool = await createTestDatabase("drs_test_recovery");
  redis = new Redis({ ...redisOptions, lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect().catch((error: unknown) => {
    throw new Error(`Integration tests need Redis at localhost:${redisOptions.port}. Start it with: docker compose up -d redis`, {
      cause: error,
    });
  });
  queue = createExtractionQueue(redisOptions, QUEUE);
  fieldDefinitions = await loadFieldDefinitions();
  pdf = await readFile(path.join(fixturesDir(), "documents/invoice-001.pdf"));
});
afterAll(async () => {
  await queue?.close();
  await redis?.quit();
  await pool?.end();
});
beforeEach(async () => {
  await redis.flushdb();
  await pool.query(`TRUNCATE reviews, extracted_values, extraction_runs, document_versions, documents RESTART IDENTITY CASCADE`);
});

const deps = () => ({ db: pool, queue, maxExpiredLeases: 3, leaseSeconds: 60 });
const processDeps = () => ({ pool, llm: new FakeLlmClient(), fieldDefinitions, leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 90 });

async function queuedDocument(id: string): Promise<string> {
  const created = await createDocument(pool, { id, type: "invoice", title: id, pdf, contentHash: sha256(pdf) });
  return created!.versionId;
}
async function version(id: string) {
  const r = await pool.query(`SELECT status, attempts, expired_leases, error FROM document_versions WHERE id = $1`, [id]);
  return r.rows[0];
}
const valueCount = async (id: string) =>
  (await pool.query(`SELECT count(*)::int AS n FROM extracted_values WHERE version_id = $1`, [id])).rows[0].n;

describe("flushed Redis", () => {
  it("re-creates a job for every queued version from Postgres alone", async () => {
    const ids = [await queuedDocument("doc-a"), await queuedDocument("doc-b"), await queuedDocument("doc-c")];
    expect((await reconcile(deps())).jobsAdded).toBe(3);
    // A second pass finds the jobs already there and adds nothing.
    expect((await reconcile(deps())).jobsAdded).toBe(0);

    await redis.flushdb(); // the drill: everything in Redis is gone
    expect(await queue.getJob(extractionJobId(ids[0]!, 0))).toBeUndefined();

    expect((await reconcile(deps())).jobsAdded).toBe(3);
    for (const id of ids) expect(await queue.getJob(extractionJobId(id, 0))).toBeDefined();

    // Working through the rebuilt queue extracts each version exactly once.
    for (const id of ids) expect((await processVersion(processDeps(), id)).outcome).toBe("extracted");
    for (const id of ids) expect(await valueCount(id)).toBe(fieldDefinitions.invoice!.length);
  });

  it("leaves a version that is mid-extraction with a live lease alone", async () => {
    const id = await queuedDocument("doc-a");
    await claimVersion(pool, id, 60);
    await redis.flushdb();
    const summary = await reconcile(deps());
    expect(summary).toMatchObject({ requeued: 0, jobsAdded: 0 });
    expect(await version(id)).toMatchObject({ status: "extracting", attempts: 1 });
  });
});

describe("expired lease", () => {
  it("requeues the version, closes the run log, and the next attempt completes", async () => {
    const id = await queuedDocument("doc-a");
    const dead = (await claimVersion(pool, id, 60))!;
    await pool.query(`INSERT INTO extraction_runs (version_id, attempt) VALUES ($1, $2)`, [id, dead.attempt]);
    // The worker died: no heartbeat, and the lease is now in the past.
    await pool.query(`UPDATE document_versions SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);

    const summary = await reconcile(deps());
    expect(summary).toMatchObject({ requeued: 1, failed: 0, jobsAdded: 1 });
    expect(await version(id)).toMatchObject({ status: "queued", attempts: 1, expired_leases: 1 });
    const run = await pool.query(`SELECT error, finished_at FROM extraction_runs WHERE version_id = $1`, [id]);
    expect(run.rows[0].error).toMatch(/lease expired/);
    expect(await queue.getJob(extractionJobId(id, 1))).toBeDefined();

    expect((await processVersion(processDeps(), id)).outcome).toBe("extracted");
    expect(await version(id)).toMatchObject({ status: "extracted", attempts: 2 });
    // The dead worker, had it come back, cannot write over the new attempt.
    expect(await completeExtraction(pool, dead, [])).toBe(false);
    expect(await valueCount(id)).toBe(fieldDefinitions.invoice!.length);
  });

  it("does not touch a lease that is still being renewed", async () => {
    const id = await queuedDocument("doc-a");
    const claim = (await claimVersion(pool, id, 1))!;
    expect(await heartbeat(pool, claim, 60)).toBe(true);
    await new Promise((r) => setTimeout(r, 1100)); // the original 1 s lease would have expired
    expect((await reconcile(deps())).requeued).toBe(0);
    expect(await version(id)).toMatchObject({ status: "extracting" });
    expect(await heartbeat(pool, { id, attempt: claim.attempt + 1 }, 60)).toBe(false);
  });

  it("fails the version with a clear reason after too many expired leases in a row", async () => {
    const id = await queuedDocument("doc-a");
    await claimVersion(pool, id, 60);
    await pool.query(
      `UPDATE document_versions SET expired_leases = 2, lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    expect(await reconcile(deps())).toMatchObject({ requeued: 0, failed: 1, jobsAdded: 0 });
    const v = await version(id);
    expect(v).toMatchObject({ status: "failed", expired_leases: 3 });
    expect(v.error).toMatch(/gave up after 3 attempts in a row.*lease expired/);
  });
});

describe("orphaned job", () => {
  it("adds a fresh job when the job is stuck 'active' but the version was never claimed", async () => {
    const id = await queuedDocument("doc-a");
    await reconcile(deps());
    // A worker takes the job and then hangs before claiming (it never finishes).
    const stuck = new Worker(QUEUE, () => new Promise(() => undefined), { connection: redisOptions });
    const job = (await queue.getJob(extractionJobId(id, 0)))!;
    for (let i = 0; i < 50 && (await job.getState()) !== "active"; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await job.getState()).toBe("active");

    // Within the lease it is left alone; once the row has waited longer, it is re-added.
    expect(await ensureJob(queue, { id, attempts: 0, queuedForMs: 1_000 }, 60_000)).toBe("present");
    expect(await ensureJob(queue, { id, attempts: 0, queuedForMs: 61_000 }, 60_000)).toBe("re-added-orphan");
    await stuck.close(true);
  });
});
