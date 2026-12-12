// Pure helpers for the board: types, time formatting, team tags, the copy
// line and the California filters. No React or DOM here, so the root test
// suite covers them (test/web-lib.test.ts).

export type Scope = "ca" | "natl";

export interface TeamInfo {
  schoolId: string;
  name: string;
  city: string | null;
  // The ranking list's state (the rank's context) and the physical state.
  state: string | null;
  homeState: string | null;
  section: string | null;
  sectionDivision: string | null;
  league: string | null;
  stateRank: number | null;
  natlRank: number | null;
  rating: number | null;
  record: string | null;
  mascotUrl: string | null;
}

// A game's final as /api/games and POST /api/finals/fetch give it (spec
// 2026-11-07): the points of the board's own away and home teams. winner is
// the side MaxPreps gives the W (null on a tie); forfeit the side it marks as
// the forfeit, whose posted points are nominal, so the winner never comes
// from comparing points. at: when the stored final was read from MaxPreps.
export interface FinalInfo {
  away: number;
  home: number;
  winner: "away" | "home" | null;
  forfeit: "away" | "home" | null;
  at: string;
}

export interface Game {
  contestId: string;
  dateLocal: string;
  kickoffLocal: string;
  kickoffEt: string;
  neutral: boolean;
  venueCity: string | null;
  venueState: string | null;
  venueTz: string | null;
  boxUrl: string | null;
  status: string;
  matchupScore: number | null;
  avgScore: number | null;
  // The shared "Preview made" mark as of this response (absent from a worker
  // that predates it). Read marks from the store (marks.ts), never from
  // here: this copy goes stale with the cached list.
  made?: boolean;
  // The rest is absent from a worker that predates the finals (spec
  // 2026-11-07), which reads as no final and no mark. startsAt: the
  // effective kickoff as a UTC instant, 7:00 PM at the venue for a game
  // whose time is not set (see hasStarted).
  startsAt?: string;
  // Read the final through the finals store (finals.ts), which also holds
  // the ones a Fetch final press brought back.
  final?: FinalInfo | null;
  // The shared "Final made" mark, and whether the stored final changed after
  // it was checked. Read them from the final marks store, like made.
  finalMade?: boolean;
  finalChanged?: boolean;
  // Another game of the same team on this list and date (an upstream
  // duplicate), with the worker's guess at the real one; absent from a
  // worker that predates it.
  duplicate?: {
    team: string;
    others: string[];
    likely: boolean | null;
    reason: string;
  } | null;
  home: TeamInfo;
  away: TeamInfo;
}

export interface GamesResponse {
  date: string;
  scope: Scope;
  runId: number | null;
  pivotReady?: boolean;
  cut?: number;
  games: Game[];
  note?: string;
}

export interface DatesResponse {
  ca?: Record<string, number>;
  natl?: Record<string, number>;
  pivotReady?: boolean;
}

export const PT = "America/Los_Angeles";
export const FEATURED = 10;
export const ALL = "__all__";
export const UNASSIGNED = "Unassigned";
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------------------------------------------------------------------------
// Dates and times

export function todayPt(nowMs: number = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: PT, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    nowMs,
  );
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// A YYYY-MM-DD string naming a real calendar day (URL and date-input guard).
export const isRealDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && addDays(d, 0) === d;

export function dateParts(date: string): { weekday: string; day: number; month: string } {
  const [y, m, d] = date.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return { weekday: WEEKDAYS[wd], day: d, month: MONTHS[m - 1] };
}

const timeFmt = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string, withZone: boolean): Intl.DateTimeFormat {
  const key = `${zone}|${withZone}`;
  let f = timeFmt.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
      ...(withZone ? { timeZoneName: "short" } : {}),
    });
    timeFmt.set(key, f);
  }
  return f;
}

// MaxPreps stores a game whose time is not set as local midnight.
export const timeTbd = (g: Partial<Pick<Game, "kickoffLocal">>) => /T00:00(:00)?$/.test(g.kickoffLocal ?? "");

// "Fri 7:00 PM PT" from the stored ET instant, or "Fri TBA" (the game's own
// date) when its time is not set.
export function kickoffPt(g: Pick<Game, "kickoffEt"> & Partial<Pick<Game, "kickoffLocal" | "dateLocal">>): string {
  if (timeTbd(g) && g.dateLocal) return `${dateParts(g.dateLocal).weekday} TBA`;
  return `${formatter(PT, false).format(new Date(g.kickoffEt))} PT`;
}

// The kickoff as an instant: startsAt when the worker sends it, else the
// stored ET kickoff (a worker from before the finals; for a game whose time
// is not set that is the placeholder midnight). NaN when neither parses.
export const startsAtMs = (g: Pick<Game, "kickoffEt"> & Partial<Pick<Game, "startsAt">>): number =>
  Date.parse(g.startsAt ?? g.kickoffEt);

// Whether the game has kicked off by nowMs: from then on, a game with no
// final offers Fetch final. Never for a kickoff that does not parse.
export const hasStarted = (g: Pick<Game, "kickoffEt"> & Partial<Pick<Game, "startsAt">>, nowMs: number): boolean =>
  nowMs >= startsAtMs(g);

// "7:00 PM CDT" at the venue, when its zone is not Pacific and the time is set.
export function localHint(
  g: Pick<Game, "kickoffEt" | "venueTz"> & Partial<Pick<Game, "kickoffLocal">>,
): string | null {
  if (!g.venueTz || g.venueTz === PT || timeTbd(g)) return null;
  const parts = formatter(g.venueTz, true).formatToParts(new Date(g.kickoffEt));
  const pick = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${pick("hour")}:${pick("minute")} ${pick("dayPeriod")} ${pick("timeZoneName")}`;
}

// ---------------------------------------------------------------------------
// Team helpers

export const isCa = (t: TeamInfo) => t.homeState === "CA";
// A California school ranked on another state's list: the NIAA four.
export const isNiaa = (t: TeamInfo) => isCa(t) && !!t.state && t.state !== "CA";
export const isOos = (t: TeamInfo) => !!t.homeState && t.homeState !== "CA";

// The chip a California side belongs to: its CIF section, or NIAA.
export function sectionKey(t: TeamInfo): string | null {
  if (!isCa(t)) return null;
  if (isNiaa(t)) return "NIAA";
  return t.section ?? UNASSIGNED;
}

export const shortSection = (s: string) => s.replace(/ Section$/, "");

// The URL and filter form of a section: "Southern Section" -> "southern",
// "Central Coast Section" -> "central-coast", "NIAA" -> "niaa". Idempotent,
// so a full name or a slug in a shared URL both resolve.
export const sectionSlug = (s: string) =>
  shortSection(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// A label for a slug with no games to name it (a section kept from another
// date or a shared link): "central-coast" -> "Central Coast".
export const slugLabel = (slug: string) =>
  slug === "niaa" ? "NIAA" : slug.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

export function rankTag(t: TeamInfo, scope: Scope): string {
  if (t.stateRank == null || !t.state) return "-";
  // On the California list a California rank reads "#12"; any other list
  // (NIAA schools on Nevada's, out-of-state opponents) keeps its state.
  return scope === "ca" && t.state === "CA" ? `#${t.stateRank}` : `#${t.stateRank} ${t.state}`;
}

// The text the Instagram helper copies, e.g.
// "St. John Bosco (4-1, #1 CA, #3 natl) at Mater Dei (4-1, #4 CA), Fri 7:00 PM PT".
// Ranks always carry their state: once pasted, no tab gives the context.
export function gameLine(g: Game): string {
  const side = (t: TeamInfo) => {
    const bits = [t.record ?? "-"];
    const rank = rankTag(t, "natl");
    if (rank !== "-") bits.push(rank);
    if (t.natlRank != null) bits.push(`#${t.natlRank} natl`);
    return `${t.name} (${bits.join(", ")})`;
  };
  return `${side(g.away)} ${g.neutral ? "vs" : "at"} ${side(g.home)}, ${kickoffPt(g)}`;
}

// The game's MaxPreps page, linked from every card and compact row. Only a
// full http(s) URL counts: anything else (no URL, an empty or relative one)
// would be a dead link, so the board shows no link at all. That includes
// "https:www.maxpreps.com/...": new URL() reads it as absolute, but in an
// href on this https page it is a path on the board's own site.
export function maxprepsUrl(g: Pick<Game, "boxUrl">): string | null {
  const url = g.boxUrl?.trim();
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    new URL(url);
    return url;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Finals

const points = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0;
// A side, or none (null, or left out of the JSON).
const sideOrNone = (s: unknown) => s === null || s === undefined || s === "away" || s === "home";

// x itself when it is a well formed final, else null. Never a copy: the
// stores hand it to React as a snapshot, which must keep its identity.
export function finalInfo(x: unknown): FinalInfo | null {
  if (typeof x !== "object" || x === null) return null;
  const f = x as Record<string, unknown>;
  return points(f.away) && points(f.home) && sideOrNone(f.winner) && sideOrNone(f.forfeit) && typeof f.at === "string"
    ? (x as FinalInfo)
    : null;
}

// The final a /api/games game carries, when it is well formed.
export const gameFinal = (g: { final?: unknown }): FinalInfo | null => finalInfo(g.final);

// "51-14 F", away first as the board lists the teams; a forfeit reads
// "2-0 FFT" and a tie "35-35 F".
export const finalText = (f: Pick<FinalInfo, "away" | "home" | "forfeit">): string =>
  `${f.away}-${f.home} ${f.forfeit ? "FFT" : "F"}`;

// The team MaxPreps marks as the forfeit, or null.
export function forfeitTeam(g: Pick<Game, "away" | "home">, final: FinalInfo | null): TeamInfo | null {
  if (!final?.forfeit) return null;
  return final.forfeit === "away" ? g.away : g.home;
}

// The Final Score card's one-line note on a game whose points do not tell
// the story by themselves: a forfeit (the posted points are nominal) or a
// tie. final defaults to the game's own; pass the finals store's when a
// Fetch final press may have brought one back.
export function finalNote(
  g: Pick<Game, "away" | "home"> & { final?: unknown },
  final: FinalInfo | null = gameFinal(g),
): string | null {
  if (!final) return null;
  const team = forfeitTeam(g, final);
  if (team) return `MaxPreps lists this game as a forfeit by ${team.name} (posted ${final.away}-${final.home}).`;
  if (!final.winner && final.away === final.home) return `MaxPreps lists this game as a ${final.away}-${final.home} tie.`;
  return null;
}

export function scoreOf(g: Game, scope: Scope): number | null {
  return scope === "ca" ? g.avgScore : g.matchupScore;
}

// The weaker side's rating (the national list's own score), when both
// sides have a fresh rating.
export function weakerRating(g: Game): number | null {
  const a = g.away.rating;
  const h = g.home.rating;
  return a != null && h != null ? Math.min(a, h) : null;
}

export function scoreTitle(g: Game, scope: Scope): string {
  const weaker = weakerRating(g);
  if (scope === "ca") {
    return weaker != null
      ? `Average rating ${g.avgScore?.toFixed(1) ?? "-"} (weaker team ${weaker.toFixed(1)})`
      : `Rating ${g.avgScore?.toFixed(1) ?? "-"} (the California team's; the opponent has no fresh rating)`;
  }
  return `Weaker team's rating ${g.matchupScore?.toFixed(1) ?? "-"}`;
}

// ---------------------------------------------------------------------------
// California filters

// section is a sectionSlug (or ALL); division and league apply only within
// a chosen section.
export interface Filters {
  section: string;
  division: string;
  league: string;
  q: string;
}

// Chip counts: a game counts once under every section one of its
// California sides belongs to. Busiest first, as [section name, count].
export function sectionCounts(games: Game[]): [string, number][] {
  const n = new Map<string, number>();
  for (const g of games) {
    for (const s of new Set([sectionKey(g.away), sectionKey(g.home)])) if (s) n.set(s, (n.get(s) ?? 0) + 1);
  }
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const inSection = (t: TeamInfo, section: string) => {
  if (section === ALL) return true;
  const k = sectionKey(t);
  return k !== null && sectionSlug(k) === section;
};

// Division and league choices, scoped to the chosen section (none for All).
export function scopedOptions(games: Game[], section: string): { divisions: string[]; leagues: string[] } {
  if (section === ALL) return { divisions: [], leagues: [] };
  const teams: TeamInfo[] = [];
  for (const g of games) for (const t of [g.away, g.home]) if (inSection(t, section)) teams.push(t);
  const uniq = (xs: string[]) => [...new Set(xs)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return {
    divisions: uniq(teams.map((t) => t.sectionDivision ?? UNASSIGNED)),
    leagues: uniq(teams.map((t) => t.league ?? UNASSIGNED)),
  };
}

// A game passes when one of its sides in the chosen section matches both
// the division and the league, and the search matches either team's name.
// Without a section, division and league do not apply (their selects are
// hidden then).
export function filterGames(games: Game[], f: Filters): Game[] {
  const q = f.q.trim().toLowerCase();
  const division = f.section === ALL ? ALL : f.division;
  const league = f.section === ALL ? ALL : f.league;
  const fits = (t: TeamInfo) =>
    inSection(t, f.section) &&
    (division === ALL || (t.sectionDivision ?? UNASSIGNED) === division) &&
    (league === ALL || (t.league ?? UNASSIGNED) === league);
  return games.filter((g) => {
    if (!fits(g.away) && !fits(g.home)) return false;
    if (q && !nameHit(g.away, q) && !nameHit(g.home, q)) return false;
    return true;
  });
}

// Whether a (trimmed, any case) search matches the team's name.
export function nameHit(t: TeamInfo, q: string): boolean {
  return q !== "" && t.name.toLowerCase().includes(q.toLowerCase());
}

export function filtersActive(f: Filters): boolean {
  return f.section !== ALL || f.q.trim() !== "";
}

// The California list's heading: "Top 10" only when rows follow the cards.
export function featuredHeading(n: number, filtered: boolean): string {
  if (n > FEATURED) return filtered ? `Top ${FEATURED} of ${n} matching` : `Top ${FEATURED} by average rating`;
  const games = n === 1 ? "game" : "games";
  return filtered ? `${n} matching ${games}` : `${n} ${games}, by average rating`;
}
