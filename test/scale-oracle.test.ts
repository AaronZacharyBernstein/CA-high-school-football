// Full-scale California-first sweep simulation with an independent oracle.
//
// Builds a realistic world (California's 1,052-row list over 43 pages with
// the rank-597 gap, Nevada's 79-row list with the four NIAA California
// schools, 48 other state lists with realistic sizes, national pages, and a
// schedule payload per team), drives tick(env, "admin") from seed to done
// with the production LIMITS, and checks the result against an oracle
// computed in plain JS from the world alone.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS, tick, type Env } from "../src/engine";
import { BUILD_ID_SOURCE_URL, ORIGIN, STATE_SLUGS } from "../src/scrape";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const MIGRATION = readdirSync(join(ROOT, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(join(ROOT, "migrations", f), "utf8"))
  .join("\n");
const BID = "bid-scale-1";
const PAGE = 25;

// ---------------------------------------------------------------------------
// Metered D1 over node:sqlite. Batches run synchronously inside one
// transaction (D1 batches are atomic and serialized), so overlapping ticks
// can interleave only between D1 calls, as they do in production.

interface Meter {
  calls: number; // first/all/run outside a batch: one D1 subrequest each
  batches: number; // batch() calls: one D1 subrequest each
  stmts: number; // every statement executed, inside or outside batches
  changes: number; // rows written (sqlite changes()), base rows only
  maxBatchLen: number;
}
const zeroMeter = (): Meter => ({ calls: 0, batches: 0, stmts: 0, changes: 0, maxBatchLen: 0 });
const WRITE_RE = /^\s*(INSERT|UPDATE|DELETE)/i;

class Store {
  private cache = new Map<string, StatementSync>();
  private changesStmt: StatementSync;
  constructor(public db: DatabaseSync) {
    this.changesStmt = db.prepare("SELECT changes() AS n");
  }
  prep(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }
  changes(): number {
    return Number((this.changesStmt.get() as { n: number }).n);
  }
}

class MStmt {
  constructor(
    private d: MD1,
    private sql: string,
    private params: unknown[] = [],
  ) {}
  bind(...p: unknown[]): MStmt {
    return new MStmt(this.d, this.sql, p);
  }
  private exec(mode: "get" | "all" | "run"): unknown {
    const st = this.d.store.prep(this.sql) as unknown as Record<string, (...a: unknown[]) => unknown>;
    const out = st[mode](...this.params);
    if (WRITE_RE.test(this.sql)) {
      this.d.meter.changes += mode === "run" ? Number((out as { changes: number }).changes) : this.d.store.changes();
    }
    return out;
  }
  async first<T>(): Promise<T | null> {
    this.d.call();
    return ((this.exec("get") as T | undefined) ?? null) as T | null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    this.d.call();
    return { results: this.exec("all") as T[] };
  }
  async run(): Promise<{ success: boolean }> {
    this.d.call();
    this.exec("run");
    return { success: true };
  }
  runInBatch(): void {
    this.exec("run");
  }
}

class MD1 {
  meter = zeroMeter();
  // 1-based batch() call index at which this invocation "dies" (throws
  // before the chunk executes). 0 = never.
  dieAtBatch = 0;
  constructor(public store: Store) {}
  call(): void {
    this.meter.calls++;
    this.meter.stmts++;
  }
  prepare(sql: string): MStmt {
    return new MStmt(this, sql);
  }
  async batch(statements: MStmt[]): Promise<{ success: boolean }[]> {
    this.meter.batches++;
    if (this.dieAtBatch && this.meter.batches === this.dieAtBatch) {
      throw new Error("simulated isolate death mid-batch");
    }
    this.meter.stmts += statements.length;
    this.meter.maxBatchLen = Math.max(this.meter.maxBatchLen, statements.length);
    const db = this.store.db;
    db.exec("BEGIN");
    try {
      for (const s of statements) s.runInBatch();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return statements.map(() => ({ success: true }));
  }
}

// ---------------------------------------------------------------------------
// World

type Raw = {
  rank: number;
  schoolId: string;
  schoolName: string;
  schoolFormattedName: string;
  stateCode: string;
  overall: string;
  teamLink: string;
  teamSize: number;
  rating: number | null;
  schoolMascotUrl: string | null;
  [k: string]: unknown;
};

interface Team {
  id: string;
  name: string;
  city: string;
  st: string; // physical state as tuples and teamContext carry it
  link: string;
  list: string | null; // ranking list slug, null when unlisted
  pos: number | null; // 1-based position in the list
  rank: number | null;
  rating: number | null;
  record: string;
  teamSize: number;
  section: string;
  division: string;
  league: string;
  payloadRank: { rank: number; list: string; eight?: boolean } | null;
  eightMan: boolean; // world truth: league or division says 8-man
  hasContext: boolean;
}

interface Contest {
  id: string;
  home: string;
  away: string; // placeholder contests: a placeholder id not in teams
  date: string;
  kickoff: string;
  kind: "game" | "dead" | "tba" | "placeholder" | "prior";
  awayFirst: boolean;
}

interface World {
  lists: Map<string, { total: number; rows: Raw[] }>;
  teams: Map<string, Team>;
  contests: Contest[];
  byTeam: Map<string, Contest[]>;
  byPath: Map<string, string>;
  natlRows: Raw[];
  caScope: Set<string>;
  unlistedCa: string[];
  oosTargetsPlanned: Set<string>;
  route(url: string): { status: number; body: string };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const addDaysStr = (d: string, n: number) => {
  const t = Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
};
const pathOf = (link: string) => new URL(link).pathname.replace(/\/+$/, "");

// Per-state shape: [total, a = rows rated at or above ~66.02 (the 350th),
// b = rows at or above ~62.15 (the 500th)]. Sums are adjusted to 350 and
// 500 below. TX, FL and GA are the deep lists; OH needs page 2 at 500.
const STATE_CFG: Record<string, [number, number, number]> = {
  tx: [1224, 46, 58], fl: [700, 39, 53], ga: [430, 36, 45], oh: [710, 18, 31],
  al: [300, 16, 21], az: [250, 13, 18], nc: [420, 13, 18], pa: [567, 12, 17],
  la: [320, 12, 16], tn: [360, 11, 15], il: [540, 10, 16], sc: [230, 9, 12],
  va: [320, 9, 12], mi: [600, 8, 13], nj: [330, 8, 12], ms: [250, 8, 11],
  in: [330, 8, 11], md: [200, 7, 10], ut: [130, 7, 9], ok: [330, 7, 10],
  ky: [230, 6, 8], mo: [350, 6, 9], ar: [220, 6, 9], wa: [400, 5, 8],
  co: [190, 4, 6], mn: [360, 3, 5], wi: [450, 3, 5], or: [250, 3, 5],
  ny: [580, 3, 5], hi: [65, 3, 4], ia: [330, 2, 4], ks: [300, 2, 3],
  ne: [250, 2, 3], ma: [350, 2, 4], ct: [150, 1, 2], id: [150, 1, 2],
  nm: [110, 1, 2], ri: [45, 1, 1], de: [60, 1, 1], wv: [130, 1, 2],
  dc: [18, 1, 1], mt: [150, 0, 1], wy: [70, 0, 0], nd: [110, 0, 0],
  sd: [120, 0, 0], nh: [90, 0, 1], vt: [35, 0, 0], me: [70, 0, 0],
};
const DEEP = new Set(["tx", "fl", "ga", "oh"]);
const NV_A = 6;
const NV_B = 8;

const CA_SECTIONS = [
  "Southern Section", "Central Section", "North Coast Section", "Sac-Joaquin Section", "San Diego Section",
  "Central Coast Section", "Los Angeles City Section", "Northern Section", "Oakland Section", "San Francisco Section",
];

function curve(pos: number, anchors: [number, number][]): number {
  for (let i = 0; i < anchors.length - 1; i++) {
    const [p0, v0] = anchors[i];
    const [p1, v1] = anchors[i + 1];
    if (pos <= p1) return round2(v0 + ((v1 - v0) * (pos - p0)) / (p1 - p0));
  }
  return round2(anchors[anchors.length - 1][1]);
}

function anchorsFor(total: number, a: number, b: number, top: number, bottom: number): [number, number][] {
  const c = b + Math.max(1, Math.round(b * 0.12)) + 1;
  const d = Math.round(b * 1.7) + 3;
  const raw: [number, number][] = [[1, top]];
  let last = 1;
  const push = (p: number, v: number) => {
    const pp = Math.max(p, last + 0.1);
    if (pp < total && v < raw[raw.length - 1][1]) {
      raw.push([pp, v]);
      last = pp;
    }
  };
  if (a > 0) push(a + 0.5, 66.02);
  if (b > 0) push(b + 0.5, 62.15);
  push(c + 0.5, 60);
  push(d + 0.5, 55);
  raw.push([Math.max(total, last + 1), Math.min(bottom, raw[raw.length - 1][1] - 1)]);
  return raw;
}

interface WorldOpts { ohA?: number; pageTie?: boolean }
function buildWorld(seed = 20260924, opts: WorldOpts = {}): World {
  const rng = mulberry32(seed);
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(rng() * 4)]}${hex(3)}-${hex(12)}`;
  const pick = <T>(arr: T[]): T => arr[Math.floor(rng() * arr.length)];
  const shuffle = <T>(arr: T[]): T[] => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };
  const record = () => `${Math.floor(rng() * 5)}-${Math.floor(rng() * 5)}`;

  const lists = new Map<string, { total: number; rows: Raw[] }>();
  const teams = new Map<string, Team>();
  const byPath = new Map<string, string>();
  const register = (t: Team) => {
    if (teams.has(t.id)) throw new Error(`duplicate team ${t.id}`);
    teams.set(t.id, t);
    const p = pathOf(t.link);
    if (byPath.has(p)) throw new Error(`duplicate path ${p}`);
    byPath.set(p, t.id);
  };
  const synthRaw = (st: string, rank: number, rating: number | null, name?: string): Raw => {
    const id = uuid();
    const nm = name ?? `${st} Prep ${rank}`;
    const city = name ? name : `${st} City ${rank}`;
    return {
      rank, schoolId: id, schoolName: nm, schoolFormattedName: `${nm} (${city}, ${st})`, stateCode: st,
      overall: "2-2", teamLink: `${ORIGIN}/${st.toLowerCase()}/${slugify(city)}/${slugify(nm)}-${id.slice(0, 6)}/football/`,
      teamSize: 11, rating, schoolMascotUrl: null,
    };
  };
  const listTeam = (slug: string, r: Raw, pos: number): Team => {
    const ca = r.stateCode === "CA";
    return {
      id: r.schoolId, name: r.schoolName,
      city: /\(([^,)]*),/.exec(r.schoolFormattedName)?.[1] ?? r.schoolName,
      st: r.stateCode, link: r.teamLink, list: slug, pos, rank: r.rank, rating: r.rating,
      record: record(), teamSize: 11,
      section: ca ? pick(CA_SECTIONS) : `${r.stateCode} Association`,
      division: ca ? `Division ${1 + Math.floor(rng() * 14)}` : `Class ${1 + Math.floor(rng() * 6)}A`,
      league: `${slugify(r.schoolName).slice(0, 6)} League`,
      payloadRank: { rank: r.rank, list: slug.toUpperCase() },
      eightMan: false, hasContext: true,
    };
  };
  const addList = (slug: string, total: number, rows: Raw[]) => {
    lists.set(slug, { total, rows });
    rows.forEach((r, i) => register(listTeam(slug, r, i + 1)));
  };

  // California: real page 1 and page 43, synthesized middle, rank 597 gap.
  const caFix1 = JSON.parse(readFileSync(join(ROOT, "fixtures", "rankings-ca-1.json"), "utf8")).pageProps.rankingsListData;
  const caFix43 = JSON.parse(readFileSync(join(ROOT, "fixtures", "rankings-ca-43.json"), "utf8")).pageProps.rankingsListData;
  const caRows: Raw[] = [...caFix1.rankings];
  for (let pos = 26; pos <= 1050; pos++) {
    const rank = pos < 597 ? pos : pos + 1;
    caRows.push(synthRaw("CA", rank, round2(77.02 + ((pos - 25) * (-21.79 - 77.02)) / (1051 - 25))));
  }
  caRows.push(...caFix43.rankings);
  if (caRows.length !== 1052 || caFix1.totalCount !== 1052) throw new Error("CA list shape");

  // Nevada: synthesized pages 1-3 with Truckee (#18) and Needles (#62), real page 4.
  const nvFix4 = JSON.parse(readFileSync(join(ROOT, "fixtures", "rankings-nv-4.json"), "utf8")).pageProps.rankingsListData;
  const nvAnchors: [number, number][] = [[1, 95.31], [NV_A + 0.5, 66.02], [NV_B + 0.5, 62.15], [12.5, 60], [17.5, 55], [75, -9.93]];
  const nvRows: Raw[] = [];
  for (let pos = 1; pos <= 75; pos++) {
    const rating = curve(pos, nvAnchors);
    if (pos === 18) nvRows.push(synthRaw("CA", 18, rating, "Truckee"));
    else if (pos === 62) nvRows.push(synthRaw("CA", 62, rating, "Needles"));
    else nvRows.push(synthRaw("NV", pos, rating));
  }
  nvRows.push(...nvFix4.rankings);
  if (nvRows.length !== 79 || nvFix4.totalCount !== 79) throw new Error("NV list shape");

  // Other 48 lists: adjust a and b so sum(a) = 350 and sum(b) = 500.
  const cfg = Object.fromEntries(Object.entries(STATE_CFG).map(([k, v]) => [k, [...v] as [number, number, number]]));
  if (opts.ohA !== undefined) cfg.oh[1] = opts.ohA;
  const others = STATE_SLUGS.filter((s) => s !== "ca" && s !== "nv");
  if (others.length !== 48 || others.some((s) => !cfg[s])) throw new Error("state config");
  const adjust = (idx: 1 | 2, target: number, nvCount: number) => {
    let sum = others.reduce((n, s) => n + cfg[s][idx], nvCount);
    const adjustable = () => others.filter((s) => !DEEP.has(s)).sort((x, y) => cfg[y][idx] - cfg[x][idx]);
    let guard = 0;
    while (sum !== target && guard++ < 1000) {
      for (const s of adjustable()) {
        if (sum === target) break;
        if (sum > target && cfg[s][idx] > (idx === 2 ? cfg[s][1] : 0)) { cfg[s][idx]--; sum--; }
        else if (sum < target && cfg[s][idx] < 24 && (idx === 1 ? cfg[s][1] < cfg[s][2] : true)) { cfg[s][idx]++; sum++; }
      }
    }
    if (sum !== target) throw new Error(`could not adjust sum ${idx}`);
  };
  adjust(1, 350, NV_A);
  adjust(2, 500, NV_B);
  addList("ca", 1052, caRows);
  addList("nv", 79, nvRows);
  for (const s of others) {
    const [total, a, b] = cfg[s];
    const st = s.toUpperCase();
    const top = s === "tx" ? 105.52 : s === "fl" ? 101.4 : s === "ga" ? 99.6 : s === "oh" ? 95.2
      : a > 0 ? 66.02 + 1.6 * a + 4 + rng() * 3 : b > 0 ? 63.4 : 48 + rng() * 10;
    const anchors = anchorsFor(total, a, b, top, -25 + rng() * 15);
    const rows: Raw[] = [];
    for (let pos = 1; pos <= total; pos++) rows.push(synthRaw(st, pos, curve(pos, anchors)));
    addList(s, total, rows);
  }

  // Ties at the 350 and 500 boundaries: a team just outside the cut gets the
  // cut's exact rating and a smaller school_id, so the tie-break by
  // school_id (not rank order) must put it in and push the other out.
  const nonCaSorted = () =>
    [...teams.values()]
      .filter((t) => t.list && t.st !== "CA" && t.rating !== null)
      .sort((x, y) => y.rating! - x.rating! || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const makeTie = (n: number) => {
    const sorted = nonCaSorted();
    const y = sorted[n - 1];
    for (let k = n; k < n + 30; k++) {
      const z = sorted[k];
      if (z.id >= y.id) continue;
      const rows = lists.get(z.list!)!.rows;
      const prev = z.pos! > 1 ? rows[z.pos! - 2] : null;
      if (prev && (prev.rating ?? -1e9) < y.rating!) continue;
      z.rating = y.rating;
      rows[z.pos! - 1].rating = y.rating;
      return;
    }
    throw new Error(`no tie candidate at ${n}`);
  };
  if (opts.pageTie) {
    // A tie block at the 350 cut that straddles a page boundary: rows
    // a+1..26 of a non-deep list all get the cut's rating, so the list's
    // page-1 last row equals the cut and page 2's first row is in the tie.
    const sorted = nonCaSorted();
    const R = sorted[349].rating!;
    const cands = others.filter((s) => !DEEP.has(s) && cfg[s][1] > 0 && lists.get(s)!.total > 30);
    const L = cands.find((s) => {
      const rows = lists.get(s)!.rows;
      return rows[25].schoolId < rows[24].schoolId && rows[25].schoolId < sorted[349].id;
    }) ?? cands[0];
    const rows = lists.get(L)!.rows;
    for (let pos = cfg[L][1] + 1; pos <= 26; pos++) {
      rows[pos - 1].rating = R;
      teams.get(rows[pos - 1].schoolId)!.rating = R;
    }
    (globalThis as { __pageTieList?: string }).__pageTieList = L;
  } else {
    makeTie(350);
  }
  makeTie(500);

  // Every list must still follow ratings by rank (non-strictly), except
  // Nevada's foreign-order South Tahoe row.
  for (const [slug, l] of lists) {
    for (let i = 1; i < l.rows.length; i++) {
      if (slug === "nv" && l.rows[i].rank === 597) continue;
      if ((l.rows[i].rating ?? 0) > (l.rows[i - 1].rating ?? 0)) throw new Error(`rating order ${slug} ${i}`);
    }
  }

  // Unlisted teams.
  const unlisted = (st: string, name: string, extra: Partial<Team>): Team => {
    const id = uuid();
    const t: Team = {
      id, name, city: name, st, link: `${ORIGIN}/${st.toLowerCase()}/${slugify(name)}/${slugify(name)}-${id.slice(0, 6)}/football/`,
      list: null, pos: null, rank: null, rating: null, record: record(), teamSize: 11,
      section: "", division: "", league: "", payloadRank: null, eightMan: false, hasContext: true, ...extra,
    };
    register(t);
    return t;
  };
  const unlistedCa: Team[] = [
    unlisted("CA", "Sierra", { teamSize: 8, section: "Central Section", division: "Division 8 Man", league: "8-Man Freelance (8 Man)", eightMan: true }),
    unlisted("CA", "Florin", { teamSize: 8, section: "Sac-Joaquin Section", league: "Northern Pacific Athletic (8 Man)", payloadRank: { rank: 83, list: "CA", eight: true }, eightMan: true }),
    unlisted("CA", "Delta", { teamSize: 8, league: "Sacramento Valley 8-Man", eightMan: true }),
    unlisted("CA", "Foresthill", { teamSize: 8, league: "Golden Sierra (8 Man)", eightMan: true }),
    unlisted("CA", "Mira Loma", { teamSize: 8, division: "8-Man Division 1", eightMan: true }),
    unlisted("CA", "Encina", { teamSize: 8, league: "Capital Valley (8 Man)", eightMan: true }),
    unlisted("CA", "Valley", { teamSize: 8, division: "Eight Man Division", eightMan: true }),
    unlisted("CA", "Elsie Allen", { teamSize: 8, league: "North Bay Redwood (8 Man)", eightMan: true }),
    unlisted("CA", "Hayfork", { teamSize: 8, league: "Northern Section 8-Man", eightMan: true }),
    unlisted("CA", "Trona", { teamSize: 8, league: "Southern Section 8-Man", eightMan: true }),
    unlisted("CA", "Calistoga", { teamSize: 8, league: "North Central III (8 Man)", eightMan: true }),
    unlisted("CA", "Central West", { teamSize: 8, section: "Central Section", division: "Division V" }),
    unlisted("CA", "Maricopa", { teamSize: 11, section: "Central Section", division: "Division 8", league: "Mountain Oak" }),
    unlisted("CA", "Borrego Springs", { hasContext: false }),
  ];
  const unlistedOos: Team[] = [
    unlisted("AK", "Eagle River", { payloadRank: { rank: 3, list: "AK" }, league: "Cook Inlet" }),
    unlisted("AK", "Dimond", { payloadRank: { rank: 5, list: "AK" }, league: "Cook Inlet" }),
    unlisted("OR", "Crane", { teamSize: 8, payloadRank: { rank: 4, list: "OR", eight: true }, league: "High Desert (8 Man)", eightMan: true }),
    unlisted("OR", "Prospect", { teamSize: 8, league: "Skyline (8 Man)", eightMan: true }),
    unlisted("NV", "Beatty", { teamSize: 8, league: "1A Southern (8 Man)", eightMan: true }),
    unlisted("AZ", "Salome", { hasContext: false }),
  ];

  // Scopes as the world defines them.
  const caScope = new Set([...teams.values()].filter((t) => t.list && t.st === "CA").map((t) => t.id));
  const caTeams = [...caScope].map((id) => teams.get(id)!);
  const niaa = caTeams.filter((t) => t.list === "nv");
  const caListTeams = caTeams.filter((t) => t.list === "ca");

  // Candidate out-of-state opponents.
  const at = (slug: string, pos: number) => teams.get(lists.get(slug)!.rows[pos - 1].schoolId)!;
  const poolOos = [at("nv", 1), at("nv", 2), at("nv", 3), at("az", 1), at("az", 2), at("az", 3), at("az", 4),
    at("ut", 1), at("ut", 2), at("tx", 20), at("tx", 30), at("fl", 10), at("hi", 1), at("co", 1), at("or", 1)];
  const nvOos = lists.get("nv")!.rows.filter((r) => r.stateCode === "NV" && (r.rating ?? 0) < 50).map((r) => teams.get(r.schoolId)!);
  const range = (slug: string, lo: number, hi: number, n: number) => {
    const out = new Set<Team>();
    while (out.size < n) out.add(at(slug, lo + Math.floor(rng() * (hi - lo + 1))));
    return [...out];
  };
  const otherOos = [
    ...range("az", 15, 150, 8), ...range("or", 4, 120, 5), ...range("ut", 8, 80, 4), ...range("hi", 3, 40, 3),
    ...range("id", 2, 60, 3), ...range("tx", 60, 600, 2), ...range("nm", 3, 40, 1), ...range("pa", 20, 200, 1),
    ...range("co", 5, 90, 2), ...range("wa", 6, 100, 1),
  ];

  const WEEKS = Array.from({ length: 12 }, (_, k) => addDaysStr("2026-08-21", 7 * k));
  const contests: Contest[] = [];
  const booked = WEEKS.map(() => new Set<string>());
  const when = (friday: string, nat = false) => {
    const r = rng();
    if (r < 0.12) return { date: addDaysStr(friday, -1), kickoff: `${addDaysStr(friday, -1)}T19:00:00` };
    if (r < (nat ? 0.2 : 0.17)) return { date: addDaysStr(friday, 1), kickoff: `${addDaysStr(friday, 1)}T13:00:00` };
    return { date: friday, kickoff: `${friday}T19:00:00` };
  };
  const addContest = (w: number, home: string, away: string, kind: Contest["kind"] = "game", nat = false) => {
    const { date, kickoff } = when(WEEKS[w], nat);
    contests.push({ id: uuid(), home, away, date, kickoff, kind, awayFirst: rng() < 0.5 });
    booked[w].add(home);
    booked[w].add(away);
  };
  const pair = (w: number, x: string, y: string, nat = false) => (rng() < 0.5 ? addContest(w, x, y, "game", nat) : addContest(w, y, x, "game", nat));

  // California season: 12 weeks, 10 games each (two byes), about 100
  // out-of-state games weighted to the non-league weeks, NIAA schools
  // mostly against Nevada, about 38 games against unlisted CA schools.
  const byes = new Map(caTeams.map((t) => {
    const b1 = Math.floor(rng() * 12);
    let b2 = Math.floor(rng() * 12);
    while (b2 === b1) b2 = Math.floor(rng() * 12);
    return [t.id, new Set([b1, b2])];
  }));
  const OOS_PLAN = [18, 28, 23, 11, 8, 3, 3, 2, 2, 1, 1, 1];
  const UNLISTED_PLAN = [4, 4, 4, 3, 3, 3, 3, 3, 3, 3, 3, 2];
  const oosTargetsPlanned = new Set<string>();
  for (let w = 0; w < 12; w++) {
    const avail = new Set(shuffle(caTeams.filter((t) => !byes.get(t.id)!.has(w)).map((t) => t.id)));
    const take = (pred: (t: Team) => boolean): string | null => {
      for (const id of avail) if (pred(teams.get(id)!)) { avail.delete(id); return id; }
      return null;
    };
    for (const t of niaa) {
      if (!avail.has(t.id) || rng() >= 0.7) continue;
      const opp = shuffle([...nvOos]).find((o) => !booked[w].has(o.id));
      if (!opp) continue;
      avail.delete(t.id);
      pair(w, t.id, opp.id);
    }
    for (let k = 0; k < OOS_PLAN[w]; k++) {
      const caId = rng() < 0.45 ? take((t) => t.list === "ca" && (t.rank ?? 0) <= 100) : take((t) => t.list === "ca");
      if (!caId) continue;
      const r = rng();
      const src = r < 0.15 ? poolOos : r < 0.5 ? nvOos : r < 0.85 ? otherOos : unlistedOos;
      const opp = shuffle([...src]).find((o) => !booked[w].has(o.id));
      if (!opp) { avail.add(caId); continue; }
      pair(w, caId, opp.id);
    }
    for (let k = 0; k < UNLISTED_PLAN[w]; k++) {
      const caId = rng() < 0.9 ? take((t) => t.list === "ca" && (t.rank ?? 0) > 700) : take(() => true);
      if (!caId) continue;
      const opp = shuffle([...unlistedCa]).find((o) => !booked[w].has(o.id));
      if (!opp) { avail.add(caId); continue; }
      pair(w, caId, opp.id);
    }
    const rest = [...avail];
    for (let i = 0; i + 1 < rest.length; i += 2) pair(w, rest[i], rest[i + 1]);
  }
  void caListTeams;

  // National season: every non-CA listed team rated 50 or better plays
  // same-state neighbours by rank (bands of 12), skipping booked weeks.
  for (const [slug, l] of lists) {
    if (slug === "ca") continue;
    const eligible = l.rows.filter((r) => r.stateCode !== "CA" && (r.rating ?? -1e9) >= 50).map((r) => r.schoolId);
    for (let w = 0; w < 12; w++) {
      const avail = eligible.filter((id) => !booked[w].has(id) && rng() > 0.06);
      for (let i = 0; i < avail.length; i += 12) {
        const band = shuffle(avail.slice(i, i + 12));
        for (let j = 0; j + 1 < band.length; j += 2) pair(w, band[j], band[j + 1], true);
      }
    }
  }

  // Junk that must never reach games: dead, date-TBA, placeholder and
  // prior-season contests between California teams.
  const caIds = [...caScope];
  for (let k = 0; k < 20; k++) addContest(Math.floor(rng() * 12), pick(caIds), pick(caIds), "dead");
  for (let k = 0; k < 8; k++) addContest(Math.floor(rng() * 12), pick(caIds), pick(caIds), "tba");
  for (let k = 0; k < 5; k++) {
    contests.push({ id: uuid(), home: pick(caIds), away: `ph-${uuid()}`, date: WEEKS[3], kickoff: `${WEEKS[3]}T19:00:00`, kind: "placeholder", awayFirst: false });
  }
  for (let k = 0; k < 4; k++) {
    contests.push({ id: uuid(), home: pick(caIds), away: pick(caIds), date: "2025-10-03", kickoff: "2025-10-03T19:00:00", kind: "prior", awayFirst: false });
  }

  const byTeam = new Map<string, Contest[]>();
  for (const c of contests) {
    for (const id of [c.home, c.away]) {
      if (!byTeam.has(id)) byTeam.set(id, []);
      byTeam.get(id)!.push(c);
    }
  }

  // National editorial Top 100: the 100 best-rated teams of any state.
  const natlRows: Raw[] = [...teams.values()]
    .filter((t) => t.list && t.rating !== null)
    .sort((x, y) => y.rating! - x.rating!)
    .slice(0, 100)
    .map((t, i) => ({
      rank: i + 1, schoolId: t.id, schoolName: t.name, schoolFormattedName: `${t.name} (${t.city}, ${t.st})`,
      stateCode: t.st, overall: "0-0-0", teamLink: t.link, teamSize: 11, rating: null, schoolMascotUrl: null,
    }));

  const teamTuple = (id: string, isAway: 0 | 1): unknown[] => {
    const t = teams.get(id)!;
    const tu: unknown[] = new Array(32).fill(null);
    tu[1] = id;
    tu[11] = isAway;
    tu[13] = t.link;
    tu[14] = t.name;
    tu[15] = t.city;
    tu[16] = t.st;
    tu[18] = "";
    tu[20] = null;
    return tu;
  };
  const placeholderTuple = (id: string, isAway: 0 | 1): unknown[] => {
    const tu: unknown[] = new Array(32).fill(null);
    tu[1] = id;
    tu[11] = isAway;
    tu[14] = "Tournament Opponent";
    tu[16] = "  ";
    return tu;
  };
  const contestTuple = (c: Contest): unknown[] => {
    const arr: unknown[] = new Array(41).fill(null);
    const home = teamTuple(c.home, 0);
    const away = c.kind === "placeholder" ? placeholderTuple(c.away, 1) : teamTuple(c.away, 1);
    arr[0] = c.awayFirst ? [away, home] : [home, away];
    arr[1] = c.id;
    arr[11] = c.kind === "tba" ? "1900-01-01T00:00:00" : c.kickoff;
    arr[18] = c.kind === "dead" ? null : `${ORIGIN}/games/${c.id}`;
    arr[21] = "Game";
    arr[28] = c.kind === "dead" ? "ContestState is Deleted." : c.kind === "tba" ? "Date is TBA." : "ContestState is Pregame.";
    return arr;
  };
  const schedulePayload = (id: string): string => {
    const t = teams.get(id)!;
    const teamContext: Record<string, unknown> = {
      standingsData: { overallStanding: { overallWinLossTies: t.record } },
    };
    if (t.hasContext) {
      teamContext.data = {
        teamId: t.id, schoolName: t.name, stateCode: t.st, schoolZipCode: "", teamSize: t.teamSize,
        sectionName: t.section, sectionDivisionName: t.division, stateDivisionName: "", leagueName: t.league,
      };
      teamContext.rankingsData = {
        data: t.payloadRank
          ? [{
              rankingType: 1, rank: t.payloadRank.rank, contextId: t.payloadRank.list,
              canonicalUrl: `${ORIGIN}/${t.payloadRank.list.toLowerCase()}/football/rankings/${t.payloadRank.eight ? "?teamsize=8" : ""}`,
            }]
          : [],
      };
    }
    return JSON.stringify({ pageProps: { contests: (byTeam.get(id) ?? []).map(contestTuple), teamContext } });
  };
  const listPage = (slug: string, page: number) => {
    const l = lists.get(slug);
    if (!l) return { status: 404, body: "no list" };
    return {
      status: 200,
      body: JSON.stringify({
        pageProps: { rankingsListData: { totalCount: l.total, rankings: l.rows.slice((page - 1) * PAGE, page * PAGE) } },
      }),
    };
  };
  const STATE_RE = new RegExp(`^${ORIGIN}/_next/data/${BID}/([a-z]{2})/football/rankings/(\\d+)/\\.json$`);
  const NATL_RE = new RegExp(`^${ORIGIN}/_next/data/${BID}/football/rankings/(\\d+)/\\.json$`);
  const SCHED_RE = new RegExp(`^${ORIGIN}/_next/data/${BID}(/.+)/schedule/\\.json$`);
  const route = (url: string) => {
    if (url.startsWith(`${BUILD_ID_SOURCE_URL}?cb=`)) return { status: 200, body: `<script>{"buildId":"${BID}","x":1}</script>` };
    let m = STATE_RE.exec(url);
    if (m) return listPage(m[1], Number(m[2]));
    m = NATL_RE.exec(url);
    if (m) {
      const p = Number(m[1]);
      return { status: 200, body: JSON.stringify({ pageProps: { rankingsListData: { totalCount: 100, rankings: natlRows.slice((p - 1) * PAGE, p * PAGE) } } }) };
    }
    m = SCHED_RE.exec(url);
    if (m) {
      const id = byPath.get(m[1]);
      if (id) return { status: 200, body: schedulePayload(id) };
    }
    return { status: 404, body: "not found" };
  };

  return {
    lists, teams, contests, byTeam, byPath, natlRows, caScope,
    unlistedCa: unlistedCa.map((t) => t.id), oosTargetsPlanned, route,
  };
}

// ---------------------------------------------------------------------------
// Oracle: plain JS over the world, no engine code.

interface Oracle {
  n: number;
  pool: string[];
  cut: number;
  caScope: Set<string>;
  tracked: Set<string>;
  justified: Set<string>; // "slug:page" of non-full lists (page 1 included)
  strict: Set<string>; // pages holding a pool team (page 1 included)
  games: Map<string, Contest>;
  targets: Set<string>;
  ratingPages: Set<string>;
  isCa: Map<string, number>;
  avg: Map<string, number | null>;
  matchup: Map<string, number | null>;
  undated: number;
}

function etDate(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

function oracle(w: World, n: number, startMs: number): Oracle {
  const byId = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  const listed = [...w.teams.values()].filter((t) => t.list);
  const nonCa = listed.filter((t) => t.st !== "CA" && t.rating !== null).sort((x, y) => y.rating! - x.rating! || byId(x.id, y.id));
  const pool = nonCa.slice(0, n).map((t) => t.id);
  const cut = w.teams.get(pool[n - 1])!.rating!;
  const caScope = new Set(listed.filter((t) => t.st === "CA").map((t) => t.id));
  const tracked = new Set([...caScope, ...pool]);
  const poolSet = new Set(pool);

  const justified = new Set<string>();
  const strict = new Set<string>();
  for (const [slug, l] of w.lists) {
    if (slug === "ca" || slug === "nv") continue;
    const pages = Math.ceil(l.total / PAGE);
    justified.add(`${slug}:1`);
    strict.add(`${slug}:1`);
    for (let p = 1; p < pages; p++) {
      const last = l.rows[p * PAGE - 1];
      if (!justified.has(`${slug}:${p}`) || (last.rating ?? -1e9) < cut) break;
      justified.add(`${slug}:${p + 1}`);
    }
    l.rows.forEach((r, i) => { if (poolSet.has(r.schoolId)) strict.add(`${slug}:${Math.floor(i / PAGE) + 1}`); });
  }
  const stage1 = new Set<string>(justified);
  for (const slug of ["ca", "nv"]) for (let p = 1; p <= Math.ceil(w.lists.get(slug)!.total / PAGE); p++) stage1.add(`${slug}:${p}`);
  const onPage = new Map<string, string>(); // team -> "slug:page"
  for (const [slug, l] of w.lists) l.rows.forEach((r, i) => onPage.set(r.schoolId, `${slug}:${Math.floor(i / PAGE) + 1}`));

  const games = new Map<string, Contest>();
  for (const c of w.contests) if (c.kind === "game" && (tracked.has(c.home) || tracked.has(c.away))) games.set(c.id, c);

  const from = (() => {
    const d = etDate(startMs);
    return addDaysStr(d, -7);
  })();
  const targets = new Set<string>();
  for (const g of games.values()) {
    for (const [c, o] of [[g.home, g.away], [g.away, g.home]]) {
      if (!caScope.has(c) || tracked.has(o)) continue;
      const ot = w.teams.get(o)!;
      if (ot.st === "CA" || g.date >= from) targets.add(o);
    }
  }
  const ratingPages = new Set<string>();
  for (const id of targets) {
    const t = w.teams.get(id)!;
    const r = t.hasContext && t.payloadRank && !t.payloadRank.eight ? t.payloadRank : null;
    if (!r) continue;
    const slug = r.list.toLowerCase();
    if (!(STATE_SLUGS as readonly string[]).includes(slug)) continue;
    const loc = onPage.get(id);
    if (loc && stage1.has(loc)) continue; // already listed this run
    const key = `${slug}:${Math.ceil(r.rank / PAGE)}`;
    if (!stage1.has(key)) ratingPages.add(key);
  }
  const fetchedPages = new Set([...stage1, ...ratingPages]);
  const fresh = (id: string) => {
    const t = w.teams.get(id);
    return !!t && t.rating !== null && !!onPage.get(id) && fetchedPages.has(onPage.get(id)!);
  };
  const eightChecked = (id: string) => {
    const t = w.teams.get(id)!;
    return targets.has(id) && t.hasContext && t.eightMan;
  };
  const isCa = new Map<string, number>();
  const avg = new Map<string, number | null>();
  const matchup = new Map<string, number | null>();
  for (const g of games.values()) {
    const [h, a] = [g.home, g.away];
    const hasCa = caScope.has(h) || caScope.has(a);
    const excluded = [h, a].some((x) => w.teams.get(x)!.st === "CA" && !caScope.has(x) && eightChecked(x));
    const v = hasCa && !excluded ? 1 : 0;
    isCa.set(g.id, v);
    const hr = w.teams.get(h)!.rating;
    const ar = w.teams.get(a)!.rating;
    if (v === 1) {
      const hf = fresh(h);
      const af = fresh(a);
      avg.set(g.id, hf && af ? (hr! + ar!) / 2 : caScope.has(h) && hf ? hr : caScope.has(a) && af ? ar : null);
    } else avg.set(g.id, null);
    matchup.set(g.id, tracked.has(h) && tracked.has(a) && hr !== null && ar !== null ? Math.min(hr, ar) : null);
  }
  const undatedIds = new Set<string>();
  for (const c of w.contests) if (c.kind === "tba" && (caScope.has(c.home) || caScope.has(c.away))) undatedIds.add(c.id);
  return { n, pool, cut, caScope, tracked, justified, strict, games, targets, ratingPages, isCa, avg, matchup, undated: undatedIds.size };
}

// ---------------------------------------------------------------------------
// Driving and reading back

interface TickRow {
  i: number;
  state: string;
  note?: string;
  fetches: number;
  calls: number;
  batches: number;
  stmts: number;
  changes: number;
  maxBatchLen: number;
  processed?: number;
  died?: boolean;
}

function makeEnv(d1: MD1, w: World, log: string[], delay?: () => number): Env {
  return {
    DB: d1 as unknown as D1Database,
    FETCHER: {
      idFromName: (x: string) => x,
      get: () => ({
        fetch: async (proxyUrl: string) => {
          const target = new URL(proxyUrl).searchParams.get("url") ?? "";
          log.push(target);
          if (delay) await new Promise((r) => setTimeout(r, Math.floor(delay() * 4)));
          const r = w.route(target);
          return new Response(r.body, { status: r.status });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
}

async function driveSequential(store: Store, w: World, startMs: number, max = 60): Promise<{ ticks: TickRow[]; log: string[] }> {
  const ticks: TickRow[] = [];
  const log: string[] = [];
  let t = startMs;
  for (let i = 0; i < max; i++) {
    vi.setSystemTime(new Date(t));
    const d1 = new MD1(store);
    const before = log.length;
    const r = await tick(makeEnv(d1, w, log), "admin");
    ticks.push({ i, state: r.state, note: r.note, fetches: log.length - before, ...d1.meter, processed: r.processed });
    if (r.state === "done" || r.state === "failed") return { ticks, log };
    t += 60_000;
  }
  throw new Error(`run did not finish in ${max} ticks: ${JSON.stringify(ticks.at(-1))}`);
}

interface Readback {
  runId: number;
  run: Record<string, unknown>;
  pool: string[];
  caScope: Set<string>;
  tracked: Set<string>;
  adaptive: Set<string>;
  ratePages: Set<string>;
  allState: Set<string>;
  enrich: string[];
  games: Map<string, { is_ca: number | null; avg_score: number | null; matchup_score: number | null; home_id: string; away_id: string }>;
  queue: { kind: string; status: string; n: number; attempts: number }[];
  dupUrls: number;
}

function readback(db: DatabaseSync, runId: number): Readback {
  const ids = (sql: string) => (db.prepare(sql).all(runId) as { school_id: string }[]).map((r) => r.school_id);
  const stateItems = db.prepare("SELECT payload FROM scrape_queue WHERE run_id=? AND kind='state'").all(runId) as { payload: string }[];
  const adaptive = new Set<string>();
  const ratePages = new Set<string>();
  const allState = new Set<string>();
  for (const s of stateItems) {
    const p = JSON.parse(s.payload) as { slug: string; page: number; rate?: boolean };
    allState.add(`${p.slug}:${p.page}`);
    if (p.rate) ratePages.add(`${p.slug}:${p.page}`);
    else if (p.slug !== "ca" && p.slug !== "nv") adaptive.add(`${p.slug}:${p.page}`);
  }
  const games = new Map<string, { is_ca: number | null; avg_score: number | null; matchup_score: number | null; home_id: string; away_id: string }>();
  for (const g of db.prepare("SELECT contest_id, home_id, away_id, is_ca, avg_score, matchup_score FROM games WHERE last_seen_run=?").all(runId) as {
    contest_id: string; home_id: string; away_id: string; is_ca: number | null; avg_score: number | null; matchup_score: number | null;
  }[]) games.set(g.contest_id, g);
  return {
    runId,
    run: db.prepare("SELECT * FROM runs WHERE run_id=?").get(runId) as Record<string, unknown>,
    pool: ids("SELECT school_id FROM teams WHERE natl_pool_run=? ORDER BY rating DESC, school_id"),
    caScope: new Set(ids("SELECT school_id FROM teams WHERE tracked_run=? AND home_state='CA'")),
    tracked: new Set(ids("SELECT school_id FROM teams WHERE tracked_run=?")),
    adaptive, ratePages, allState,
    enrich: (db.prepare("SELECT json_extract(payload, '$.schoolId') AS id FROM scrape_queue WHERE run_id=? AND kind='enrich'").all(runId) as { id: string }[]).map((r) => r.id),
    games,
    queue: db.prepare("SELECT kind, status, COUNT(*) AS n, SUM(attempts) AS attempts FROM scrape_queue WHERE run_id=? GROUP BY kind, status").all(runId) as {
      kind: string; status: string; n: number; attempts: number;
    }[],
    dupUrls: (db.prepare("SELECT COUNT(*) AS n FROM (SELECT url FROM scrape_queue WHERE run_id=? GROUP BY url HAVING COUNT(*) > 1)").get(runId) as { n: number }).n,
  };
}

function classify(log: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const inc = (k: string) => (out[k] = (out[k] ?? 0) + 1);
  for (const u of log) {
    if (u.startsWith(BUILD_ID_SOURCE_URL)) inc("buildId");
    else if (/\/_next\/data\/[^/]+\/football\/rankings\//.test(u)) inc("natl");
    else if (/\/_next\/data\/[^/]+\/ca\/football\/rankings\//.test(u)) inc("state:ca");
    else if (/\/_next\/data\/[^/]+\/nv\/football\/rankings\//.test(u)) inc("state:nv");
    else if (/\/football\/rankings\/1\/\.json$/.test(u)) inc("state:page1");
    else if (/\/football\/rankings\//.test(u)) inc("state:deeper");
    else if (u.endsWith("/schedule/.json")) inc("schedule");
    else inc("other");
  }
  out.total = log.length;
  return out;
}

interface Compare {
  mismatches: Record<string, string[]>;
  info: Record<string, unknown>;
}

function compare(w: World, o: Oracle, rb: Readback, log: string[]): Compare {
  const mm: Record<string, string[]> = {};
  const add = (k: string, s: string) => (mm[k] ??= []).push(s);
  const name = (id: string) => {
    const t = w.teams.get(id);
    return t ? `${t.name} [${t.st}${t.list ? ` ${t.list}#${t.rank}` : " unlisted"} r=${t.rating}]` : id;
  };

  // Pool: exact set and order.
  const opool = new Set(o.pool);
  const epool = new Set(rb.pool);
  for (const id of o.pool) if (!epool.has(id)) add("pool.missing", name(id));
  for (const id of rb.pool) if (!opool.has(id)) add("pool.extra", name(id));
  if (rb.pool.length !== o.pool.length) add("pool.size", `engine ${rb.pool.length} oracle ${o.pool.length}`);

  // California scope.
  for (const id of o.caScope) if (!rb.caScope.has(id)) add("ca.missing", name(id));
  for (const id of rb.caScope) if (!o.caScope.has(id)) add("ca.extra", name(id));
  for (const id of rb.tracked) if (!o.tracked.has(id)) add("tracked.extra", name(id));

  // Adaptive pages.
  const adaptiveAll = new Set([...rb.adaptive]);
  for (const k of o.justified) if (!adaptiveAll.has(k)) add("pages.missedJustified", k);
  for (const k of o.strict) if (!adaptiveAll.has(k)) add("pages.missedStrict", k);
  const extra = [...adaptiveAll].filter((k) => !o.justified.has(k)).sort();
  const notStrict = [...adaptiveAll].filter((k) => !o.strict.has(k) && !k.endsWith(":1")).sort();

  // Enrichment targets.
  const enrichSet = new Set(rb.enrich);
  for (const id of o.targets) if (!enrichSet.has(id)) add("enrich.missing", name(id));
  for (const id of enrichSet) if (!o.targets.has(id)) add("enrich.extra", name(id));
  if (enrichSet.size !== rb.enrich.length) add("enrich.dupes", `${rb.enrich.length - enrichSet.size}`);

  // Rating pages (relative to the pages stage 1 actually read).
  const stage1Engine = new Set([...rb.allState].filter((k) => !rb.ratePages.has(k)));
  const expectRate = new Set([...o.ratingPages].filter((k) => !stage1Engine.has(k)));
  for (const k of expectRate) if (!rb.ratePages.has(k)) add("ratePages.missing", k);
  for (const k of rb.ratePages) if (!expectRate.has(k)) add("ratePages.extra", k);

  // Games stored and their board values.
  for (const [id, c] of o.games) {
    const g = rb.games.get(id);
    if (!g) { add("games.missing", `${id} ${name(c.home)} v ${name(c.away)} ${c.date}`); continue; }
    if (g.home_id !== c.home || g.away_id !== c.away) add("games.sides", id);
    const eIsCa = o.isCa.get(id)!;
    if (g.is_ca !== eIsCa) add("is_ca", `${id} ${c.date} ${name(c.home)} v ${name(c.away)}: engine ${g.is_ca} oracle ${eIsCa}`);
    const ea = o.avg.get(id) ?? null;
    const ga = g.avg_score;
    if ((ea === null) !== (ga === null) || (ea !== null && ga !== null && Math.abs(ea - ga) > 1e-9)) {
      add("avg_score", `${id} ${c.date} ${name(c.home)} v ${name(c.away)}: engine ${ga} oracle ${ea}`);
    }
    const em = o.matchup.get(id) ?? null;
    const gm = g.matchup_score;
    if ((em === null) !== (gm === null) || (em !== null && gm !== null && Math.abs(em - gm) > 1e-9)) {
      add("matchup_score", `${id}: engine ${gm} oracle ${em}`);
    }
  }
  for (const id of rb.games.keys()) if (!o.games.has(id)) add("games.extra", id);
  if (rb.dupUrls > 0) add("queue.dupUrls", String(rb.dupUrls));

  const notes = String(rb.run.notes ?? "");
  if (!notes.includes(`undated CA contests: ${o.undated}`)) add("notes.undated", `${notes} (oracle ${o.undated})`);

  return {
    mismatches: mm,
    info: {
      n: o.n,
      cut: o.cut,
      runStatus: rb.run.status,
      notes,
      adaptiveEngine: [...rb.adaptive].filter((k) => !k.endsWith(":1")).sort(),
      adaptiveJustified: [...o.justified].filter((k) => !k.endsWith(":1")).sort(),
      adaptiveStrict: [...o.strict].filter((k) => !k.endsWith(":1")).sort(),
      adaptiveOverFetch: extra,
      adaptiveNoPoolTeam: notStrict,
      ratePagesEngine: [...rb.ratePages].sort(),
      ratePagesOracle: [...o.ratingPages].sort(),
      enrichEngine: rb.enrich.length,
      enrichOracle: o.targets.size,
      enrichOos: [...o.targets].filter((id) => w.teams.get(id)!.st !== "CA").length,
      enrichCrossover: [...o.targets].filter((id) => w.teams.get(id)!.st === "CA").length,
      gamesEngine: rb.games.size,
      gamesOracle: o.games.size,
      isCaGames: [...o.isCa.values()].filter((v) => v === 1).length,
      fetches: classify(log),
      queue: rb.queue,
    },
  };
}

function summarize(ticks: TickRow[]) {
  return {
    ticks: ticks.length,
    maxStmtsPerTick: Math.max(...ticks.map((t) => t.stmts)),
    maxBatchCallsPerTick: Math.max(...ticks.map((t) => t.batches)),
    maxD1SubrequestsPerTick: Math.max(...ticks.map((t) => t.batches + t.calls)),
    maxFetchesPerTick: Math.max(...ticks.map((t) => t.fetches)),
    maxSubrequestsPerTick: Math.max(...ticks.map((t) => t.batches + t.calls + t.fetches)),
    maxBatchLen: Math.max(...ticks.map((t) => t.maxBatchLen)),
    rowsWritten: ticks.reduce((n, t) => n + t.changes, 0),
    perTick: ticks.map((t) => ({ i: t.i, state: t.state, note: t.note?.slice(0, 90), fetches: t.fetches, calls: t.calls, batches: t.batches, stmts: t.stmts, changes: t.changes })),
  };
}

// Scenario summaries were written to disk while the simulation was being
// built; the suite keeps the calls as documentation but writes nothing.
function save(_name: string, _data: unknown): void {}

// ---------------------------------------------------------------------------

// Snapshot at import: every field, schedFailShare included, at its production value.
const PROD = { ...LIMITS };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  Object.assign(LIMITS, PROD);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("full-scale California-first sweep against an oracle", () => {
  const scenarios = [
    { label: "sept", start: "2026-09-24T11:00:30.000Z", n: 350 },
    { label: "nov", start: "2026-11-05T11:00:30.000Z", n: 500 },
  ];
  for (const sc of scenarios) {
    it(`${sc.label}: seed to done matches the oracle (N=${sc.n})`, async () => {
      const w = buildWorld();
      const db = new DatabaseSync(":memory:");
      db.exec(MIGRATION);
      const store = new Store(db);
      const startMs = Date.parse(sc.start);
      const { ticks, log } = await driveSequential(store, w, startMs);
      const runId = (db.prepare("SELECT MAX(run_id) AS id FROM runs").get() as { id: number }).id;
      const o = oracle(w, sc.n, startMs);
      const rb = readback(db, runId);
      const cmp = compare(w, o, rb, log);
      const sum = summarize(ticks);
      save(`${sc.label}.json`, { summary: { ...sum, perTick: undefined }, info: cmp.info, mismatches: cmp.mismatches, perTick: sum.perTick });
      expect(rb.run.status).toBe("done");
      // Every comparison the oracle makes: pool, scopes, adaptive and rating
      // pages, enrichment, games, is_ca, avg_score, matchup_score, notes.
      expect(cmp.mismatches).toEqual({});
    }, 240_000);
  }
});

// ---------------------------------------------------------------------------
// Steady state: a second sweep 3.7 days later (MON 3 UTC) over the same
// world. Enrichment and crossover checks are all fresh, ratings from run 1's
// rating pages are still within 7 days, so the board values must equal run
// 1's oracle. Also counts finalize writes that leave a value unchanged.

describe("steady-state second sweep", () => {
  it("re-derives the same board without re-enriching, and counts no-op finalize writes", async () => {
    const w = buildWorld();
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    const store = new Store(db);
    const start1 = Date.parse("2026-09-24T11:00:30.000Z");
    const r1 = await driveSequential(store, w, start1);
    const o1 = oracle(w, 350, start1);
    db.exec(`
      CREATE TEMP TABLE fw (col TEXT, noop INTEGER);
      CREATE TEMP TRIGGER fw_isca AFTER UPDATE OF is_ca ON games BEGIN INSERT INTO fw VALUES ('is_ca', old.is_ca IS new.is_ca); END;
      CREATE TEMP TRIGGER fw_avg AFTER UPDATE OF avg_score ON games BEGIN INSERT INTO fw VALUES ('avg_score', old.avg_score IS new.avg_score); END;
      CREATE TEMP TRIGGER fw_mu AFTER UPDATE OF matchup_score ON games BEGIN INSERT INTO fw VALUES ('matchup_score', old.matchup_score IS new.matchup_score); END;
      CREATE TEMP TRIGGER fw_natl AFTER UPDATE OF natl_rank ON teams BEGIN INSERT INTO fw VALUES ('natl_rank', old.natl_rank IS new.natl_rank); END;
      CREATE TEMP TRIGGER fw_tracked AFTER UPDATE OF tracked_run ON teams BEGIN INSERT INTO fw VALUES ('tracked_run', old.tracked_run IS new.tracked_run); END;
    `);
    const start2 = Date.parse("2026-09-28T03:00:30.000Z");
    const r2 = await driveSequential(store, w, start2);
    const rb2 = readback(db, 2);
    const writes = db.prepare("SELECT col, SUM(noop) AS noop, COUNT(*) AS n FROM fw GROUP BY col").all();
    const mm: string[] = [];
    for (const [id, c] of o1.games) {
      const g = rb2.games.get(id);
      if (!g) { mm.push(`missing ${id}`); continue; }
      if (g.is_ca !== o1.isCa.get(id)) mm.push(`is_ca ${id} ${g.is_ca} vs ${o1.isCa.get(id)}`);
      const ea = o1.avg.get(id) ?? null;
      if ((ea === null) !== (g.avg_score === null) || (ea !== null && Math.abs(ea - g.avg_score!) > 1e-9)) {
        mm.push(`avg ${id} ${c.date} ${g.avg_score} vs ${ea}`);
      }
    }
    const summary = {
      run1: { ...summarize(r1.ticks), perTick: undefined, fetches: classify(r1.log) },
      run2: { ...summarize(r2.ticks), perTick: undefined, fetches: classify(r2.log), status: rb2.run.status, notes: rb2.run.notes, enrich: rb2.enrich.length, ratePages: [...rb2.ratePages] },
      run2PerTick: summarize(r2.ticks).perTick,
      finalizeWritesRun2: writes,
      mismatches: mm.slice(0, 50),
      mismatchCount: mm.length,
    };
    save("steady.json", summary);
    expect(rb2.run.status).toBe("done");
    // A payload without its school's teamContext leaves the school unchecked,
    // so only such schools are enriched again.
    expect(rb2.enrich.every((id) => !w.teams.get(id)!.hasContext)).toBe(true);
    expect(mm).toEqual([]);
    // Run 2 changes no game's list membership or average, so the guarded
    // is_ca and avg_score statements write no row at all (matchup_score is
    // unguarded and only counted).
    const byCol = Object.fromEntries((writes as { col: string; n: number }[]).map((x) => [x.col, x.n]));
    expect(byCol.is_ca ?? 0).toBe(0);
    expect(byCol.avg_score ?? 0).toBe(0);
  }, 240_000);
});

// ---------------------------------------------------------------------------
// Overlap and deaths: every cron minute fires two invocations 19 ms apart
// (as observed), fetch latency is random (0 to 3 ms) so the two interleave at
// every await, and three in ten invocations are armed to die at a random
// batch() call (chunks before it committed, the rest never ran). An index
// past the invocation's last batch never fires, so far fewer actually die.
// Stale claims are reclaimed after 5 minutes as designed. The oracle must
// still hold.

const DEATH_P = 0.3;
const DEATH_MAX = 160;
const CHAOS_SEEDS = [1, 2, 3, 4, 5, 6];
describe("overlapping double invocations and mid-batch deaths", () => {
  for (const seed of CHAOS_SEEDS) {
    it(`seed ${seed}: converges to the oracle`, async () => {
      const w = buildWorld();
      const db = new DatabaseSync(":memory:");
      db.exec(MIGRATION);
      const store = new Store(db);
      const rng = mulberry32(seed * 7919);
      const start = Date.parse("2026-09-24T11:00:30.000Z");
      const log: string[] = [];
      const rows: TickRow[] = [];
      let deaths = 0;
      let done = false;
      let minutes = 0;
      for (let m = 0; m < 240 && !done; m++) {
        minutes = m + 1;
        const t0 = start + m * 60_000;
        const inv = async (offset: number, idx: number) => {
          vi.setSystemTime(new Date(t0 + offset));
          const d1 = new MD1(store);
          if (rng() < DEATH_P) d1.dieAtBatch = 1 + Math.floor(rng() * DEATH_MAX);
          const before = log.length;
          try {
            const r = await tick(makeEnv(d1, w, log, rng), "admin");
            rows.push({ i: m * 2 + idx, state: r.state, note: r.note, fetches: log.length - before, ...d1.meter });
            if (r.state === "done" || r.state === "failed") done = true;
          } catch (err) {
            if (!String(err).includes("simulated isolate death")) throw err;
            deaths++;
            rows.push({ i: m * 2 + idx, state: "died", fetches: log.length - before, ...d1.meter, died: true });
          }
        };
        const a = inv(0, 0);
        const b = inv(19, 1);
        await Promise.all([a, b]);
      }
      const runs = db.prepare("SELECT run_id, status, notes FROM runs ORDER BY run_id").all() as { run_id: number; status: string; notes: string }[];
      const runId = runs.filter((r) => r.status === "done").at(-1)?.run_id ?? runs.at(-1)!.run_id;
      const o = oracle(w, 350, start);
      const rb = readback(db, runId);
      const cmp = compare(w, o, rb, log);
      save(`chaos-${seed}.json`, {
        minutes, deaths, runs, summary: { ...summarize(rows), perTick: undefined }, info: cmp.info,
        mismatches: Object.fromEntries(Object.entries(cmp.mismatches).map(([k, v]) => [k, v.slice(0, 30)])),
        mismatchCounts: Object.fromEntries(Object.entries(cmp.mismatches).map(([k, v]) => [k, v.length])),
        perTick: summarize(rows).perTick,
      });
      expect(runs.map((r) => r.status)).toEqual(["done"]);
      expect(cmp.mismatches).toEqual({});
    }, 600_000);
  }
});

// ---------------------------------------------------------------------------
// Rating pages that fail for good in one run are refetched by the next run
// even though the opponents are still inside their 6-day enrichment cadence
// (enqueueRatingPages' stale-rating clause), so no game keeps the one-sided
// avg_score fallback.

describe("rating page failure carry-over", () => {
  it("run 2 refetches the rating pages run 1 failed on", async () => {
    const w = buildWorld();
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    const store = new Store(db);
    const start1 = Date.parse("2026-09-24T11:00:30.000Z");
    const o1 = oracle(w, 350, start1);
    const ratePageUrls = new Set([...o1.ratingPages].map((k) => {
      const [slug, page] = k.split(":");
      return `${ORIGIN}/_next/data/${BID}/${slug}/football/rankings/${page}/.json`;
    }));
    const healthy = w.route;
    let failing = true;
    const w1: World = { ...w, route: (u: string) => (failing && ratePageUrls.has(u) ? { status: 500, body: "boom" } : healthy(u)) };
    // Run 1: every rating page 500s three times, so the run finishes with
    // them failed and falls back for those opponents.
    const log1: string[] = [];
    let t = start1;
    for (let i = 0; i < 60; i++) {
      vi.setSystemTime(new Date(t));
      const r = await tick(makeEnv(new MD1(store), w1, log1), "admin");
      if (r.state === "done" || r.state === "failed") break;
      t += 60_000;
    }
    failing = false;
    const run1 = db.prepare("SELECT status, notes FROM runs WHERE run_id=1").get();
    const affected = [...o1.targets].filter((id) => {
      const tm = w.teams.get(id)!;
      return tm.payloadRank && !tm.payloadRank.eight && o1.ratingPages.has(`${tm.payloadRank.list.toLowerCase()}:${Math.ceil(tm.payloadRank.rank / PAGE)}`);
    });
    const fallbackGames = (runId: number) =>
      (db.prepare(
        `SELECT COUNT(*) AS n FROM games g WHERE g.last_seen_run=? AND g.is_ca=1 AND (g.home_id IN (SELECT value FROM json_each(?)) OR g.away_id IN (SELECT value FROM json_each(?)))
           AND g.avg_score = (SELECT rating FROM teams t WHERE t.school_id IN (g.home_id, g.away_id) AND t.home_state='CA' AND t.tracked_run=?)`,
      ).get(runId, JSON.stringify(affected), JSON.stringify(affected), runId) as { n: number }).n;
    const gamesVsAffected = (runId: number) =>
      (db.prepare(
        `SELECT COUNT(*) AS n FROM games g WHERE g.last_seen_run=? AND g.is_ca=1 AND (g.home_id IN (SELECT value FROM json_each(?)) OR g.away_id IN (SELECT value FROM json_each(?)))`,
      ).get(runId, JSON.stringify(affected), JSON.stringify(affected)) as { n: number }).n;
    const fb1 = fallbackGames(1);
    const all1 = gamesVsAffected(1);
    // Run 2, four days later (MON 3 UTC), MaxPreps healthy again.
    const start2 = Date.parse("2026-09-28T03:00:30.000Z");
    const r2 = await driveSequential(store, w, start2);
    const rb2 = readback(db, 2);
    const fb2 = fallbackGames(2);
    const all2 = gamesVsAffected(2);
    const stale = db.prepare(
      `SELECT name, state, state_rank, rating, ranked_run, enriched_at FROM teams WHERE school_id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(affected));
    save("rating-carryover.json", { run1, affected: affected.length, fallbackRun1: fb1, gamesRun1: all1, run2Status: rb2.run.status, run2RatePages: [...rb2.ratePages], run2Enrich: rb2.enrich.length, fallbackRun2: fb2, gamesRun2: all2, stale, run2Fetches: classify(r2.log) });
    expect(rb2.run.status).toBe("done");
    // The opponents stay inside their 6-day enrichment cadence, yet their
    // stale ratings are refetched, so no game falls back any more.
    expect(rb2.enrich.filter((id) => affected.includes(id))).toEqual([]);
    expect(rb2.ratePages.size).toBeGreaterThan(0);
    expect(all2).toBeGreaterThan(0);
    expect(fb2).toBe(0);
  }, 240_000);
});

// ---------------------------------------------------------------------------
// Items that fail for good (3 attempts) and the floors.

describe("floors versus items that failed for good", () => {
  async function runWith(route: (w: World, u: string) => { status: number; body: string } | null) {
    const w = buildWorld();
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    const store = new Store(db);
    const start = Date.parse("2026-09-24T11:00:30.000Z");
    const wx: World = { ...w, route: (u: string) => route(w, u) ?? w.route(u) };
    const { ticks, log } = await driveSequential(store, wx, start);
    const o = oracle(w, 350, start);
    const rb = readback(db, 1);
    const cmp = compare(w, o, rb, log);
    return { w, db, o, rb, cmp, ticks };
  }

  it("a Texas page 1 that 500s three times: the run fails instead of publishing a pool without Texas", async () => {
    const tx1 = `${ORIGIN}/_next/data/${BID}/tx/football/rankings/1/.json`;
    const { rb, cmp, o } = await runWith((_w, u) => (u === tx1 ? { status: 500, body: "err" } : null));
    const txInPool = rb.pool.filter((id) => id && (cmp.info as { n: number }).n && true).length;
    const counts = Object.fromEntries(Object.entries(cmp.mismatches).map(([k, v]) => [k, v.length]));
    save("floor-tx500.json", { status: rb.run.status, notes: rb.run.notes, counts, poolMissing: cmp.mismatches["pool.missing"]?.slice(0, 5), poolExtra: cmp.mismatches["pool.extra"]?.slice(0, 5), oracleCut: o.cut, txInPool });
    expect(rb.run.status).toBe("failed");
    expect(rb.run.notes).toContain("rankings pages failed: tx p1");
    expect(o.pool.length).toBe(350);
  }, 240_000);

  it("300 California schedules that 500 three times: the run fails instead of publishing a gutted board", async () => {
    let n = 0;
    const bad = new Set<string>();
    const { rb, cmp, db } = await runWith((w, u) => {
      const m = new RegExp(`^${ORIGIN}/_next/data/${BID}(/.+)/schedule/\.json$`).exec(u);
      if (!m) return null;
      const id = w.byPath.get(m[1]);
      if (!id || !w.caScope.has(id)) return null;
      if (!bad.has(id) && n < 300) { bad.add(id); n++; }
      return bad.has(id) ? { status: 500, body: "err" } : null;
    });
    const caGames = (db.prepare("SELECT COUNT(*) AS n FROM games WHERE last_seen_run=1 AND is_ca=1").get() as { n: number }).n;
    const counts = Object.fromEntries(Object.entries(cmp.mismatches).map(([k, v]) => [k, v.length]));
    save("floor-sched500.json", { status: rb.run.status, notes: rb.run.notes, counts, caGames, oracleCaGames: (cmp.info as { isCaGames: number }).isCaGames });
    expect(rb.run.status).toBe("failed");
    expect(rb.run.notes).toMatch(/finalize guard: 300 of \d+ schedules failed/);
    // Nothing reached the board.
    expect(caGames).toBe(0);
  }, 240_000);
});

describe("adaptive round edge worlds", () => {
  for (const v of [
    { label: "pagetie", opts: { pageTie: true } as WorldOpts },
    { label: "oh22", opts: { ohA: 22 } as WorldOpts },
    { label: "oh24", opts: { ohA: 24 } as WorldOpts },
  ]) {
    it(`${v.label}: pool exact, no justified page missed`, async () => {
      const w = buildWorld(20260924, v.opts);
      const db = new DatabaseSync(":memory:");
      db.exec(MIGRATION);
      const store = new Store(db);
      const start = Date.parse("2026-09-24T11:00:30.000Z");
      const { ticks, log } = await driveSequential(store, w, start);
      const o = oracle(w, 350, start);
      const rb = readback(db, 1);
      const cmp = compare(w, o, rb, log);
      const L = (globalThis as { __pageTieList?: string }).__pageTieList;
      const tieInfo = v.opts.pageTie && L ? {
        list: L,
        p25: w.lists.get(L)!.rows[24].rating, p26: w.lists.get(L)!.rows[25].rating, p27: w.lists.get(L)!.rows[26].rating,
        p26InPool: o.pool.includes(w.lists.get(L)!.rows[25].schoolId),
        tiedAtCut: [...w.teams.values()].filter((t) => t.list && t.st !== "CA" && t.rating === o.cut).length,
      } : null;
      save(`edge-${v.label}.json`, { tieInfo, ticks: ticks.length, info: { ...cmp.info, queue: undefined }, counts: Object.fromEntries(Object.entries(cmp.mismatches).map(([k, x]) => [k, x.length])), mismatches: cmp.mismatches });
      expect(cmp.mismatches["pool.missing"] ?? []).toEqual([]);
      expect(cmp.mismatches["pool.extra"] ?? []).toEqual([]);
      expect(cmp.mismatches["pages.missedJustified"] ?? []).toEqual([]);
    }, 240_000);
  }
});
