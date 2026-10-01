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
// The daily patch fetches exactly these games' teams, so the cut and the
// national order live in board.ts, shared with engine.ts.

import { NATL_ORDER_SQL, natlCut } from "./board";
import { ENGINE, type Env } from "./engine";
import { addDays, knownZone, todayPt, tzOffsetMs } from "./util";

const JSON_HEADERS = { "content-type": "application/json" };

export function json(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type Scope = "ca" | "natl";

export function parseScope(raw: string | null): Scope | null {
  if (raw === null || raw === "ca") return "ca";
  return raw === "natl" ? "natl" : null;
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
  matchup_score: number | null; avg_score: number | null; made: number | null;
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

// One list's query. With marks, each game's "Preview made" mark comes
// LEFT JOINed from preview_marks (most games have none); without, made is
// NULL (see listRows).
function listSql(scope: Scope, marks: boolean): string {
  const cols = `g.contest_id, g.date_local, g.kickoff_local, g.kickoff_est, g.neutral,
    g.venue_city, g.venue_state, g.box_url, g.status, g.matchup_score, g.avg_score,
    ${marks ? "pm.made" : "NULL AS made"}, ${teamCols("h", "th")}, ${teamCols("a", "ta")}`;
  const markJoin = marks ? "LEFT JOIN preview_marks pm ON pm.contest_id = g.contest_id" : "";
  return scope === "ca"
    ? `SELECT ${cols}
       FROM games g
       JOIN teams th ON th.school_id = g.home_id
       JOIN teams ta ON ta.school_id = g.away_id
       ${markJoin}
       WHERE g.is_ca = 1 AND g.date_local = ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
       ORDER BY (g.avg_score IS NULL) ASC, g.avg_score DESC, g.kickoff_est ASC, g.contest_id ASC`
    : `SELECT ${cols}
       FROM games g
       JOIN teams th ON th.school_id = g.home_id AND th.natl_pool_run >= ?2
       JOIN teams ta ON ta.school_id = g.away_id AND ta.natl_pool_run >= ?2
       ${markJoin}
       WHERE g.is_ca = 0 AND g.date_local = ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
       ORDER BY ${NATL_ORDER_SQL}
       LIMIT ?5`;
}

// The board must answer even without migration 0005 (a deploy that ran ahead
// of it, as the admin status page tolerates a missing 0004): the list then
// comes without marks, every game unmarked, and only the marks endpoints fail.
async function listRows(db: D1Database, scope: Scope, params: unknown[]): Promise<GameJoinRow[]> {
  const run = (marks: boolean) =>
    db.prepare(listSql(scope, marks)).bind(...params).all<GameJoinRow>().then((r) => r.results);
  try {
    return await run(true);
  } catch (err) {
    if (!/no such table: preview_marks/.test(String(err))) throw err;
    return run(false);
  }
}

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
  const rows = await listRows(
    env.DB,
    scope,
    scope === "ca" ? [date, s.runId, s.freshRun, s.freshIso] : [date, s.runId, s.freshRun, s.freshIso, cut],
  );
  return json({
    date,
    scope,
    runId: s.runId,
    pivotReady: true,
    ...(scope === "natl" ? { cut } : {}),
    games: rows.map((r) => ({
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
      // The shared "Preview made" mark (GET and PUT /api/marks).
      made: r.made === 1,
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

// ---------------------------------------------------------------------------
// "Preview made" marks (spec 2026-10-01): one shared flag per game, which
// anyone can set or clear (the board has no auth by design; only /admin is
// keyed). GET lists a date's marked games for the frontend's poll; PUT sets
// one game's mark to an explicit state, never a toggle, so simultaneous
// clicks converge on the last write. Nothing else writes preview_marks, and
// the engine never names it, so marks survive every sweep, patch and
// finalize.

const NO_STORE = { "cache-control": "no-store" };

// Only a cheap shape check (contest ids are MaxPreps UUIDs; the tests use
// short ids): the real guard is that the game exists.
const MARK_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

// A real body is about 70 bytes.
export const MARK_BODY_MAX = 1024;

// Every mark on a date (games.date_local, the board's list date), checked
// or cleared. CROSS JOIN pins preview_marks as the outer loop, so a poll
// reads about one row per mark ever set, never the date's games (thousands
// nationally on a Friday), whatever plan SQLite would otherwise pick.
export const MARKS_ON_DATE_SQL = `SELECT m.contest_id, m.made FROM preview_marks m
  CROSS JOIN games g ON g.contest_id = m.contest_id
  WHERE g.date_local = ?1
  ORDER BY m.contest_id`;

// {date, made: [ids], unmade: [ids]}. A game in neither list has never been
// marked; the poll leaves it as it was (it may have moved to another date
// since the client listed it).
export async function apiMarks(env: Env, dateParam: string | null): Promise<Response> {
  if (dateParam === null || !DATE_RE.test(dateParam)) {
    return json({ error: "bad date, expected YYYY-MM-DD" }, 400, NO_STORE);
  }
  const rows = await env.DB
    .prepare(MARKS_ON_DATE_SQL)
    .bind(dateParam)
    .all<{ contest_id: string; made: number }>();
  const ids = (made: number) => rows.results.filter((r) => r.made === made).map((r) => r.contest_id);
  return json({ date: dateParam, made: ids(1), unmade: ids(0) }, 200, NO_STORE);
}

// One statement: the row is written only when the game exists, and
// RETURNING reports what was stored (no row back: unknown contest). A
// repeat of the same state rewrites the same value, so it is idempotent.
const SET_MARK_SQL = `INSERT INTO preview_marks (contest_id, made, updated_at)
  SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM games WHERE contest_id = ?1)
  ON CONFLICT (contest_id) DO UPDATE SET made = excluded.made, updated_at = excluded.updated_at
  RETURNING contest_id, made, updated_at`;

// The request body as text, or null past max bytes (reading stops there).
// A declared length over the cap is refused before reading anything.
async function readCapped(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (!Number.isFinite(declared) || declared > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// PUT /api/marks with {"contestId": "...", "made": true | false}. The body
// must be application/json, which also keeps other sites' pages from
// writing through a visitor's browser: a cross-origin JSON request needs a
// CORS preflight this worker never grants.
export async function apiSetMark(env: Env, req: Request, nowMs: number = Date.now()): Promise<Response> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers.get("content-type") ?? "")) {
    return json({ error: "expected content-type application/json" }, 415, NO_STORE);
  }
  const text = await readCapped(req, MARK_BODY_MAX);
  if (text === null) return json({ error: `body over ${MARK_BODY_MAX} bytes` }, 413, NO_STORE);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "bad JSON" }, 400, NO_STORE);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: 'expected {"contestId": "...", "made": true | false}' }, 400, NO_STORE);
  }
  const { contestId, made } = body as { contestId?: unknown; made?: unknown };
  if (typeof contestId !== "string" || !MARK_ID_RE.test(contestId)) {
    return json({ error: "bad contestId" }, 400, NO_STORE);
  }
  if (typeof made !== "boolean") return json({ error: "made must be true or false" }, 400, NO_STORE);
  const row = await env.DB
    .prepare(SET_MARK_SQL)
    .bind(contestId, made ? 1 : 0, new Date(nowMs).toISOString())
    .first<{ contest_id: string; made: number; updated_at: string }>();
  if (!row) return json({ error: "unknown contestId" }, 404, NO_STORE);
  return json({ contestId: row.contest_id, made: row.made === 1, updatedAt: row.updated_at }, 200, NO_STORE);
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
