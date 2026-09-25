// MaxPreps scraping config, URL builders, and pure parsers. Everything here
// is runtime-agnostic so it can be fixture-tested outside the worker.
//
// Positional index maps below were validated empirically on 2026-08-07 and
// re-verified against live data on 2026-08-09 (see fixtures/RECON.md).

import { toEtIso, tzForVenue } from "./util";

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

export const DEFAULT_CUTOFF = 30;

export const CUTOFF_OVERRIDES: Record<string, number> = {
  dc: 10,
  ca: 100,
  tx: 100,
  fl: 100,
  ga: 100,
};

export function cutoffFor(slug: string): number {
  return CUTOFF_OVERRIDES[slug] ?? DEFAULT_CUTOFF;
}

// Rankings pages are 25 rows each.
export const PAGE_SIZE = 25;
export const NATL_PAGES = 4;

export function pagesFor(slug: string): number {
  return Math.ceil(cutoffFor(slug) / PAGE_SIZE);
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

// The 111 ranking fetches that seed a run: 107 state pages plus 4 national.
export function rankingQueueItems(buildId: string): RankingQueueItem[] {
  const items: RankingQueueItem[] = [];
  for (const slug of STATE_SLUGS) {
    for (let page = 1; page <= pagesFor(slug); page++) {
      items.push({ kind: "state", slug, page, url: stateRankingsUrl(buildId, slug, page) });
    }
  }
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
  rating: number | null;
  schoolMascotUrl: string | null;
}

export interface StateRankRow {
  schoolId: string;
  name: string;
  city: string;
  state: string;
  stateRank: number;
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

function rankingsRows(payload: unknown): { rows: RawRankingRow[]; totalCount: number } {
  const data = (payload as { pageProps?: { rankingsListData?: { rankings?: RawRankingRow[]; totalCount?: number } } })
    ?.pageProps?.rankingsListData;
  return { rows: data?.rankings ?? [], totalCount: data?.totalCount ?? 0 };
}

// State computer rankings, cutoff enforced. DC preseason pages have
// totalCount 0 and an empty array; that parses to zero rows harmlessly.
// The row's state is the RANKING LIST's state, not the school's physical
// stateCode: border schools can be ranked in a neighboring state's list
// (e.g. Truckee, CA holds a Nevada rank), and the board displays the rank's
// context.
export function parseStateRankings(
  payload: unknown,
  slug: string,
): { rows: StateRankRow[]; totalCount: number } {
  const { rows, totalCount } = rankingsRows(payload);
  const cutoff = cutoffFor(slug);
  const out: StateRankRow[] = [];
  for (const r of rows) {
    if (typeof r?.rank !== "number" || r.rank > cutoff) continue;
    if (!r.schoolId || !r.teamLink) continue;
    out.push({
      schoolId: r.schoolId,
      name: r.schoolName,
      city: cityFromFormattedName(r.schoolFormattedName ?? "", r.schoolName),
      state: slug.toUpperCase(),
      stateRank: r.rank,
      rating: typeof r.rating === "number" ? r.rating : null,
      record: r.overall ?? "",
      teamLink: r.teamLink,
      mascotUrl: r.schoolMascotUrl ?? null,
    });
  }
  return { rows: out, totalCount };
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

// ---------------------------------------------------------------------------
// Schedule parsing

// Contest tuple indices (41-slot tuples).
const C_TEAMS = 0;
const C_ID = 1;
const C_KICKOFF = 11;
const C_BOX = 18;
const C_TYPE = 21;
const C_STATE = 28;

// Team tuple indices (32-slot tuples). t[4] looks like a home/away flag but
// is actually the listing position; t[11] is the reliable isAway flag.
const T_SCHOOL_ID = 1;
const T_IS_AWAY = 11;
const T_LINK = 13;
const T_NAME = 14;
const T_CITY = 15;
const T_STATE = 16;
const T_ZIP = 18;
const T_MASCOT = 20;

type Tuple = unknown[];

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

// A contest whose c[28] marks it soft-removed, with the raw state string.
export interface DeadContest {
  contestId: string;
  state: string;
}

// Venue-local date bounds (YYYY-MM-DD, inclusive) of the season a sweep
// collects. Kickoffs outside it are junk: 1900-01-01 "Date is TBA"
// placeholders, prior-season contests (2023 to 2025 rows were live on
// 2026-09-25), and stray summer dates such as 2026-06-25.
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
  // One entry per soft-removed (Deleted or Canceled) contest. Kept separate
  // from anomalies because these are routine (most schedules carry at least
  // one) and would flood the engine's bounded anomaly log window; the engine
  // logs their count as a single line instead. Patch runs also use the ids
  // to hide board-visible ghosts (the engine's ghost sweep).
  deadSkips: DeadContest[];
  // Contest ids dropped for a kickoff outside the season window, and for a
  // placeholder or empty team (see isPlaceholderTeam). Routine like
  // deadSkips, so they are counted rather than logged as anomalies.
  dateSkips: string[];
  placeholderSkips: string[];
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
// Soft-removed contests are not dropped from schedule payloads: they linger
// with full team data and a plausible kickoff, but c[28] says Deleted, the
// box URL is null, and their game pages 404. Canceled games are equally dead.
// Match the raw c[28] string case-insensitively so casing or sentence drift
// cannot leak one through; every skip is recorded as an anomaly.
const DEAD_STATE_RE = /deleted|cancell?ed/i;
const KICKOFF_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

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

export function parseSchedule(payload: unknown, season: SeasonWindow): ParsedSchedule {
  const contests = (payload as { pageProps?: { contests?: Tuple[] } })?.pageProps?.contests ?? [];
  const games: ParsedGame[] = [];
  const teamsSeen = new Map<string, TeamSeen>();
  const anomalies: string[] = [];
  const deadSkips: DeadContest[] = [];
  const dateSkips: string[] = [];
  const placeholderSkips: string[] = [];

  for (const c of contests) {
    const contestId = String(c[C_ID] ?? "");
    const type = c[C_TYPE];
    if (type !== "Game") {
      anomalies.push(`skip ${contestId}: contest type ${JSON.stringify(type)}`);
      continue;
    }
    const stateRaw = String(c[C_STATE] ?? "");
    if (DEAD_STATE_RE.test(stateRaw)) {
      deadSkips.push({ contestId, state: stateRaw });
      continue;
    }
    const status = CONTEST_STATE_RE.exec(stateRaw)?.[1] ?? "Unknown";

    const kickoff = c[C_KICKOFF];
    if (typeof kickoff !== "string" || !KICKOFF_RE.test(kickoff)) {
      anomalies.push(`skip ${contestId}: TBD or malformed kickoff ${JSON.stringify(kickoff)}`);
      continue;
    }
    const dateLocal = kickoff.slice(0, 10);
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

    let home: Tuple;
    let away: Tuple;
    let neutral = false;
    if (first[T_IS_AWAY] === second[T_IS_AWAY]) {
      // Neutral site: no home team designated. Use the first-listed team's
      // location for the timezone and flag the game.
      neutral = true;
      home = first;
      away = second;
      anomalies.push(`neutral ${contestId}: both teams have isAway=${JSON.stringify(first[T_IS_AWAY])}`);
    } else if (first[T_IS_AWAY] === 1) {
      away = first;
      home = second;
    } else {
      home = first;
      away = second;
    }

    const venueState = (home[T_STATE] as string | null) ?? null;
    const venueZip = (home[T_ZIP] as string | null) ?? null;
    let kickoffEt: string;
    try {
      kickoffEt = toEtIso(kickoff, tzForVenue(venueState, venueZip));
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
    dateSkips,
    placeholderSkips,
  };
}
