-- California-first pivot (docs/ca-focus-report.md, G Phase 2). Additive
-- only: new nullable columns, one table and one index, no data rewrite.
-- Code deployed before the pivot names its columns in every write, so it
-- runs unchanged against this schema. Every new column starts NULL and is
-- filled by the pivot's engine (Phase 3) as runs happen.

-- teams.state stays the RANKING LIST's state (Truckee, a California school
-- ranked on Nevada's list, has state NV). home_state is the school's
-- physical state: rankings stateCode, the schedule payload's teamContext,
-- or a contest tuple. It decides California scope.
ALTER TABLE teams ADD COLUMN home_state TEXT;

-- Roster size MaxPreps tags the team with (rankings teamSize or the
-- payload's teamContext). Informational: the tag can disagree with the
-- schedule (Central West is tagged 8 and plays 11-man), so the crossover
-- rule reads eight_man instead.
ALTER TABLE teams ADD COLUMN team_size INTEGER;

-- CIF section, section division and league from the team's own schedule
-- payload (teamContext.data); the California tab filters on them.
ALTER TABLE teams ADD COLUMN section TEXT;
ALTER TABLE teams ADD COLUMN section_division TEXT;
ALTER TABLE teams ADD COLUMN league TEXT;

-- Crossover check of an unlisted California school: 1 when its league or
-- division says 8-man (isEightManProgram), 0 when checked without that
-- evidence, NULL when never checked. size_checked_at is when, so the check
-- runs once per school per season.
ALTER TABLE teams ADD COLUMN eight_man INTEGER;
ALTER TABLE teams ADD COLUMN size_checked_at TEXT;

-- Run that last placed the team in the national top-N pool (compare with
-- >= against the serving run, like tracked_run). Like tracked_run it is
-- PUBLISHED: written only in the finalize batch that marks the run done,
-- so a run that fails or is still in flight never changes what the API
-- serves.
ALTER TABLE teams ADD COLUMN natl_pool_run INTEGER;

-- In-run scope picks, written at scope marking and read only by the engine
-- (schedule enqueue, enrichment targeting, finalize). ca_run: the run that
-- put the team in the California scope; pool_run: the run that put it in
-- the national pool. Finalize publishes them as tracked_run and
-- natl_pool_run. Before this split, scope marking stamped tracked_run
-- directly and a failed or in-flight run leaked about 950 newly scoped
-- California teams onto the served board.
ALTER TABLE teams ADD COLUMN ca_run INTEGER;
ALTER TABLE teams ADD COLUMN pool_run INTEGER;

-- Run whose rankings pages last listed the team, i.e. the run that last
-- refreshed state_rank and rating. Untracked out-of-state opponents keep
-- whatever rank an old run stored (765 such teams on 2026-09-25), so the
-- Phase 4 API shows an opponent's rank and rating only when this run is
-- recent.
-- Judge that by the run's age, not by equality with the serving run: an
-- enriched opponent is refetched only every 6 days, so its ranked_run
-- stays at the enriching run for the next sweeps. Runs never null other
-- teams' state_rank or rating; display is gated instead.
ALTER TABLE teams ADD COLUMN ranked_run INTEGER;

-- Last out-of-state enrichment of an opponent in neither scope: its own
-- schedule payload, which vouches for the state rank, record and league.
-- The rating comes from a separate rankings-page fetch that can fail on
-- its own, so rating freshness is ranked_run alone.
ALTER TABLE teams ADD COLUMN enriched_at TEXT;

-- Last time the team's OWN schedule payload (full sweep, patch or
-- enrichment) yielded a record that was written. Stamp it in the same
-- UPDATE that writes the record, and only then, and guard that UPDATE on
-- schedule_at rather than updated_at: every payload that lists a team as an
-- opponent bumps updated_at, so an overlapping tick with a later clock
-- makes an updated_at guard drop the owner's record (the pre-pivot engine
-- has that race). A payload record under about 7 days old also outranks a
-- rankings row's record, since the lists lag by days.
-- The Phase 6 patch uses it two ways. Its 6-hour ghost-check skip counts a stamp
-- only inside the serving (latest done) run's started_at..finished_at,
-- because a failed or still-active sweep removed no ghosts. Its skip of
-- records already refreshed after the game compares through julianday()
-- on both sides (kickoff_est carries an ET offset; this is UTC with a Z).
-- Admin patches with explicit dates bypass both skips.
ALTER TABLE teams ADD COLUMN schedule_at TEXT;

-- 1 when the game belongs on the California list (a California-scope team
-- on either side, minus crossovers against confirmed 8-man schools), 0
-- when it does not, NULL for rows no pivot run has finalized.
ALTER TABLE games ADD COLUMN is_ca INTEGER;

-- Average of the two teams' ratings, the California list's sort key
-- (matchup_score stays the MIN for the national list). When the opponent
-- has no fresh rating it holds the California team's own rating (report
-- B.4 fallback).
ALTER TABLE games ADD COLUMN avg_score REAL;

-- is_ca leads so the California tab (is_ca = 1 AND date_local = ?) and the
-- per-scope date strip (is_ca = ? AND date_local BETWEEN ? AND ?) both
-- seek, and rows no pivot run finalized (is_ca NULL) are never visited.
-- Filter with is_ca = ?, not COALESCE(is_ca, 0), or the index cannot seek.
-- idx_games_date stays for the date-only reads (pre-pivot API, patch).
CREATE INDEX idx_games_ca_date ON games(is_ca, date_local);

-- The engine that seeded the run: 'ca-first' for every run (full or patch)
-- the California-first engine seeds, NULL for runs the pre-pivot engine
-- seeded (it names its columns and never writes this one). The California-first engine refuses to adopt
-- a live run without its mark, since that run's rankings pass followed the
-- old cutoffs.
ALTER TABLE runs ADD COLUMN engine TEXT;

-- The first run started within a freshness window (the engine's and the
-- API's rating floor) is found through this index without walking older
-- runs, which otherwise grow by about 520 a year.
CREATE INDEX idx_runs_started ON runs(started_at);

-- California contests MaxPreps has not dated yet (kickoff 1900-01-01 with
-- "Date is TBA.", form 'tba', or a null kickoff, form 'null'), seen in a
-- California team's own schedule payload. Keyed by contest so the count is
-- distinct across ticks and across both teams' payloads; first_seen_at
-- shows how long a game has waited for a date.
CREATE TABLE undated_contests (
  contest_id    TEXT PRIMARY KEY,
  form          TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_run INTEGER NOT NULL
);
