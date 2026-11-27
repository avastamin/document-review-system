-- Initial schema. Postgres is the system of record: documents, versions,
-- extraction runs, values and reviews all live here. Redis holds nothing that
-- cannot be rebuilt from these tables.

CREATE TABLE documents (
  -- Text ids: manifest ids such as 'doc-invoice-001'; uploads get generated ones.
  id                 text PRIMARY KEY,
  -- Not a CHECK list: valid types come from fixtures/expected-fields.json and
  -- are validated by the API, so adding a type needs no migration.
  type               text NOT NULL,
  title              text NOT NULL,
  -- Set right after version 1 is inserted, in the same transaction.
  -- Foreign key added below, once document_versions exists.
  current_version_id bigint,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE document_versions (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id      text NOT NULL REFERENCES documents(id),
  version_no       integer NOT NULL CHECK (version_no > 0),
  status           text NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued', 'extracting', 'extracted', 'failed')),
  -- sha256 of the PDF. Stored for information only: identical uploads are
  -- allowed as new versions, so this is deliberately not unique.
  content_hash     text NOT NULL,
  pdf              bytea NOT NULL,
  -- This version's own text. Evidence checks and the review UI for version N
  -- always read version N's text. Filled by the worker.
  parsed_text      text,
  -- Incremented by every claim. Doubles as a fencing token: a worker may only
  -- finish a version while attempts still equals the value it claimed with.
  attempts         integer NOT NULL DEFAULT 0,
  lease_expires_at timestamptz,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no),
  -- Target for the composite foreign key from documents below.
  UNIQUE (id, document_id),
  -- A version that is extracting must have a lease, so recovery can find it.
  CHECK (status <> 'extracting' OR lease_expires_at IS NOT NULL),
  CHECK (status <> 'failed' OR error IS NOT NULL)
);

-- Composite key: a document's current version must belong to that document.
ALTER TABLE documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id, id) REFERENCES document_versions (id, document_id);

-- The worker's claim and the reconciler look rows up by status.
CREATE INDEX document_versions_status_idx ON document_versions (status);

-- One row per attempt: the prompt and the raw LLM response, for debugging.
-- A log, not the record of the outcome (that is document_versions.status).
CREATE TABLE extraction_runs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  version_id   bigint NOT NULL REFERENCES document_versions(id),
  attempt      integer NOT NULL,
  model        text,
  prompt       text,
  raw_response text,
  error        text,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  UNIQUE (version_id, attempt)
);

-- "values" is an SQL keyword, hence extracted_values.
CREATE TABLE extracted_values (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  version_id            bigint NOT NULL REFERENCES document_versions(id),
  field_key             text NOT NULL,
  field_type            text NOT NULL
                        CHECK (field_type IN ('string', 'date', 'money', 'number', 'percent')),
  value                 text,
  evidence              text,
  -- Where the evidence sits in the version's parsed_text (set from M2).
  evidence_start        integer,
  evidence_end          integer,
  gap_reason            text,
  gap_detail            text,
  -- Carry-over links (used from M4).
  carried_from_value_id bigint REFERENCES extracted_values(id),
  previous_value_id     bigint REFERENCES extracted_values(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  -- Running the same version twice cannot create a second set of values.
  UNIQUE (version_id, field_key),
  -- Either a value with its evidence, or a gap with a reason. Never a value
  -- without evidence, never a silent null.
  CHECK (
    (value IS NOT NULL AND evidence IS NOT NULL AND gap_reason IS NULL)
    OR (value IS NULL AND gap_reason IS NOT NULL)
  )
);

-- Append-only. The newest row for a value is its current review. A correction
-- lives here, beside the LLM's value, and never overwrites it.
CREATE TABLE reviews (
  id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  value_id               bigint NOT NULL REFERENCES extracted_values(id),
  action                 text NOT NULL CHECK (action IN ('approve', 'correct')),
  corrected_value        text,
  note                   text,
  source                 text NOT NULL DEFAULT 'reviewer'
                         CHECK (source IN ('reviewer', 'carried_over')),
  carried_from_review_id bigint REFERENCES reviews(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  CHECK ((action = 'correct') = (corrected_value IS NOT NULL)),
  CHECK ((source = 'carried_over') = (carried_from_review_id IS NOT NULL))
);

CREATE INDEX reviews_value_id_idx ON reviews (value_id, id DESC);

-- Enforce append-only in the database, not just by convention.
CREATE FUNCTION reviews_are_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'reviews are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reviews_no_update_or_delete
  BEFORE UPDATE OR DELETE ON reviews
  FOR EACH ROW EXECUTE FUNCTION reviews_are_append_only();
