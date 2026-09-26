// Timezone handling. MaxPreps kickoff strings are naive venue-local wall
// clock. We resolve the venue IANA zone from the home team's state with zip3
// overrides, convert wall time to UTC with a two-pass Intl offset probe
// (correct across DST boundaries), and format Eastern Time ISO strings for
// display. Workers have full ICU, so no timezone library is needed.

export const ET_ZONE = "America/New_York";

export const STATE_TZ: Record<string, string> = {
  AK: "America/Anchorage",
  AL: "America/Chicago",
  AR: "America/Chicago",
  AZ: "America/Phoenix",
  CA: "America/Los_Angeles",
  CO: "America/Denver",
  CT: "America/New_York",
  DC: "America/New_York",
  DE: "America/New_York",
  FL: "America/New_York",
  GA: "America/New_York",
  HI: "Pacific/Honolulu",
  IA: "America/Chicago",
  ID: "America/Boise",
  IL: "America/Chicago",
  IN: "America/New_York",
  KS: "America/Chicago",
  KY: "America/New_York",
  LA: "America/Chicago",
  MA: "America/New_York",
  MD: "America/New_York",
  ME: "America/New_York",
  MI: "America/New_York",
  MN: "America/Chicago",
  MO: "America/Chicago",
  MS: "America/Chicago",
  MT: "America/Denver",
  NC: "America/New_York",
  ND: "America/Chicago",
  NE: "America/Chicago",
  NH: "America/New_York",
  NJ: "America/New_York",
  NM: "America/Denver",
  NV: "America/Los_Angeles",
  NY: "America/New_York",
  OH: "America/New_York",
  OK: "America/Chicago",
  OR: "America/Los_Angeles",
  PA: "America/New_York",
  RI: "America/New_York",
  SC: "America/New_York",
  SD: "America/Chicago",
  TN: "America/Chicago",
  TX: "America/Chicago",
  UT: "America/Denver",
  VA: "America/New_York",
  VT: "America/New_York",
  WA: "America/Los_Angeles",
  WI: "America/Chicago",
  WV: "America/New_York",
  WY: "America/Denver",
};

// Split-county corrections keyed by the first three zip digits.
export const ZIP3_TZ: Record<string, string> = {
  "798": "America/Denver", // El Paso TX
  "799": "America/Denver",
  "885": "America/Denver",
  "324": "America/Chicago", // FL panhandle
  "325": "America/Chicago",
  "373": "America/New_York", // east TN
  "374": "America/New_York",
  "376": "America/New_York",
  "377": "America/New_York",
  "378": "America/New_York",
  "379": "America/New_York",
  "420": "America/Chicago", // west KY
  "421": "America/Chicago",
  "422": "America/Chicago",
  "423": "America/Chicago",
  "424": "America/Chicago",
  "463": "America/Chicago", // NW and SW IN
  "464": "America/Chicago",
  "476": "America/Chicago",
  "477": "America/Chicago",
  "577": "America/Denver", // west SD
  "586": "America/Denver", // SW ND
  "693": "America/Denver", // NE panhandle
  "835": "America/Los_Angeles", // north ID
  "838": "America/Los_Angeles",
};

// The zone for a US location, or null when neither the zip3 overrides nor
// the state table knows it (blank, placeholder, or foreign states).
export function knownZone(state: string | null | undefined, zip?: string | null): string | null {
  // Tuple values are untyped payload data, so guard the string methods.
  const zip3 = typeof zip === "string" ? /^(\d{3})/.exec(zip)?.[1] : undefined;
  if (zip3 && ZIP3_TZ[zip3]) return ZIP3_TZ[zip3];
  if (typeof state === "string") {
    const zone = STATE_TZ[state.trim().toUpperCase()];
    if (zone) return zone;
  }
  return null;
}

// Callers that know a better guess than Eastern for an unknown venue supply
// it as the fallback (the schedule parser resolves the away team's location
// and falls back to the page owner's zone).
export function tzForVenue(
  state: string | null | undefined,
  zip?: string | null,
  fallback: string = ET_ZONE,
): string {
  return knownZone(state, zip) ?? fallback;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function dtfFor(zone: string): Intl.DateTimeFormat {
  let dtf = dtfCache.get(zone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    dtfCache.set(zone, dtf);
  }
  return dtf;
}

// Milliseconds to ADD to a UTC instant to get the zone's wall clock.
// Negative for US zones, e.g. -4h for EDT.
export function tzOffsetMs(zone: string, utcMs: number): number {
  const parts = dtfFor(zone).formatToParts(utcMs);
  const p: Record<string, number> = {};
  for (const { type, value } of parts) {
    if (type !== "literal") p[type] = Number(value);
  }
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - utcMs;
}

// Anchored: a zone suffix (Z, -04:00) or any other trailing content must
// throw rather than silently shift the kickoff by the venue offset.
const NAIVE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

// Interpret a naive wall-clock ISO string as local time in the given zone.
// Two passes: guess the offset from the wall time read as UTC, then re-probe
// at the corrected instant so DST transitions resolve correctly.
export function wallTimeToUtcMs(naiveIso: string, zone: string): number {
  const m = NAIVE_ISO_RE.exec(naiveIso);
  if (!m) throw new Error(`not a naive ISO datetime: ${naiveIso}`);
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], s = +(m[6] ?? 0);
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(guess);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi
  ) {
    throw new Error(`not a real calendar datetime: ${naiveIso}`);
  }
  const utc1 = guess - tzOffsetMs(zone, guess);
  return guess - tzOffsetMs(zone, utc1);
}

const pad = (n: number) => String(n).padStart(2, "0");

// ISO string with numeric offset for the given zone, e.g.
// 2026-08-22T21:00:00-04:00.
export function utcToZonedIso(utcMs: number, zone: string): string {
  const off = tzOffsetMs(zone, utcMs);
  const w = new Date(utcMs + off);
  const offMin = Math.round(Math.abs(off) / 60000);
  const sign = off < 0 ? "-" : "+";
  return (
    `${w.getUTCFullYear()}-${pad(w.getUTCMonth() + 1)}-${pad(w.getUTCDate())}` +
    `T${pad(w.getUTCHours())}:${pad(w.getUTCMinutes())}:${pad(w.getUTCSeconds())}` +
    `${sign}${pad(Math.floor(offMin / 60))}:${pad(offMin % 60)}`
  );
}

export function toEtIso(naiveIso: string, venueZone: string): string {
  return utcToZonedIso(wallTimeToUtcMs(naiveIso, venueZone), ET_ZONE);
}

// Calendar arithmetic on YYYY-MM-DD strings, timezone-free.
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// Current date in Eastern Time as YYYY-MM-DD (en-CA formats exactly that).
export function todayEt(nowMs: number = Date.now()): string {
  return todayIn(ET_ZONE, nowMs);
}

// Current date in Pacific Time: the board's default day (the audience is
// Californian; report G Phase 4). The engine's run windows stay ET.
export const PT_ZONE = "America/Los_Angeles";

export function todayPt(nowMs: number = Date.now()): string {
  return todayIn(PT_ZONE, nowMs);
}

function todayIn(zone: string, nowMs: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(nowMs);
}
