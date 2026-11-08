-- Final scores, the shared "Final made" mark and the hourly finals check
-- (spec 2026-11-07). Additive only: three new tables and two indexes;
-- nothing else changes, and code deployed before this migration never names
-- them.

-- One row per game that has a final, or that the hourly finals check has
-- looked at. Keyed by contest id, like games.
--
-- A final (final = 1) keeps both teams' points with the school ids they
-- belong to (away_id and home_id as the payload's isAway said when it was
-- read), so the read API matches each score to the board's teams by id
-- whatever MaxPreps does to home and away later. winner_id is the team
-- MaxPreps gives the W. forfeit_id is the team MaxPreps marks isForfeit,
-- whose game's posted points are nominal (2-0, 1-0, 7-0, 0-0) or the
-- overturned on-field score, so the winner can have fewer points; the
-- winner never comes from comparing points. fetched_at is when the stored
-- final was read from MaxPreps.
--
-- Nothing ever replaces a stored final with nothing: a later payload whose
-- copy of the game has no final, a deleted contest, the game leaving the
-- board, a sweep, a patch, a finalize or the finals check all leave it as it
-- is. Only a different final read from MaxPreps (a correction) replaces it.
--
-- final = 0 rows carry only the check schedule:
--   attempts       scheduled checks so far that found no final
--   next_check_at  when the next scheduled check is due (UTC ISO); NULL when
--                  none is: after a final, after the ninth check without one
--                  (12 h after kickoff, then every 6 h for 2 days), or once
--                  MaxPreps deleted the contest (its only form of a
--                  canceled or rescheduled game)
--   stop_reason    why checks ended without a final: 'deleted' or 'exhausted'
CREATE TABLE game_finals (
  contest_id    TEXT PRIMARY KEY,
  final         INTEGER NOT NULL DEFAULT 0 CHECK (final IN (0, 1)),
  away_id       TEXT,
  away_score    INTEGER,
  home_id       TEXT,
  home_score    INTEGER,
  winner_id     TEXT,
  forfeit_id    TEXT,
  fetched_at    TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_check_at TEXT,
  stop_reason   TEXT CHECK (stop_reason IS NULL OR stop_reason IN ('deleted', 'exhausted')),
  CHECK (final = 0 OR (away_id IS NOT NULL AND home_id IS NOT NULL AND away_score IS NOT NULL
                       AND home_score IS NOT NULL AND fetched_at IS NOT NULL))
);

-- Shared "Final made" marks, the same shape and rules as preview_marks
-- (0005): one row per game, written only by PUT /api/final-marks with an
-- explicit state (made 1 or 0, never a toggle) for a contest that exists in
-- games, read by GET /api/final-marks and /api/games. Sweeps, patches,
-- finalize and the finals check never read, change or delete it.
CREATE TABLE final_marks (
  contest_id TEXT PRIMARY KEY,
  made       INTEGER NOT NULL CHECK (made IN (0, 1)),
  updated_at TEXT NOT NULL
);

-- Every hourly finals check that had work to do (kind 'check') and every
-- Fetch final press that passed the rate limits (kind 'fetch', with its
-- game). It serves four purposes:
--   the presses' rate limits: one per game per 5 minutes, 30 per 10
--     minutes overall, claimed atomically by inserting the row;
--   the deploy gate: a row still 'running' and under 10 minutes old means a
--     finals check or fetch is in flight (/api/meta lists the latest rows);
--   the circuit breaker: a 'tripped' row starts the same 2-hour cooldown a
--     tripped sweep or patch does;
--   the buildId cache: a buildId a finals fetch had to re-resolve is kept
--     for the next one.
-- status: running, done, failed, blocked (a press refused with 403 or 429),
-- tripped. The check prunes rows older than 30 days.
CREATE TABLE finals_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('check', 'fetch')),
  contest_id  TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL,
  build_id    TEXT,
  pages       INTEGER NOT NULL DEFAULT 0,
  finals      INTEGER NOT NULL DEFAULT 0,
  notes       TEXT
);
CREATE INDEX idx_finals_log_started ON finals_log(kind, started_at);
CREATE INDEX idx_finals_log_contest ON finals_log(contest_id, started_at) WHERE contest_id IS NOT NULL;
