import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import type pg from "pg";
import { z } from "zod";
import { createDocument, sha256 } from "@drs/db";
import type { FieldDefinitions } from "@drs/shared";
import type { Enqueue } from "./queue.js";

export type AppDeps = {
  pool: pg.Pool;
  enqueue: Enqueue;
  fieldDefinitions: FieldDefinitions;
  maxUploadBytes: number;
  logger?: boolean;
};

const PDF_MAGIC = "%PDF-";

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false });
  app.register(multipart, { limits: { fileSize: deps.maxUploadBytes, files: 1, fields: 5 } });

  const uploadFields = z.object({
    type: z.string().refine((t) => t in deps.fieldDefinitions, {
      message: `type must be one of: ${Object.keys(deps.fieldDefinitions).join(", ")}`,
    }),
    title: z.string().trim().min(1).max(200).optional(),
  });

  app.get("/health", async () => {
    await deps.pool.query("SELECT 1");
    return { ok: true };
  });

  // Upload a new document. Stores the PDF and a 'queued' version 1, then
  // responds 202. Nothing here waits for parsing or the LLM.
  app.post("/documents", async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "expected multipart/form-data with fields 'type' and 'file'" });
    }

    const fields: Record<string, string> = {};
    let file: { data: Buffer; filename: string } | undefined;
    for await (const part of request.parts()) {
      if (part.type === "file") {
        if (part.fieldname !== "file") {
          return reply.code(400).send({ error: `unexpected file field '${part.fieldname}'` });
        }
        // Throws a 413 error if the file exceeds the size limit.
        file = { data: await part.toBuffer(), filename: part.filename };
      } else {
        fields[part.fieldname] = String(part.value);
      }
    }

    const parsed = uploadFields.safeParse(fields);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join("; ") });
    }
    if (!file) return reply.code(400).send({ error: "missing 'file'" });
    // Check content, not the filename or the client's content type.
    if (file.data.subarray(0, PDF_MAGIC.length).toString("latin1") !== PDF_MAGIC) {
      return reply.code(400).send({ error: "file is not a PDF" });
    }

    const created = await createDocument(deps.pool, {
      id: `doc-${randomUUID()}`,
      type: parsed.data.type,
      title: parsed.data.title ?? file.filename,
      pdf: file.data,
      contentHash: sha256(file.data),
    });
    if (!created) throw new Error("generated document id collided");

    // After commit, so a worker can never pick up a job for an uncommitted row.
    // A failure here is logged, not returned: the row is safely 'queued' in
    // Postgres and will be enqueued by the worker's sweep.
    await deps.enqueue(created.versionId, created.attempts).catch((error: unknown) => {
      request.log.warn({ err: error, versionId: created.versionId }, "enqueue failed; left for the sweep");
    });

    return reply
      .code(202)
      .header("location", `/documents/${created.documentId}`)
      .send({
        documentId: created.documentId,
        versionId: created.versionId,
        versionNo: created.versionNo,
        status: "queued",
      });
  });

  return app;
}
