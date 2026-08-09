CREATE TABLE teams (
  school_id   TEXT PRIMARY KEY,
  name        TEXT,
  city        TEXT,
  state       TEXT,
  state_rank  INTEGER,
  natl_rank   INTEGER,
  natl_run    INTEGER,
  rating      REAL,
  record      TEXT,
  team_url    TEXT,
  mascot_url  TEXT,
  tracked_run INTEGER,
  updated_at  TEXT
);

CREATE TABLE games (
  contest_id    TEXT PRIMARY KEY,
  date_local    TEXT,
  kickoff_local TEXT,
  kickoff_est   TEXT,
  home_id       TEXT,
  away_id       TEXT,
  neutral       INTEGER DEFAULT 0,
  venue_city    TEXT,
  venue_state   TEXT,
  box_url       TEXT,
  status        TEXT,
  matchup_score REAL,
  last_seen_run INTEGER
);

CREATE TABLE scrape_queue (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id   INTEGER,
  kind     TEXT,
  url      TEXT,
  payload  TEXT,
  status   TEXT DEFAULT 'pending',
  attempts INTEGER DEFAULT 0
);

CREATE TABLE runs (
  run_id             INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at         TEXT,
  finished_at        TEXT,
  status             TEXT,
  build_id           TEXT,
  schedules_enqueued INTEGER DEFAULT 0,
  pages              INTEGER DEFAULT 0,
  notes              TEXT
);

CREATE INDEX idx_games_date   ON games(date_local);
CREATE INDEX idx_games_seen   ON games(last_seen_run);
CREATE INDEX idx_queue_status ON scrape_queue(run_id, status);
