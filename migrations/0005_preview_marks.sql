-- Shared "Preview made" marks (spec 2026-10-01). One row per game, keyed by
-- contest id, so the Games tab and the Prompts tab show the same mark to
-- everyone. Additive only: one new table, nothing else changes.
--
-- Written only by PUT /api/marks (src/api.ts), which sets an explicit state
-- (made 1 or 0, never a toggle) for a contest that exists in games, and read
-- by GET /api/marks and /api/games. Unchecking keeps the row with made = 0.
-- Sweeps, patches and finalize never read, change or delete this table
-- (src/engine.ts never names it; test/engine.test.ts checks both), so a
-- mark survives every run. Games rows are never deleted, so a mark's game
-- stays joinable.
CREATE TABLE preview_marks (
  contest_id TEXT PRIMARY KEY,
  made       INTEGER NOT NULL CHECK (made IN (0, 1)),
  updated_at TEXT NOT NULL
);
