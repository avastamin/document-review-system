// Graceful shutdown, end to end: start the real built worker as a child
// process against a test database and Redis, let it claim a version, send it
// a real SIGTERM, and check that it hands the version back.
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { claimVersion, createDocument, releaseClaim, sha256 } from "@drs/db";
import { createTestDatabase } from "@drs/db/testing";
import { FakeLlmClient } from "@drs/llm";
import { EXTRACTION_QUEUE, extractionJobId } from "@drs/shared";
import { fixturesDir, loadFieldDefinitions } from "@drs/shared/node";
import { processVersion } from "./process.js";
import { createExtractionQueue } from "./queue.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerMain = path.resolve(here, "../dist/main.js");
const redisPort = Number(process.env.TEST_REDIS_PORT ?? 56379);
const REDIS_DB = 14; // separate from the stack (0) and the recovery tests (15)

let pool: pg.Pool;
let redis: Redis;
let pdf: Buffer;

beforeAll(async () => {
  pool = await createTestDatabase("drs_test_shutdown");
  redis = new Redis({ host: "localhost", port: redisPort, db: REDIS_DB, lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect();
  await redis.flushdb();
  pdf = await readFile(path.join(fixturesDir(), "documents/invoice-001.pdf"));
});
afterAll(async () => {
  await redis?.quit();
  await pool?.end();
});

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const row = async (id: string) =>
  (await pool.query(`SELECT status, attempts, expired_leases, lease_expires_at FROM document_versions WHERE id = $1`, [id])).rows[0];

describe("SIGTERM", () => {
  it("aborts in-flight work and puts the claimed version back to 'queued'", async () => {
    const created = await createDocument(pool, { id: "doc-sigterm", type: "invoice", title: "t", pdf, contentHash: sha256(pdf) });
    const versionId = created!.versionId;
    const dbUrl = new URL(process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://drs:drs@localhost:55432/postgres");
    dbUrl.pathname = "/drs_test_shutdown";

    // Only what the worker needs; nothing inherited (in particular no API key).
    const child: ChildProcess = spawn(process.execPath, [workerMain], {
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: dbUrl.toString(),
        REDIS_URL: `redis://localhost:${redisPort}/${REDIS_DB}`,
        LLM_PROVIDER: "fake",
        FAKE_LLM_DELAY_MS: "30000", // far longer than the test: only an abort ends it
        LEASE_SECONDS: "60",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (d) => (output += d));
    child.stderr?.on("data", (d) => (output += d));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

    try {
      await waitFor(async () => (await row(versionId)).status === "extracting", 15_000);
      const startedAt = Date.now();
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }

    // Back in the queue at once, not left 'extracting' until the lease runs out,
    // and not counted as a crash.
    expect(await row(versionId)).toMatchObject({ status: "queued", attempts: 1, expired_leases: 0, lease_expires_at: null });
    const run = await pool.query(`SELECT error, finished_at FROM extraction_runs WHERE version_id = $1`, [versionId]);
    expect(run.rows[0].error).toMatch(/aborted: the worker shut down/);
    expect(await pool.query(`SELECT 1 FROM extracted_values WHERE version_id = $1`, [versionId])).toHaveProperty("rowCount", 0);
    // It re-enqueued the version for the next attempt before exiting.
    const queue = createExtractionQueue({ host: "localhost", port: redisPort, db: REDIS_DB }, EXTRACTION_QUEUE);
    expect(await queue.getJob(extractionJobId(versionId, 1))).toBeDefined();
    await queue.close();
    expect(output).toContain("aborting 1 in-flight extraction(s)");
  }, 30_000);

  it("the released version is then extracted normally by the next attempt", async () => {
    const created = await createDocument(pool, { id: "doc-sigterm-2", type: "invoice", title: "t", pdf, contentHash: sha256(pdf) });
    const versionId = created!.versionId;
    const deps = { pool, llm: new FakeLlmClient({ delayMs: 5_000 }), fieldDefinitions: await loadFieldDefinitions(), leaseSeconds: 60, heartbeatSeconds: 20, deadlineSeconds: 90 };
    const controller = new AbortController();
    const work = processVersion(deps, versionId, controller.signal);
    await waitFor(async () => (await row(versionId)).status === "extracting", 5_000);
    controller.abort();
    expect(await work).toMatchObject({ outcome: "released", attempts: 1 });

    const next = await processVersion({ ...deps, llm: new FakeLlmClient() }, versionId);
    expect(next.outcome).toBe("extracted");
    expect(await row(versionId)).toMatchObject({ status: "extracted", attempts: 2, expired_leases: 0 });
  });

  it("release is fenced: a worker cannot release a row that another attempt now owns", async () => {
    const created = await createDocument(pool, { id: "doc-sigterm-3", type: "invoice", title: "t", pdf, contentHash: sha256(pdf) });
    const versionId = created!.versionId;
    const old = (await claimVersion(pool, versionId, 60))!;
    await pool.query(`UPDATE document_versions SET status = 'queued' WHERE id = $1`, [versionId]); // recovered
    const current = (await claimVersion(pool, versionId, 60))!;
    expect(await releaseClaim(pool, old)).toBe(false);
    expect(await row(versionId)).toMatchObject({ status: "extracting", attempts: current.attempt });
  });
});
