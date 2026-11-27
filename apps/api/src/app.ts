import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import multipart from "@fastify/multipart";
import type pg from "pg";
import { z } from "zod";
import { createDocument, retryCurrentVersion, sha256 } from "@drs/db";
import type { FieldDefinitions } from "@drs/shared";
import type { Enqueue } from "./queue.js";

export type AppDeps = {
  pool: pg.Pool;
  enqueue: Enqueue;
  fieldDefinitions: FieldDefinitions;
  maxUploadBytes: number;
  logger?: FastifyServerOptions["logger"];
};

const PDF_MAGIC = "%PDF-";

// Errors meaning "the database cannot be reached right now": node network
// errors, Postgres connection-exception (08xxx) and shutdown/startup (57P0x)
// codes, and pg's own message for a dropped connection.
const UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH"]);
function isUnavailable(error: { code?: unknown; message?: string }): boolean {
  const code = typeof error.code === "string" ? error.code : "";
  return UNAVAILABLE_CODES.has(code) || code.startsWith("08") || code.startsWith("57P") || /Connection terminated/i.test(error.message ?? "");
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false });
  app.register(multipart, { limits: { fileSize: deps.maxUploadBytes, files: 1, fields: 5 } });

  // Client errors (4xx) keep their message: it tells the caller what to fix.
  // Anything else gets a generic body, because internal messages can carry
  // host names, SQL or stack details. The full error goes to the server log,
  // tied to the response by the request id.
  app.setErrorHandler((error: { statusCode?: number; code?: unknown; message: string }, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: error.message });
    }
    request.log.error({ err: error }, "request failed");
    if (isUnavailable(error)) {
      return reply.code(503).send({ error: "service temporarily unavailable, please retry", requestId: request.id });
    }
    return reply.code(500).send({ error: "internal server error", requestId: request.id });
  });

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
    // Postgres and will be enqueued by the worker's reconciler.
    await deps.enqueue(created.versionId, created.attempts).catch((error: unknown) => {
      request.log.warn({ err: error, versionId: created.versionId }, "enqueue failed; left for the reconciler");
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

  // Retry a failed extraction. Only the document's current version, and only
  // when it is 'failed'; anything else is a 409 and changes nothing, so a
  // second click cannot start a second run.
  app.post<{ Params: { id: string } }>("/documents/:id/retry", async (request, reply) => {
    const result = await retryCurrentVersion(deps.pool, request.params.id);
    if (result.kind === "not-found") return reply.code(404).send({ error: "document not found" });
    if (result.kind === "conflict") {
      return reply.code(409).send({ error: `only a failed version can be retried; current version is '${result.status}'` });
    }
    await deps.enqueue(result.versionId, result.attempts).catch((error: unknown) => {
      request.log.warn({ err: error, versionId: result.versionId }, "enqueue failed; left for the reconciler");
    });
    return reply.code(202).send({ documentId: request.params.id, versionId: result.versionId, status: "queued" });
  });

  return app;
}
