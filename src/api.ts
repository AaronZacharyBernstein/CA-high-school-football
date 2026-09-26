// Read API. Queries are scoped to the latest run with status done. Joins use
// >= against that run (run ids only grow): an in-flight run re-stamps
// games.last_seen_run in place as it progresses, and exact-match joins would
// progressively empty the served board mid-scrape. With >=, rows touched by
// the newer run keep qualifying; the board converges to the new run the
// moment it finalizes, and a failed run leaves the previous board intact.
// tracked_run, natl_pool_run, is_ca, avg_score and matchup_score are written
// only by a finalize, so they always describe a completed run.
// Rows with hidden_at set never serve: the daily patch stamps it on contests
// MaxPreps soft-deleted between full sweeps (the ghost sweep in engine.ts),
// and a full-run finalize clears it for contests it re-saw alive.
//
// Two lists (docs/ca-focus-report.md, G Phase 4):
//   scope=ca    every California game (is_ca = 1): a California-scope team
//               on either side, the other side any team at all, sorted by
//               avg_score (the average of both ratings, or the California
//               team's own when the opponent has no fresh rating).
//   scope=natl  games between two national-pool teams (is_ca = 0), sorted by
//               matchup_score (the weaker team's rating), cut to the top 20
//               on Fridays and the top 10 on other days.

import { ENGINE, type Env } from "./engine";
import { addDays, knownZone, todayPt, tzOffsetMs } from "./util";

const JSON_HEADERS = { "content-type": "application/json" };

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type Scope = "ca" | "natl";

export function parseScope(raw: string | null): Scope | null {
  if (raw === null || raw === "ca") return "ca";
  return raw === "natl" ? "natl" : null;
}

// The national list shows the top 20 on Fridays and the top 10 on other
// days, or fewer when fewer qualify. Friday is the weekday of the games'
// venue-local date.
export function natlCut(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 5 ? 20 : 10;
}

// Freshness window. A rating is shown only when a run that started within
// this long listed the team (teams.ranked_run); a state rank also when the
// team's own payload gave it within this long (enriched_at: an enriched
// opponent's rank comes from its payload, its rating from a separate
// rankings page, and Alaska has no page at all); a record when the serving
// run tracked the team, its own payload refreshed it (schedule_at) or a
// fresh run listed it. Untracked teams otherwise keep whatever an old run
// stored (765 such rows on 2026-09-25).
//
// The window ends at the serving run's finished_at, not at request time:
// finalize took avg_score's rating floor at that same instant, so the
// California list never sorts by a rating it hides, however long the board
// serves. (A later in-flight or failed run can still refresh a shown value
// in place, as with any >= join.)
const FRESH_MS = 7 * 24 * 60 * 60 * 1000;

interface Serving {
  runId: number;
  // Lowest run id that still counts as fresh (see FRESH_MS).
  freshRun: number;
  freshIso: string;
  // False while the serving run predates the California-first engine, e.g.
  // right after the migration. Read from the run's own engine mark: only
  // that engine's finalize marks a run it seeded done, in the batch that
  // writes is_ca, so the mark is exact (a California-first run that stored
  // no game, as off-season ones do, is still ready).
  pivotReady: boolean;
}

// One round trip: the serving run, its engine mark, and the fresh-run floor
// (the first run started within FRESH_MS before its finish, the same query
// shape as FIRST_RUN_SINCE_SQL, through idx_runs_started).
const SERVING_SQL = `SELECT r.run_id, r.finished_at, r.engine = ?1 AS ready,
    (SELECT f.run_id FROM runs f
     WHERE f.started_at >= strftime('%Y-%m-%dT%H:%M:%fZ',
             MIN(julianday(?2), julianday(COALESCE(r.finished_at, ?2))) - ?3)
     ORDER BY f.started_at LIMIT 1) AS fresh
  FROM runs r WHERE r.status = 'done' ORDER BY r.run_id DESC LIMIT 1`;

async function serving(db: D1Database, nowMs: number): Promise<Serving | null> {
  const nowIso = new Date(nowMs).toISOString();
  const run = await db
    .prepare(SERVING_SQL)
    .bind(ENGINE, nowIso, FRESH_MS / 86_400_000)
    .first<{ run_id: number; finished_at: string | null; ready: number | null; fresh: number | null }>();
  if (!run) return null;
  const anchorMs = Math.min(nowMs, Date.parse(run.finished_at ?? "") || nowMs);
  return {
    runId: run.run_id,
    freshRun: Math.min(run.fresh ?? run.run_id, run.run_id),
    freshIso: new Date(anchorMs - FRESH_MS).toISOString(),
    pivotReady: run.ready === 1,
  };
}

export { SERVING_SQL };

// Team columns for one side (h or a) of a game row, with the freshness
// guards computed in SQL: ?2 is the serving run, ?3 the fresh-run floor, ?4
// the fresh timestamp.
function teamCols(p: "h" | "a", t: string): string {
  return `${t}.school_id ${p}_id, ${t}.name ${p}_name, ${t}.city ${p}_city, ${t}.state ${p}_state,
    ${t}.home_state ${p}_home_state, ${t}.section ${p}_section, ${t}.section_division ${p}_division,
    ${t}.league ${p}_league, ${t}.state_rank ${p}_state_rank, ${t}.natl_rank ${p}_natl_rank,
    ${t}.rating ${p}_rating, ${t}.record ${p}_record, ${t}.mascot_url ${p}_mascot,
    (${t}.ranked_run IS NOT NULL AND ${t}.ranked_run >= ?3) ${p}_rating_fresh,
    ((${t}.ranked_run IS NOT NULL AND ${t}.ranked_run >= ?3) OR ${t}.enriched_at >= ?4) ${p}_rank_fresh,
    (${t}.tracked_run >= ?2 OR ${t}.schedule_at >= ?4
       OR (${t}.ranked_run IS NOT NULL AND ${t}.ranked_run >= ?3)) ${p}_record_fresh`;
}

interface TeamSide {
  id: string; name: string | null; city: string | null; state: string | null;
  home_state: string | null; section: string | null; division: string | null; league: string | null;
  state_rank: number | null; natl_rank: number | null; rating: number | null; record: string | null;
  mascot: string | null; rank_fresh: number; rating_fresh: number; record_fresh: number;
}

type GameJoinRow = {
  contest_id: string; date_local: string; kickoff_local: string; kickoff_est: string; neutral: number;
  venue_city: string | null; venue_state: string | null; box_url: string | null; status: string;
  matchup_score: number | null; avg_score: number | null;
} & { [K in `h_${keyof TeamSide}` | `a_${keyof TeamSide}`]: unknown };

function side(r: GameJoinRow, p: "h" | "a") {
  const v = (k: keyof TeamSide) => r[`${p}_${k}` as keyof GameJoinRow] as never;
  const rankFresh = v("rank_fresh") === 1;
  const ratingFresh = v("rating_fresh") === 1;
  return {
    schoolId: v("id"),
    name: v("name"),
    city: v("city"),
    // The ranking list's state, which the rank is in (Truckee: NV), and the
    // school's physical state (Truckee: CA).
    state: v("state"),
    homeState: v("home_state"),
    section: v("section"),
    sectionDivision: v("division"),
    league: v("league"),
    stateRank: rankFresh ? v("state_rank") : null,
    natlRank: v("natl_rank"),
    rating: ratingFresh ? v("rating") : null,
    record: v("record_fresh") === 1 ? v("record") : null,
    mascotUrl: v("mascot"),
  };
}

// US zones a venue can be in, for venueTzOf. Los_Angeles precedes Phoenix
// so a Pacific venue in summer (both UTC-7) resolves to Pacific.
const VENUE_ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Phoenix",
  "America/Anchorage",
  "Pacific/Honolulu",
];

// The venue's IANA zone, or null. games stores no zip, so a state lookup
// alone would miss the scraper's zip3 overrides (east Tennessee, the Florida
// panhandle, north Idaho, El Paso and others). The stored kickoff_local and
// kickoff_est pair records the offset the scraper applied, so the zone is
// the state's own when it fits that offset, else the first zone that does.
export function venueTzOf(state: string | null, local: string, et: string): string | null {
  const at = Date.parse(et);
  const off = Date.parse(`${local}Z`) - at;
  const guess = knownZone(state);
  if (!Number.isFinite(off)) return guess;
  return [guess, ...VENUE_ZONES].find((z) => z != null && tzOffsetMs(z, at) === off) ?? null;
}

const GAME_COLS = `g.contest_id, g.date_local, g.kickoff_local, g.kickoff_est, g.neutral,
  g.venue_city, g.venue_state, g.box_url, g.status, g.matchup_score, g.avg_score,
  ${teamCols("h", "th")}, ${teamCols("a", "ta")}`;

export async function apiGames(
  env: Env,
  dateParam: string | null,
  scopeParam: string | null,
  nowMs: number = Date.now(),
): Promise<Response> {
  const date = dateParam ?? todayPt(nowMs);
  if (!DATE_RE.test(date)) return json({ error: "bad date, expected YYYY-MM-DD" }, 400);
  const scope = parseScope(scopeParam);
  if (!scope) return json({ error: "bad scope, expected ca or natl" }, 400);
  const s = await serving(env.DB, nowMs);
  if (!s) return json({ date, scope, runId: null, games: [], note: "no completed run yet" });
  if (!s.pivotReady) {
    return json({ date, scope, runId: s.runId, pivotReady: false, games: [], note: "waiting for the first California-first sweep" });
  }
  const cut = natlCut(date);
  const rows =
    scope === "ca"
      ? await env.DB
          .prepare(
            `SELECT ${GAME_COLS}
             FROM games g
             JOIN teams th ON th.school_id = g.home_id
             JOIN teams ta ON ta.school_id = g.away_id
             WHERE g.is_ca = 1 AND g.date_local = ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
             ORDER BY (g.avg_score IS NULL) ASC, g.avg_score DESC, g.kickoff_est ASC, g.contest_id ASC`,
          )
          .bind(date, s.runId, s.freshRun, s.freshIso)
          .all<GameJoinRow>()
      : await env.DB
          .prepare(
            `SELECT ${GAME_COLS}
             FROM games g
             JOIN teams th ON th.school_id = g.home_id AND th.natl_pool_run >= ?2
             JOIN teams ta ON ta.school_id = g.away_id AND ta.natl_pool_run >= ?2
             WHERE g.is_ca = 0 AND g.date_local = ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
             ORDER BY (g.matchup_score IS NULL) ASC, g.matchup_score DESC, g.kickoff_est ASC, g.contest_id ASC
             LIMIT ?5`,
          )
          .bind(date, s.runId, s.freshRun, s.freshIso, cut)
          .all<GameJoinRow>();
  return json({
    date,
    scope,
    runId: s.runId,
    pivotReady: true,
    ...(scope === "natl" ? { cut } : {}),
    games: rows.results.map((r) => ({
      contestId: r.contest_id,
      dateLocal: r.date_local,
      kickoffLocal: r.kickoff_local,
      kickoffEt: r.kickoff_est,
      neutral: r.neutral === 1,
      venueCity: r.venue_city,
      venueState: r.venue_state,
      // The venue's IANA zone, for the frontend's local-kickoff hint on
      // national cards.
      venueTz: venueTzOf(r.venue_state, r.kickoff_local, r.kickoff_est),
      boxUrl: r.box_url,
      status: r.status,
      matchupScore: r.matchup_score,
      avgScore: r.avg_score,
      home: side(r, "h"),
      away: side(r, "a"),
    })),
  });
}

// Per-date counts for the date strip, one map per list. The national count
// is capped at that date's cut, since that is all the list shows.
export async function apiDates(
  env: Env,
  fromParam: string | null,
  toParam: string | null,
  nowMs: number = Date.now(),
): Promise<Response> {
  const today = todayPt(nowMs);
  const from = fromParam ?? addDays(today, -7);
  const to = toParam ?? addDays(today, 21);
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return json({ error: "bad from/to, expected YYYY-MM-DD" }, 400);
  }
  const s = await serving(env.DB, nowMs);
  if (!s) return json({ from, to, runId: null, ca: {}, natl: {}, note: "no completed run yet" });
  if (!s.pivotReady) return json({ from, to, runId: s.runId, pivotReady: false, ca: {}, natl: {} });
  // One round trip for both lists; each arm filters is_ca = ? so
  // idx_games_ca_date seeks (an is_ca IN (0, 1) form could not).
  const counts = await env.DB
    .prepare(
      `SELECT 'ca' AS scope, date_local, COUNT(*) AS n FROM games
       WHERE is_ca = 1 AND date_local BETWEEN ?1 AND ?2 AND last_seen_run >= ?3 AND hidden_at IS NULL
       GROUP BY date_local
       UNION ALL
       SELECT 'natl' AS scope, g.date_local, COUNT(*) AS n FROM games g
       JOIN teams th ON th.school_id = g.home_id AND th.natl_pool_run >= ?3
       JOIN teams ta ON ta.school_id = g.away_id AND ta.natl_pool_run >= ?3
       WHERE g.is_ca = 0 AND g.date_local BETWEEN ?1 AND ?2 AND g.last_seen_run >= ?3 AND g.hidden_at IS NULL
       GROUP BY g.date_local`,
    )
    .bind(from, to, s.runId)
    .all<{ scope: Scope; date_local: string; n: number }>();
  const ca = { results: counts.results.filter((r) => r.scope === "ca") };
  const natl = { results: counts.results.filter((r) => r.scope === "natl") };
  return json({
    from,
    to,
    runId: s.runId,
    pivotReady: true,
    ca: Object.fromEntries(ca.results.map((r) => [r.date_local, r.n])),
    natl: Object.fromEntries(natl.results.map((r) => [r.date_local, Math.min(r.n, natlCut(r.date_local))])),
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
