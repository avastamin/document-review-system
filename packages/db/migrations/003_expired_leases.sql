-- Consecutive attempts whose lease ran out (the worker died or hung). The
-- reconciler fails a version once this reaches the limit, so a document that
-- crashes workers cannot loop forever. Separate from `attempts`, which is the
-- fencing token and only ever grows; retry resets this counter, not that one.
ALTER TABLE document_versions ADD COLUMN expired_leases integer NOT NULL DEFAULT 0;

-- The reconciler looks for expired leases on every pass.
CREATE INDEX document_versions_extracting_lease_idx
  ON document_versions (lease_expires_at) WHERE status = 'extracting';
