import { useId, useState, type FormEvent } from "react";
import type { ReviewView, ValueView } from "@drs/shared";
import { api, type ReviewBody } from "../api.js";
import { fieldLabel, gapReasonText } from "../logic.js";
import { ValueBadge } from "./Badges.js";

function describeReview(r: ReviewView): string {
  const what = r.action === "approve" ? "Approved" : `Corrected to “${r.correctedValue}”`;
  return r.note ? `${what} — ${r.note}` : what;
}

export function ValueCard({
  value,
  readOnly,
  selected,
  onShowInText,
  onReviewed,
}: {
  value: ValueView;
  readOnly: boolean;
  selected: boolean;
  onShowInText: () => void;
  onReviewed: () => void;
}) {
  const latest = value.reviews.at(-1) ?? null;
  const isGap = value.value === null;

  return (
    <article
      className={`value-card${value.reviewStatus === "pending" ? " needs-attention" : value.carriedOver ? " carried" : ""}${selected ? " selected" : ""}`}
    >
      <header className="value-header">
        <h3>{fieldLabel(value.fieldKey)}</h3>
        <span className="muted small">{value.fieldType}</span>
        <ValueBadge value={value} />
      </header>

      <div className="value-body">
        <div>
          <div className="label">Extracted value</div>
          {isGap ? (
            <p className="gap">
              <strong>Missing</strong> — {gapReasonText(value.gapReason)}
              {value.gapDetail && <span className="muted"> ({value.gapDetail})</span>}
            </p>
          ) : (
            <p className="value-text">{value.value}</p>
          )}
          {value.normalizedValue && value.normalizedValue !== value.value && (
            <p className="muted small">Read as: {value.normalizedValue}</p>
          )}
          {latest?.action === "correct" && (
            <p className="corrected">
              Corrected value: <strong>{value.effectiveValue}</strong>
            </p>
          )}
        </div>
        <div>
          <div className="label">Source quote</div>
          {value.evidence ? (
            <>
              <blockquote>{value.evidence}</blockquote>
              {value.evidenceStart !== null && (
                <button type="button" className="link-button" onClick={onShowInText}>
                  Show in document
                </button>
              )}
            </>
          ) : (
            <p className="muted">No quote</p>
          )}
        </div>
      </div>

      {value.previous && (
        <div className="previous">
          <div className="label">Before (version {value.previous.versionNumber})</div>
          <p>
            {value.previous.value === null ? (
              <em>Missing — {gapReasonText(value.previous.gapReason)}</em>
            ) : (
              <strong>{value.previous.value}</strong>
            )}
          </p>
          {value.previous.evidence && <blockquote>{value.previous.evidence}</blockquote>}
          <p className="small">
            Previous review: {value.previous.review ? describeReview(value.previous.review) : "never reviewed"}
          </p>
        </div>
      )}

      <footer className="value-footer">
        <p className="small latest-review">
          {latest
            ? `${latest.source === "carried_over" ? `Carried over from version ${value.carriedFromVersion ?? "?"}: ` : "Latest review: "}${describeReview(latest)}`
            : "Not reviewed yet"}
          {value.reviews.length > 1 && <span className="muted"> · {value.reviews.length} reviews in history</span>}
        </p>
        {value.reviews.length > 1 && (
          <details className="history">
            <summary>Review history</summary>
            <ol>
              {value.reviews.map((r) => (
                <li key={r.id}>
                  {describeReview(r)} <span className="muted">({r.source === "carried_over" ? "carried over" : "reviewer"}, {new Date(r.createdAt).toLocaleString()})</span>
                </li>
              ))}
            </ol>
          </details>
        )}
        {!readOnly && <ReviewActions value={value} onReviewed={onReviewed} />}
      </footer>
    </article>
  );
}

function ReviewActions({ value, onReviewed }: { value: ValueView; onReviewed: () => void }) {
  const id = useId();
  const [correcting, setCorrecting] = useState(false);
  const [corrected, setCorrected] = useState(value.effectiveValue ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const label = fieldLabel(value.fieldKey);

  async function send(body: ReviewBody) {
    setBusy(true);
    setError(undefined);
    try {
      await api.review(value.id, body);
      setCorrecting(false);
      setNote("");
      onReviewed();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function onCorrect(e: FormEvent) {
    e.preventDefault();
    if (corrected.trim() === "") return setError("Enter the correct value.");
    void send({ action: "correct", value: corrected.trim(), ...(note.trim() ? { note: note.trim() } : {}) });
  }

  return (
    <div className="actions">
      {!correcting && (
        <>
          {/* Only pending values get the loud button, so the eye goes to what needs work. */}
          <button
            type="button"
            className={value.reviewStatus === "pending" ? "primary" : undefined}
            disabled={busy}
            onClick={() => void send({ action: "approve" })}
            aria-label={`Approve ${label}`}
          >
            {value.value === null ? "Confirm missing" : "Approve"}
          </button>
          <button type="button" disabled={busy} onClick={() => setCorrecting(true)} aria-label={`Correct ${label}`}>
            Correct
          </button>
        </>
      )}
      {correcting && (
        <form className="correct-form" onSubmit={onCorrect} aria-label={`Correct ${label}`}>
          <label htmlFor={`${id}-value`}>
            Correct value <span aria-hidden="true">*</span>
            <input id={`${id}-value`} value={corrected} required onChange={(e) => setCorrected(e.target.value)} autoFocus />
          </label>
          <label htmlFor={`${id}-note`}>
            Note (optional)
            <input id={`${id}-note`} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save correction"}
          </button>
          <button type="button" disabled={busy} onClick={() => setCorrecting(false)}>
            Cancel
          </button>
        </form>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
