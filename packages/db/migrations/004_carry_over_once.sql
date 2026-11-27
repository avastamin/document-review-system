-- At most one carried-over review per value. Carry-over inserts with
-- ON CONFLICT DO NOTHING against this index, so running it again for the same
-- version (a retry, a recovery, a bug) can never add a second one.
CREATE UNIQUE INDEX reviews_one_carried_over_per_value ON reviews (value_id) WHERE source = 'carried_over';

-- Reads walk from a value to its previous version's value.
CREATE INDEX extracted_values_previous_idx ON extracted_values (previous_value_id) WHERE previous_value_id IS NOT NULL;
