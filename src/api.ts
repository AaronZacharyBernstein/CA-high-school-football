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
//
// Final scores (spec 2026-11-07, migrations/0006): each game carries its
// stored final (game_finals, written by src/finals.ts) mapped onto the
// board's own away and home teams, its effective kickoff (startsAt), and
// the shared "Final made" mark (final_marks, written only by PUT
// /api/final-marks here). src/finals.ts uses the mapping and the kickoff
// below for the Fetch final button, so the button answers exactly what the
// board would show; this module imports nothing from it.

import { NATL_ORDER_SQL, natlCut } from "./board";
import { ENGINE, type Env } from "./engine";
import { addDays, knownZone, todayPt, tzOffsetMs, wallTimeToUtcMs } from "./util";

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
  final_made: number | null; final_marked_at: string | null;
} & { [K in `h_${keyof TeamSide}` | `a_${keyof TeamSide}`]: unknown } & StoredFinalCols;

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

// The venue-local kickoff assumed for a game whose time is not set: MaxPreps
// stores a time-TBA kickoff as midnight (kickoff_local ending T00:00:00).
export const TBA_KICKOFF_TIME = "19:00:00";

// What the effective kickoff is computed from: a games row's own columns.
export interface KickoffCols {
  date_local: string;
  kickoff_local: string;
  kickoff_est: string;
  venue_state: string | null;
}

// A game's effective kickoff as a UTC instant in ms (startsAt, and the
// finals check's and the Fetch final button's idea of when it started): the
// stored ET kickoff, or for a time-TBA game 7:00 PM at the venue on its
// date, in the venue's zone (so a date on which DST changes gets that day's
// offset at 7:00 PM, not midnight's). A venue whose zone cannot be
// recovered gets the stored midnight plus 19 hours. Null for an undated
// game (1900-01-01, which games never stores) or a kickoff that does not
// parse.
export function effectiveKickoffMs(g: KickoffCols): number | null {
  if (!DATE_RE.test(g.date_local ?? "") || g.date_local === "1900-01-01") return null;
  const stored = Date.parse(g.kickoff_est);
  if (typeof g.kickoff_local === "string" && g.kickoff_local.endsWith("T00:00:00")) {
    const zone = venueTzOf(g.venue_state, g.kickoff_local, g.kickoff_est);
    if (zone) {
      try {
        return wallTimeToUtcMs(`${g.date_local}T${TBA_KICKOFF_TIME}`, zone);
      } catch {
        return null;
      }
    }
    return Number.isFinite(stored) ? stored + 19 * 3600 * 1000 : null;
  }
  return Number.isFinite(stored) ? stored : null;
}

// game_finals' columns as the list query and src/finals.ts read them.
export interface StoredFinalCols {
  f_final: number | null;
  f_away_id: string | null;
  f_away_score: number | null;
  f_home_id: string | null;
  f_home_score: number | null;
  f_winner_id: string | null;
  f_forfeit_id: string | null;
  f_fetched_at: string | null;
}

// A table alias's game_finals columns under the names above.
export const storedFinalSql = (f: string): string =>
  `${f}.final AS f_final, ${f}.away_id AS f_away_id, ${f}.away_score AS f_away_score,
   ${f}.home_id AS f_home_id, ${f}.home_score AS f_home_score, ${f}.winner_id AS f_winner_id,
   ${f}.forfeit_id AS f_forfeit_id, ${f}.fetched_at AS f_fetched_at`;

const NO_FINAL_SQL = `NULL AS f_final, NULL AS f_away_id, NULL AS f_away_score, NULL AS f_home_id,
   NULL AS f_home_score, NULL AS f_winner_id, NULL AS f_forfeit_id, NULL AS f_fetched_at`;

// A game's final as /api/games and POST /api/finals/fetch give it: the
// points of the board's away and home teams, matched by school id in either
// order (game_finals keeps the ids the payload's isAway gave when it was
// read, and MaxPreps can turn home and away around later). winner is the
// side with the W (null on a tie), forfeit the side MaxPreps marks
// isForfeit, at when the stored final was read. Null without a stored
// final, and when its two ids are not exactly the game's two teams.
export interface FinalJson {
  away: number;
  home: number;
  winner: "away" | "home" | null;
  forfeit: "away" | "home" | null;
  at: string;
}

export function finalJson(awayId: string, homeId: string, f: StoredFinalCols): FinalJson | null {
  if (f.f_final !== 1 || !f.f_fetched_at || awayId === homeId) return null;
  let away: number | null;
  let home: number | null;
  if (f.f_away_id === awayId && f.f_home_id === homeId) {
    [away, home] = [f.f_away_score, f.f_home_score];
  } else if (f.f_away_id === homeId && f.f_home_id === awayId) {
    [away, home] = [f.f_home_score, f.f_away_score];
  } else {
    return null;
  }
  if (!Number.isInteger(away) || !Number.isInteger(home)) return null;
  const sideOf = (id: string | null) => (id === awayId ? "away" : id === homeId ? "home" : null);
  return { away: away as number, home: home as number, winner: sideOf(f.f_winner_id), forfeit: sideOf(f.f_forfeit_id), at: f.f_fetched_at };
}

// The optional joins of a list query, each dropped when its table is missing
// (see listRows): the "Preview made" marks (migration 0005), and the stored
// finals and the "Final made" marks (0006).
interface ListJoins {
  marks: boolean;
  finals: boolean;
  finalMarks: boolean;
  // The shared Hide (migration 0007): a hidden game is left out.
  hides: boolean;
}

const OPTIONAL_TABLES: Record<string, keyof ListJoins> = {
  preview_marks: "marks",
  game_finals: "finals",
  final_marks: "finalMarks",
  game_hides: "hides",
};

// One list's query. Each game's "Preview made" mark, stored final and
// "Final made" mark come LEFT JOINed (most games have none); a join that is
// off reads as NULL (see listRows).
function listSql(scope: Scope, j: ListJoins): string {
  const cols = `g.contest_id, g.date_local, g.kickoff_local, g.kickoff_est, g.neutral,
    g.venue_city, g.venue_state, g.box_url, g.status, g.matchup_score, g.avg_score,
    ${j.marks ? "pm.made" : "NULL AS made"},
    ${j.finals ? storedFinalSql("gf") : NO_FINAL_SQL},
    ${j.finalMarks ? "fm.made AS final_made, fm.updated_at AS final_marked_at" : "NULL AS final_made, NULL AS final_marked_at"},
    ${teamCols("h", "th")}, ${teamCols("a", "ta")}`;
  const joins = [
    j.marks ? "LEFT JOIN preview_marks pm ON pm.contest_id = g.contest_id" : "",
    j.finals ? "LEFT JOIN game_finals gf ON gf.contest_id = g.contest_id" : "",
    j.finalMarks ? "LEFT JOIN final_marks fm ON fm.contest_id = g.contest_id" : "",
    j.hides ? "LEFT JOIN game_hides gh ON gh.contest_id = g.contest_id" : "",
  ].join("\n       ");
  const notHidden = j.hides ? "AND gh.hidden IS NOT 1" : "";
  return scope === "ca"
    ? `SELECT ${cols}
       FROM games g
       JOIN teams th ON th.school_id = g.home_id
       JOIN teams ta ON ta.school_id = g.away_id
       ${joins}
       WHERE g.is_ca = 1 AND g.date_local = ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL ${notHidden}
       ORDER BY (g.avg_score IS NULL) ASC, g.avg_score DESC, g.kickoff_est ASC, g.contest_id ASC`
    : `SELECT ${cols}
       FROM games g
       JOIN teams th ON th.school_id = g.home_id AND th.natl_pool_run >= ?2
       JOIN teams ta ON ta.school_id = g.away_id AND ta.natl_pool_run >= ?2
       ${joins}
       WHERE g.is_ca = 0 AND g.date_local = ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL ${notHidden}
       ORDER BY ${NATL_ORDER_SQL}
       LIMIT ?5`;
}

// The board must answer even without migrations 0005 and 0006 (a deploy that
// ran ahead of them, as the admin status page tolerates a missing 0004): the
// list then comes without what the missing table holds (every game
// unmarked, or without finals), and only the endpoints of that table fail.
// Only a missing optional table drops its join; any other error surfaces.
async function listRows(db: D1Database, scope: Scope, params: unknown[]): Promise<GameJoinRow[]> {
  const joins: ListJoins = { marks: true, finals: true, finalMarks: true, hides: true };
  for (;;) {
    try {
      return await db.prepare(listSql(scope, joins)).bind(...params).all<GameJoinRow>().then((r) => r.results);
    } catch (err) {
      const table = /no such table: (preview_marks|game_finals|final_marks|game_hides)\b/.exec(String(err))?.[1];
      const join = table === undefined ? undefined : OPTIONAL_TABLES[table];
      if (join === undefined || !joins[join]) throw err;
      joins[join] = false;
    }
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
  const dups = await duplicates(env.DB, date, rows);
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
      ...finalFields(r),
      // Set when a team on this game has another game on the same list and
      // date (an upstream duplicate; see duplicates()).
      duplicate: dups.get(r.contest_id) ?? null,
      home: side(r, "h"),
      away: side(r, "a"),
    })),
  });
}

// A list game's finals fields. startsAt: the effective kickoff as a UTC
// instant (the stored kickoff string itself when it does not parse, which
// the site reads as not started). final: the stored final on the board's
// teams (finalJson). finalMade: the shared "Final made" mark (GET and PUT
// /api/final-marks). finalChanged: the stored final was read after the box
// was last checked, so the graphic made from it may be out of date; only
// unchecking and checking the box again clears it, since a PUT that repeats
// the state keeps final_marks.updated_at.
function finalFields(r: GameJoinRow) {
  const starts = effectiveKickoffMs(r);
  const finalMade = r.final_made === 1;
  return {
    startsAt: starts === null ? r.kickoff_est : new Date(starts).toISOString(),
    final: finalJson(r.a_id as string, r.h_id as string, r),
    finalMade,
    finalChanged:
      finalMade && r.f_final === 1 && !!r.f_fetched_at && !!r.final_marked_at && r.f_fetched_at > r.final_marked_at,
  };
}

// ---------------------------------------------------------------------------
// Upstream duplicates (spec 2026-12-12). MaxPreps sometimes holds two
// contests for one game, typically a playoff pairing that someone also
// entered by hand against the wrong school of the same name (San Gabriel vs
// Alhambra on 2026-12-12: the bowl contest against Alhambra of Martinez and
// a second one against Alhambra of Alhambra; Oceanside vs two Lincolns on
// 2026-11-13). Both carry their own contest id, so both reach the board.
// The board flags them: a team with two or more games on one list and date
// marks each of those games with the others, plus a guess at the real one
// that a person confirms by hiding the rest (PUT /api/hides). The guess is
// never acted on automatically; MaxPreps' bracket flag was right in one of
// the two known cases and wrong in the other.
//
// The guess compares the opponents (the side that is not the shared team):
//   1. last played: the opponent whose latest earlier game is at least
//      DUP_GAP_DAYS newer than every other's. A team whose season ended
//      weeks ago is not in this week's playoff game.
//   2. games played, from the record: at least two more than every other's,
//      for the same reason.
// Otherwise there is no guess (likely null on every game of the group).

export interface DuplicateJson {
  // The team on both games.
  team: string;
  // The other games of the group, by contest id.
  others: string[];
  // true: probably the real game; false: probably not; null: no guess.
  likely: boolean | null;
  // Why, in a short line for the card ("" without a guess).
  reason: string;
}

const DUP_GAP_DAYS = 7;
// How far back an opponent's earlier games count (one season).
const DUP_LOOKBACK_DAYS = 150;

// An opponent's latest earlier game date per school id: both sides of
// games on a date in [?1, ?2), the ids bound from ?3 on.
function lastPlayedSql(n: number): string {
  const ids = Array.from({ length: n }, (_, i) => `?${i + 3}`).join(", ");
  return `SELECT team, MAX(date_local) AS last FROM (
      SELECT home_id AS team, date_local FROM games
      WHERE home_id IN (${ids}) AND date_local >= ?1 AND date_local < ?2 AND hidden_at IS NULL
      UNION ALL
      SELECT away_id AS team, date_local FROM games
      WHERE away_id IN (${ids}) AND date_local >= ?1 AND date_local < ?2 AND hidden_at IS NULL)
    GROUP BY team`;
}

// Games played from a record such as "11-3" or "7-2-1", or null.
export function gamesPlayed(record: unknown): number | null {
  if (typeof record !== "string") return null;
  const m = /^(\d+)-(\d+)(?:-(\d+))?$/.exec(record.trim());
  return m ? Number(m[1]) + Number(m[2]) + Number(m[3] ?? 0) : null;
}

const shortDate = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const daysBetween = (a: string, b: string) => (Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

interface DupCandidate {
  contestId: string;
  oppId: string;
  oppLabel: string;
  played: number | null;
}

// The pick of a group, by index, with the reason; null without one.
export function pickLikely(
  cands: { oppLabel: string; last: string | null; played: number | null }[],
): { index: number; reason: string } | null {
  const lasts = cands.map((c) => c.last);
  if (lasts.every((d) => d !== null)) {
    const sorted = [...lasts].sort().reverse() as string[];
    if (daysBetween(sorted[0], sorted[1]) >= DUP_GAP_DAYS) {
      const index = lasts.indexOf(sorted[0]);
      return {
        index,
        reason: cands.map((c) => `${c.oppLabel} last played ${shortDate(c.last as string)}`).join("; "),
      };
    }
  }
  const played = cands.map((c) => c.played);
  if (played.every((n) => n !== null)) {
    const sorted = [...played].sort((x, y) => (y as number) - (x as number)) as number[];
    if (sorted[0] - sorted[1] >= 2) {
      return {
        index: played.indexOf(sorted[0]),
        reason: cands.map((c) => `${c.oppLabel} has played ${c.played}`).join("; "),
      };
    }
  }
  return null;
}

async function duplicates(db: D1Database, date: string, rows: GameJoinRow[]): Promise<Map<string, DuplicateJson>> {
  const byTeam = new Map<string, GameJoinRow[]>();
  for (const r of rows) {
    for (const id of new Set([r.h_id as string, r.a_id as string])) {
      byTeam.set(id, [...(byTeam.get(id) ?? []), r]);
    }
  }
  const groups: { teamId: string; cands: DupCandidate[] }[] = [];
  const seen = new Set<string>();
  for (const [teamId, games] of byTeam) {
    if (games.length < 2 || games.some((g) => seen.has(g.contest_id))) continue;
    games.forEach((g) => seen.add(g.contest_id));
    groups.push({
      teamId,
      cands: games.map((g) => {
        const p = g.h_id === teamId ? "a" : "h";
        const name = (g[`${p}_name`] as string | null) ?? "Unknown";
        const city = g[`${p}_city`] as string | null;
        return {
          contestId: g.contest_id,
          oppId: g[`${p}_id`] as string,
          oppLabel: city && city !== name ? `${name} (${city})` : name,
          played: gamesPlayed(g[`${p}_record`]),
        };
      }),
    });
  }
  const out = new Map<string, DuplicateJson>();
  if (groups.length === 0) return out;
  const oppIds = [...new Set(groups.flatMap((g) => g.cands.map((c) => c.oppId)))];
  const last = new Map<string, string>();
  // D1 caps bound parameters at 100 per statement.
  for (let i = 0; i < oppIds.length; i += 90) {
    const chunk = oppIds.slice(i, i + 90);
    const res = await db
      .prepare(lastPlayedSql(chunk.length))
      .bind(addDays(date, -DUP_LOOKBACK_DAYS), date, ...chunk)
      .all<{ team: string; last: string }>();
    for (const r of res.results) last.set(r.team, r.last);
  }
  for (const g of groups) {
    const teamRow = rows.find((r) => r.contest_id === g.cands[0].contestId)!;
    const team = ((teamRow.h_id === g.teamId ? teamRow.h_name : teamRow.a_name) as string | null) ?? "A team";
    const pick = pickLikely(g.cands.map((c) => ({ ...c, last: last.get(c.oppId) ?? null })));
    g.cands.forEach((c, i) =>
      out.set(c.contestId, {
        team,
        others: g.cands.filter((o) => o !== c).map((o) => o.contestId),
        likely: pick === null ? null : pick.index === i,
        reason: pick?.reason ?? "",
      }),
    );
  }
  return out;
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

export const NO_STORE = { "cache-control": "no-store" };

// Only a cheap shape check (contest ids are MaxPreps UUIDs; the tests use
// short ids): the real guard is that the game exists. The final marks and
// the Fetch final button (src/finals.ts) check ids the same way.
export const MARK_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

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
export async function readCapped(req: Request, max: number): Promise<string | null> {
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

// A JSON object body of a small write, or the Response refusing it: 415
// without content-type application/json, which also keeps other sites'
// pages from writing through a visitor's browser (a cross-origin JSON
// request needs a CORS preflight this worker never grants), 413 past max
// bytes, 400 for anything but a JSON object. The marks, the final marks
// and the Fetch final button (src/finals.ts) all read their bodies here.
export async function readJsonObject(
  req: Request,
  max: number,
  shape: string,
): Promise<Record<string, unknown> | Response> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers.get("content-type") ?? "")) {
    return json({ error: "expected content-type application/json" }, 415, NO_STORE);
  }
  const text = await readCapped(req, max);
  if (text === null) return json({ error: `body over ${max} bytes` }, 413, NO_STORE);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "bad JSON" }, 400, NO_STORE);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: `expected ${shape}` }, 400, NO_STORE);
  }
  return body as Record<string, unknown>;
}

// {contestId, made} of a mark write, with the whole body for any other
// field the endpoint reads, or the Response refusing it.
async function readMarkBody(
  req: Request,
  shape = '{"contestId": "...", "made": true | false}',
): Promise<{ contestId: string; made: boolean; body: Record<string, unknown> } | Response> {
  const body = await readJsonObject(req, MARK_BODY_MAX, shape);
  if (body instanceof Response) return body;
  const { contestId, made } = body as { contestId?: unknown; made?: unknown };
  if (typeof contestId !== "string" || !MARK_ID_RE.test(contestId)) {
    return json({ error: "bad contestId" }, 400, NO_STORE);
  }
  if (typeof made !== "boolean") return json({ error: "made must be true or false" }, 400, NO_STORE);
  return { contestId, made, body };
}

// PUT /api/marks with {"contestId": "...", "made": true | false}.
export async function apiSetMark(env: Env, req: Request, nowMs: number = Date.now()): Promise<Response> {
  const body = await readMarkBody(req);
  if (body instanceof Response) return body;
  const row = await env.DB
    .prepare(SET_MARK_SQL)
    .bind(body.contestId, body.made ? 1 : 0, new Date(nowMs).toISOString())
    .first<{ contest_id: string; made: number; updated_at: string }>();
  if (!row) return json({ error: "unknown contestId" }, 404, NO_STORE);
  return json({ contestId: row.contest_id, made: row.made === 1, updatedAt: row.updated_at }, 200, NO_STORE);
}

// ---------------------------------------------------------------------------
// The shared Hide (spec 2026-12-12, migration 0007): anyone takes a game off
// the board, or puts it back, with an explicit state as the marks do.
// Nothing else writes game_hides and the engine never names it, so a hide
// survives every sweep, patch and finalize (unlike games.hidden_at).

const SET_HIDE_SQL = `INSERT INTO game_hides (contest_id, hidden, updated_at)
  SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM games WHERE contest_id = ?1)
  ON CONFLICT (contest_id) DO UPDATE SET hidden = excluded.hidden, updated_at = excluded.updated_at
  RETURNING contest_id, hidden, updated_at`;

// PUT /api/hides with {"contestId": "...", "hidden": true | false}.
export async function apiSetHide(env: Env, req: Request, nowMs: number = Date.now()): Promise<Response> {
  const shape = '{"contestId": "...", "hidden": true | false}';
  const body = await readJsonObject(req, MARK_BODY_MAX, shape);
  if (body instanceof Response) return body;
  const { contestId, hidden } = body as { contestId?: unknown; hidden?: unknown };
  if (typeof contestId !== "string" || !MARK_ID_RE.test(contestId)) {
    return json({ error: "bad contestId" }, 400, NO_STORE);
  }
  if (typeof hidden !== "boolean") return json({ error: "hidden must be true or false" }, 400, NO_STORE);
  let row: { contest_id: string; hidden: number; updated_at: string } | null;
  try {
    row = await env.DB
      .prepare(SET_HIDE_SQL)
      .bind(contestId, hidden ? 1 : 0, new Date(nowMs).toISOString())
      .first();
  } catch (err) {
    if (!/no such table: game_hides/.test(String(err))) throw err;
    return json({ error: "hides unavailable until migration 0007 is applied" }, 503, NO_STORE);
  }
  if (!row) return json({ error: "unknown contestId" }, 404, NO_STORE);
  return json({ contestId: row.contest_id, hidden: row.hidden === 1, updatedAt: row.updated_at }, 200, NO_STORE);
}

// ---------------------------------------------------------------------------
// "Final made" marks (spec 2026-11-07): the same shared flag as "Preview
// made", on games with a final, in its own table (final_marks, migration
// 0006) with the same rules: anyone sets an explicit state, nothing else
// writes the table, and no sweep, patch, finalize or finals check names it.
// One difference: updated_at moves only when made changes, never on a PUT
// that repeats the state. A game is "changed" while its box is checked and
// its stored final was read after updated_at (a correction landed after the
// graphic was made), so only unchecking and checking again clears it. A
// checking write also names the score its page showed (spec 2026-11-08):
// when that is not the stored final (the page was out of date), the box
// counts as checked just before the final was stored, so the game is
// changed at once (STALE_MARK_AT_SQL).

// "changed" of a mark row m against the game's stored final f.
const FINAL_CHANGED_SQL = "COALESCE(m.made = 1 AND f.final = 1 AND f.fetched_at > m.updated_at, 0)";

// Every final mark on a date with its changed flag, walking the marks as
// MARKS_ON_DATE_SQL does.
export const FINAL_MARKS_ON_DATE_SQL = `SELECT m.contest_id, m.made, ${FINAL_CHANGED_SQL} AS changed
  FROM final_marks m
  CROSS JOIN games g ON g.contest_id = m.contest_id
  LEFT JOIN game_finals f ON f.contest_id = m.contest_id
  WHERE g.date_local = ?1
  ORDER BY m.contest_id`;

// {date, made: [ids], unmade: [ids], changed: [ids]}; changed is a subset
// of made.
export async function apiFinalMarks(env: Env, dateParam: string | null): Promise<Response> {
  if (dateParam === null || !DATE_RE.test(dateParam)) {
    return json({ error: "bad date, expected YYYY-MM-DD" }, 400, NO_STORE);
  }
  const rows = await env.DB
    .prepare(FINAL_MARKS_ON_DATE_SQL)
    .bind(dateParam)
    .all<{ contest_id: string; made: number; changed: number }>();
  const ids = (keep: (r: { made: number; changed: number }) => boolean) =>
    rows.results.filter(keep).map((r) => r.contest_id);
  return json(
    {
      date: dateParam,
      made: ids((r) => r.made === 1),
      unmade: ids((r) => r.made === 0),
      changed: ids((r) => r.made === 1 && r.changed === 1),
    },
    200,
    NO_STORE,
  );
}

// When a checking write's page showed a score other than the stored final
// (spec 2026-11-08): the graphic was made from an outdated score, so the box
// counts as checked one second before that final was stored, which makes
// the final newer than the box and flags the game at once, until the box is
// unchecked and checked again from the stored score. ?4 and ?5 are the away
// and home points the page showed, on the board's own teams, compared as
// finalJson maps the stored final onto them. NULL, so the write keeps the
// usual updated_at, for an unchecking write, a write that names no shown
// score, a game with no stored final on its own two teams, or a shown score
// that matches. The time keeps toISOString's form, so the string
// comparisons with fetched_at stay exact.
const STALE_MARK_AT_SQL = `(SELECT strftime('%Y-%m-%dT%H:%M:%fZ', f.fetched_at, '-1 seconds')
    FROM game_finals f
    JOIN games g ON g.contest_id = f.contest_id
    WHERE f.contest_id = ?1 AND ?2 = 1 AND ?4 IS NOT NULL AND ?5 IS NOT NULL
      AND f.final = 1 AND f.fetched_at IS NOT NULL AND g.away_id <> g.home_id
      AND ((f.away_id = g.away_id AND f.home_id = g.home_id AND NOT (f.away_score = ?4 AND f.home_score = ?5))
        OR (f.away_id = g.home_id AND f.home_id = g.away_id AND NOT (f.home_score = ?4 AND f.away_score = ?5))))`;

// One statement, like SET_MARK_SQL, except that updated_at keeps its value
// when made does not change (SET expressions read the row as it was before
// the update) unless the write checks the box from an outdated score
// (STALE_MARK_AT_SQL), and RETURNING reports the changed flag of the stored
// row.
export const SET_FINAL_MARK_SQL = `INSERT INTO final_marks (contest_id, made, updated_at)
  SELECT ?1, ?2, COALESCE(${STALE_MARK_AT_SQL}, ?3) WHERE EXISTS (SELECT 1 FROM games WHERE contest_id = ?1)
  ON CONFLICT (contest_id) DO UPDATE SET
    updated_at = COALESCE(${STALE_MARK_AT_SQL},
                          CASE WHEN final_marks.made = excluded.made THEN final_marks.updated_at ELSE ?3 END),
    made = excluded.made
  RETURNING contest_id, made, updated_at,
    COALESCE(made = 1 AND EXISTS (SELECT 1 FROM game_finals f
                                  WHERE f.contest_id = final_marks.contest_id AND f.final = 1
                                    AND f.fetched_at > final_marks.updated_at), 0) AS changed`;

// The score a page showed beside a Final made box: whole points, each team
// as the board lists it (FinalInfo's away and home).
export interface ShownScore {
  away: number;
  home: number;
}

const isPoints = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 999;

// The body's shown score: null when absent (a write from a page that
// predates it, or an unchecking one), "bad" when it is not two whole
// numbers of points.
export function readShown(x: unknown): ShownScore | null | "bad" {
  if (x === undefined || x === null) return null;
  if (typeof x !== "object" || Array.isArray(x)) return "bad";
  const { away, home } = x as { away?: unknown; home?: unknown };
  return isPoints(away) && isPoints(home) ? { away, home } : "bad";
}

// PUT /api/final-marks with {"contestId": "...", "made": true | false,
// "shown": {"away": n, "home": n}}, answering {contestId, made, updatedAt,
// changed}. shown, optional, is the score the page showed when the box was
// clicked; a checking write whose shown score differs from the stored final
// answers changed at once.
export async function apiSetFinalMark(env: Env, req: Request, nowMs: number = Date.now()): Promise<Response> {
  const body = await readMarkBody(req, '{"contestId": "...", "made": true | false, "shown": {"away": 0, "home": 0}}');
  if (body instanceof Response) return body;
  const shown = readShown(body.body.shown);
  if (shown === "bad") return json({ error: "shown must be {away, home} in whole points" }, 400, NO_STORE);
  const row = await env.DB
    .prepare(SET_FINAL_MARK_SQL)
    .bind(body.contestId, body.made ? 1 : 0, new Date(nowMs).toISOString(), shown?.away ?? null, shown?.home ?? null)
    .first<{ contest_id: string; made: number; updated_at: string; changed: number }>();
  if (!row) return json({ error: "unknown contestId" }, 404, NO_STORE);
  return json(
    { contestId: row.contest_id, made: row.made === 1, updatedAt: row.updated_at, changed: row.changed === 1 },
    200,
    NO_STORE,
  );
}

// The latest date on or before today (Pacific) of a board-visible game with
// a stored final on its own two teams: a California list game of the
// serving run, or a national game between two pool teams. The Final Score
// picker opens on it.
export const LATEST_FINAL_DATE_SQL = `SELECT MAX(g.date_local) AS date
  FROM game_finals f
  JOIN games g ON g.contest_id = f.contest_id
  JOIN teams th ON th.school_id = g.home_id
  JOIN teams ta ON ta.school_id = g.away_id
  WHERE f.final = 1 AND g.date_local <= ?1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
    AND ((f.away_id = g.away_id AND f.home_id = g.home_id) OR (f.away_id = g.home_id AND f.home_id = g.away_id))
    AND (g.is_ca = 1 OR (g.is_ca = 0 AND th.natl_pool_run >= ?2 AND ta.natl_pool_run >= ?2))`;

// GET /api/finals/latest -> {date: "YYYY-MM-DD" | null}. Null too while
// nothing serves or migration 0006 is missing.
export async function apiFinalsLatest(env: Env, nowMs: number = Date.now()): Promise<Response> {
  const s = await serving(env.DB, nowMs);
  if (!s || !s.pivotReady) return json({ date: null }, 200, NO_STORE);
  try {
    const row = await env.DB
      .prepare(LATEST_FINAL_DATE_SQL)
      .bind(todayPt(nowMs), s.runId)
      .first<{ date: string | null }>();
    return json({ date: row?.date ?? null }, 200, NO_STORE);
  } catch (err) {
    if (!/no such table: game_finals/.test(String(err))) throw err;
    return json({ date: null }, 200, NO_STORE);
  }
}

// /api/meta's finals list: the 10 newest finals_log rows, plus any started
// in the last 10 minutes (?1) and still running beyond them (the deploy
// gates refuse while a finals check is running, so a burst of presses must
// not push a running check out of the list; they ignore a row running
// longer, which belongs to one that died), newest first. The start bound
// keeps the read on idx_finals_log_started (a bare status test read the
// whole log on every board load), and the UNION keeps SQLite from trading
// the two lookups for a scan of the log, as it does with an OR once the
// table has statistics.
export const FINALS_META_SQL = `SELECT id, kind, contest_id, status, started_at, finished_at, pages, finals, notes
  FROM finals_log
  WHERE id IN (SELECT id FROM (SELECT id FROM finals_log ORDER BY id DESC LIMIT 10)
               UNION
               SELECT id FROM finals_log WHERE kind IN ('check', 'fetch') AND started_at > ?1 AND status = 'running')
  ORDER BY id DESC LIMIT 50`;

// How far back /api/meta looks for running finals rows: the deploy gates'
// FINALS_RUNNING_MS and the check's LEASE_MS (src/finals.ts).
const FINALS_RUNNING_MS = 10 * 60 * 1000;

export async function apiMeta(env: Env, nowMs: number = Date.now()): Promise<Response> {
  const rows = await env.DB
    .prepare(
      `SELECT run_id, started_at, finished_at, status, build_id, schedules_enqueued, pages, notes
       FROM runs ORDER BY run_id DESC LIMIT 10`,
    )
    .all();
  // [] while migration 0006 is missing.
  const finals = await env.DB
    .prepare(FINALS_META_SQL)
    .bind(new Date(nowMs - FINALS_RUNNING_MS).toISOString())
    .all()
    .then(
      (r) => r.results,
      (err) => {
        if (!/no such table: finals_log/.test(String(err))) throw err;
        return [];
      },
    );
  return json({ runs: rows.results, finals });
}
