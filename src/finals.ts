// Final scores (spec 2026-11-07). Storage is migrations/0006_finals.sql,
// whose comments define what a stored final is and what may replace it.
// Three writers, all in this module:
//
//   harvest  finalsHarvest stores the finals of every schedule payload that
//            a full sweep (sched and enrich pages), a daily patch, a finals
//            check or a Fetch final press parses, for every contest in
//            games, on the board or not: one statement per payload.
//   check    finalsTick, the hourly finals check (FINALS_CRON): the board's
//            games of the last five Pacific days that have no final are
//            looked up through their teams' schedule pages, the first time
//            12 hours after kickoff, then every 6 hours, 9 times at most (the
//            last about 60 hours after kickoff). A game never checked inside
//            that window (older games when this shipped) is not scheduled;
//            the harvest and the button still cover it.
//   button   fetchFinal (POST /api/finals/fetch): anyone's Fetch final press
//            on a game that has started, read from MaxPreps at once within
//            the press limits.
//
// They write only game_finals and finals_log, never games, teams, runs or
// the queue, so nothing here changes which games the board shows or where;
// the "Final made" marks belong to api.ts alone. A stored final is never
// replaced by nothing: the harvest writes only finals, every other write
// here is fenced on final = 0, and nothing deletes a game_finals row. Only a
// different final read from MaxPreps (a correction) replaces a stored one,
// and only a read newer than the stored final (see HARVEST_SQL).
//
// Every MaxPreps read goes through the Fetcher DO (proxied, as the engine's
// do) with a cache-busting ?cb=<ms> query: MaxPreps' CDN caches the
// schedule data routes for about 10 minutes at the edge despite no-store,
// and a unique query returns the same payload fresh (checked 2026-11-07).

import {
  MARK_ID_RE,
  NO_STORE,
  effectiveKickoffMs,
  finalJson,
  json,
  readJsonObject,
  storedFinalSql,
  type FinalJson,
  type KickoffCols,
  type StoredFinalCols,
} from "./api";
import { NATL_ORDER_SQL, natlCut } from "./board";
import {
  BREAKER_COOLDOWN_MS,
  BREAKER_THRESHOLD,
  breakerCooldown,
  hasTable,
  liveRun,
  proxied,
  resolveBuildId,
  runBatch,
  type BatchItem,
  type Env,
} from "./engine";
import { CONTEST_STATE, parseSchedule, scheduleUrl, seasonWindow, type ContestResult, type SeasonWindow } from "./scrape";
import { addDays, todayEt, todayPt } from "./util";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// The hourly finals check's cron, exactly as wrangler.jsonc lists it:
// index.ts routes on the exact event.cron string, so the two must stay
// identical. It is a short job, not a window: the deploy gates give it none
// (SHORT_CRONS in scripts/deploy-logos.mjs) and refuse only while /api/meta
// lists a finals check (not a press) as running.
export const FINALS_CRON = "30 * * * *";

// The schedule. The first check comes 12 hours after the effective kickoff
// (effectiveKickoffMs in api.ts: 7:00 PM at the venue for a time-TBA game),
// then one every 6 hours, 9 in all; when the 9th, about 60 hours after
// kickoff, still finds no final, the checks stop ('exhausted').
export const FIRST_CHECK_MS = 12 * HOUR;
export const RETRY_MS = 6 * HOUR;
export const MAX_CHECKS = 9;
// A game never checked by this long after kickoff is not scheduled at all.
export const LAST_CHECK_MS = FIRST_CHECK_MS + (MAX_CHECKS - 1) * RETRY_MS;
// A retry counts as due this much before its time. Each check stamps the
// next one 6 hours after its own start, and the cron's start moves by
// seconds from hour to hour, so without the slack a retry due at 13:30:00.4
// would wait for the 14:30 check after a 13:30:00.1 start.
export const RETRY_SLACK_MS = 5 * MINUTE;
// The check looks at board games dated today and the 4 days before, Pacific.
export const CHECK_DAYS_BACK = 4;
// Pages one check fetches at most. Due games beyond them wait for the next
// hour's check, and the notes say how many did.
export const MAX_PAGES = 100;
// Other teams' pages one check reads at most for games whose own page is
// gone (a 404 on the current buildId). A school's page moving is rare; the
// cap keeps a MaxPreps-wide failure of the data routes from doubling the
// check's requests.
export const MAX_FALLBACK_PAGES = 10;
export const FINALS_CONCURRENCY = 6;
// A check stops starting fetches this long after it began.
export const CHECK_BUDGET_MS = 2 * MINUTE;
// A finals_log row still 'running' this long after it started belongs to a
// check or press that died: it no longer holds the check's lease, and the
// next check marks it failed. The deploy gates use the same 10 minutes
// (FINALS_RUNNING_MS in scripts/deploy-logos.mjs).
export const LEASE_MS = 10 * MINUTE;
// The button's limits: one press per game per 5 minutes and 30 presses per
// 10 minutes overall, claimed atomically with the press's finals_log row;
// and BREAKER_THRESHOLD (5) presses MaxPreps refused (403 or 429) within 10
// minutes trip the circuit breaker.
export const GAME_PRESS_MS = 5 * MINUTE;
export const PRESS_WINDOW_MS = 10 * MINUTE;
export const PRESS_LIMIT = 30;
export const BLOCKED_WINDOW_MS = 10 * MINUTE;
// finals_log rows older than this are pruned by the check.
export const LOG_KEEP_MS = 30 * DAY;
// A real press body is about 50 bytes.
export const FETCH_BODY_MAX = 1024;

const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// The harvest

// One statement storing every final of a payload (?1, a JSON array of
// {contestId, awayId, awayScore, homeId, homeScore, winnerId, forfeitId};
// ?2 the time it is written, fetched_at; ?3 the earliest moment the
// payload's copy can reflect, see finalsHarvest). A contest that is not in
// games is skipped (EXISTS), and a result that is not a final (dead,
// pregame, in progress, no score reported) is never in the list, so the
// harvest cannot clear a stored final. A stored row is updated only when it
// is not final yet, or when its final differs and was written before ?3:
// the points of each team by school id (a home/away swap with the same
// points per team is the same final and writes nothing), the winner or the
// forfeiting team. A final written at or after ?3 may come from a newer read
// than this one (a press while a sweep tick was fetching, or a fresh read
// while this one was MaxPreps' edge copy), so an older copy never takes it
// back. An update is a correction: it restamps fetched_at (which flags a
// checked "Final made" box as changed), sets final, clears the check
// schedule (next_check_at, stop_reason) and keeps attempts.
export const HARVEST_SQL = `INSERT INTO game_finals
    (contest_id, final, away_id, away_score, home_id, home_score, winner_id, forfeit_id, fetched_at)
  SELECT json_extract(value, '$.contestId'), 1, json_extract(value, '$.awayId'), json_extract(value, '$.awayScore'),
         json_extract(value, '$.homeId'), json_extract(value, '$.homeScore'),
         json_extract(value, '$.winnerId'), json_extract(value, '$.forfeitId'), ?2
  FROM json_each(?1)
  WHERE EXISTS (SELECT 1 FROM games WHERE games.contest_id = json_extract(value, '$.contestId'))
  ON CONFLICT (contest_id) DO UPDATE SET
    final = 1, away_id = excluded.away_id, away_score = excluded.away_score,
    home_id = excluded.home_id, home_score = excluded.home_score,
    winner_id = excluded.winner_id, forfeit_id = excluded.forfeit_id,
    fetched_at = excluded.fetched_at, next_check_at = NULL, stop_reason = NULL
  WHERE game_finals.final = 0
     OR (game_finals.fetched_at < ?3
         AND (game_finals.winner_id IS NOT excluded.winner_id
              OR game_finals.forfeit_id IS NOT excluded.forfeit_id
              OR NOT ((game_finals.away_id = excluded.away_id AND game_finals.home_id = excluded.home_id
                       AND game_finals.away_score = excluded.away_score AND game_finals.home_score = excluded.home_score)
                   OR (game_finals.away_id = excluded.home_id AND game_finals.home_id = excluded.away_id
                       AND game_finals.away_score = excluded.home_score AND game_finals.home_score = excluded.away_score))))`;

// The harvest statement of one payload's results, or null when the payload
// lists no final. writtenIso is the fetched_at it stores: the time the
// statement runs, so a "Final made" box checked while the read was still in
// flight (a sweep tick fetches for up to 3 minutes, a check for 2) still
// shows the correction as changed. sinceIso is the earliest moment the
// payload can reflect: the read's start, or for a read without a cache
// buster that start less EDGE_CACHE_MS (uncachedSince); left out, it is
// writtenIso (any final stored before this write may be replaced). The
// engine, the check and the button build it with harvestItem, just before
// it is written.
export function finalsHarvest(
  db: D1Database,
  results: readonly ContestResult[],
  writtenIso: string,
  sinceIso: string = writtenIso,
): D1PreparedStatement | null {
  const seen = new Set<string>();
  const finals: ({ contestId: string } & NonNullable<ContestResult["final"]>)[] = [];
  for (const r of results) {
    if (r.dead || !r.final || !r.contestId || seen.has(r.contestId)) continue;
    seen.add(r.contestId);
    finals.push({ contestId: r.contestId, ...r.final });
  }
  return finals.length === 0 ? null : db.prepare(HARVEST_SQL).bind(JSON.stringify(finals), writtenIso, sinceIso);
}

// One payload's harvest as a runBatch item: built when its chunk is sent,
// stamped with stampIso() then (the wall clock by default; the check and the
// button pass their own clock). The engine adds it after the payload's games
// and teams writes, so a game the same payload just stored takes its final.
export function harvestItem(
  db: D1Database,
  results: readonly ContestResult[],
  sinceIso: string,
  stampIso: () => string = () => new Date().toISOString(),
): () => D1PreparedStatement | null {
  return () => finalsHarvest(db, results, stampIso(), sinceIso);
}

// How old a schedule page MaxPreps' CDN serves can be: it caches the data
// routes for about 10 minutes at the edge despite no-store (checked
// 2026-11-07). Sweep and patch reads carry no cache buster, so what they
// read can be that old.
export const EDGE_CACHE_MS = 10 * MINUTE;

// The sinceIso of a read made without a cache buster that started at ms.
export const uncachedSince = (ms: number): string => iso(ms - EDGE_CACHE_MS);

// The parser's drift lines about results (ParsedSchedule.anomalies: "final
// ...", "result ...", "forfeit ...", and "state ..." for a contest state
// code outside CONTEST_STATE or dead signals that disagree), for the paths
// that log no other parser anomaly: enrichment pages, patches and the
// finals fetches here. A full sweep tick logs every anomaly of its
// schedule pages, and these on a line of their own ahead of the rest.
const DRIFT_RE = /^(final|result|forfeit|state) /;

export function finalsDrift(anomalies: readonly string[]): string[] {
  return anomalies.filter((a) => DRIFT_RE.test(a));
}

// ---------------------------------------------------------------------------
// The check's writes besides the harvest. Both are fenced on final = 0, so
// a final that landed after the check read the game (a sweep's or a press's
// harvest) is left as it is.

// A scheduled check that found no final (pregame, in progress, no score
// reported, an unknown state, or the contest missing from the payload): one
// more attempt, and the next check RETRY_MS after this one (?2), or none
// once this was the MAX_CHECKS-th (?3; stop_reason 'exhausted'). A game's
// first check creates its row. Also fenced on no stop yet, so a stop a press
// wrote meanwhile stays.
export const ATTEMPT_SQL = `INSERT INTO game_finals (contest_id, final, attempts, next_check_at, stop_reason)
  SELECT ?1, 0, 1, CASE WHEN 1 >= ?3 THEN NULL ELSE ?2 END, CASE WHEN 1 >= ?3 THEN 'exhausted' END
  WHERE EXISTS (SELECT 1 FROM games WHERE contest_id = ?1)
  ON CONFLICT (contest_id) DO UPDATE SET
    attempts = game_finals.attempts + 1,
    next_check_at = CASE WHEN game_finals.attempts + 1 >= ?3 THEN NULL ELSE ?2 END,
    stop_reason = CASE WHEN game_finals.attempts + 1 >= ?3 THEN 'exhausted' END
  WHERE game_finals.final = 0 AND game_finals.stop_reason IS NULL`;

// MaxPreps deleted the contest, its only form of a canceled or rescheduled
// game: no more checks (stop_reason 'deleted'). ?2 is the attempts it adds:
// 1 from a check, 0 from a press.
export const DELETED_SQL = `INSERT INTO game_finals (contest_id, final, attempts, next_check_at, stop_reason)
  SELECT ?1, 0, ?2, NULL, 'deleted'
  WHERE EXISTS (SELECT 1 FROM games WHERE contest_id = ?1)
  ON CONFLICT (contest_id) DO UPDATE SET
    attempts = game_finals.attempts + ?2, next_check_at = NULL, stop_reason = 'deleted'
  WHERE game_finals.final = 0 AND game_finals.stop_reason IS NOT 'deleted'`;

// ---------------------------------------------------------------------------
// finals_log: the check's lease, the presses' limits, the breaker's trips
// and the buildId a finals fetch had to re-resolve.

// The newest buildId known: of the latest run, or one a finals fetch had to
// re-resolve since (finals_log.build_id is set only then), by start time.
// Only finals_log rows newer than that run can win, so the lookup seeks
// idx_finals_log_started from the run's start instead of reading the log.
export const KNOWN_BUILD_ID_SQL = `WITH r AS (
    SELECT build_id, started_at FROM runs WHERE build_id IS NOT NULL AND build_id <> ''
    ORDER BY started_at DESC LIMIT 1
  )
  SELECT build_id FROM (
    SELECT build_id, started_at FROM r
    UNION ALL
    SELECT build_id, started_at FROM finals_log
    WHERE kind IN ('check', 'fetch') AND started_at > COALESCE((SELECT started_at FROM r), '')
      AND build_id IS NOT NULL AND build_id <> ''
  ) ORDER BY started_at DESC LIMIT 1`;

// The check's lease: its finals_log row, inserted only while no other check
// that started within LEASE_MS (?2) is still running.
const CLAIM_CHECK_SQL = `INSERT INTO finals_log (kind, started_at, status)
  SELECT 'check', ?1, 'running'
  WHERE NOT EXISTS (SELECT 1 FROM finals_log WHERE kind = 'check' AND status = 'running' AND started_at > ?2)
  RETURNING id`;

// Housekeeping at the start of every finals tick: rows of checks and
// presses that died while running (started LEASE_MS before ?2, and after
// ?3, a day back: every hourly tick runs this, so older rows were marked
// already, and the bound keeps the update on the index) are marked failed,
// and rows past LOG_KEEP_MS are pruned.
const FAIL_STALE_SQL = `UPDATE finals_log SET status = 'failed', finished_at = ?1,
    notes = COALESCE(notes || '; ', '') || 'still running 10 minutes after it started; marked failed'
  WHERE kind IN ('check', 'fetch') AND started_at <= ?2 AND started_at > ?3 AND status = 'running'`;
const PRUNE_LOG_SQL = "DELETE FROM finals_log WHERE kind IN ('check', 'fetch') AND started_at < ?1";

// Closes a running row; build_id only when this one re-resolved it.
const CLOSE_LOG_SQL = `UPDATE finals_log SET status = ?2, finished_at = ?3, pages = ?4, finals = ?5, notes = ?6,
    build_id = COALESCE(?7, build_id)
  WHERE id = ?1 AND status = 'running'`;

function closeLog(
  db: D1Database,
  id: number,
  c: { status: string; finishedIso: string; pages: number; finals: number; notes: string; buildId: string | null },
): D1PreparedStatement {
  return db.prepare(CLOSE_LOG_SQL).bind(id, c.status, c.finishedIso, c.pages, c.finals, c.notes, c.buildId);
}

// ---------------------------------------------------------------------------
// Reading schedule pages

// A schedule data route with the cache buster.
export function finalsUrl(buildId: string, teamUrl: string, cbMs: number): string {
  return `${scheduleUrl(buildId, teamUrl)}?cb=${cbMs}`;
}

function usableTeamUrl(url: string | null): url is string {
  if (!url) return false;
  try {
    scheduleUrl("x", url);
    return true;
  } catch {
    return false;
  }
}

// What one schedule page read gave: its contests' results, by id and in
// payload order (the harvest's input, written once the reads are done), and
// its drift lines.
interface ReadPage {
  results: Map<string, ContestResult>;
  all: readonly ContestResult[];
  drift: string[];
}

type PageOutcome =
  | { kind: "ok"; page: ReadPage }
  | { kind: "notFound" }
  | { kind: "blocked"; status: 403 | 429 }
  | { kind: "error"; why: string };

async function readSchedule(env: Env, buildId: string, teamUrl: string, season: SeasonWindow): Promise<PageOutcome> {
  try {
    const res = await proxied(env, finalsUrl(buildId, teamUrl, Date.now()));
    if (res.status === 404) return { kind: "notFound" };
    if (res.status === 403 || res.status === 429) return { kind: "blocked", status: res.status };
    if (!res.ok) return { kind: "error", why: `HTTP ${res.status}` };
    const parsed = parseSchedule(await res.json(), season);
    return {
      kind: "ok",
      page: {
        results: new Map(parsed.results.map((r) => [r.contestId, r])),
        all: parsed.results,
        drift: finalsDrift(parsed.anomalies),
      },
    };
  } catch (err) {
    return { kind: "error", why: String(err) };
  }
}

// ---------------------------------------------------------------------------
// The hourly finals check

// The board's games of the given days that may be due, read as the API
// reads them: the California list (is_ca = 1, both teams rows present) and
// the national list as displayed (is_ca = 0 between two pool teams, the top
// natlCut(date) by NATL_ORDER_SQL), with the filters PATCH_CANDIDATES_SQL
// in engine.ts uses; then only those without a final, either never checked
// (no game_finals row) or with a scheduled check due (no stop, next_check_at
// passed). dueGames decides the rest from the effective kickoff. ?1: a JSON
// array of {day, lim}; ?2: the serving run; ?3: now plus RETRY_SLACK_MS.
export const DUE_SQL = `
WITH d AS (
  SELECT json_extract(value, '$.day') AS day, json_extract(value, '$.lim') AS lim FROM json_each(?1)
),
shown AS (
  SELECT g.contest_id FROM d CROSS JOIN games g
  JOIN teams th ON th.school_id = g.home_id
  JOIN teams ta ON ta.school_id = g.away_id
  WHERE g.date_local = d.day AND g.is_ca = 1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
  UNION ALL
  SELECT contest_id FROM (
    SELECT g.contest_id, d.lim,
           ROW_NUMBER() OVER (PARTITION BY g.date_local ORDER BY ${NATL_ORDER_SQL}) AS rn
    FROM d CROSS JOIN games g
    JOIN teams th ON th.school_id = g.home_id AND th.natl_pool_run >= ?2
    JOIN teams ta ON ta.school_id = g.away_id AND ta.natl_pool_run >= ?2
    WHERE g.date_local = d.day AND g.is_ca = 0 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
  ) WHERE rn <= lim
)
SELECT g.contest_id, g.date_local, g.kickoff_local, g.kickoff_est, g.venue_state, g.home_id, g.away_id,
       th.team_url AS home_url, ta.team_url AS away_url,
       f.contest_id IS NOT NULL AS checked, f.attempts
FROM shown s
JOIN games g ON g.contest_id = s.contest_id
JOIN teams th ON th.school_id = g.home_id
JOIN teams ta ON ta.school_id = g.away_id
LEFT JOIN game_finals f ON f.contest_id = g.contest_id
WHERE f.contest_id IS NULL OR (f.final = 0 AND f.stop_reason IS NULL AND f.next_check_at <= ?3)
ORDER BY g.date_local, g.kickoff_est, g.contest_id`;

export interface DueGame extends KickoffCols {
  contest_id: string;
  home_id: string;
  away_id: string;
  home_url: string | null;
  away_url: string | null;
  // 1 when the game has a game_finals row (it was checked before).
  checked: number;
  attempts: number | null;
  startMs: number;
}

// The games due for a check at nowMs: on the board (DUE_SQL) on today
// (Pacific) or the CHECK_DAYS_BACK days before; a game never checked once
// its effective kickoff is at least FIRST_CHECK_MS and less than
// LAST_CHECK_MS ago, and a checked one whose next check is due, never before
// FIRST_CHECK_MS after kickoff (a kickoff MaxPreps moved later waits for
// it). A game whose kickoff cannot be read is skipped.
export async function dueGames(db: D1Database, nowMs: number): Promise<DueGame[]> {
  const serving = await db
    .prepare("SELECT run_id FROM runs WHERE status = 'done' ORDER BY run_id DESC LIMIT 1")
    .first<{ run_id: number }>();
  if (!serving) return [];
  const today = todayPt(nowMs);
  const days = Array.from({ length: CHECK_DAYS_BACK + 1 }, (_, i) => {
    const day = addDays(today, -i);
    return { day, lim: natlCut(day) };
  });
  const rows = await db
    .prepare(DUE_SQL)
    .bind(JSON.stringify(days), serving.run_id, iso(nowMs + RETRY_SLACK_MS))
    .all<Omit<DueGame, "startMs">>();
  const due: DueGame[] = [];
  for (const r of rows.results) {
    const startMs = effectiveKickoffMs(r);
    if (startMs === null || nowMs < startMs + FIRST_CHECK_MS) continue;
    if (r.checked !== 1 && nowMs >= startMs + LAST_CHECK_MS) continue;
    due.push({ ...r, startMs });
  }
  return due;
}

// One schedule page the check fetches, and every due game its team plays
// in: the payload answers each of them.
export interface CheckPage {
  schoolId: string;
  teamUrl: string;
  games: DueGame[];
}

// Which teams' pages to fetch: a greedy set cover over the due games (the
// team that answers the most games not yet covered first; on a tie the team
// seen first in the due list, home before away, as the button reads the
// home team's page first), at most maxPages pages. left: due games no page
// covered because of the cap; unreachable: due games with no usable team
// page.
export function coverTeams(
  due: readonly DueGame[],
  maxPages: number,
): { pages: CheckPage[]; left: DueGame[]; unreachable: DueGame[] } {
  const teams = new Map<string, { url: string; games: DueGame[] }>();
  const reachable = new Set<string>();
  for (const g of due) {
    for (const [id, url] of [
      [g.home_id, g.home_url],
      [g.away_id, g.away_url],
    ] as const) {
      if (!usableTeamUrl(url)) continue;
      const t = teams.get(id) ?? { url, games: [] };
      t.games.push(g);
      teams.set(id, t);
      reachable.add(g.contest_id);
    }
  }
  const uncovered = new Set(reachable);
  const pages: CheckPage[] = [];
  while (uncovered.size > 0 && pages.length < maxPages) {
    let best: string | null = null;
    let bestCount = 0;
    for (const [id, t] of teams) {
      const n = t.games.filter((g) => uncovered.has(g.contest_id)).length;
      if (n > bestCount) {
        best = id;
        bestCount = n;
      }
    }
    if (best === null) break;
    const t = teams.get(best)!;
    teams.delete(best);
    for (const g of t.games) uncovered.delete(g.contest_id);
    pages.push({ schoolId: best, teamUrl: t.url, games: t.games });
  }
  return {
    pages,
    left: due.filter((g) => uncovered.has(g.contest_id)),
    unreachable: due.filter((g) => !reachable.has(g.contest_id)),
  };
}

// The pages to read for the due games that a 404 left without an answer:
// for each game on a page that 404ed and on no page that was read, its
// other team's page, one per team, unless that team's page was in the plan
// already (read, gone, or not answered this time) or it has none.
export function otherTeamPages(pages: readonly CheckPage[], outcomes: ReadonlyMap<CheckPage, { kind: string }>): CheckPage[] {
  const planned = new Set(pages.map((p) => p.schoolId));
  const answered = new Set<string>();
  for (const p of pages) if (outcomes.get(p)?.kind === "ok") for (const g of p.games) answered.add(g.contest_id);
  const extra = new Map<string, CheckPage>();
  for (const p of pages) {
    if (outcomes.get(p)?.kind !== "notFound") continue;
    for (const g of p.games) {
      if (answered.has(g.contest_id)) continue;
      const [id, url] = g.home_id === p.schoolId ? [g.away_id, g.away_url] : [g.home_id, g.home_url];
      if (planned.has(id) || !usableTeamUrl(url)) continue;
      const t = extra.get(id) ?? { schoolId: id, teamUrl: url, games: [] };
      if (!t.games.includes(g)) t.games.push(g);
      extra.set(id, t);
    }
  }
  return [...extra.values()];
}

// What the pages that list a due game say about it, best first: a final, a
// live game without one, a deleted contest, or nothing (missing).
type Verdict = "final" | "pending" | "deleted" | "missing";
const VERDICT_RANK: Record<Verdict, number> = { missing: 0, deleted: 1, pending: 2, final: 3 };

function verdictOf(r: ContestResult | undefined): Verdict {
  if (!r) return "missing";
  if (r.dead) return "deleted";
  return r.final ? "final" : "pending";
}

interface Blocked {
  n403: number;
  n429: number;
}

const tripped = (b: Blocked) => b.n403 + b.n429 >= BREAKER_THRESHOLD;

// Fetches pages FINALS_CONCURRENCY at a time, starting none after deadline
// or once the refusals reach BREAKER_THRESHOLD. Pages not started are not
// in the result.
async function fetchPages(
  env: Env,
  pages: readonly CheckPage[],
  buildId: string,
  deadlineMs: number,
  blocked: Blocked,
  season: SeasonWindow,
): Promise<Map<CheckPage, PageOutcome>> {
  const out = new Map<CheckPage, PageOutcome>();
  let next = 0;
  const worker = async () => {
    while (next < pages.length && !tripped(blocked) && Date.now() < deadlineMs) {
      const page = pages[next++];
      const o = await readSchedule(env, buildId, page.teamUrl, season);
      if (o.kind === "blocked") {
        if (o.status === 403) blocked.n403++;
        else blocked.n429++;
      }
      out.set(page, o);
    }
  };
  await Promise.all(Array.from({ length: Math.min(FINALS_CONCURRENCY, pages.length) }, worker));
  return out;
}

export interface FinalsReport {
  state: "idle" | "done" | "tripped" | "failed";
  note: string;
  // The check's finals_log row.
  logId?: number;
  due?: number;
  pages?: number;
  fetched?: number;
  // Due games whose final the check found.
  finals?: number;
  // Due games with no final yet, next check in RETRY_MS.
  rescheduled?: number;
  // Due games whose checks stopped: MaxPreps deleted the contest, or the
  // MAX_CHECKS-th check found no final.
  deleted?: number;
  exhausted?: number;
  // Due games beyond MAX_PAGES, for the next check.
  left?: number;
  // Due games whose pages failed or were not started: untouched, so still
  // due at the next check.
  unanswered?: number;
}

// One hourly finals check (cron), or one now (admin, /admin/finals). First
// the log's housekeeping (FAIL_STALE_SQL, PRUNE_LOG_SQL), on every tick, so
// the log stays about LOG_KEEP_MS long even through weeks with nothing due.
// Then it exits, writing nothing more, when migration 0006 is missing (it
// writes nothing at all then), while a full or patch run is live and worked
// (those runs store the finals they parse), during the circuit breaker's
// cooldown (cron only: an admin check ignores it, as admin runs do), when
// nothing is due, or when another check holds the lease. Otherwise it claims
// the lease (its finals_log row), fetches the pages of a set cover of the
// due games through the Fetcher DO, stores every final they carry, schedules
// or stops the due games they answer, and closes its row with the counts. It
// writes only game_finals and finals_log.
export async function finalsTick(
  env: Env,
  trigger: "cron" | "admin",
  nowMs: number = Date.now(),
): Promise<FinalsReport> {
  const db = env.DB;
  if (!(await hasTable(db, "game_finals")) || !(await hasTable(db, "finals_log"))) {
    return { state: "idle", note: "migration 0006 is not applied; no finals check" };
  }
  const nowIso = iso(nowMs);
  await db.batch([
    db.prepare(FAIL_STALE_SQL).bind(nowIso, iso(nowMs - LEASE_MS), iso(nowMs - DAY)),
    db.prepare(PRUNE_LOG_SQL).bind(iso(nowMs - LOG_KEEP_MS)),
  ]);
  const live = await liveRun(db, nowMs);
  if (live) {
    return { state: "idle", note: `${live.status} run ${live.run_id} is live and stores the finals it parses; no finals check` };
  }
  if (trigger === "cron") {
    const cooling = await breakerCooldown(db, nowMs);
    if (cooling) return { state: "idle", note: cooling.note };
  }
  const due = await dueGames(db, nowMs);
  if (due.length === 0) return { state: "idle", note: "no game is due for a finals check" };
  const plan = coverTeams(due, MAX_PAGES);
  if (plan.pages.length === 0) {
    return { state: "idle", due: due.length, note: `${due.length} game(s) due, none with a team page to fetch` };
  }
  const lease = await db
    .prepare(CLAIM_CHECK_SQL)
    .bind(nowIso, iso(nowMs - LEASE_MS))
    .first<{ id: number }>();
  if (!lease) return { state: "idle", due: due.length, note: "another finals check is running" };
  const t0 = Date.now();
  const finishedIso = () => iso(nowMs + (Date.now() - t0));
  try {
    return await runCheck(env, lease.id, due, plan, nowMs, t0, finishedIso);
  } catch (err) {
    const note = `finals check failed: ${String(err)}`;
    await closeLog(db, lease.id, { status: "failed", finishedIso: finishedIso(), pages: 0, finals: 0, notes: note, buildId: null })
      .run()
      .catch(() => undefined);
    console.log(note);
    return { state: "failed", logId: lease.id, due: due.length, note };
  }
}

async function runCheck(
  env: Env,
  logId: number,
  due: DueGame[],
  plan: ReturnType<typeof coverTeams>,
  nowMs: number,
  t0: number,
  finishedIso: () => string,
): Promise<FinalsReport> {
  const db = env.DB;
  const nowIso = iso(nowMs);
  const season = seasonWindow(todayEt(nowMs));
  const deadline = t0 + CHECK_BUDGET_MS;
  let buildId = (await db.prepare(KNOWN_BUILD_ID_SQL).first<{ build_id: string }>())?.build_id ?? null;
  let resolved: string | null = null;
  if (buildId === null) {
    buildId = await resolveBuildId(env);
    resolved = buildId;
  }
  // Whether buildId is known to be MaxPreps' current one (resolved during
  // this check), so that a 404 on it means the page itself is gone.
  let current = resolved !== null;
  const blocked: Blocked = { n403: 0, n429: 0 };
  const outcomes = await fetchPages(env, plan.pages, buildId, deadline, blocked, season);
  // A 404 usually means MaxPreps deployed and the buildId rotated: resolve
  // it once and retry those pages once on the new id, if the budget allows.
  const missed = plan.pages.filter((p) => outcomes.get(p)?.kind === "notFound");
  if (missed.length > 0 && resolved === null && !tripped(blocked) && Date.now() < deadline) {
    try {
      const fresh = await resolveBuildId(env);
      current = true;
      if (fresh !== buildId) {
        buildId = fresh;
        resolved = fresh;
        for (const [p, o] of await fetchPages(env, missed, fresh, deadline, blocked, season)) outcomes.set(p, o);
      }
    } catch (err) {
      console.log(`finals check: buildId re-resolve failed: ${String(err)}`);
    }
  }
  // A page that 404s on the current buildId is gone (the school's page
  // moved since a sweep stored its url): the due games it was to answer are
  // read from their other team's page instead, once, as the button does
  // (MAX_FALLBACK_PAGES at most; the rest wait for the next check).
  const fallback = current ? otherTeamPages(plan.pages, outcomes).slice(0, MAX_FALLBACK_PAGES) : [];
  if (fallback.length > 0 && !tripped(blocked) && Date.now() < deadline) {
    for (const [p, o] of await fetchPages(env, fallback, buildId, deadline, blocked, season)) outcomes.set(p, o);
  }
  const pages = [...plan.pages, ...fallback];

  // Every final the fetched pages carry, harvest first (each written with
  // the time it is written, as of the check's start: its reads are
  // cache-busted), then each answered due game's verdict from the pages that
  // list it (either team's), best first.
  const statements: BatchItem[] = [];
  const drift: string[] = [];
  const verdicts = new Map<string, Verdict>();
  let fetched = 0;
  for (const p of pages) {
    const o = outcomes.get(p);
    if (o?.kind !== "ok") continue;
    fetched++;
    statements.push(harvestItem(db, o.page.all, nowIso, finishedIso));
    drift.push(...o.page.drift);
    for (const g of p.games) {
      const v = verdictOf(o.page.results.get(g.contest_id));
      const was = verdicts.get(g.contest_id);
      if (was === undefined || VERDICT_RANK[v] > VERDICT_RANK[was]) verdicts.set(g.contest_id, v);
    }
  }
  // A due game with no page left to read it from (each of its teams' pages
  // gone on the current buildId) counts as a check that found no final, so
  // it follows the 6-hour cadence and stops after MAX_CHECKS instead of
  // being read again every hour until it ages out.
  let pageless = 0;
  if (current) {
    const gone = new Set(pages.filter((p) => outcomes.get(p)?.kind === "notFound").map((p) => p.schoolId));
    for (const g of due) {
      if (verdicts.has(g.contest_id)) continue;
      const teams = [
        [g.home_id, g.home_url],
        [g.away_id, g.away_url],
      ].filter(([, url]) => usableTeamUrl(url));
      if (teams.length > 0 && teams.every(([id]) => gone.has(id as string))) {
        verdicts.set(g.contest_id, "missing");
        pageless++;
      }
    }
  }
  const nextIso = iso(nowMs + RETRY_MS);
  let finals = 0;
  let rescheduled = 0;
  let deleted = 0;
  let exhausted = 0;
  for (const g of due) {
    const v = verdicts.get(g.contest_id);
    // Not answered (its pages failed, or were not started): untouched.
    if (v === undefined) continue;
    if (v === "final") {
      finals++;
    } else if (v === "deleted") {
      deleted++;
      statements.push(db.prepare(DELETED_SQL).bind(g.contest_id, 1));
    } else {
      if ((g.attempts ?? 0) + 1 >= MAX_CHECKS) exhausted++;
      else rescheduled++;
      statements.push(db.prepare(ATTEMPT_SQL).bind(g.contest_id, nextIso, MAX_CHECKS));
    }
  }
  await runBatch(db, statements);
  if (drift.length > 0) console.log(`finals check ${logId} drift:`, drift.slice(0, 20));

  const count = (kind: PageOutcome["kind"]) => pages.filter((p) => outcomes.get(p)?.kind === kind).length;
  const unstarted = pages.filter((p) => !outcomes.has(p)).length;
  const unanswered = due.length - verdicts.size - plan.left.length - plan.unreachable.length;
  const first = due.filter((g) => g.checked !== 1).length;
  const failedPages = pages.length - fetched;
  const isTripped = tripped(blocked);
  const notes = [
    `due ${due.length} (${first} first checks, ${due.length - first} retries)`,
    `fetched ${fetched} of ${pages.length} pages` +
      (failedPages > 0
        ? ` (${count("notFound")} not found, ${count("blocked")} refused, ${count("error")} failed, ${unstarted} not started)`
        : ""),
    ...(fallback.length > 0 ? [`${fallback.length} of them the other team's, for games whose page is gone`] : []),
    `finals ${finals}`,
    `no final yet ${rescheduled} (next check in ${RETRY_MS / HOUR}h)`,
    ...(pageless > 0 ? [`${pageless} with every team page gone (404), counted as checks without a final`] : []),
    `stopped ${deleted} deleted, ${exhausted} after ${MAX_CHECKS} checks`,
    `${plan.left.length} left for the next check (cap ${MAX_PAGES} pages)`,
    ...(unanswered > 0 ? [`${unanswered} unanswered`] : []),
    ...(plan.unreachable.length > 0 ? [`${plan.unreachable.length} without a team page`] : []),
    ...(resolved ? [`buildId re-resolved to ${resolved}`] : []),
    ...(isTripped
      ? [`circuit breaker: ${blocked.n403} x 403, ${blocked.n429} x 429; cron ticks idle for ${BREAKER_COOLDOWN_MS / HOUR}h`]
      : []),
  ].join("; ");
  await closeLog(db, logId, {
    status: isTripped ? "tripped" : "done",
    finishedIso: finishedIso(),
    pages: fetched,
    finals,
    notes,
    buildId: resolved,
  }).run();
  console.log(`finals check ${logId}: ${notes}`);
  return {
    state: isTripped ? "tripped" : "done",
    note: notes,
    logId,
    due: due.length,
    pages: pages.length,
    fetched,
    finals,
    rescheduled,
    deleted,
    exhausted,
    left: plan.left.length,
    unanswered,
  };
}

// ---------------------------------------------------------------------------
// The Fetch final button: POST /api/finals/fetch with {"contestId": "..."}.

// The game with its teams' pages and its stored final (game_finals as
// StoredFinalCols). A function, not a constant: engine.ts imports this
// module and api.ts imports engine.ts, so whichever of them loads first
// runs this module's top level before api.ts has defined storedFinalSql.
// Nothing at this module's top level may read an import from api.ts or
// engine.ts.
const pressGameSql = () => `SELECT g.contest_id, g.date_local, g.kickoff_local, g.kickoff_est, g.venue_state,
    g.home_id, g.away_id, th.team_url AS home_url, ta.team_url AS away_url, ${storedFinalSql("f")}
  FROM games g
  LEFT JOIN teams th ON th.school_id = g.home_id
  LEFT JOIN teams ta ON ta.school_id = g.away_id
  LEFT JOIN game_finals f ON f.contest_id = g.contest_id
  WHERE g.contest_id = ?1`;

type PressGame = KickoffCols &
  StoredFinalCols & { contest_id: string; home_id: string; away_id: string; home_url: string | null; away_url: string | null };

// The press limits, claimed atomically: the press's finals_log row is
// inserted only when this game had no press in the last GAME_PRESS_MS (?3)
// and fewer than PRESS_LIMIT (?5) presses passed in the last
// PRESS_WINDOW_MS (?4). A press that is refused writes nothing.
const CLAIM_PRESS_SQL = `INSERT INTO finals_log (kind, contest_id, started_at, status)
  SELECT 'fetch', ?1, ?2, 'running'
  WHERE NOT EXISTS (SELECT 1 FROM finals_log WHERE kind = 'fetch' AND contest_id = ?1 AND started_at > ?3)
    AND (SELECT COUNT(*) FROM finals_log WHERE kind = 'fetch' AND started_at > ?4) < ?5
  RETURNING id`;

// Why a press was refused, for its retryAt.
const PRESS_LIMITS_SQL = `SELECT
    (SELECT MAX(started_at) FROM finals_log WHERE kind = 'fetch' AND contest_id = ?1 AND started_at > ?2) AS game_last,
    (SELECT COUNT(*) FROM finals_log WHERE kind = 'fetch' AND started_at > ?3) AS recent,
    (SELECT MIN(started_at) FROM finals_log WHERE kind = 'fetch' AND started_at > ?3) AS oldest`;

// Closes a press MaxPreps refused (403 or 429) as 'blocked', or as
// 'tripped' when it makes BREAKER_THRESHOLD (?7) refused presses within
// BLOCKED_WINDOW_MS (?6): that starts the breaker's cooldown for every
// MaxPreps fetch (sweeps, patches, checks and presses).
const CLOSE_BLOCKED_SQL = `UPDATE finals_log SET finished_at = ?2, pages = ?3, notes = ?4, build_id = COALESCE(?5, build_id),
    status = CASE WHEN (SELECT COUNT(*) FROM finals_log WHERE kind = 'fetch' AND status IN ('blocked', 'tripped')
                        AND started_at > ?6) + 1 >= ?7 THEN 'tripped' ELSE 'blocked' END
  WHERE id = ?1 AND status = 'running'
  RETURNING status`;

// "pregame", "in progress" or "no result" for a live contest without a
// final (state 5, and a state the parser did not read as a final), or
// "missing" when no page read lists it.
function gameStateOf(r: ContestResult | undefined): string {
  if (!r) return "missing";
  if (r.state === CONTEST_STATE.pregame) return "pregame";
  if (r.state === CONTEST_STATE.inProgress) return "in progress";
  return "no result";
}

async function refusedPress(db: D1Database, contestId: string, nowMs: number): Promise<Response> {
  const r = await db
    .prepare(PRESS_LIMITS_SQL)
    .bind(contestId, iso(nowMs - GAME_PRESS_MS), iso(nowMs - PRESS_WINDOW_MS))
    .first<{ game_last: string | null; recent: number; oldest: string | null }>();
  const gameAt = r?.game_last ? Date.parse(r.game_last) + GAME_PRESS_MS : null;
  const allAt = r && r.recent >= PRESS_LIMIT && r.oldest ? Date.parse(r.oldest) + PRESS_WINDOW_MS : null;
  // With both limits reached, the later time is the first a press can pass.
  const limit = gameAt !== null && (allAt === null || gameAt >= allAt) ? "game" : "all";
  // Neither found means both windows just passed: try again now.
  const at = (limit === "game" ? gameAt : allAt) ?? nowMs;
  return json(
    {
      error:
        limit === "game"
          ? `this game was fetched in the last ${GAME_PRESS_MS / MINUTE} minutes`
          : `the fetch limit (${PRESS_LIMIT} every ${PRESS_WINDOW_MS / MINUTE} minutes) is used up`,
      retryAt: iso(at),
      limit,
    },
    429,
    NO_STORE,
  );
}

// The press, in order: the body; the game (404); a stored final on the
// board's teams is answered at once, without a fetch and without using the
// limits; a game that has not started is refused (409); the breaker's
// cooldown refuses it (503 with retryAt); the limits are claimed (429 with
// retryAt and which limit); then one team's schedule page is read (the home
// team's, else the away team's; the other team's only when the first
// payload does not list the contest), every final in it is stored, and the
// answer is the game's final, "pending" with what MaxPreps says, or
// "deleted" (which also stops the game's scheduled checks). A press
// MaxPreps refuses answers 503; an unreachable MaxPreps 502. It writes only
// game_finals and finals_log.
export async function fetchFinal(env: Env, req: Request, nowMs: number = Date.now()): Promise<Response> {
  const body = await readJsonObject(req, FETCH_BODY_MAX, '{"contestId": "..."}');
  if (body instanceof Response) return body;
  const contestId = body.contestId;
  if (typeof contestId !== "string" || !MARK_ID_RE.test(contestId)) {
    return json({ error: "bad contestId" }, 400, NO_STORE);
  }
  const db = env.DB;
  let game: PressGame | null;
  try {
    game = await db.prepare(pressGameSql()).bind(contestId).first<PressGame>();
  } catch (err) {
    if (!/no such table: game_finals/.test(String(err))) throw err;
    return json({ error: "finals are not set up yet (migration 0006)" }, 503, NO_STORE);
  }
  if (!game) return json({ error: "unknown contestId" }, 404, NO_STORE);
  const stored = finalJson(game.away_id, game.home_id, game);
  if (stored) return json({ contestId, state: "final", final: stored }, 200, NO_STORE);
  const startMs = effectiveKickoffMs(game);
  if (startMs === null || nowMs < startMs) {
    return json(
      { error: "the game has not started yet", startsAt: startMs === null ? game.kickoff_est : iso(startMs) },
      409,
      NO_STORE,
    );
  }
  const cooling = await breakerCooldown(db, nowMs);
  if (cooling) {
    return json(
      { error: "MaxPreps refused recent requests, so fetching is paused", retryAt: iso(cooling.untilMs) },
      503,
      NO_STORE,
    );
  }
  const nowIso = iso(nowMs);
  const claim = await db
    .prepare(CLAIM_PRESS_SQL)
    .bind(contestId, nowIso, iso(nowMs - GAME_PRESS_MS), iso(nowMs - PRESS_WINDOW_MS), PRESS_LIMIT)
    .first<{ id: number }>();
  if (!claim) return refusedPress(db, contestId, nowMs);
  const t0 = Date.now();
  const finishedIso = () => iso(nowMs + (Date.now() - t0));
  try {
    return await runPress(env, claim.id, game, nowMs, finishedIso);
  } catch (err) {
    const note = `fetch failed: ${String(err)}`;
    await closeLog(db, claim.id, { status: "failed", finishedIso: finishedIso(), pages: 0, finals: 0, notes: note, buildId: null })
      .run()
      .catch(() => undefined);
    return json({ error: note }, 500, NO_STORE);
  }
}

async function runPress(
  env: Env,
  logId: number,
  game: PressGame,
  nowMs: number,
  finishedIso: () => string,
): Promise<Response> {
  const db = env.DB;
  const contestId = game.contest_id;
  const nowIso = iso(nowMs);
  const season = seasonWindow(todayEt(nowMs));
  const close = (status: string, pages: number, finals: number, notes: string, buildId: string | null) =>
    closeLog(db, logId, { status, finishedIso: finishedIso(), pages, finals, notes, buildId });
  const unreachable = async (why: string, statements: BatchItem[] = [], pages = 0, buildId: string | null = null) => {
    await runBatch(db, [...statements, close("failed", pages, 0, why, buildId)]);
    return json({ error: `MaxPreps could not be reached: ${why}` }, 502, NO_STORE);
  };

  let buildId = (await db.prepare(KNOWN_BUILD_ID_SQL).first<{ build_id: string }>())?.build_id ?? null;
  let resolved: string | null = null;
  let reResolved = false;
  if (buildId === null) {
    try {
      buildId = await resolveBuildId(env);
    } catch (err) {
      return unreachable(`no buildId (${String(err)})`);
    }
    resolved = buildId;
    reResolved = true;
  }
  const teams = (
    [
      [game.home_id, game.home_url],
      [game.away_id, game.away_url],
    ] as const
  ).filter((t): t is readonly [string, string] => usableTeamUrl(t[1]));
  if (teams.length === 0) return unreachable("neither team has a schedule page");

  // The finals of every page read, each written with the time it is
  // written, as of the press's start (its reads are cache-busted).
  const statements: BatchItem[] = [];
  const drift: string[] = [];
  let pages = 0;
  let found: ContestResult | undefined;
  for (const [, teamUrl] of teams) {
    let o = await readSchedule(env, buildId, teamUrl, season);
    if (o.kind === "notFound" && !reResolved) {
      // As in the check: a 404 usually means a rotated buildId; resolve it
      // once and read this page again on the new one.
      reResolved = true;
      try {
        const fresh = await resolveBuildId(env);
        if (fresh !== buildId) {
          buildId = fresh;
          resolved = fresh;
          o = await readSchedule(env, buildId, teamUrl, season);
        }
      } catch (err) {
        console.log(`finals fetch: buildId re-resolve failed: ${String(err)}`);
      }
    }
    if (o.kind === "blocked") {
      // Finals the pages read before the refusal carried are kept.
      await runBatch(db, statements);
      const notes = `MaxPreps refused the page (HTTP ${o.status})`;
      const finished = finishedIso();
      const row = await db
        .prepare(CLOSE_BLOCKED_SQL)
        .bind(logId, finished, pages, notes, resolved, iso(nowMs - BLOCKED_WINDOW_MS), BREAKER_THRESHOLD)
        .first<{ status: string }>();
      if (row?.status === "tripped") {
        return json(
          {
            error:
              `MaxPreps refused this fetch (HTTP ${o.status}), the ${BREAKER_THRESHOLD}th refused fetch in ` +
              `${BLOCKED_WINDOW_MS / MINUTE} minutes, so fetching is paused`,
            retryAt: iso(Date.parse(finished) + BREAKER_COOLDOWN_MS),
          },
          503,
          NO_STORE,
        );
      }
      return json({ error: `MaxPreps refused this fetch (HTTP ${o.status})` }, 503, NO_STORE);
    }
    if (o.kind === "error") return unreachable(o.why, statements, pages, resolved);
    // This team's page is gone: the other team's may still list the game.
    if (o.kind === "notFound") continue;
    pages++;
    statements.push(harvestItem(db, o.page.all, nowIso, finishedIso));
    drift.push(...o.page.drift);
    found = o.page.results.get(contestId);
    if (found) break;
  }
  if (pages === 0) return unreachable("no schedule page for either team (HTTP 404)", statements, pages, resolved);
  if (drift.length > 0) console.log(`finals fetch ${logId} drift:`, drift.slice(0, 20));

  const verdict = verdictOf(found);
  if (verdict === "deleted") statements.push(db.prepare(DELETED_SQL).bind(contestId, 0));
  const gameState = verdict === "final" || verdict === "deleted" ? null : gameStateOf(found);
  const notes = `read ${pages} page(s); ${verdict === "pending" || verdict === "missing" ? `no final (${gameState})` : verdict}` +
    (resolved ? `; buildId re-resolved to ${resolved}` : "");
  await runBatch(db, [...statements, close("done", pages, verdict === "final" ? 1 : 0, notes, resolved)]);

  if (verdict === "final") {
    // What the board now shows: the stored final on its own teams (null if
    // MaxPreps' final names other teams than the games row).
    const row = await db
      .prepare(`SELECT ${storedFinalSql("f")} FROM game_finals f WHERE f.contest_id = ?1`)
      .bind(contestId)
      .first<StoredFinalCols>();
    const final: FinalJson | null = row ? finalJson(game.away_id, game.home_id, row) : null;
    return json({ contestId, state: "final", final }, 200, NO_STORE);
  }
  if (verdict === "deleted") return json({ contestId, state: "deleted", final: null }, 200, NO_STORE);
  return json({ contestId, state: "pending", final: null, gameState }, 200, NO_STORE);
}
