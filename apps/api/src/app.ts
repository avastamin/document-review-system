import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import multipart from "@fastify/multipart";
import type pg from "pg";
import { z } from "zod";
import {
  addReview,
  createDocument,
  createVersion,
  documentProgress,
  getDocumentDetail,
  listDocuments,
  ping,
  retryCurrentVersion,
  sha256,
} from "@drs/db";
import { idSchema, reviewRequestSchema, type FieldDefinitions } from "@drs/shared";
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

type Upload = { fields: Record<string, string>; file: { data: Buffer; filename: string } };

/**
 * Read a multipart upload with exactly one PDF in the field 'file'. Shared by
 * POST /documents and POST /documents/:id/versions so both validate the same
 * way. Sends the 400 and returns null when the upload is not acceptable.
 */
async function readPdfUpload(request: FastifyRequest, reply: FastifyReply): Promise<Upload | null> {
  if (!request.isMultipart()) {
    await reply.code(400).send({ error: "expected multipart/form-data with a 'file' field" });
    return null;
  }
  const fields: Record<string, string> = {};
  let file: Upload["file"] | undefined;
  for await (const part of request.parts()) {
    if (part.type === "file") {
      if (part.fieldname !== "file") {
        await reply.code(400).send({ error: `unexpected file field '${part.fieldname}'` });
        return null;
      }
      // Throws a 413 error if the file exceeds the size limit.
      file = { data: await part.toBuffer(), filename: part.filename };
    } else {
      fields[part.fieldname] = String(part.value);
    }
  }
  if (!file) {
    await reply.code(400).send({ error: "missing 'file'" });
    return null;
  }
  // Check content, not the filename or the client's content type.
  if (file.data.subarray(0, PDF_MAGIC.length).toString("latin1") !== PDF_MAGIC) {
    await reply.code(400).send({ error: "file is not a PDF" });
    return null;
  }
  return { fields, file };
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false });
  app.register(multipart, { limits: { fileSize: deps.maxUploadBytes, files: 1, fields: 5 } });

  // After commit, so a worker can never pick up a job for an uncommitted row.
  // A failure here is logged, not returned: the row is safely 'queued' in
  // Postgres and the worker's reconciler will enqueue it.
  async function enqueueAfterCommit(request: FastifyRequest, versionId: string, attempts: number): Promise<void> {
    await deps.enqueue(versionId, attempts).catch((error: unknown) => {
      request.log.warn({ err: error, versionId }, "enqueue failed; left for the reconciler");
    });
  }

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
    await ping(deps.pool);
    return { ok: true };
  });

  // Upload a new document. Stores the PDF and a 'queued' version 1, then
  // responds 202. Nothing here waits for parsing or the LLM.
  app.post("/documents", async (request, reply) => {
    const upload = await readPdfUpload(request, reply);
    if (!upload) return reply;
    const parsed = uploadFields.safeParse(upload.fields);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join("; ") });
    }

    const created = await createDocument(deps.pool, {
      id: `doc-${randomUUID()}`,
      type: parsed.data.type,
      title: parsed.data.title ?? upload.file.filename,
      pdf: upload.file.data,
      contentHash: sha256(upload.file.data),
    });
    if (!created) throw new Error("generated document id collided");
    await enqueueAfterCommit(request, created.versionId, created.attempts);
    return reply
      .code(202)
      .header("location", `/documents/${created.documentId}`)
      .send({ documentId: created.documentId, versionId: created.versionId, versionNo: created.versionNo, status: "queued" });
  });

  // Upload a new version of an existing document. It is queued behind any
  // earlier version still queued or extracting (versions run in order), and an
  // identical file is accepted: carry-over then keeps every review.
  app.post<{ Params: { id: string } }>("/documents/:id/versions", async (request, reply) => {
    const upload = await readPdfUpload(request, reply);
    if (!upload) return reply;
    const created = await createVersion(deps.pool, request.params.id, {
      pdf: upload.file.data,
      contentHash: sha256(upload.file.data),
    });
    if (!created) return reply.code(404).send({ error: "document not found" });
    await enqueueAfterCommit(request, created.versionId, created.attempts);
    return reply
      .code(202)
      .header("location", `/documents/${created.documentId}?version=${created.versionNo}`)
      .send({ documentId: created.documentId, versionId: created.versionId, versionNo: created.versionNo, status: "queued" });
  });

  app.get("/documents", async () => listDocuments(deps.pool));

  // One version of a document: the current one, or ?version=N.
  const versionQuery = z.object({ version: z.coerce.number().int().positive().optional() });
  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>("/documents/:id", async (request, reply) => {
    const query = versionQuery.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "version must be a positive integer" });
    const detail = await getDocumentDetail(deps.pool, request.params.id, query.data.version);
    if (!detail) {
      return reply.code(404).send({ error: query.data.version ? "document or version not found" : "document not found" });
    }
    return detail;
  });

  app.get<{ Params: { id: string } }>("/documents/:id/progress", async (request, reply) => {
    const progress = await documentProgress(deps.pool, request.params.id);
    if (!progress) return reply.code(404).send({ error: "document not found" });
    return progress;
  });

  // Approve or correct one value. Appends a review (the latest one wins);
  // allowed on values of any version. Returns the value as it now stands and
  // the progress of the document's current version.
  app.post<{ Params: { id: string } }>("/values/:id/review", async (request, reply) => {
    if (!idSchema.safeParse(request.params.id).success) return reply.code(404).send({ error: "value not found" });
    const body = reviewRequestSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: body.error.issues.map((i) => i.message).join("; ") });
    }
    const added = await addReview(deps.pool, request.params.id, body.data);
    if (!added) return reply.code(404).send({ error: "value not found" });

    const detail = await getDocumentDetail(deps.pool, added.documentId, added.versionNo);
    return {
      value: detail!.values.find((v) => v.id === request.params.id),
      progress: await documentProgress(deps.pool, added.documentId),
    };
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
