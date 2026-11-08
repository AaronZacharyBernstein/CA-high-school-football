// Turns a game on the board into the Game Preview prompt's form values
// (spec 2026-09-30), from exactly what the board displays: the name, the
// record, the state and national ranks (blank where the board shows a
// dash) and the Pacific kickoff. Team 1 (LEFT) is the team the board lists
// first, the away team; Team 2 (RIGHT) the second, the home team. A
// neutral-site game lists the same way ("A vs B"), so the rule holds. The
// Final Score prompt fills the same way from the game's final (spec
// 2026-11-07, see finalValues). Pure, so the root test suite covers it
// (test/game-preview.test.ts, test/final-prefill.test.ts).

import {
  addDays,
  isRealDate,
  kickoffPt,
  nameHit,
  rankTag,
  timeTbd,
  todayPt,
  type DatesResponse,
  type FinalInfo,
  type Game,
  type GamesResponse,
  type Scope,
  type TeamInfo,
} from "./lib";
import type { Values } from "./promptKit";
import { FINAL_TEAM_KEYS } from "./prompts/final-score";

// The prompt's per-team fields, keyed team1Name ... team2NatlRank (shared
// with prompts/game-preview.ts).
export const TEAM_FIELDS = ["Name", "Record", "State", "StateRank", "NatlRank"] as const;
export type TeamField = (typeof TEAM_FIELDS)[number];
export const teamKey = (n: 1 | 2, f: TeamField) => `team${n}${f}`;
export const DATE_KEY = "gameDate";
export const TIME_KEY = "gameTime";

// Full names for the ranking lists' two-letter codes (50 states and DC).
export const STATE_NAMES: Record<string, string> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
};

// The state MaxPreps ranks the team in (its list, which follows the
// school's association: Truckee plays in Nevada's NIAA, so "Nevada"), as a
// full name. Blank when the board has no state for it.
export const stateName = (code: string | null): string => (code ? (STATE_NAMES[code.toUpperCase()] ?? "") : "");

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// "October 2" for 2026-10-02.
export function longDate(ymd: string): string {
  const [, m, d] = ymd.split("-").map(Number);
  return `${MONTH_NAMES[m - 1]} ${d}`;
}

// The kickoff's date in Pacific time; a game whose time is not set keeps
// the date the board lists it under (its instant is a placeholder
// midnight).
export const gameDateOf = (g: Pick<Game, "dateLocal" | "kickoffEt" | "kickoffLocal">): string =>
  timeTbd(g) ? g.dateLocal : todayPt(Date.parse(g.kickoffEt));

// "7:00 PM PT", the board's kickoff without its weekday. Blank when the
// time is not set (the board shows TBA). Some ICU builds put a narrow
// no-break space before "PM"; every Unicode space becomes a plain one.
export function gameTimeOf(g: Pick<Game, "dateLocal" | "kickoffEt" | "kickoffLocal">): string {
  if (timeTbd(g)) return "";
  return kickoffPt(g)
    .replace(/^\S+ /, "")
    .replace(/\p{Zs}/gu, " ");
}

function side(t: TeamInfo): Record<TeamField, string> {
  return {
    Name: t.name ?? "",
    Record: t.record ?? "",
    State: stateName(t.state),
    StateRank: rankTag(t, "ca") === "-" ? "" : String(t.stateRank),
    NatlRank: t.natlRank != null ? String(t.natlRank) : "",
  };
}

// Every Game Preview field for the game: a value the board does not have
// stays blank for the user to type.
export function previewValues(g: Game): Values {
  const out: Values = {};
  const teams: [1 | 2, TeamInfo][] = [
    [1, g.away],
    [2, g.home],
  ];
  for (const [n, t] of teams) {
    const s = side(t);
    for (const f of TEAM_FIELDS) out[teamKey(n, f)] = s[f];
  }
  out[DATE_KEY] = longDate(gameDateOf(g));
  out[TIME_KEY] = gameTimeOf(g);
  return out;
}

// "Truckee at Elko", or "A vs B" on a neutral site, as the board lists it.
export const matchupName = (g: Pick<Game, "away" | "home" | "neutral">): string =>
  `${g.away.name} ${g.neutral ? "vs" : "at"} ${g.home.name}`;

// The board's cache key for one list on one date (App keeps every fetched
// list under it; the picker and a deep link read the same cache).
export const listKey = (scope: Scope, date: string) => `${scope}|${date}`;
export const SCOPES: Scope[] = ["ca", "natl"];

// A game on the date's California or National list, by contest id.
export function findGame(
  data: Record<string, GamesResponse | undefined>,
  date: string,
  contestId: string,
): Game | undefined {
  for (const s of SCOPES) {
    const g = data[listKey(s, date)]?.games.find((x) => x.contestId === contestId);
    if (g) return g;
  }
  return undefined;
}

// The games whose team names match the picker's search (all when empty).
export function searchGames(games: Game[], q: string): Game[] {
  const s = q.trim();
  return s ? games.filter((g) => nameHit(g.away, s) || nameHit(g.home, s)) : games;
}

// Where the picker opens: today when either list has a game today,
// otherwise the next date that has one (from /api/dates counts), otherwise
// today.
export function pickerStartDate(today: string, counts: Pick<DatesResponse, "ca" | "natl">): string {
  const has = (d: string) => (counts.ca?.[d] ?? 0) + (counts.natl?.[d] ?? 0) > 0;
  const dates = [...Object.keys(counts.ca ?? {}), ...Object.keys(counts.natl ?? {})]
    .filter((d) => d >= today && has(d))
    .sort();
  return dates[0] ?? today;
}

// How far ahead the picker looks for its first date with games.
export const PICKER_LOOKAHEAD_DAYS = 120;
export const pickerRange = (today: string) => ({ from: today, to: addDays(today, PICKER_LOOKAHEAD_DAYS) });

// ---------------------------------------------------------------------------
// Final Score (spec 2026-11-07)

// Every Final Score field for the game: Team 1 (LEFT) is the away team, the
// one the board lists first, with its points; Team 2 (RIGHT) the home team
// with its own. A neutral-site game lists the same way ("A vs B"), so the
// rule holds there too. The names are the board's, the scores the posted
// ones whatever they say: a forfeit's nominal 2-0, or the points of a
// forfeit won with fewer (the card's note tells which, see finalNote in
// lib.ts). With no final yet the scores stay blank.
export function finalValues(g: Pick<Game, "away" | "home">, final: Pick<FinalInfo, "away" | "home"> | null): Values {
  return {
    [FINAL_TEAM_KEYS[1].name]: g.away.name ?? "",
    [FINAL_TEAM_KEYS[1].score]: final ? String(final.away) : "",
    [FINAL_TEAM_KEYS[2].name]: g.home.name ?? "",
    [FINAL_TEAM_KEYS[2].score]: final ? String(final.home) : "",
  };
}

// The status line after a pick fills the Final Score form.
export function finalFillNote(g: Pick<Game, "away" | "home" | "neutral">, final: FinalInfo | null): string {
  const filled = `Filled from ${matchupName(g)}.`;
  return final ? filled : `${filled} No final yet, so the scores are blank.`;
}

// The status line after the picked game's final came in and refilled the
// form (a Fetch final press, or a correction in a list fetched later).
export const finalRefillNote = (final: Pick<FinalInfo, "away" | "home">): string =>
  `Filled in the final, ${final.away}-${final.home}.`;

// Where the Final Score picker opens: the latest date with a final on the
// board, as GET /api/finals/latest answers ({date: "YYYY-MM-DD" | null}),
// else today (no final yet, or a failed or malformed answer).
export function finalsStartDate(today: string, body: unknown): string {
  const date = typeof body === "object" && body !== null ? (body as { date?: unknown }).date : undefined;
  return typeof date === "string" && isRealDate(date) ? date : today;
}

// ---------------------------------------------------------------------------
// Filling a card's form from outside (PromptsPage.tsx)

// A form filled from a picked game. A new nonce (a new pick, a deep link,
// Back or Forward) fills the form over whatever it held. refillNote (Final
// Score only): the same pick's values can change after it filled the form,
// when the game's final comes in or MaxPreps corrects it. Such a change
// fills the form again, with this note, but only while the form still holds
// that last fill untouched: what the user edited, cleared or swapped since
// stays as it is.
export interface Prefill {
  nonce: number;
  values: Values;
  note: string;
  refillNote?: string;
}

// The last fill a card applied: its pick's nonce and the whole form it set.
export interface Fill {
  nonce: number;
  values: Values;
}

// Final Score's prefill for a pick of game g, from the game's final as the
// finals store has it (null while it has none). It refills only toward a
// final: one that goes away (a list that no longer carries it) never
// empties the scores.
export function finalPrefill(nonce: number, g: Pick<Game, "away" | "home" | "neutral">, final: FinalInfo | null): Prefill {
  return {
    nonce,
    values: finalValues(g, final),
    note: finalFillNote(g, final),
    refillNote: final ? finalRefillNote(final) : undefined,
  };
}

const sameForm = (a: Values, b: Values): boolean =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => (a[k] ?? "") === (b[k] ?? ""));

// What a card does with its prefill: the whole form to set and the status
// note, or null when there is nothing to do (the pick already applied, and
// no refill due). last: the card's last fill; form: the form as it stands;
// blank: the card's blank form, which the prefill's values go over.
export function nextFill(
  prefill: Prefill,
  last: Fill | null,
  form: Values,
  blank: Values,
): { values: Values; note: string } | null {
  const values = { ...blank, ...prefill.values };
  if (last?.nonce !== prefill.nonce) return { values, note: prefill.note };
  if (prefill.refillNote === undefined || sameForm(values, last.values) || !sameForm(form, last.values)) return null;
  return { values, note: prefill.refillNote };
}
