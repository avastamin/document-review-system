import { useId, useState, type FormEvent } from "react";

export const DOCUMENT_TYPES = ["invoice", "lease", "market_report"] as const;

/**
 * Upload a PDF, either as a new document (with a type) or as a new version of
 * an existing one (`withType` false). Calls `submit` and reports its error.
 */
export function UploadForm({
  label,
  withType,
  submit,
  onDone,
}: {
  label: string;
  withType: boolean;
  submit: (file: File, type: string) => Promise<unknown>;
  onDone: () => void;
}) {
  const id = useId();
  const [type, setType] = useState<string>(DOCUMENT_TYPES[0]);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [inputKey, setInputKey] = useState(0);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!file) return setError("Choose a PDF file first.");
    setBusy(true);
    setError(undefined);
    try {
      await submit(file, type);
      setFile(null);
      setInputKey((k) => k + 1); // clear the file input
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="upload" onSubmit={onSubmit} aria-label={label}>
      {withType && (
        <label htmlFor={`${id}-type`}>
          Type
          <select id={`${id}-type`} value={type} onChange={(e) => setType(e.target.value)}>
            {DOCUMENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replace("_", " ")}
              </option>
            ))}
          </select>
        </label>
      )}
      <label htmlFor={`${id}-file`}>
        PDF file
        <input
          key={inputKey}
          id={`${id}-file`}
          type="file"
          accept="application/pdf,.pdf"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
      </label>
      <button type="submit" disabled={busy}>
        {busy ? "Uploading…" : label}
      </button>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
