-- Failure alerts outbox (docs/ca-focus-report.md, G Phase 7; src/alerts.ts).
-- Additive only: one new table, nothing else changes. One row per alert,
-- keyed by what it reports (run:73:failed, run:73:stuck, deadman:2026-10-05,
-- doubles:73), so each alert is sent once however many ticks see it.
-- created_at is when a tick claimed it; sent_at is set once the webhook
-- accepted the post (or, for a nothing-to-post check, once it was done). A
-- failed post deletes its claim so the next tick retries, and a claim whose
-- post never finished is retaken after 10 minutes. text keeps what was sent.
CREATE TABLE alerts (
  key        TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  sent_at    TEXT,
  text       TEXT
);
