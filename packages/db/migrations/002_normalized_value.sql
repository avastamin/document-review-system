-- The value normalized for its field type ("$4,200.00" -> "4200.00", dates as
-- ISO). NULL for gaps, and for values that cannot be read as their type.
-- Carry-over compares this column, never the raw text.
ALTER TABLE extracted_values ADD COLUMN normalized_value text;
