import type { Progress } from "@drs/shared";

const PARTS = [
  { key: "pending", label: "Needs review" },
  { key: "carriedOver", label: "Carried over" },
  { key: "corrected", label: "Corrected" },
  { key: "approved", label: "Approved" },
] as const;

/** A stacked bar plus counts. `compact` drops the legend (for list rows). */
export function ProgressBar({ progress, compact = false }: { progress: Progress; compact?: boolean }) {
  const total = progress.total || 1;
  const summary = PARTS.map((p) => `${progress[p.key]} ${p.label.toLowerCase()}`).join(", ");
  return (
    <div className="progress">
      <div className="progress-bar" role="img" aria-label={`Review progress: ${summary}`}>
        {PARTS.map((p) =>
          progress[p.key] > 0 ? (
            <span key={p.key} className={`progress-${p.key}`} style={{ width: `${(progress[p.key] / total) * 100}%` }} />
          ) : null,
        )}
      </div>
      {compact ? (
        <span className="progress-text">
          {progress.total === 0 ? "No values yet" : `${progress.total - progress.pending} of ${progress.total} reviewed`}
        </span>
      ) : (
        <ul className="progress-legend">
          {PARTS.map((p) => (
            <li key={p.key}>
              <span className={`dot progress-${p.key}`} aria-hidden="true" /> <strong>{progress[p.key]}</strong> {p.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
