import { api } from "../api.js";
import { documentAttention, shouldPollList, sortDocuments } from "../logic.js";
import { documentHref } from "../router.js";
import { useResource } from "../useResource.js";
import { StatusBadge } from "./Badges.js";
import { ProgressBar } from "./ProgressSummary.js";
import { ErrorState, Loading } from "./States.js";
import { UploadForm } from "./UploadForm.js";

export function DocumentList() {
  const docs = useResource("documents", api.listDocuments, shouldPollList);

  return (
    <main>
      <header className="page-header">
        <h1>Documents</h1>
        <UploadForm
          label="Upload document"
          withType
          submit={(file, type) => api.uploadDocument(type, file)}
          onDone={docs.refetch}
        />
      </header>

      {docs.loading && <Loading what="documents" />}
      {docs.error && !docs.data && <ErrorState message={docs.error} onRetry={docs.refetch} />}
      {docs.data && docs.data.length === 0 && <p className="state">No documents yet. Upload a PDF to start.</p>}
      {docs.data && docs.data.length > 0 && (
        <>
          <AttentionSummary docs={docs.data} />
          {docs.error && <p className="stale-warning">Could not refresh: {docs.error}</p>}
          <table className="doc-table">
            <thead>
              <tr>
                <th scope="col">Needs attention</th>
                <th scope="col">Document</th>
                <th scope="col">Status</th>
                <th scope="col">Version</th>
                <th scope="col">Review progress</th>
              </tr>
            </thead>
            <tbody>
              {sortDocuments(docs.data).map((d) => {
                const attention = documentAttention(d);
                return (
                  <tr key={d.id} className={`attention-${attention.kind}`}>
                    <td className="attention-cell">
                      {attention.kind === "retry" && <span className="attention-retry-label">Retry needed</span>}
                      {attention.kind === "review" && (
                        <span className="attention-count" aria-label={`${attention.count} values need review`}>
                          {attention.count}
                        </span>
                      )}
                      {attention.kind === "working" && <span className="muted">Working…</span>}
                      {attention.kind === "done" && <span className="muted">Done</span>}
                    </td>
                    <td>
                      <a href={documentHref(d.id)} className="doc-title">
                        {d.title}
                      </a>
                      <div className="muted small">{d.type.replace("_", " ")}</div>
                    </td>
                    <td>
                      <StatusBadge status={d.status} />
                      {d.status === "failed" && d.error && <div className="small error-text">{d.error}</div>}
                    </td>
                    <td>v{d.currentVersion}</td>
                    <td>
                      <ProgressBar progress={d.progress} compact />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </main>
  );
}

/** One sentence answering "what needs me?" before the table. */
function AttentionSummary({ docs }: { docs: Parameters<typeof sortDocuments>[0] }) {
  const pending = docs.reduce((n, d) => n + (documentAttention(d).kind === "review" ? d.progress.pending : 0), 0);
  const toReview = docs.filter((d) => documentAttention(d).kind === "review").length;
  const failed = docs.filter((d) => d.status === "failed").length;
  const working = docs.filter((d) => documentAttention(d).kind === "working").length;
  const parts = [];
  if (pending > 0) parts.push(`${pending} value${pending === 1 ? "" : "s"} to review in ${toReview} document${toReview === 1 ? "" : "s"}`);
  if (failed > 0) parts.push(`${failed} failed document${failed === 1 ? "" : "s"} to retry`);
  if (working > 0) parts.push(`${working} being extracted`);
  return (
    <p className="attention-summary" aria-live="polite">
      {parts.length ? parts.join(" · ") : "Everything is reviewed."}
    </p>
  );
}
