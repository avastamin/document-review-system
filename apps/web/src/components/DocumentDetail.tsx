import { useState } from "react";
import { api } from "../api.js";
import { isInProgress, shouldPollDocument, sortValues, STATUS_LABEL } from "../logic.js";
import { documentHref } from "../router.js";
import { useResource } from "../useResource.js";
import { StatusBadge } from "./Badges.js";
import { DocumentText } from "./DocumentText.js";
import { ProgressBar } from "./ProgressSummary.js";
import { ErrorState, Loading } from "./States.js";
import { UploadForm } from "./UploadForm.js";
import { ValueCard } from "./ValueCard.js";

export function DocumentDetail({ id, version }: { id: string; version?: number }) {
  const doc = useResource(`document:${id}:${version ?? "current"}`, () => api.getDocument(id, version), shouldPollDocument);
  const [selectedValueId, setSelectedValueId] = useState<string>();
  const [retryError, setRetryError] = useState<string>();

  if (doc.loading) return <Loading what="document" />;
  if (!doc.data) return <ErrorState message={doc.error ?? "Could not load the document."} onRetry={doc.refetch} />;

  const d = doc.data;
  const v = d.version;
  const readOnly = !v.isCurrent;
  const values = sortValues(d.values);
  const selected = d.values.find((x) => x.id === selectedValueId);
  const lastExtractedOlder = [...d.versions].reverse().find((x) => x.number < v.number && x.status === "extracted");

  async function retry() {
    setRetryError(undefined);
    try {
      await api.retry(id);
      doc.refetch();
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <main>
      <p>
        <a href="#/">← All documents</a>
      </p>
      <header className="page-header">
        <div>
          <h1>{d.title}</h1>
          <p className="muted">
            {d.type.replace("_", " ")} · <StatusBadge status={v.status} />
          </p>
        </div>
        <label className="version-select">
          Version
          <select value={v.number} onChange={(e) => (window.location.hash = documentHref(id, Number(e.target.value)))}>
            {[...d.versions].reverse().map((x) => (
              <option key={x.number} value={x.number}>
                v{x.number}
                {x.number === d.currentVersion ? " (current)" : ""} — {STATUS_LABEL[x.status]}
              </option>
            ))}
          </select>
        </label>
      </header>
      {doc.error && <p className="stale-warning">Could not refresh: {doc.error}</p>}

      {readOnly && (
        <div className="notice notice-old" role="note">
          You are viewing <strong>version {v.number}</strong>, an older version. It is read-only.{" "}
          <a href={documentHref(id)}>Go to the current version (v{d.currentVersion})</a>
        </div>
      )}

      {v.status === "failed" && (
        <div className="notice notice-failed" role="alert">
          <p>
            <strong>Extraction of version {v.number} failed.</strong> {v.error}
          </p>
          {v.isCurrent && (
            <button type="button" className="primary" onClick={() => void retry()}>
              Retry extraction
            </button>
          )}
          {retryError && <p className="form-error">{retryError}</p>}
        </div>
      )}

      {isInProgress(v.status) && (
        <div className="notice notice-working" role="status">
          Version {v.number} is {v.status === "queued" ? "queued" : "being extracted"}. This page updates by itself.
          {lastExtractedOlder && (
            <>
              {" "}
              <a href={documentHref(id, lastExtractedOlder.number)}>See version {lastExtractedOlder.number} meanwhile</a>
            </>
          )}
        </div>
      )}

      {v.status === "extracted" && (
        <section aria-label="Review progress" className="progress-section">
          <p className="attention-summary">
            {d.progress.pending > 0
              ? `${d.progress.pending} of ${d.progress.total} value${d.progress.total === 1 ? "" : "s"} need${d.progress.pending === 1 ? "s" : ""} your review`
              : "All values are reviewed."}
          </p>
          <ProgressBar progress={d.progress} />
        </section>
      )}

      {v.status === "extracted" && (
        <div className="detail-grid">
          <section aria-label="Extracted values" className="values">
            {values.length === 0 && <p className="state">No values for this version.</p>}
            {values.map((value) => (
              <ValueCard
                key={value.id}
                value={value}
                readOnly={readOnly}
                selected={value.id === selectedValueId}
                onShowInText={() => setSelectedValueId(value.id)}
                onReviewed={doc.refetch}
              />
            ))}
          </section>
          <section aria-label={`Text of version ${v.number}`} className="text-panel">
            <h2>Document text (v{v.number})</h2>
            {v.parsedText ? (
              <DocumentText text={v.parsedText} start={selected?.evidenceStart ?? null} end={selected?.evidenceEnd ?? null} />
            ) : (
              <p className="muted">No text stored for this version.</p>
            )}
          </section>
        </div>
      )}

      <section className="new-version" aria-label="Upload a new version">
        <h2>Upload a new version</h2>
        <p className="muted small">Reviews whose evidence is unchanged carry over; changed values come back for review.</p>
        <UploadForm
          label="Upload new version"
          withType={false}
          submit={(file) => api.uploadVersion(id, file)}
          onDone={() => {
            // Jump to the current (new) version; polling resumes because it is queued.
            if (version) window.location.hash = documentHref(id);
            else doc.refetch();
          }}
        />
      </section>
    </main>
  );
}
