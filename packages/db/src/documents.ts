import type pg from "pg";
import { withTransaction } from "./pool.js";

export type NewDocument = {
  id: string;
  type: string;
  title: string;
  pdf: Buffer;
  contentHash: string;
};

export type CreatedVersion = {
  documentId: string;
  versionId: string;
  versionNo: number;
  attempts: number;
};

/**
 * Create a document and its version 1 (status 'queued') in one transaction,
 * and point current_version_id at it. Returns null if the document id already
 * exists, which makes seeding idempotent.
 */
export async function createDocument(pool: pg.Pool, doc: NewDocument): Promise<CreatedVersion | null> {
  return withTransaction(pool, async (client) => {
    const inserted = await client.query(
      `INSERT INTO documents (id, type, title) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [doc.id, doc.type, doc.title],
    );
    if (inserted.rowCount === 0) return null;

    const version = await client.query<{ id: string; attempts: number }>(
      `INSERT INTO document_versions (document_id, version_no, status, content_hash, pdf)
       VALUES ($1, 1, 'queued', $2, $3)
       RETURNING id, attempts`,
      [doc.id, doc.contentHash, doc.pdf],
    );
    const row = version.rows[0]!;
    await client.query("UPDATE documents SET current_version_id = $1 WHERE id = $2", [row.id, doc.id]);
    return { documentId: doc.id, versionId: row.id, versionNo: 1, attempts: row.attempts };
  });
}
