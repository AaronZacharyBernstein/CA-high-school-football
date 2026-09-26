// Read API. Queries are scoped to the latest run with status done. Joins use
// tracked_run >= run and last_seen_run >= run (run ids only grow): an
// in-flight run re-stamps last_seen_run in place as it progresses (tracked_run
// only changes in a finalize), and exact-match joins would progressively
// empty the served board mid-scrape.
// With >=, rows touched by the newer run keep qualifying; the board converges
// to the new run the moment it finalizes, and a failed run leaves the
// previous board intact. Rows with hidden_at set never serve: the daily
// patch stamps it on contests MaxPreps soft-deleted between full sweeps
// (the ghost sweep in engine.ts), and a full-run finalize clears it for
// contests it re-saw alive.

import type { Env } from "./engine";
import { addDays, todayEt } from "./util";

const JSON_HEADERS = { "content-type": "application/json" };

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function latestDoneRun(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT run_id FROM runs WHERE status='done' ORDER BY run_id DESC LIMIT 1")
    .first<{ run_id: number }>();
  return row?.run_id ?? null;
}

interface GameJoinRow {
  contest_id: string;
  date_local: string;
  kickoff_local: string;
  kickoff_est: string;
  neutral: number;
  venue_city: string | null;
  venue_state: string | null;
  box_url: string | null;
  status: string;
  matchup_score: number | null;
  h_id: string; h_name: string; h_city: string | null; h_state: string | null;
  h_state_rank: number | null; h_natl_rank: number | null; h_rating: number | null;
  h_record: string | null; h_mascot: string | null;
  a_id: string; a_name: string; a_city: string | null; a_state: string | null;
  a_state_rank: number | null; a_natl_rank: number | null; a_rating: number | null;
  a_record: string | null; a_mascot: string | null;
}

const teamJson = (r: GameJoinRow, side: "h" | "a") => ({
  schoolId: r[`${side}_id`],
  name: r[`${side}_name`],
  city: r[`${side}_city`],
  state: r[`${side}_state`],
  stateRank: r[`${side}_state_rank`],
  natlRank: r[`${side}_natl_rank`],
  rating: r[`${side}_rating`],
  record: r[`${side}_record`],
  mascotUrl: r[`${side}_mascot`],
});

// A game qualifies only when BOTH teams are tracked by the serving run: a
// California-list school or a national-pool team. Sort: matchup_score DESC with NULLs
// last, then kickoff.
export async function apiGames(env: Env, dateParam: string | null): Promise<Response> {
  const date = dateParam ?? todayEt();
  if (!DATE_RE.test(date)) return json({ error: "bad date, expected YYYY-MM-DD" }, 400);
  const runId = await latestDoneRun(env.DB);
  if (runId === null) return json({ date, runId: null, games: [], note: "no completed run yet" });
  const rows = await env.DB
    .prepare(
      `SELECT g.contest_id, g.date_local, g.kickoff_local, g.kickoff_est, g.neutral,
              g.venue_city, g.venue_state, g.box_url, g.status, g.matchup_score,
              th.school_id h_id, th.name h_name, th.city h_city, th.state h_state,
              th.state_rank h_state_rank, th.natl_rank h_natl_rank, th.rating h_rating,
              th.record h_record, th.mascot_url h_mascot,
              ta.school_id a_id, ta.name a_name, ta.city a_city, ta.state a_state,
              ta.state_rank a_state_rank, ta.natl_rank a_natl_rank, ta.rating a_rating,
              ta.record a_record, ta.mascot_url a_mascot
       FROM games g
       JOIN teams th ON th.school_id = g.home_id AND th.tracked_run >= ?2
       JOIN teams ta ON ta.school_id = g.away_id AND ta.tracked_run >= ?2
       WHERE g.date_local = ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
       ORDER BY (g.matchup_score IS NULL) ASC, g.matchup_score DESC, g.kickoff_est ASC`,
    )
    .bind(date, runId)
    .all<GameJoinRow>();
  return json({
    date,
    runId,
    games: rows.results.map((r) => ({
      contestId: r.contest_id,
      dateLocal: r.date_local,
      kickoffLocal: r.kickoff_local,
      kickoffEt: r.kickoff_est,
      neutral: r.neutral === 1,
      venueCity: r.venue_city,
      venueState: r.venue_state,
      boxUrl: r.box_url,
      status: r.status,
      matchupScore: r.matchup_score,
      home: teamJson(r, "h"),
      away: teamJson(r, "a"),
    })),
  });
}

// Qualifying-game counts per date, for the date strip badges.
export async function apiDates(
  env: Env,
  fromParam: string | null,
  toParam: string | null,
): Promise<Response> {
  const today = todayEt();
  const from = fromParam ?? addDays(today, -7);
  const to = toParam ?? addDays(today, 21);
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return json({ error: "bad from/to, expected YYYY-MM-DD" }, 400);
  }
  const runId = await latestDoneRun(env.DB);
  if (runId === null) return json({ from, to, runId: null, dates: {}, note: "no completed run yet" });
  const rows = await env.DB
    .prepare(
      `SELECT g.date_local, COUNT(*) AS n
       FROM games g
       JOIN teams th ON th.school_id = g.home_id AND th.tracked_run >= ?3
       JOIN teams ta ON ta.school_id = g.away_id AND ta.tracked_run >= ?3
       WHERE g.date_local BETWEEN ?1 AND ?2 AND g.last_seen_run >= ?3 AND g.hidden_at IS NULL
       GROUP BY g.date_local ORDER BY g.date_local`,
    )
    .bind(from, to, runId)
    .all<{ date_local: string; n: number }>();
  return json({
    from,
    to,
    runId,
    dates: Object.fromEntries(rows.results.map((r) => [r.date_local, r.n])),
  });
}

export async function apiMeta(env: Env): Promise<Response> {
  const rows = await env.DB
    .prepare(
      `SELECT run_id, started_at, finished_at, status, build_id, schedules_enqueued, pages, notes
       FROM runs ORDER BY run_id DESC LIMIT 10`,
    )
    .all();
  return json({ runs: rows.results });
}
