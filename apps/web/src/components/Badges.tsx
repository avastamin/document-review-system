import type { ValueView, VersionStatus } from "@drs/shared";
import { STATUS_LABEL, valueBadge } from "../logic.js";

const STATUS_ICON: Record<VersionStatus, string> = { queued: "◷", extracting: "⟳", extracted: "✓", failed: "✕" };

export function StatusBadge({ status }: { status: VersionStatus }) {
  return (
    <span className={`badge status-${status}`}>
      <span aria-hidden="true" className={status === "extracting" ? "spin" : undefined}>
        {STATUS_ICON[status]}
      </span>{" "}
      {STATUS_LABEL[status]}
    </span>
  );
}

export function ValueBadge({ value }: { value: ValueView }) {
  const badge = valueBadge(value);
  return <span className={`badge value-${badge.kind}`}>{badge.label}</span>;
}
