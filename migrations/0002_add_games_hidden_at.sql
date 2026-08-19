-- Ghost-sweep soft hide. A daily patch run stamps hidden_at (ISO timestamp)
-- on a games row when a fetched schedule payload marks the contest Deleted
-- or Canceled while the row is still board-visible; the read API serves only
-- hidden_at IS NULL rows. Patch runs only ever SET the column. It is cleared
-- exclusively at full-run finalize, for contests that sweep re-saw alive
-- (see src/engine.ts). NULL means visible.
ALTER TABLE games ADD COLUMN hidden_at TEXT;

-- Hidden rows stay rare, so this partial index is tiny; it serves the
-- patch tick's hid-this-tick count (WHERE hidden_at = ?) without a full
-- table scan. SQLite proves hidden_at = ? implies hidden_at IS NOT NULL,
-- so equality lookups qualify for the partial index.
CREATE INDEX idx_games_hidden ON games(hidden_at) WHERE hidden_at IS NOT NULL;
