-- Shared "Hide" on the board (spec 2026-12-12): one row per game a person
-- took off the board, keyed by contest id, for upstream duplicates such as
-- MaxPreps' second San Gabriel vs Alhambra contest on 2026-12-12 that ties
-- the bowl game to the wrong Alhambra. Additive only: one new table.
--
-- Written only by PUT /api/hides (src/api.ts), which sets an explicit state
-- (hidden 1 or 0, never a toggle) for a contest that exists in games, and
-- read by /api/games, which leaves hidden = 1 games out. Kept apart from
-- games.hidden_at on purpose: that column belongs to the engine's ghost
-- sweep and a full sweep's finalize clears it, while sweeps, patches and
-- finalize never name this table, so a person's hide survives every run.
CREATE TABLE game_hides (
  contest_id TEXT PRIMARY KEY,
  hidden     INTEGER NOT NULL CHECK (hidden IN (0, 1)),
  updated_at TEXT NOT NULL
);
