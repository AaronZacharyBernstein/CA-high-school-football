// MaxPreps scraping config, URL builders, and pure parsers. Everything here
// is runtime-agnostic so it can be fixture-tested outside the worker.
//
// Positional index maps below were validated empirically on 2026-08-07 and
// re-verified against live data on 2026-08-09 (see fixtures/RECON.md).

import { ET_ZONE, knownZone, toEtIso, tzForVenue } from "./util";

export const ORIGIN = "https://www.maxpreps.com";

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

// Cheap page whose HTML embeds the current Next.js buildId.
export const BUILD_ID_SOURCE_URL = `${ORIGIN}/pa/football/rankings/1/`;

// MaxPreps' CDN caches that HTML per edge (X-Cache ... HIT, Age in minutes)
// despite cache-control: no-store, so right after a MaxPreps deploy an edge
// can keep serving the retired buildId. On 2026-09-25 the Fetcher DO's edge
// did so for about 20 minutes while other edges had the new one, and every
// data route 404'd. A unique query string misses every cache tier (probed
// live: MISS, MISS, MISS, Age 0); no-cache request headers alone still HIT.
export function buildIdSourceUrl(nowMs: number): string {
  return `${BUILD_ID_SOURCE_URL}?cb=${nowMs}`;
}

// Sent with the buildId lookup and forwarded upstream by the Fetcher DO.
// MaxPreps' CDN ignores them (the query string does the bypassing); they
// cover any cache on the path that does honor them.
export const NO_CACHE_HEADERS: Record<string, string> = {
  "cache-control": "no-cache",
  pragma: "no-cache",
};

// The id is embedded in a JSON-escaped context, so a greedy [^"]+ capture
// picks up a trailing escape sequence. Constrain to the id's alphabet.
const BUILD_ID_RE = /"buildId":"([a-zA-Z0-9._-]+)/;

export function extractBuildId(html: string): string | null {
  return BUILD_ID_RE.exec(html)?.[1] ?? null;
}

// 49 states plus DC. Alaska is excluded entirely.
export const STATE_SLUGS = [
  "al", "ar", "az", "ca", "co", "ct", "dc", "de", "fl", "ga",
  "hi", "ia", "id", "il", "in", "ks", "ky", "la", "ma", "md",
  "me", "mi", "mn", "mo", "ms", "mt", "nc", "nd", "ne", "nh",
  "nj", "nm", "nv", "ny", "oh", "ok", "or", "pa", "ri", "sc",
  "sd", "tn", "tx", "ut", "va", "vt", "wa", "wi", "wv", "wy",
] as const;

// Rankings pages are 25 rows each.
export const PAGE_SIZE = 25;
export const NATL_PAGES = 4;

// ---------------------------------------------------------------------------
// California-first crawl shape (docs/ca-focus-report.md, B.2 and G Phase 3).

// Lists read in full. California is the CA scope; Nevada's list carries the
// four NIAA California schools (Truckee, Needles, North Tahoe, South Tahoe)
// with stateCode CA, plus the ratings of the Nevada opponents CA teams play
// most. The engine reads page 1, then every page its totalCount implies.
export const FULL_LIST_SLUGS = ["ca", "nv"] as const;

export function isFullListSlug(slug: string): boolean {
  return (FULL_LIST_SLUGS as readonly string[]).includes(slug);
}

// Pages needed to read a whole list. Read the count from page 1 so list
// growth is picked up automatically. Never derive a rank cutoff from it:
// ranks can skip (California's run 1 to 1,053 for 1,052 teams), so a
// rank <= totalCount cut drops the last team.
export function pagesForTotal(totalCount: number): number {
  return Math.max(0, Math.ceil(totalCount / PAGE_SIZE));
}

// The national pool is the top N non-California teams by rating, recomputed
// every sweep. It widens from November 1 so the thinner late-season Fridays
// stay exact (report C.4), through the end of the season window.
export const NATL_POOL_SIZE = 350;
export const NATL_POOL_SIZE_LATE = 500;

export function natlPoolSize(etDate: string): number {
  const month = etDate.slice(5, 7);
  return month === "11" || month === "12" || month === "01" ? NATL_POOL_SIZE_LATE : NATL_POOL_SIZE;
}

export function stateRankingsUrl(buildId: string, slug: string, page: number): string {
  return `${ORIGIN}/_next/data/${buildId}/${slug}/football/rankings/${page}/.json`;
}

export function natlRankingsUrl(buildId: string, page: number): string {
  return `${ORIGIN}/_next/data/${buildId}/football/rankings/${page}/.json`;
}

export function scheduleUrl(buildId: string, teamLink: string): string {
  const path = new URL(teamLink).pathname.replace(/\/+$/, "");
  return `${ORIGIN}/_next/data/${buildId}${path}/schedule/.json`;
}

export interface RankingQueueItem {
  kind: "state" | "natl";
  slug: string | null;
  page: number;
  url: string;
}

// The 54 ranking fetches that seed a run: page 1 of all 50 state lists plus
// the 4 national pages. The engine grows it from there: the rest of the
// full lists (42 more California pages and 3 Nevada pages today, read from
// page 1's totalCount), then adaptive pages for any other state whose last
// fetched row still rates above the national pool's cut.
export function seedQueueItems(buildId: string): RankingQueueItem[] {
  const items: RankingQueueItem[] = STATE_SLUGS.map((slug) => ({
    kind: "state" as const,
    slug,
    page: 1,
    url: stateRankingsUrl(buildId, slug, 1),
  }));
  for (let page = 1; page <= NATL_PAGES; page++) {
    items.push({ kind: "natl", slug: null, page, url: natlRankingsUrl(buildId, page) });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Rankings parsing

interface RawRankingRow {
  rank: number;
  schoolId: string;
  schoolName: string;
  schoolFormattedName: string;
  stateCode: string;
  overall: string;
  teamLink: string;
  teamSize: number | null;
  rating: number | null;
  schoolMascotUrl: string | null;
}

export interface StateRankRow {
  schoolId: string;
  name: string;
  city: string;
  // The ranking LIST's state, which differs from homeState for border
  // schools (see parseRankingsList).
  state: string;
  // The school's physical state, the row's stateCode. It differs from state
  // for border schools ranked in a neighbor's list, and it is what decides
  // California scope. Null when the row omits it.
  homeState: string | null;
  // Null when the list's rank is not the team's rank in that list; see
  // isForeignOrderRank.
  stateRank: number | null;
  teamSize: number | null;
  rating: number | null;
  record: string;
  teamLink: string;
  mascotUrl: string | null;
}

// "St. Joseph's Prep (Philadelphia, PA)" -> "Philadelphia".
// When the school name equals the city, MaxPreps omits the city and emits
// "Duncanville (TX)"; in every observed case the school name is the city.
export function cityFromFormattedName(formatted: string, schoolName: string): string {
  const paren = /\(([^)]*)\)\s*$/.exec(formatted)?.[1] ?? "";
  const comma = paren.lastIndexOf(",");
  if (comma > 0) return paren.slice(0, comma).trim();
  return schoolName;
}

function rankingsRows(payload: unknown): { rows: RawRankingRow[]; totalCount: number; lastUpdated: string | null } {
  const data = (payload as {
    pageProps?: { rankingsListData?: { rankings?: RawRankingRow[]; totalCount?: number; lastUpdated?: unknown } };
  })?.pageProps?.rankingsListData;
  return {
    rows: data?.rankings ?? [],
    totalCount: data?.totalCount ?? 0,
    lastUpdated: typeof data?.lastUpdated === "string" ? data.lastUpdated : null,
  };
}

// South Tahoe (CA) sits in Nevada's 79-team list at rank 597: its rank in
// California's ordering, whose 1..1,053 run has its single gap at 597. A
// rank past the list's totalCount is that foreign ordering only when the
// school is from another state. A home-state row can legitimately exceed
// totalCount after a gap (Shandon, the last California row, is #1,053 of
// 1,052), so the check never fires on home-state rows.
export function isForeignOrderRank(
  rank: number,
  totalCount: number,
  listState: string,
  homeState: string | null,
): boolean {
  return homeState !== null && homeState !== listState && rank > totalCount;
}

function toRankRow(r: RawRankingRow, listState: string, totalCount: number): StateRankRow {
  const homeState = typeof r.stateCode === "string" && r.stateCode.trim()
    ? r.stateCode.trim().toUpperCase()
    : null;
  return {
    schoolId: r.schoolId,
    name: r.schoolName,
    city: cityFromFormattedName(r.schoolFormattedName ?? "", r.schoolName),
    state: listState,
    homeState,
    stateRank: isForeignOrderRank(r.rank, totalCount, listState, homeState) ? null : r.rank,
    teamSize: typeof r.teamSize === "number" ? r.teamSize : null,
    rating: typeof r.rating === "number" ? r.rating : null,
    record: r.overall ?? "",
    teamLink: r.teamLink,
    mascotUrl: r.schoolMascotUrl ?? null,
  };
}

function usableRows(rows: RawRankingRow[]): RawRankingRow[] {
  return rows.filter((r) => typeof r?.rank === "number" && !!r.schoolId && !!r.teamLink);
}

// Every usable row of one list page, no cutoff: the California-first
// sweep reads whole lists (FULL_LIST_SLUGS) and picks the national pool by
// rating, not rank. DC preseason pages have totalCount 0 and an empty
// array; that parses to zero rows harmlessly. The row's state is the
// RANKING LIST's state, not the school's physical stateCode: border schools
// can be ranked in a neighboring state's list (e.g. Truckee, CA holds a
// Nevada rank), and the board displays the rank's context.
// lastUpdated is the list-level publish stamp (UTC, no offset), which the
// engine keeps for California so each run records which publish it read.
export function parseRankingsList(
  payload: unknown,
  slug: string,
): { rows: StateRankRow[]; totalCount: number; lastUpdated: string | null } {
  const { rows, totalCount, lastUpdated } = rankingsRows(payload);
  const listState = slug.toUpperCase();
  return { rows: usableRows(rows).map((r) => toRankRow(r, listState, totalCount)), totalCount, lastUpdated };
}

export interface NatlRankRow {
  schoolId: string;
  natlRank: number;
}

// National editorial Top 100. A different system from the computer rankings:
// rating and strength are null there, so only rank and identity are read.
export function parseNatlRankings(payload: unknown): NatlRankRow[] {
  const { rows } = rankingsRows(payload);
  return rows
    .filter((r) => typeof r?.rank === "number" && !!r.schoolId)
    .map((r) => ({ schoolId: r.schoolId, natlRank: r.rank }));
}

// The whole editorial list: NATL_PAGES pages of PAGE_SIZE rows.
export const NATL_LIST_SIZE = NATL_PAGES * PAGE_SIZE;

// One national page with its publish stamp, which the daily patch records
// in its notes. MaxPreps publishes the list on Mondays, after the Monday
// sweep, so the patch is what brings a new week's ranks to the board.
export function parseNatlPage(payload: unknown): { rows: NatlRankRow[]; lastUpdated: string | null } {
  return { rows: parseNatlRankings(payload), lastUpdated: rankingsRows(payload).lastUpdated };
}

// ---------------------------------------------------------------------------
// Schedule parsing

// Contest tuple indices (41-slot tuples). The slot names in these comments
// are MaxPreps' own, read off a payload's featuredGameData block (a named
// copy of one contest) on 2026-11-07.
const C_TEAMS = 0;
const C_ID = 1;
// isDeleted: true on exactly the contests whose state code is 1.
const C_IS_DELETED = 3;
// hasResult: true on every final. Dead contests can carry it too, with a
// stale or junk result, so it is only read once a contest is known live.
const C_HAS_RESULT = 4;
const C_KICKOFF = 11;
// contestState, one of CONTEST_STATE.
const C_CONTEST_STATE = 15;
const C_BOX = 18;
const C_TYPE = 21;
// reasonWhyCannotEnterScores. Pregame and deleted contests read
// "ContestState is Pregame." or "ContestState is Deleted." here, which is
// why the parser has taken it as a status since Phase 1, but it is not one:
// finals and in-progress games carry "", a state-restriction sentence (on
// games hosted in AZ, UT, CO or FL) or "Contest is bound to a tournament.".
// It still feeds games.status and the dead check's fallback match.
const C_REASON = 28;

// Team tuple indices (32-slot tuples). t[4] looks like a home/away flag but
// is actually the listing position; t[11] is the reliable isAway flag
// (MaxPreps' homeAwayType: 0 home, 1 away, 2 on both teams at a neutral
// site).
const T_SCHOOL_ID = 1;
// result: "W", "L" or "T" once the game is final, null before.
const T_RESULT = 5;
// score: integer points once the game is final (0 is a real shutout).
const T_SCORE = 6;
// isForfeit: true on the team that forfeited, which is always the loser.
const T_IS_FORFEIT = 8;
const T_IS_AWAY = 11;
const T_LINK = 13;
const T_NAME = 14;
const T_CITY = 15;
const T_STATE = 16;
const T_ZIP = 18;
const T_MASCOT = 20;

type Tuple = unknown[];

// contestState codes (c[15]), checked against MaxPreps' own game pages on
// 2026-11-07. MaxPreps has no canceled or postponed state: a canceled game
// becomes a deleted contest, and a rescheduled one becomes a deleted
// contest plus a new contest id. Any other value is payload drift.
export const CONTEST_STATE = {
  deleted: 1,
  pregame: 2,
  // Live. None of the 9 live contests seen on 2026-11-07 carried a partial
  // score, or any result field at all.
  inProgress: 3,
  final: 4,
  // Kickoff has passed but nobody has reported a score yet.
  noResult: 5,
} as const;

const KNOWN_STATES = new Set<unknown>(Object.values(CONTEST_STATE));

export interface ParsedGame {
  contestId: string;
  dateLocal: string;
  kickoffLocal: string;
  kickoffEt: string;
  homeId: string;
  awayId: string;
  neutral: boolean;
  venueCity: string | null;
  venueState: string | null;
  boxUrl: string | null;
  status: string;
}

// Minimal team rows so games can always join to a teams row, even for
// untracked opponents. Upserts must not clobber ranking-derived columns.
export interface TeamSeen {
  schoolId: string;
  name: string;
  city: string | null;
  state: string | null;
  teamLink: string | null;
  mascotUrl: string | null;
}

// A soft-removed contest (see deadReason). state is the raw c[28] text when
// it has any, else the signal that caught it: "state code 1" or "deleted
// flag".
export interface DeadContest {
  contestId: string;
  state: string;
}

// A final score with the school ids it belongs to. Home and away come from
// assignRoles, the same assignment games rows use, so homeId and awayId
// always equal the games row's home_id and away_id. winnerId is the team
// MaxPreps gives the W, null on a tie. It never comes from comparing
// points: a forfeit posts nominal points (2-0, 1-0, 7-0, even 0-0) or keeps
// an overturned on-field score where the winner has fewer (Golden West W 27
// at Buchanan L 63). forfeitId is the team MaxPreps marks isForfeit. Some
// forfeits carry no flag at all (7 of the 46 the 2026-11-07 research pass
// found) and post a plain 2-0, which is also how MaxPreps' own pages show
// them.
export interface FinalScore {
  awayId: string;
  awayScore: number;
  homeId: string;
  homeScore: number;
  winnerId: string | null;
  forfeitId: string | null;
}

// What one contest says about its result. state is the raw contestState
// code (see CONTEST_STATE), null when it is not an integer. final is set
// only on a valid final (see finalOf), never on a dead contest.
export interface ContestResult {
  contestId: string;
  state: number | null;
  dead: boolean;
  final: FinalScore | null;
}

// Venue-local date bounds (YYYY-MM-DD, inclusive) of the season a sweep
// collects. Kickoffs outside it are junk: prior-season contests (2023 to
// 2025 rows were live on 2026-09-25) and stray summer dates such as
// 2026-06-25. 1900-01-01 "Date is TBA" contests are counted apart, as
// tbaSkips, before this check.
export interface SeasonWindow {
  start: string;
  end: string;
}

// August 1 through January 31. February through July map to the upcoming
// season, so the board looks forward once bowl games are over.
export function seasonWindow(etDate: string): SeasonWindow {
  const year = Number(etDate.slice(0, 4));
  const startYear = etDate.slice(5, 7) === "01" ? year - 1 : year;
  return { start: `${startYear}-08-01`, end: `${startYear + 1}-01-31` };
}

export interface ParsedSchedule {
  games: ParsedGame[];
  teamsSeen: TeamSeen[];
  // Current-season overall record of the team whose schedule page this is.
  // The rankings lists' overall field lags days behind (Hawaii teams still
  // showed 0-0 on 2026-08-12 despite games played Aug 7-8); the schedule
  // payload's standingsData is current, so the engine overwrites the
  // rankings-harvested record with this one. Null when absent or malformed.
  ownerRecord: string | null;
  anomalies: string[];
  // One entry per soft-removed contest (see deadReason). Kept separate from
  // anomalies because these are routine (most schedules carry at least one)
  // and would flood the engine's bounded anomaly log window; the engine
  // logs their count as a single line instead. Patch runs also use the ids
  // to hide board-visible ghosts (the engine's ghost sweep).
  deadSkips: DeadContest[];
  // One entry per contest of type "Game" with a contest id, whatever its
  // date or teams: the season window, undated and placeholder filters decide
  // what the board stores, not whether a played game has a final. Dead
  // contests are listed with final null, and their results are never read.
  results: ContestResult[];
  // Contest ids dropped for a kickoff outside the season window, and for a
  // placeholder or empty team (see isPlaceholderTeam). Routine like
  // deadSkips, so they are counted rather than logged as anomalies.
  dateSkips: string[];
  placeholderSkips: string[];
  // Contest ids MaxPreps has not dated yet, skipped because they cannot be
  // bucketed on a day; counting them keeps newly posted games (playoff
  // brackets especially) visible until a date is set. tbaSkips is the form
  // actually observed: kickoff 1900-01-01 with c[28] "Date is TBA.". The
  // stale leftovers of a game dated in a separate contest (as in the Vista
  // del Lago fixture) are deleted contests, so since 2026-11-07 they count
  // as deadSkips instead; all 5 date-TBA contests in that day's capture of
  // the 1,532 tracked schedules were such leftovers. tbdSkips is a null
  // c[11], which the parser has always tolerated but no payload has shown
  // yet. A non-null kickoff that fails the format check is payload drift
  // and stays an anomaly.
  tbaSkips: string[];
  tbdSkips: string[];
  // Division, league, size and state rank of the team whose schedule page
  // this is, for out-of-state enrichment and 8-man crossover checks. Null
  // when the payload has no teamContext.data block.
  owner: TeamContext | null;
}

export interface TeamContext {
  // teamContext.data.teamId, the same id contests use for the school.
  schoolId: string | null;
  name: string | null;
  // Physical state (stateCode) and zip, which also locate the owner's
  // home games when a contest tuple leaves them blank.
  homeState: string | null;
  zip: string | null;
  // MaxPreps' own tag. It can disagree with the program's schedule: Central
  // West (Fresno) is tagged 8 yet plays an 11-man Division V schedule, so
  // crossover checks go by league and division (isEightManProgram).
  teamSize: number | null;
  // CIF section in California; other states put their association or
  // region here (Arkansas: "Arkansas", Texas: "Division 2").
  section: string | null;
  sectionDivision: string | null;
  stateDivision: string | null;
  league: string | null;
  // Rank in the 11-man state list named by stateRankList ("CA", "NV"),
  // from the rankingsData entry of rankingType 1. A school tagged into a
  // smaller-roster list carries its type-1 rank there instead, marked only
  // by ?teamsize=8 on the entry's canonicalUrl (Florin: California 8-man
  // #83). That rank would read as an 11-man rank and index the wrong
  // rankings page, so it is dropped and both fields are null.
  stateRank: number | null;
  stateRankList: string | null;
}

const CONTEST_STATE_RE = /^ContestState is (\w+)\./;
// "0-1" or "3-2-1" (ties). Anything else (missing block, placeholder text)
// yields null and the rankings-harvested record stands.
const RECORD_RE = /^\d+-\d+(-\d+)?$/;

// pageProps.teamContext.standingsData is the CURRENT season (its sibling
// year field reads "26-27" today). lastYearStandingsData carries the exact
// same overallWinLossTies leaf for the prior season ("9-3" for Campbell on
// 2026-08-12), so the path must anchor on standingsData, never a deep
// key search. Validated live 2026-08-12: Campbell "0-1", Moanalua "1-0".
function ownerRecordFrom(payload: unknown): string | null {
  const rec = (payload as {
    pageProps?: {
      teamContext?: {
        standingsData?: { overallStanding?: { overallWinLossTies?: unknown } };
      };
    };
  })?.pageProps?.teamContext?.standingsData?.overallStanding?.overallWinLossTies;
  return typeof rec === "string" && RECORD_RE.test(rec) ? rec : null;
}

// MaxPreps fills unset text fields with "" and unset ids with all zeros.
const text = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

const STATE_RANKING_TYPE = 1;

// The roster size of the list a rankingsData entry ranks in: the
// canonicalUrl's teamsize query, 11 when absent (as on every 11-man list).
function listTeamSize(canonicalUrl: unknown): number {
  if (typeof canonicalUrl !== "string") return 11;
  const size = /[?&]teamsize=(\d+)/i.exec(canonicalUrl)?.[1];
  return size === undefined ? 11 : Number(size);
}

function teamContextFrom(payload: unknown): TeamContext | null {
  const tc = (payload as {
    pageProps?: { teamContext?: { data?: Record<string, unknown>; rankingsData?: { data?: unknown } } };
  })?.pageProps?.teamContext;
  const d = tc?.data;
  if (!d || typeof d !== "object") return null;
  const rankings = Array.isArray(tc?.rankingsData?.data) ? (tc.rankingsData.data as unknown[]) : [];
  const stateEntry = rankings.find(
    (e): e is { rank: number; contextId?: unknown } =>
      (e as { rankingType?: unknown })?.rankingType === STATE_RANKING_TYPE &&
      typeof (e as { rank?: unknown }).rank === "number" &&
      listTeamSize((e as { canonicalUrl?: unknown }).canonicalUrl) === 11,
  );
  const schoolId = text(d.teamId);
  return {
    schoolId: schoolId && !/^[0-]*$/.test(schoolId) ? schoolId : null,
    name: text(d.schoolName),
    homeState: text(d.stateCode)?.toUpperCase() ?? null,
    zip: text(d.schoolZipCode),
    teamSize: typeof d.teamSize === "number" ? d.teamSize : null,
    section: text(d.sectionName),
    sectionDivision: text(d.sectionDivisionName),
    stateDivision: text(d.stateDivisionName),
    league: text(d.leagueName),
    stateRank: stateEntry?.rank ?? null,
    stateRankList: stateEntry ? text(stateEntry.contextId)?.toUpperCase() ?? null : null,
  };
}

// "8 Man", "8-Man", "Eight Man", as in Florin's "Northern Pacific Athletic
// (8 Man)" league or Sierra's "Division 8 Man".
const EIGHT_MAN_RE = /\b(?:8|eight)[\s-]*man\b/i;

// The crossover rule: a game against an unlisted California school is
// excluded only when that school's own payload puts it in an 8-man league
// or division. teamSize alone is not evidence (see TeamContext.teamSize).
export function isEightManProgram(ctx: TeamContext): boolean {
  return [ctx.league, ctx.sectionDivision, ctx.stateDivision].some(
    (v) => v !== null && EIGHT_MAN_RE.test(v),
  );
}

// Soft-removed contests are not dropped from schedule payloads: they linger
// with full team data, a plausible kickoff and sometimes a stale or junk
// result (Ayala 60 at St. John Bosco 59, a game that never happened), but
// the box URL is null and their game pages 404 or redirect to another
// contest of one of the teams. Canceled and rescheduled games end up the
// same way (see CONTEST_STATE). The primary signal is the state code 1 or
// the isDeleted flag, which agreed on all 1,032 dead contests of the
// 2026-11-07 capture of the 1,532 tracked schedules. Matching c[28] stays
// as a fallback in case those slots drift: it is the original Phase 1 rule
// (case-insensitive, raw string, Canceled included though never seen), and
// it misses dead contests whose c[28] reads "Date is TBA." (a deleted game
// whose date was cleared) or "Game has multi teams or invalid dual teams."
// (deleted bye weeks and open slots with a null-identity opponent). Every
// skip is recorded in deadSkips.
const DEAD_STATE_RE = /deleted|cancell?ed/i;

// Why a contest is dead, or null when it is live. Called before anything
// else reads the contest, whose teams can be null-identity stand-ins and
// whose results can be junk. Any one of the three signals makes a contest
// dead, but a dead contest carries both primary ones: one of them alone,
// or the c[28] match alone, is payload drift. It still counts as dead, and
// that takes the game off the board (the patch's ghost sweep hides it) and
// stops its finals checks, so it is logged as a "state" anomaly, which the
// sweep, the patch and the finals fetches all keep (finalsDrift in
// src/finals.ts). None of the 11,016 contests of the 2026-11-07 capture
// raised it.
function deadReason(c: Tuple, contestId: string, anomalies: string[]): string | null {
  const reason = String(c[C_REASON] ?? "");
  const code = c[C_CONTEST_STATE] === CONTEST_STATE.deleted;
  const flag = c[C_IS_DELETED] === true;
  if (!code && !flag && !DEAD_STATE_RE.test(reason)) return null;
  if (!code || !flag) {
    anomalies.push(
      `state ${contestId}: dead signals disagree (contest state ${JSON.stringify(c[C_CONTEST_STATE])}, ` +
        `isDeleted ${JSON.stringify(c[C_IS_DELETED])}, c[28] ${JSON.stringify(reason)}), skipped as dead`,
    );
  }
  if (reason.trim() !== "") return reason;
  return code ? "state code 1" : "deleted flag";
}

// Home and away from t[11]. Equal values on both teams (2 and 2 in every
// payload seen) mean a neutral site with no home team, so the first-listed
// team takes the home slot and supplies the venue for the timezone, as
// MaxPreps' game pages do. Games rows and finals both use this, so a final's
// home and away ids are always the games row's.
function assignRoles(first: Tuple, second: Tuple): { home: Tuple; away: Tuple; neutral: boolean } {
  if (first[T_IS_AWAY] === second[T_IS_AWAY]) return { home: first, away: second, neutral: true };
  if (first[T_IS_AWAY] === 1) return { home: second, away: first, neutral: false };
  return { home: first, away: second, neutral: false };
}

// The most points a final may carry. Real finals stay far below it (96 was
// the highest of the 9,554 finals in the 2026-11-07 capture), while a dead
// row there carried 1584-0, so anything outside 0..199 is drift.
const MAX_POINTS = 199;

const isPoints = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_POINTS;

// One W and one L, or T on both teams for a tie (Valley Christian 35 at
// Gahr 35 on 2026-08-21).
function lettersAgree(a: unknown, b: unknown): boolean {
  return (a === "W" && b === "L") || (a === "L" && b === "W") || (a === "T" && b === "T");
}

// MaxPreps leaves an unset result field null.
const present = (v: unknown): boolean => v !== null && v !== undefined && v !== "";

const schoolIdOf = (t: Tuple): string => String(t[T_SCHOOL_ID] ?? "");

// The final of a live contest: state 4 with hasResult set, the letters W
// and L (or T and T), and integer points within MAX_POINTS on both teams,
// each kept with its team's school id. A state 4 contest that fails any of
// it is payload drift: it is logged and yields no final. So is result data
// on a contest in any other state, which is ignored.
function finalOf(c: Tuple, contestId: string, anomalies: string[]): FinalScore | null {
  const state = c[C_CONTEST_STATE];
  const teams = c[C_TEAMS];
  const pair =
    Array.isArray(teams) && teams.length === 2 && teams.every(Array.isArray) ? (teams as [Tuple, Tuple]) : null;
  if (state !== CONTEST_STATE.final) {
    const resultData =
      c[C_HAS_RESULT] === true || (pair ?? []).some((t) => present(t[T_RESULT]) || present(t[T_SCORE]));
    if (resultData) anomalies.push(`result ${contestId}: state ${JSON.stringify(state)} with result data, ignored`);
    return null;
  }
  const drift = (why: string): null => {
    anomalies.push(`final ${contestId}: ${why}, no final read`);
    return null;
  };
  if (c[C_HAS_RESULT] !== true) return drift(`state 4 with hasResult ${JSON.stringify(c[C_HAS_RESULT])}`);
  if (!pair) return drift("expected 2 team tuples");
  const { home, away } = assignRoles(pair[0], pair[1]);
  if (!lettersAgree(home[T_RESULT], away[T_RESULT])) {
    return drift(`result letters ${JSON.stringify([home[T_RESULT], away[T_RESULT]])}`);
  }
  if (!isPoints(home[T_SCORE]) || !isPoints(away[T_SCORE])) {
    return drift(`points ${JSON.stringify([home[T_SCORE], away[T_SCORE]])}`);
  }
  const homeId = schoolIdOf(home);
  const awayId = schoolIdOf(away);
  if (/^[0-]*$/.test(homeId) || /^[0-]*$/.test(awayId) || homeId === awayId) {
    return drift(`school ids ${JSON.stringify([homeId, awayId])}`);
  }
  // The flag has only ever been seen on the L team, alone.
  const flagged = [home, away].filter((t) => t[T_IS_FORFEIT] === true);
  if (flagged.length === 2 || flagged.some((t) => t[T_RESULT] !== "L")) {
    anomalies.push(`forfeit ${contestId}: isForfeit on ${flagged.length === 2 ? "both teams" : "a team without the L"}`);
  }
  const winner = [home, away].find((t) => t[T_RESULT] === "W");
  return {
    awayId,
    awayScore: away[T_SCORE] as number,
    homeId,
    homeScore: home[T_SCORE] as number,
    winnerId: winner ? schoolIdOf(winner) : null,
    forfeitId: flagged.length === 1 ? schoolIdOf(flagged[0]) : null,
  };
}

const KICKOFF_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
// The kickoff date MaxPreps gives a contest whose date is not set yet
// ("Date is TBA."). Keyed on the date alone, so drift in the c[28] wording
// cannot drop a dated contest.
const TBA_DATE = "1900-01-01";

// Stand-in opponents for unfilled schedule slots. They carry real-looking
// school ids (with state "  "), so they are matched by name; an opponent
// with no id, an all-zero id, or no name is equally a non-team.
const PLACEHOLDER_NAMES = new Set(["tournament opponent", "varsity opponent", "non varsity opponent"]);

function isPlaceholderTeam(t: unknown): boolean {
  if (!Array.isArray(t)) return true;
  const id = String(t[T_SCHOOL_ID] ?? "");
  const name = String(t[T_NAME] ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return /^[0-]*$/.test(id) || name === "" || PLACEHOLDER_NAMES.has(name);
}

// Venue zone for a contest. The home tuple's state and zip decide it; when
// they are blank or foreign, the best stand-in is the owner's own context
// (if the owner is the home team), then the away team, then the owner:
// games against unknown-location teams are overwhelmingly near the team
// whose schedule this is, so an Eastern default put a California game
// three hours off.
function venueZone(home: Tuple, away: Tuple, owner: TeamContext | null): string {
  const homeZone = knownZone(home[T_STATE] as string | null, home[T_ZIP] as string | null);
  if (homeZone) return homeZone;
  const ownerZone = owner ? knownZone(owner.homeState, owner.zip) : null;
  const ownerIsHome = owner?.schoolId != null && owner.schoolId === String(home[T_SCHOOL_ID] ?? "");
  if (ownerIsHome && ownerZone) return ownerZone;
  return tzForVenue(away[T_STATE] as string | null, away[T_ZIP] as string | null, ownerZone ?? ET_ZONE);
}

export function parseSchedule(payload: unknown, season: SeasonWindow): ParsedSchedule {
  const contests = (payload as { pageProps?: { contests?: Tuple[] } })?.pageProps?.contests ?? [];
  const owner = teamContextFrom(payload);
  const games: ParsedGame[] = [];
  const teamsSeen = new Map<string, TeamSeen>();
  const anomalies: string[] = [];
  const deadSkips: DeadContest[] = [];
  const dateSkips: string[] = [];
  const placeholderSkips: string[] = [];
  const tbaSkips: string[] = [];
  const tbdSkips: string[] = [];
  const results: ContestResult[] = [];

  for (const c of contests) {
    const contestId = String(c[C_ID] ?? "");
    const type = c[C_TYPE];
    if (type !== "Game") {
      anomalies.push(`skip ${contestId}: contest type ${JSON.stringify(type)}`);
      continue;
    }
    const code = c[C_CONTEST_STATE];
    if (!KNOWN_STATES.has(code)) anomalies.push(`state ${contestId}: unknown contest state ${JSON.stringify(code)}`);
    const state = Number.isInteger(code) ? (code as number) : null;
    const dead = deadReason(c, contestId, anomalies);
    if (dead !== null) {
      deadSkips.push({ contestId, state: dead });
      if (contestId) results.push({ contestId, state, dead: true, final: null });
      continue;
    }
    // Before the board's filters, so a final is read off every live game.
    if (contestId) results.push({ contestId, state, dead: false, final: finalOf(c, contestId, anomalies) });
    const status = CONTEST_STATE_RE.exec(String(c[C_REASON] ?? ""))?.[1] ?? "Unknown";

    const kickoff = c[C_KICKOFF];
    if (kickoff == null) {
      tbdSkips.push(contestId);
      continue;
    }
    if (typeof kickoff !== "string" || !KICKOFF_RE.test(kickoff)) {
      anomalies.push(`skip ${contestId}: malformed kickoff ${JSON.stringify(kickoff)}`);
      continue;
    }
    const dateLocal = kickoff.slice(0, 10);
    if (dateLocal === TBA_DATE) {
      tbaSkips.push(contestId);
      continue;
    }
    if (dateLocal < season.start || dateLocal > season.end) {
      dateSkips.push(contestId);
      continue;
    }

    const teams = c[C_TEAMS];
    if (!Array.isArray(teams) || teams.length !== 2) {
      anomalies.push(`skip ${contestId}: expected 2 teams`);
      continue;
    }
    if (teams.some(isPlaceholderTeam)) {
      placeholderSkips.push(contestId);
      continue;
    }
    const [first, second] = teams as [Tuple, Tuple];

    for (const t of [first, second]) {
      const id = String(t[T_SCHOOL_ID] ?? "");
      if (!id) continue;
      if (!teamsSeen.has(id)) {
        teamsSeen.set(id, {
          schoolId: id,
          name: String(t[T_NAME] ?? ""),
          city: (t[T_CITY] as string | null) ?? null,
          state: (t[T_STATE] as string | null) ?? null,
          teamLink: (t[T_LINK] as string | null) ?? null,
          mascotUrl: (t[T_MASCOT] as string | null) ?? null,
        });
      }
    }

    const { home, away, neutral } = assignRoles(first, second);
    if (neutral) {
      anomalies.push(`neutral ${contestId}: both teams have isAway=${JSON.stringify(first[T_IS_AWAY])}`);
    }

    const venueState = (home[T_STATE] as string | null) ?? null;
    let kickoffEt: string;
    try {
      kickoffEt = toEtIso(kickoff, venueZone(home, away, owner));
    } catch (err) {
      // Contain a single bad contest instead of failing the whole payload.
      anomalies.push(`skip ${contestId}: unconvertible kickoff ${kickoff}: ${String(err)}`);
      continue;
    }

    games.push({
      contestId,
      dateLocal,
      kickoffLocal: kickoff,
      kickoffEt,
      homeId: String(home[T_SCHOOL_ID] ?? ""),
      awayId: String(away[T_SCHOOL_ID] ?? ""),
      neutral,
      venueCity: (home[T_CITY] as string | null) ?? null,
      venueState,
      boxUrl: (c[C_BOX] as string | null) ?? null,
      status,
    });
  }

  return {
    games,
    teamsSeen: [...teamsSeen.values()],
    ownerRecord: ownerRecordFrom(payload),
    anomalies,
    deadSkips,
    results,
    dateSkips,
    placeholderSkips,
    tbaSkips,
    tbdSkips,
    owner,
  };
}
