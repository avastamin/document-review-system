import { useEffect, useRef } from "react";
import { highlight } from "../logic.js";

/** The version's own parsed text, with the selected quote highlighted and scrolled into view. */
export function DocumentText({ text, start, end }: { text: string; start: number | null; end: number | null }) {
  const markRef = useRef<HTMLElement>(null);
  const parts = highlight(text, start, end);
  useEffect(() => {
    markRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [start, end]);
  return (
    <pre className="doc-text" tabIndex={0} aria-label="Document text">
      {parts ? (
        <>
          {parts.before}
          <mark ref={markRef}>{parts.match}</mark>
          {parts.after}
        </>
      ) : (
        text
      )}
    </pre>
  );
}
