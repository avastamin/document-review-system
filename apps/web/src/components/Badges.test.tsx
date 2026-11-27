// Render tests without a DOM: react-dom/server turns the components into HTML.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ValueView } from "@drs/shared";
import { StatusBadge, ValueBadge } from "./Badges.js";

describe("StatusBadge", () => {
  it.each([
    ["queued", "Queued"],
    ["extracting", "Extracting"],
    ["extracted", "Extracted"],
    ["failed", "Failed"],
  ] as const)("renders %s with its own class and a text label", (status, label) => {
    const html = renderToStaticMarkup(<StatusBadge status={status} />);
    expect(html).toContain(`status-${status}`);
    expect(html).toContain(label);
    expect(html).toContain('aria-hidden="true"'); // the icon is decorative; the word carries the meaning
  });
});

describe("ValueBadge", () => {
  const base = { previous: null, value: "x", carriedOver: false, reviewStatus: "pending" } as unknown as ValueView;
  it("shows 'Carried over' with the carried decision", () => {
    const html = renderToStaticMarkup(<ValueBadge value={{ ...base, reviewStatus: "corrected", carriedOver: true }} />);
    expect(html).toContain("value-carried-corrected");
    expect(html).toContain("Carried over · corrected");
  });
  it("shows 'Changed, needs review' for a pending value with a previous version", () => {
    const html = renderToStaticMarkup(
      <ValueBadge value={{ ...base, previous: { valueId: "1", versionNumber: 1, value: "y", evidence: null, gapReason: null, review: null } }} />,
    );
    expect(html).toContain("Changed, needs review");
  });
});
