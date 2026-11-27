// Typed client for the API (docs/PLAN.md 4b). Response types come from
// @drs/shared as type-only imports, so nothing server-side is bundled.
import type { DocumentDetail, DocumentSummary, Progress, ValueView } from "@drs/shared";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, init);
  } catch {
    throw new ApiError("Cannot reach the server. Check your connection and try again.", 0);
  }
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new ApiError(body?.error ?? `Request failed (${res.status})`, res.status);
  return body as T;
}

const pdfForm = (file: File, fields: Record<string, string> = {}) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append("file", file);
  return form;
};

export type ReviewBody = { action: "approve"; note?: string } | { action: "correct"; value: string; note?: string };
export type Accepted = { documentId: string; versionId: string; versionNo: number; status: "queued" };

export const api = {
  listDocuments: () => request<DocumentSummary[]>("/documents"),
  getDocument: (id: string, version?: number) =>
    request<DocumentDetail>(`/documents/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`),
  uploadDocument: (type: string, file: File) => request<Accepted>("/documents", { method: "POST", body: pdfForm(file, { type }) }),
  uploadVersion: (id: string, file: File) =>
    request<Accepted>(`/documents/${encodeURIComponent(id)}/versions`, { method: "POST", body: pdfForm(file) }),
  retry: (id: string) => request<{ status: "queued" }>(`/documents/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  review: (valueId: string, body: ReviewBody) =>
    request<{ value: ValueView; progress: Progress & { versionNumber: number } }>(`/values/${encodeURIComponent(valueId)}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
};
