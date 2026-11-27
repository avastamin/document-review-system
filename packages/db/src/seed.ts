import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { fixturesDir, loadManifest } from "@drs/shared/node";
import { createDocument } from "./documents.js";

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Insert version 1 of every manifest document as 'queued'. Idempotent: a
 * document that already exists is skipped untouched, whatever versions it has
 * gained since. Only Postgres is written; the worker enqueues queued rows.
 * Returns the ids of the documents inserted by this call.
 */
export async function seedFixtures(pool: pg.Pool, dir = fixturesDir()): Promise<string[]> {
  const manifest = await loadManifest(dir);
  const inserted: string[] = [];
  for (const doc of manifest) {
    const first = doc.versions.find((v) => v.version === 1);
    if (!first) throw new Error(`Manifest entry ${doc.id} has no version 1`);
    const pdf = await readFile(path.join(dir, first.file));
    const created = await createDocument(pool, {
      id: doc.id,
      type: doc.type,
      title: doc.title,
      pdf,
      contentHash: sha256(pdf),
    });
    if (created) inserted.push(doc.id);
  }
  return inserted;
}
