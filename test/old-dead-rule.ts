// A frozen copy of parseSchedule's game path as it stood at f45f601, before
// the 2026-11-07 dead check, when a contest was dead only if its c[28] text
// matched Deleted or Canceled. test/dead-detection.test.ts and
// test/dead-proof.test.ts run it beside the current parser to show that
// reading the state code and the isDeleted flag first removes no game the
// old rule stored. It must stay frozen, not follow src/scrape.ts: its whole
// job is to be the old rule. The owner context is cut down to the three
// fields venueZone reads; everything else is the old code as it was.

import type { DeadContest, ParsedGame, SeasonWindow, TeamSeen } from "../src/scrape";
import { ET_ZONE, knownZone, toEtIso, tzForVenue } from "../src/util";

// Contest tuple indices (41-slot tuples).
const C_TEAMS = 0;
const C_ID = 1;
const C_KICKOFF = 11;
const C_BOX = 18;
const C_TYPE = 21;
const C_STATE = 28;

// Team tuple indices (32-slot tuples).
const T_SCHOOL_ID = 1;
const T_IS_AWAY = 11;
const T_LINK = 13;
const T_NAME = 14;
const T_CITY = 15;
const T_STATE = 16;
const T_ZIP = 18;
const T_MASCOT = 20;

type Tuple = unknown[];

export interface OldParsedSchedule {
  games: ParsedGame[];
  teamsSeen: TeamSeen[];
  anomalies: string[];
  deadSkips: DeadContest[];
  dateSkips: string[];
  placeholderSkips: string[];
  tbaSkips: string[];
  tbdSkips: string[];
}

interface OwnerZone {
  schoolId: string | null;
  homeState: string | null;
  zip: string | null;
}

const CONTEST_STATE_RE = /^ContestState is (\w+)\./;

const text = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

// The old teamContextFrom, keeping only what venueZone reads.
function ownerFrom(payload: unknown): OwnerZone | null {
  const tc = (payload as { pageProps?: { teamContext?: { data?: Record<string, unknown> } } })?.pageProps
    ?.teamContext;
  const d = tc?.data;
  if (!d || typeof d !== "object") return null;
  const schoolId = text(d.teamId);
  return {
    schoolId: schoolId && !/^[0-]*$/.test(schoolId) ? schoolId : null,
    homeState: text(d.stateCode)?.toUpperCase() ?? null,
    zip: text(d.schoolZipCode),
  };
}

const DEAD_STATE_RE = /deleted|cancell?ed/i;
const KICKOFF_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const TBA_DATE = "1900-01-01";

const PLACEHOLDER_NAMES = new Set(["tournament opponent", "varsity opponent", "non varsity opponent"]);

function isPlaceholderTeam(t: unknown): boolean {
  if (!Array.isArray(t)) return true;
  const id = String(t[T_SCHOOL_ID] ?? "");
  const name = String(t[T_NAME] ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return /^[0-]*$/.test(id) || name === "" || PLACEHOLDER_NAMES.has(name);
}

function venueZone(home: Tuple, away: Tuple, owner: OwnerZone | null): string {
  const homeZone = knownZone(home[T_STATE] as string | null, home[T_ZIP] as string | null);
  if (homeZone) return homeZone;
  const ownerZone = owner ? knownZone(owner.homeState, owner.zip) : null;
  const ownerIsHome = owner?.schoolId != null && owner.schoolId === String(home[T_SCHOOL_ID] ?? "");
  if (ownerIsHome && ownerZone) return ownerZone;
  return tzForVenue(away[T_STATE] as string | null, away[T_ZIP] as string | null, ownerZone ?? ET_ZONE);
}

export function oldParseSchedule(payload: unknown, season: SeasonWindow): OldParsedSchedule {
  const contests = (payload as { pageProps?: { contests?: Tuple[] } })?.pageProps?.contests ?? [];
  const owner = ownerFrom(payload);
  const games: ParsedGame[] = [];
  const teamsSeen = new Map<string, TeamSeen>();
  const anomalies: string[] = [];
  const deadSkips: DeadContest[] = [];
  const dateSkips: string[] = [];
  const placeholderSkips: string[] = [];
  const tbaSkips: string[] = [];
  const tbdSkips: string[] = [];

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

    let home: Tuple;
    let away: Tuple;
    let neutral = false;
    if (first[T_IS_AWAY] === second[T_IS_AWAY]) {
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
    let kickoffEt: string;
    try {
      kickoffEt = toEtIso(kickoff, venueZone(home, away, owner));
    } catch (err) {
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
    anomalies,
    deadSkips,
    dateSkips,
    placeholderSkips,
    tbaSkips,
    tbdSkips,
  };
}
