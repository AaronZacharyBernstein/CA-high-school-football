// Integration tests for the queue engine's patch path, run against a real
// SQLite database (node:sqlite) behind a minimal D1 adapter and a fake
// Fetcher DO. These exist chiefly as regressions for the board-visibility
// invariants: a patch run must never reach status 'done', the read API's
// latest-done-run selection must ignore patch runs, and the patch path must
// never write games rows beyond the ghost sweep's hidden_at stamp (or
// anything else beyond teams.record/schedule_at/updated_at and the national
// refresh's natl_rank/natl_run). The ghost sweep gets its
// own invariants below: a patch hides only board-visible contests whose
// payload marks them dead, never un-hides, and only a full-run finalize
// clears hidden_at for contests that sweep re-saw alive.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertSweep } from "../src/alerts";
import { MARKS_ON_DATE_SQL, MARK_BODY_MAX, SERVING_SQL, apiDates, apiGames, venueTzOf } from "../src/api";
import { LIMITS, PATCH_CANDIDATES_SQL, PATCH_CRON, patchTick, tick, type Env } from "../src/engine";
import worker from "../src/index";
import { BUILD_ID_SOURCE_URL, ORIGIN, scheduleUrl } from "../src/scrape";
import { addDays, todayEt } from "../src/util";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, "..", "migrations");
const MIGRATION = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(join(MIGRATIONS_DIR, f), "utf8"))
  .join("\n");

// The engine reads the clock itself (todayEt for the default seed window,
// Date.now for sweeps and claims), so the suite pins time to a fixed midday
// ET instant. Otherwise a run straddling ET midnight would compute a
// different "yesterday" in the fixture than in patchTick and flake.
const FIXED_NOW = new Date("2026-08-12T16:00:00.000Z");
// The production floors (1,000 California schools, 90% of a 350 pool) would
// fail every small fixture run at finalize, so the suite zeroes them; the
// floor tests set their own values.
const PROD_LIMITS = { ...LIMITS };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
  Object.assign(LIMITS, { caFloor: 0, poolFloorShare: 0, poolSize: null });
});
afterEach(() => {
  vi.useRealTimers();
  Object.assign(LIMITS, PROD_LIMITS);
});

const hoursAgo = (h: number) => new Date(FIXED_NOW.getTime() - h * 3600 * 1000).toISOString();

// ---------------------------------------------------------------------------
// D1 adapter over node:sqlite. Statements re-prepare on execution, which is
// slow but exact: ?N params, json_*, and UPDATE ... RETURNING all behave as
// they do in D1's SQLite.

class FakeStatement {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private params: unknown[] = [],
  ) {}
  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params);
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...(this.params as never[])) ?? null) as T | null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] };
  }
  async run(): Promise<{ success: boolean }> {
    this.db.prepare(this.sql).run(...(this.params as never[]));
    return { success: true };
  }
}

class FakeD1 {
  constructor(public db: DatabaseSync) {}
  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.db, sql);
  }
  async batch(statements: FakeStatement[]): Promise<{ success: boolean }[]> {
    this.db.exec("BEGIN");
    try {
      const out: { success: boolean }[] = [];
      for (const s of statements) out.push(await s.run());
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Fake Fetcher DO: resolves the proxied target URL against a routes table.
// A route may return a promise, which lets a test interleave competing ticks
// at a fetch boundary (see the straggler-finalize test).

type RouteResult = { status: number; body: string };
type Routes = (url: string) => RouteResult | Promise<RouteResult>;
// Every request the engine sent through the DO: target URL plus headers.
type FetchLog = { url: string; headers: Headers }[];

function makeEnv(db: DatabaseSync, routes: Routes, adminKey?: string, log?: FetchLog): Env {
  return {
    DB: new FakeD1(db) as unknown as D1Database,
    ADMIN_KEY: adminKey,
    FETCHER: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (proxyUrl: string, init?: RequestInit) => {
          const target = new URL(proxyUrl).searchParams.get("url") ?? "";
          log?.push({ url: target, headers: new Headers(init?.headers) });
          const r = await routes(target);
          return new Response(r.body, { status: r.status });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
}

const BID = "bid-fresh-1";
// What a stale CDN edge still embeds after a MaxPreps deploy (2026-09-25).
const STALE_BID = "bid-stale-edge";
const teamUrl = (id: string) => `${ORIGIN}/xx/city/${id}/football/`;
const schedUrl = (id: string) => `${ORIGIN}/_next/data/${BID}/xx/city/${id}/football/schedule/.json`;

const EMPTY_RANKINGS = JSON.stringify({
  pageProps: { rankingsListData: { rankings: [], totalCount: 0 } },
});

// The bare buildId page models a stale CDN edge: it still embeds a retired
// buildId whose data routes 404. Only a cache-busted lookup reaches the
// current one, and schedule routes are keyed on BID, so every seeding test
// in this file also fails if a lookup ever skips the buster.
function makeRoutes(schedules: Record<string, RouteResult>): Routes {
  return (url) => {
    if (url === BUILD_ID_SOURCE_URL) {
      return { status: 200, body: `<script>{"buildId":"${STALE_BID}","x":1}</script>` };
    }
    if (url.startsWith(`${BUILD_ID_SOURCE_URL}?cb=`)) {
      return { status: 200, body: `<script>{"buildId":"${BID}","x":1}</script>` };
    }
    if (url.includes(`/_next/data/${STALE_BID}/`)) return { status: 404, body: "not found" };
    if (url in schedules) return schedules[url];
    if (url.includes("/rankings/")) return { status: 200, body: EMPTY_RANKINGS };
    return { status: 404, body: "not found" };
  };
}

// ---------------------------------------------------------------------------
// Payload builders matching the positional tuple maps in scrape.ts.

// Payload identity fields deliberately CONFLICT with the seeded teams rows
// (name, city, state, mascot all differ; the seeded mascot is NULL, which a
// COALESCE-style fill would overwrite). If the patch path ever regresses to
// running the full path's teamsSeen upsert, assertions on these columns and
// on inserted rows catch it instead of passing vacuously.
function teamTuple(id: string, isAway: 0 | 1): unknown[] {
  const t: unknown[] = new Array(32).fill(null);
  t[1] = id;
  t[11] = isAway;
  t[13] = teamUrl(id);
  t[14] = `Payload ${id}`;
  t[15] = "Elsewhere";
  t[16] = "ZZ";
  t[18] = "99999";
  t[20] = `${ORIGIN}/img/${id}.gif`;
  return t;
}

function contestTuple(contestId: string, homeId: string, awayId: string, kickoff: string): unknown[] {
  const c: unknown[] = new Array(41).fill(null);
  c[0] = [teamTuple(homeId, 0), teamTuple(awayId, 1)];
  c[1] = contestId;
  c[11] = kickoff;
  c[18] = `${ORIGIN}/box/${contestId}`;
  c[21] = "Game";
  c[28] = "ContestState is Active.";
  return c;
}

// A soft-removed contest as MaxPreps serves them: full team data, a
// plausible kickoff, but a dead c[28] and null box URL.
function deadContestTuple(contestId: string, homeId: string, awayId: string, kickoff: string): unknown[] {
  const c = contestTuple(contestId, homeId, awayId, kickoff);
  c[18] = null;
  c[28] = "ContestState is Deleted.";
  return c;
}

function schedulePayload(record: string | null, contests: unknown[][] = []): RouteResult {
  return {
    status: 200,
    body: JSON.stringify({
      pageProps: {
        contests,
        teamContext:
          record === null
            ? {}
            : { standingsData: { overallStanding: { overallWinLossTies: record } } },
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// Base fixture: full run 1 is done; five tracked teams, one untracked; games
// on the two target dates plus one game outside the window.

const OLD_ISO = "2026-01-01T00:00:00.000Z";
// Played on the target dates and tracked, so a patch must seed them.
const PATCHED = ["ng1", "gr1", "la1", "sg1", "kx1"];

interface Fixture {
  db: DatabaseSync;
  d1: string;
  d2: string;
}

function seedBase(dates?: { d1: string; d2: string }): Fixture {
  const today = todayEt();
  const d1 = dates?.d1 ?? addDays(today, -1);
  const d2 = dates?.d2 ?? addDays(today, -2);
  const db = new DatabaseSync(":memory:");
  db.exec(MIGRATION);
  // Run 1 is 8h old, OUTSIDE the 6h reseed guards: a cron tick of either
  // type would reseed on its account, so idle assertions below can only be
  // satisfied by the run type they claim to test.
  const run1Iso = hoursAgo(8);
  db.prepare(
    `INSERT INTO runs (run_id, started_at, finished_at, status, build_id, schedules_enqueued, pages, notes, engine)
     VALUES (1, ?, ?, 'done', 'bid-old', 7, 118, 'failed items: 0', 'ca-first')`,
  ).run(run1Iso, run1Iso);
  const insTeam = db.prepare(
    `INSERT INTO teams (school_id, name, city, state, state_rank, rating, record, team_url, mascot_url, tracked_run, updated_at)
     VALUES (?, ?, 'City', 'GA', 1, 50.0, '0-0', ?, NULL, ?, ?)`,
  );
  for (const id of [...PATCHED, "idle1"]) insTeam.run(id, `Team ${id}`, teamUrl(id), 1, OLD_ISO);
  // The tracked Georgia teams form run 1's national pool, so run 1's games
  // (is_ca = 0, all but g3) are the national list the read API serves.
  db.prepare("UPDATE teams SET natl_pool_run = tracked_run WHERE tracked_run IS NOT NULL").run();
  db.prepare(
    "INSERT INTO teams (school_id, name, team_url, tracked_run, updated_at) VALUES ('ut1', 'Team ut1', ?, NULL, ?)",
  ).run(teamUrl("ut1"), OLD_ISO);
  const insGame = db.prepare(
    `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                        venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'City', 'GA', NULL, 'Scheduled', 50.0, 0, 1)`,
  );
  const kick = (d: string) => [`${d}T19:30:00`, `${d}T19:30:00-04:00`];
  insGame.run("g1", d1, ...kick(d1), "ng1", "gr1");
  insGame.run("g2", d2, ...kick(d2), "la1", "sg1");
  // g3 is a California game against untracked ut1: both sides seed, since
  // the patch has no per-team tracked_run test (enriched out-of-state
  // opponents are never tracked).
  insGame.run("g3", d1, ...kick(d1), "ut1", "kx1");
  db.prepare("UPDATE games SET is_ca = 1 WHERE contest_id = 'g3'").run();
  // idle1's only game sits outside the window, so idle1 must not seed.
  insGame.run("g4", addDays(d2, -10), ...kick(addDays(d2, -10)), "idle1", "kx1");
  return { db, d1, d2 };
}

// Schedule payloads for every patched team. ng1's page carries a brand-new
// contest against brand9, a school that does not exist in teams (so any
// teamsSeen insert regression materializes as a new row), and la1's
// re-lists g2 with a shifted kickoff: a compliant patch ignores all of it.
// kx1's page has no parseable record; untracked ut1's has one.
function baseSchedules(f: Fixture): Record<string, RouteResult> {
  return {
    [schedUrl("ut1")]: schedulePayload("2-0"),
    [schedUrl("ng1")]: schedulePayload("1-0", [contestTuple("gNEW", "brand9", "ng1", `${f.d1}T21:00:00`)]),
    [schedUrl("gr1")]: schedulePayload("0-1"),
    [schedUrl("la1")]: schedulePayload("1-0", [contestTuple("g2", "la1", "sg1", `${f.d2}T20:45:00`)]),
    [schedUrl("sg1")]: schedulePayload("0-1"),
    [schedUrl("kx1")]: schedulePayload(null),
  };
}

const dumpGames = (db: DatabaseSync) =>
  db.prepare("SELECT * FROM games ORDER BY contest_id").all();
const team = (db: DatabaseSync, id: string) =>
  db.prepare("SELECT * FROM teams WHERE school_id=?").get(id) as Record<string, unknown>;
const run = (db: DatabaseSync, id: number) =>
  db.prepare("SELECT * FROM runs WHERE run_id=?").get(id) as Record<string, unknown> | undefined;

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return JSON.parse(await res.text()) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------

describe("patch run lifecycle", () => {
  it("seeds from the default ET window, updates only records, finalizes as patch_done", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const gamesBefore = dumpGames(f.db);
    const teamCountBefore = f.db.prepare("SELECT COUNT(*) AS n FROM teams").get() as { n: number };

    const report = await patchTick(env, "admin");
    expect(report.state).toBe("done");
    expect(report.runId).toBe(2);
    // Six schedule pages plus the 4 national pages every patch fetches.
    expect(report.processed).toBe(10);

    // Regression: the patch finalize status is patch_done, never done.
    const patchRun = run(f.db, 2);
    expect(patchRun?.status).toBe("patch_done");
    expect(patchRun?.status).not.toBe("done");
    const doneRuns = f.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status='done'").get() as {
      n: number;
    };
    expect(doneRuns.n).toBe(1);

    // Records landed, with updated_at advanced monotonically.
    for (const [id, rec] of [["ng1", "1-0"], ["gr1", "0-1"], ["la1", "1-0"], ["sg1", "0-1"]]) {
      const t = team(f.db, id);
      expect(t.record).toBe(rec);
      expect(String(t.updated_at) > OLD_ISO).toBe(true);
    }
    // No harvestable record: kx1 completes without a write. Untracked ut1
    // gets its record like any displayed team.
    expect(team(f.db, "kx1").record).toBe("0-0");
    expect(team(f.db, "ut1").record).toBe("2-0");
    // Outside the window: untouched.
    expect(team(f.db, "idle1").record).toBe("0-0");
    expect(team(f.db, "idle1").updated_at).toBe(OLD_ISO);

    // Regression: no games writes. gNEW was offered and g2's kickoff shifted
    // in the payloads; the table must be byte-identical.
    expect(dumpGames(f.db)).toEqual(gamesBefore);

    // No team inserts (payload teamsSeen ignored) and no identity clobbers:
    // brand9 exists only in ng1's payload, and every payload identity value
    // conflicts with the seeded row (including a mascot for the NULL slot a
    // COALESCE-style fill would take).
    const teamCountAfter = f.db.prepare("SELECT COUNT(*) AS n FROM teams").get() as { n: number };
    expect(teamCountAfter.n).toBe(teamCountBefore.n);
    const brand9 = f.db
      .prepare("SELECT COUNT(*) AS n FROM teams WHERE school_id='brand9'")
      .get() as { n: number };
    expect(brand9.n).toBe(0);
    const ng1 = team(f.db, "ng1");
    expect(ng1.name).toBe("Team ng1");
    expect(ng1.city).toBe("City");
    expect(ng1.state).toBe("GA");
    expect(ng1.mascot_url).toBeNull();
    expect(ng1.state_rank).toBe(1);
    expect(ng1.rating).toBe(50);
    expect(ng1.tracked_run).toBe(1);

    // The queue held exactly the six patched teams and the national pages,
    // all settled done.
    const q = f.db
      .prepare("SELECT kind, status, COUNT(*) AS n FROM scrape_queue WHERE run_id=2 GROUP BY kind, status")
      .all() as { kind: string; status: string; n: number }[];
    expect(q).toEqual([
      { kind: "natl", status: "done", n: 4 },
      { kind: "patch", status: "done", n: 6 },
    ]);
  });

  it("keeps the read API on the last done full run (latestDoneRunId ignores patch runs)", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    await patchTick(env, "admin");

    const games = await bodyOf(await apiGames(env, f.d1, "natl"));
    expect(games.runId).toBe(1);
    const gameRows = games.games as { home: { record: string }; away: { record: string } }[];
    expect(gameRows).toHaveLength(1); // g1 only: g3 is a California game
    expect(gameRows[0].home.record).toBe("1-0");
    expect(gameRows[0].away.record).toBe("0-1");

    const dates = await bodyOf(await apiDates(env, f.d2, f.d1));
    expect(dates.runId).toBe(1);
    expect(dates.natl).toEqual({ [f.d1]: 1, [f.d2]: 1 });
  });

  it("honors explicit seed dates from the admin trigger", async () => {
    const f = seedBase({ d1: "2026-09-04", d2: "2026-09-03" });
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const report = await patchTick(env, "admin", ["2026-09-04"]);
    expect(report.state).toBe("done");
    // Only the d1 games seed: ng1, gr1, and g3's kx1 and ut1.
    const seeded = f.db
      .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND kind='patch'")
      .get() as { n: number };
    expect(seeded.n).toBe(4);
    expect(team(f.db, "ng1").record).toBe("1-0");
    expect(team(f.db, "la1").record).toBe("0-0");
  });

  it("fetches only the national pages when no displayed game falls in the window", async () => {
    const f = seedBase({ d1: "2026-09-04", d2: "2026-09-03" });
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const report = await patchTick(env, "admin", ["2001-01-01"]);
    expect(report).toMatchObject({ state: "done", runId: 2, processed: 4 });
    expect(run(f.db, 2)).toMatchObject({ status: "patch_done", pages: 4 });
    expect(String(run(f.db, 2)!.notes)).toMatch(/^record patch; no displayed games on 2001-01-01; failed items: 0; /);
    const queue = f.db.prepare("SELECT kind, COUNT(*) AS n FROM scrape_queue GROUP BY kind").all();
    expect(queue).toEqual([{ kind: "natl", n: 4 }]);
  });

  it("idles cron ticks after a recent patch instead of reseeding", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    await patchTick(env, "admin");
    const report = await patchTick(env, "cron");
    expect(report.state).toBe("idle");
    expect(report.note).toContain("recent patch exists");
    const runs = f.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number };
    expect(runs.n).toBe(2);
  });

  it("retries failing pages and finalizes patch_done with the failure counted", async () => {
    const f = seedBase();
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = { status: 500, body: "boom" };
    const env = makeEnv(f.db, makeRoutes(schedules));

    let report = await patchTick(env, "admin");
    expect(report.state).toBe("seeded");
    expect(run(f.db, 2)?.status).toBe("patch_active");
    report = await patchTick(env, "admin");
    expect(report.state).toBe("working");
    report = await patchTick(env, "admin");
    expect(report.state).toBe("done");

    const patchRun = run(f.db, 2);
    expect(patchRun?.status).toBe("patch_done");
    expect(patchRun?.notes).toContain("failed items: 1");
    expect(team(f.db, "ng1").record).toBe("0-0");
    expect(team(f.db, "gr1").record).toBe("0-1");
  });
});

// ---------------------------------------------------------------------------
// The patch's national refresh. MaxPreps publishes the editorial Top 100 on
// Mondays, after the Monday sweep, so every patch also fetches the 4
// national pages and, when all four came back whole, applies them as a full
// sweep does: listed teams get natl_rank and natl_run, every other rank is
// cleared. Run 1's ranks: sg1 #5, ng1 #17, gr1 #25, the 96 fillers at their
// new ranks, la1 unranked. The new list moves ng1 to #18, drops gr1, ranks
// la1 #83, and lists brandNew (#100), a school with no teams row.

const natlUrl = (page: number) => `${ORIGIN}/_next/data/${BID}/football/rankings/${page}/.json`;
// The live list's stamps differ by a second across pages (2026-09-28).
const NATL_STAMPS = ["2026-09-28T19:33:00", "2026-09-28T19:33:00", "2026-09-28T19:33:01", "2026-09-28T19:33:01"];

function natlPagePayload(rows: [string, number][], lastUpdated: string): RouteResult {
  return {
    status: 200,
    body: JSON.stringify({
      pageProps: {
        rankingsListData: {
          totalCount: 100,
          lastUpdated,
          rankings: rows.map(([schoolId, rank]) => ({
            rank, schoolId, schoolName: `Natl ${schoolId}`, stateCode: "ZZ", teamLink: teamUrl(schoolId), rating: null,
          })),
        },
      },
    }),
  };
}

function natlWorld() {
  const f = seedBase();
  const named: Record<number, string> = { 5: "sg1", 18: "ng1", 83: "la1", 100: "brandNew" };
  const list = Array.from({ length: 100 }, (_, i): [string, number] => [named[i + 1] ?? `top${i + 1}`, i + 1]);
  const insFiller = f.db.prepare("INSERT INTO teams (school_id, name, natl_rank, natl_run) VALUES (?, ?, ?, 1)");
  for (const [id, rank] of list) if (id.startsWith("top")) insFiller.run(id, `Team ${id}`, rank);
  const setRank = f.db.prepare("UPDATE teams SET natl_rank=?, natl_run=1 WHERE school_id=?");
  setRank.run(5, "sg1");
  setRank.run(17, "ng1");
  setRank.run(25, "gr1");
  const pages = [1, 2, 3, 4].map((p) => natlPagePayload(list.slice((p - 1) * 25, p * 25), NATL_STAMPS[p - 1]));
  const schedules: Record<string, RouteResult> = { ...baseSchedules(f) };
  pages.forEach((body, i) => (schedules[natlUrl(i + 1)] = body));
  return { f, list, pages, schedules };
}

const natlOf = (db: DatabaseSync, id: string) =>
  db.prepare("SELECT natl_rank, natl_run FROM teams WHERE school_id=?").get(id) as {
    natl_rank: number | null;
    natl_run: number | null;
  };
// Every team's national columns, to show a kept list changed nothing.
const natlSnapshot = (db: DatabaseSync) =>
  db.prepare("SELECT school_id, natl_rank, natl_run FROM teams ORDER BY school_id").all();

describe("patch national refresh", () => {
  it("applies rank changes, stamping natl_run with the patch's id", async () => {
    const { f, schedules } = natlWorld();
    const report = await patchTick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(report).toMatchObject({ state: "done", runId: 2 });
    expect(natlOf(f.db, "ng1")).toEqual({ natl_rank: 18, natl_run: 2 });
    // Unchanged ranks are restamped too, as a full sweep's upsert does.
    expect(natlOf(f.db, "sg1")).toEqual({ natl_rank: 5, natl_run: 2 });
    expect(natlOf(f.db, "top1")).toEqual({ natl_rank: 1, natl_run: 2 });
    const listed = f.db.prepare("SELECT COUNT(*) AS n FROM teams WHERE natl_run=2 AND natl_rank IS NOT NULL").get();
    expect(listed).toEqual({ n: 99 });
    // The board shows the new rank at once (g1 is ng1 at home vs gr1).
    const games = (await bodyOf(await apiGames(makeEnv(f.db, makeRoutes({})), f.d1, "natl"))) as {
      games: { home: { natlRank: number | null }; away: { natlRank: number | null } }[];
    };
    expect(games.games.map((g) => [g.home.natlRank, g.away.natlRank])).toEqual([[18, null]]);
  });

  it("clears the ranks of teams that dropped out, as a full sweep's finalize does", async () => {
    const { f, schedules } = natlWorld();
    // A rank with no natl_run (written before natl_run existed) goes too.
    f.db.prepare("UPDATE teams SET natl_rank=40, natl_run=NULL WHERE school_id='kx1'").run();
    await patchTick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(natlOf(f.db, "gr1")).toEqual({ natl_rank: null, natl_run: 1 });
    expect(natlOf(f.db, "kx1")).toEqual({ natl_rank: null, natl_run: null });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM teams WHERE natl_rank IS NOT NULL").get()).toEqual({ n: 99 });
  });

  it("sets newly ranked teams, records the counts and the list's stamp, and inserts no teams row", async () => {
    const { f, schedules } = natlWorld();
    const teamsBefore = f.db.prepare("SELECT COUNT(*) AS n FROM teams").get();
    const gamesBefore = dumpGames(f.db);
    await patchTick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(natlOf(f.db, "la1")).toEqual({ natl_rank: 83, natl_run: 2 });
    // brandNew has no teams row, so it is in no displayed game: not inserted.
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM teams").get()).toEqual(teamsBefore);
    expect(f.db.prepare("SELECT 1 FROM teams WHERE school_id='brandNew'").get()).toBeUndefined();
    expect(dumpGames(f.db)).toEqual(gamesBefore);
    expect(run(f.db, 2)).toMatchObject({ status: "patch_done", pages: 10 });
    expect(run(f.db, 2)!.notes).toBe(
      "record patch; 6 of 6 teams; skipped 0 fetched by run 1 within 6h and 0 refreshed after their games; " +
        "failed items: 0; national ranks applied (1 moved, 1 newly ranked, 1 dropped out, 1 not in teams); " +
        "national list updated 2026-09-28T19:33:01",
    );
  });

  it("leaves every rank untouched when a national page fails for good", async () => {
    const { f, schedules } = natlWorld();
    schedules[natlUrl(3)] = { status: 500, body: "boom" };
    const env = makeEnv(f.db, makeRoutes(schedules));
    const before = natlSnapshot(f.db);
    expect((await patchTick(env, "admin")).state).toBe("seeded");
    expect((await patchTick(env, "admin")).state).toBe("working");
    expect((await patchTick(env, "admin")).state).toBe("done");
    expect(natlSnapshot(f.db)).toEqual(before);
    // The other pages' stamps still land in the notes, and the records do.
    expect(run(f.db, 2)!.notes).toMatch(
      /; failed items: 1; national ranks kept \(natl p3 failed\); national list updated 2026-09-28T19:33:01$/,
    );
    expect(team(f.db, "ng1").record).toBe("1-0");
  });

  it("leaves every rank untouched when the pages are not one whole list", async () => {
    const cases: [string, (w: ReturnType<typeof natlWorld>) => void][] = [
      ["99 entries for 99 schools, expected 100", (w) => (w.schedules[natlUrl(4)] = natlPagePayload(w.list.slice(75, 99), NATL_STAMPS[3]))],
      // Page 4 repeats a page 3 row on top of its own 25.
      [
        "101 entries for 100 schools, expected 100",
        (w) => (w.schedules[natlUrl(4)] = natlPagePayload([...w.list.slice(75, 100), w.list[50]], NATL_STAMPS[3])),
      ],
      // A page served for another (a CDN mixup) lists 100 rows but 75 schools.
      ["100 entries for 75 schools, expected 100", (w) => (w.schedules[natlUrl(2)] = w.pages[0])],
      // An empty page, as preseason lists come back.
      ["75 entries for 75 schools, expected 100", (w) => (w.schedules[natlUrl(1)] = { status: 200, body: EMPTY_RANKINGS })],
      // Pages of two weekly publishes (a retry across Monday's publish, or a
      // stale cache): 100 distinct schools, but not one list.
      [
        "page stamps from 2026-09-21T19:30:00 to 2026-09-28T19:33:01, over an hour apart",
        (w) => (w.schedules[natlUrl(1)] = natlPagePayload(w.list.slice(0, 25), "2026-09-21T19:30:00")),
      ],
    ];
    for (const [why, breakIt] of cases) {
      const w = natlWorld();
      breakIt(w);
      const before = natlSnapshot(w.f.db);
      expect((await patchTick(makeEnv(w.f.db, makeRoutes(w.schedules)), "admin")).state).toBe("done");
      expect(natlSnapshot(w.f.db)).toEqual(before);
      expect(run(w.f.db, 2)!.notes).toContain(`; failed items: 0; national ranks kept (${why}); national list updated`);
    }
  });

  it("keeps the ranks while a full run is live, or when a newer one finished during the patch", async () => {
    // A live full sweep writes its own national ranks as it fetches them.
    const live = natlWorld();
    live.f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, engine) VALUES (2, ?, 'active', ?, 'ca-first')")
      .run(hoursAgo(0.5), BID);
    const before = natlSnapshot(live.f.db);
    expect(await patchTick(makeEnv(live.f.db, makeRoutes(live.schedules)), "admin")).toMatchObject({
      state: "done",
      runId: 3,
    });
    expect(natlSnapshot(live.f.db)).toEqual(before);
    expect(run(live.f.db, 3)!.notes).toMatch(
      /; national ranks kept \(a full run is live, or a newer run finished or wrote national ranks\); national list updated 2026-09-28T19:33:01$/,
    );
    expect(run(live.f.db, 2)!.status).toBe("active");

    // Full run 3 finishes while the patch's pages are in flight (after the
    // tick's superseded sweep ran): its national ranks are at least as new.
    const raced = natlWorld();
    const routes = makeRoutes(raced.schedules);
    const before2 = natlSnapshot(raced.f.db);
    const env = makeEnv(raced.f.db, (url) => {
      if (url === natlUrl(4) && !run(raced.f.db, 3)) {
        raced.f.db
          .prepare("INSERT INTO runs (run_id, started_at, finished_at, status, engine) VALUES (3, ?, ?, 'done', 'ca-first')")
          .run(hoursAgo(0.2), new Date().toISOString());
      }
      return routes(url);
    });
    expect((await patchTick(env, "admin")).state).toBe("done");
    expect(run(raced.f.db, 2)!.status).toBe("patch_done");
    expect(natlSnapshot(raced.f.db)).toEqual(before2);
    expect(run(raced.f.db, 2)!.notes).toContain(
      "national ranks kept (a full run is live, or a newer run finished or wrote national ranks)",
    );
  });

  it("keeps the ranks a newer full run wrote before it failed or tripped", async () => {
    const stampedByPatch = (db: DatabaseSync) => db.prepare("SELECT COUNT(*) AS n FROM teams WHERE natl_run=2").get();
    for (const status of ["failed", "tripped"]) {
      // Full run 3 seeds after patch 2, writes a newer list as it fetches
      // (ng1 #20, kx1 #40), then fails or trips: its ranks stay.
      const w = natlWorld();
      const routes = makeRoutes(w.schedules);
      const env = makeEnv(w.f.db, (url) => {
        if (url === natlUrl(4) && !run(w.f.db, 3)) {
          w.f.db
            .prepare("INSERT INTO runs (run_id, started_at, finished_at, status, engine) VALUES (3, ?, ?, ?, 'ca-first')")
            .run(hoursAgo(0.2), new Date().toISOString(), status);
          w.f.db.prepare("UPDATE teams SET natl_rank=20, natl_run=3 WHERE school_id='ng1'").run();
          w.f.db.prepare("UPDATE teams SET natl_rank=40, natl_run=3 WHERE school_id='kx1'").run();
        }
        return routes(url);
      });
      expect((await patchTick(env, "admin")).state).toBe("done");
      expect(natlOf(w.f.db, "ng1")).toEqual({ natl_rank: 20, natl_run: 3 });
      expect(natlOf(w.f.db, "kx1")).toEqual({ natl_rank: 40, natl_run: 3 });
      expect(natlOf(w.f.db, "la1")).toEqual({ natl_rank: null, natl_run: null });
      expect(stampedByPatch(w.f.db)).toEqual({ n: 0 });
      expect(run(w.f.db, 2)!.notes).toContain(
        "national ranks kept (a full run is live, or a newer run finished or wrote national ranks)",
      );
    }
  });

  it("writes no rank once the patch left patch_active before its finalize batch", async () => {
    // Another tick timed the patch out while this one was fetching; this
    // tick's finalize must change nothing (the fence on every statement).
    const { f, schedules } = natlWorld();
    const routes = makeRoutes(schedules);
    const before = natlSnapshot(f.db);
    const env = makeEnv(f.db, (url) => {
      if (url === natlUrl(4)) f.db.prepare("UPDATE runs SET status='patch_failed', notes='patch timed out' WHERE run_id=2").run();
      return routes(url);
    });
    await patchTick(env, "admin");
    expect(natlSnapshot(f.db)).toEqual(before);
    expect(run(f.db, 2)).toMatchObject({ status: "patch_failed", notes: "patch timed out" });
  });

  it("a later full sweep's finalize clears a rank the patch stamped and the sweep did not list", async () => {
    const { f, schedules } = natlWorld();
    await patchTick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(natlOf(f.db, "la1")).toEqual({ natl_rank: 83, natl_run: 2 });
    // Full run 3 lists only ng1 (empty pages elsewhere); its finalize nulls
    // every rank not stamped 3, the patch's included.
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (3, ?, 'active', ?, 1, 'ca-first')",
      )
      .run(new Date().toISOString(), BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (3, 'natl', ?, ?)")
      .run(natlUrl(1), JSON.stringify({ slug: null, page: 1 }));
    const full = { ...schedules, [natlUrl(1)]: natlPagePayload([["ng1", 1]], NATL_STAMPS[0]) };
    expect((await tick(makeEnv(f.db, makeRoutes(full)), "admin")).state).toBe("done");
    expect(natlOf(f.db, "ng1")).toEqual({ natl_rank: 1, natl_run: 3 });
    expect(natlOf(f.db, "la1").natl_rank).toBeNull();
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM teams WHERE natl_rank IS NOT NULL").get()).toEqual({ n: 1 });
  });
});

describe("full-run and patch-run isolation", () => {
  it("cron full ticks do not adopt an active patch run", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    // This test needs run 1 back INSIDE the full reseed guard, so the only
    // way the tick could do work is by (wrongly) adopting the patch run.
    f.db.prepare("UPDATE runs SET started_at=? WHERE run_id=1").run(hoursAgo(2));
    const nowIso = new Date().toISOString();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (2, ?, 'patch_active', ?)")
      .run(nowIso, BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'patch', ?, '{}')")
      .run(schedUrl("ng1"));

    const report = await tick(env, "cron");
    expect(report.state).toBe("idle");
    expect(report.note).toContain("recent run exists");
    expect(run(f.db, 2)?.status).toBe("patch_active");
    const q = f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2").get() as {
      n: number;
    };
    expect(q.n).toBe(1);
  });

  it("a full seed spares an active patch run's queue rows", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const nowIso = new Date().toISOString();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (2, ?, 'patch_active', ?)")
      .run(nowIso, BID);
    const insQueue = f.db.prepare(
      "INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (?, ?, ?, '{}')",
    );
    for (const id of ["ng1", "gr1", "la1"]) insQueue.run(2, "patch", schedUrl(id));
    // A leftover row from the finished run 1 is dead and must be swept.
    insQueue.run(1, "sched", schedUrl("idle1"));

    // The admin full tick seeds run 3. Its rankings pass returns no rows, so
    // it fails on the California floor; only the hygiene behavior matters.
    LIMITS.caFloor = 1;
    const report = await tick(env, "admin");
    expect(report.runId).toBe(3);
    expect(report.state).toBe("failed");

    const patchRows = f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2").get() as {
      n: number;
    };
    expect(patchRows.n).toBe(3);
    const deadRows = f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=1").get() as {
      n: number;
    };
    expect(deadRows.n).toBe(0);
    expect(run(f.db, 2)?.status).toBe("patch_active");
  });

  it("a patch seeds despite an active full run and spares its queue rows", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const nowIso = new Date().toISOString();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, engine) VALUES (2, ?, 'active', 'bid-old', 'ca-first')")
      .run(nowIso);
    const insQueue = f.db.prepare(
      "INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, '{}')",
    );
    insQueue.run(`${ORIGIN}/_next/data/bid-old/ga/football/rankings/1/.json`);
    insQueue.run(`${ORIGIN}/_next/data/bid-old/tx/football/rankings/1/.json`);

    const report = await patchTick(env, "admin");
    expect(report.state).toBe("done");
    expect(report.runId).toBe(3);
    expect(run(f.db, 3)?.status).toBe("patch_done");

    const fullRows = f.db
      .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND status='pending'")
      .get() as { n: number };
    expect(fullRows.n).toBe(2);
    expect(run(f.db, 2)?.status).toBe("active");
    expect(team(f.db, "ng1").record).toBe("1-0");
  });

  it("cron patch ticks seed even when the only completed run is an old full one", async () => {
    // Pins the patch reseed guard to patch_done: run 1 (done, 8h old) must
    // not satisfy it, and there is no recent patch run.
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const report = await patchTick(env, "cron");
    expect(report.state).toBe("done");
    expect(run(f.db, 2)?.status).toBe("patch_done");
  });

  it("notes when admin seed dates are ignored because a patch is already active", async () => {
    const f = seedBase();
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = { status: 500, body: "boom" };
    const env = makeEnv(f.db, makeRoutes(schedules));
    await patchTick(env, "admin");
    const report = await patchTick(env, "admin", ["2026-08-01"]);
    expect(report.state).toBe("working");
    expect(report.note).toContain("seed dates ignored");
  });
});

describe("health sweeps and race backstops", () => {
  it("timeout sweeps stay within their own run type", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    // Both 4h old: beyond the 3h patch timeout, well inside the 24h full
    // timeout. patchTick must fail only the patch run.
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, engine) VALUES (2, ?, 'active', 'bid-old', 'ca-first')")
      .run(hoursAgo(4));
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (3, ?, 'patch_active', 'bid-old')")
      .run(hoursAgo(4));
    const report = await patchTick(env, "cron");
    expect(run(f.db, 3)?.status).toBe("patch_failed");
    expect(run(f.db, 3)?.notes).toBe(
      "patch timed out; national ranks kept (patch did not finish); national list updated unknown",
    );
    expect(run(f.db, 2)?.status).toBe("active");
    // With the wedge swept, the tick seeded a fresh patch as usual.
    expect(report.runId).toBe(4);
    expect(report.state).toBe("done");
  });

  it("full-run sweeps leave aged patch runs alone", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    // Keep run 1 fresh so the cron tick idles after sweeping.
    f.db.prepare("UPDATE runs SET started_at=? WHERE run_id=1").run(hoursAgo(2));
    // Both 25h old: tick's 24h sweep must fail only the full run.
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, engine) VALUES (2, ?, 'active', 'bid-old', 'ca-first')")
      .run(hoursAgo(25));
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (3, ?, 'patch_active', 'bid-old')")
      .run(hoursAgo(25));
    const report = await tick(env, "cron");
    expect(report.state).toBe("idle");
    expect(run(f.db, 2)?.status).toBe("failed");
    expect(run(f.db, 2)?.notes).toBe("run timed out");
    expect(run(f.db, 3)?.status).toBe("patch_active");
  });

  it("never adopts a stale active run superseded by a newer done run", async () => {
    // Aftermath of a raced double seed: run 2 went active and fully queued,
    // then run 3 finished 'done'. Adopting run 2 would re-stamp
    // tracked_run/last_seen_run below run 3 and empty the board.
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, engine) VALUES (2, ?, 'active', 'bid-old', 'ca-first')")
      .run(hoursAgo(1));
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, '{}')")
      .run(`${ORIGIN}/_next/data/bid-old/ga/football/rankings/1/.json`);
    const doneIso = hoursAgo(0.5);
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, finished_at, status, build_id) VALUES (3, ?, ?, 'done', 'bid-old')",
      )
      .run(doneIso, doneIso);

    const report = await tick(env, "cron");
    expect(report.state).toBe("idle");
    expect(run(f.db, 2)?.status).toBe("failed");
    expect(run(f.db, 2)?.notes).toBe("superseded by a newer completed run");
    // Nothing drained: the stale queue row is untouched and no team was
    // re-stamped with run 2's id.
    const q = f.db.prepare("SELECT status FROM scrape_queue WHERE run_id=2").get() as {
      status: string;
    };
    expect(q.status).toBe("pending");
    const restamped = f.db
      .prepare("SELECT COUNT(*) AS n FROM teams WHERE tracked_run=2")
      .get() as { n: number };
    expect(restamped.n).toBe(0);
  });

  it("fails a patch run superseded by a newer done full run instead of adopting it", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (2, ?, 'patch_active', 'bid-old')")
      .run(hoursAgo(1));
    const doneIso = hoursAgo(0.5);
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, finished_at, status, build_id) VALUES (3, ?, ?, 'done', 'bid-old')",
      )
      .run(doneIso, doneIso);

    const report = await patchTick(env, "cron");
    expect(run(f.db, 2)?.status).toBe("patch_failed");
    expect(run(f.db, 2)?.notes).toBe(
      "superseded by a newer completed run; national ranks kept (patch did not finish); national list updated unknown",
    );
    // The fixture's teams are tracked by run 1 only, so relative to run 3
    // nothing qualifies and the tick idles instead of reseeding.
    expect(report.state).toBe("idle");
  });
});

// ---------------------------------------------------------------------------
// Ghost sweep: the daily patch's look-ahead window fetches board teams for
// the next three ET days, and any fetched payload whose contest is marked
// Deleted or Canceled while its games row is still board-visible gets
// hidden_at stamped. The invariant under test throughout: a patch never
// changes games visibility for the serving run EXCEPT to remove confirmed
// dead contests, and never un-hides.

describe("ghost sweep (hidden_at)", () => {
  const game = (db: DatabaseSync, id: string) =>
    db.prepare("SELECT * FROM games WHERE contest_id=?").get(id) as
      | Record<string, unknown>
      | undefined;

  it("hides a board-visible ghost surfaced by the look-ahead window, seeding exactly the union", async () => {
    const f = seedBase();
    const today = todayEt();
    const tomorrow = addDays(today, 1);
    const dayAfter = addDays(today, 2);
    const insTeam = f.db.prepare(
      `INSERT INTO teams (school_id, name, city, state, state_rank, rating, record, team_url, mascot_url, tracked_run, natl_pool_run, updated_at)
       VALUES (?, ?, 'City', 'GA', 2, 40.0, '0-0', ?, NULL, 1, 1, ?)`,
    );
    for (const id of ["lk1", "lk2", "lk3", "lk4"]) insTeam.run(id, `Team ${id}`, teamUrl(id), OLD_ISO);
    const insGame = f.db.prepare(
      `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                          venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run, hidden_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'City', 'GA', NULL, 'Pregame', 40.0, 0, 1, ?)`,
    );
    const kick = (d: string) => [`${d}T19:30:00`, `${d}T19:30:00-04:00`];
    // gGhost: board-visible tomorrow. ng1 also played yesterday, so it
    // qualifies through BOTH union arms and must still seed exactly once;
    // lk1 can only arrive through the look-ahead arm.
    insGame.run("gGhost", tomorrow, ...kick(tomorrow), "ng1", "lk1", null);
    // gHalf: one side outside the pool and not a California game, so it is
    // on neither list and must not seed lk2 (whose only game this is).
    insGame.run("gHalf", tomorrow, ...kick(tomorrow), "ut1", "lk2", null);
    // gHid: already hidden, so it is off the board and must not seed lk3
    // or lk4 (whose only game this is).
    insGame.run("gHid", dayAfter, ...kick(dayAfter), "lk3", "lk4", OLD_ISO);
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = schedulePayload("1-0", [
      deadContestTuple("gGhost", "ng1", "lk1", `${tomorrow}T19:30:00`),
      contestTuple("gNEW", "brand9", "ng1", `${f.d1}T21:00:00`),
    ]);
    schedules[schedUrl("lk1")] = schedulePayload("1-1");
    const env = makeEnv(f.db, makeRoutes(schedules));

    const before = await bodyOf(await apiDates(env, f.d2, dayAfter));
    expect((before.natl as Record<string, number>)[tomorrow]).toBe(1);

    const report = await patchTick(env, "admin");
    expect(report.state).toBe("done");
    expect(report.hidden).toBe(1);

    // Exactly the union, deduped: the six record-window teams plus lk1.
    // ng1 once despite qualifying via both arms; nothing for the game with
    // a side outside the pool (on neither list), the already-hidden game,
    // or the out-of-window idle1.
    const seeded = f.db
      .prepare("SELECT url, COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND kind='patch' GROUP BY url")
      .all() as { url: string; n: number }[];
    expect(new Set(seeded.map((r) => r.url))).toEqual(
      new Set(["ng1", "gr1", "la1", "sg1", "kx1", "ut1", "lk1"].map((id) => schedUrl(id))),
    );
    expect(seeded.every((r) => r.n === 1)).toBe(true);

    const ghost = game(f.db, "gGhost")!;
    expect(ghost.hidden_at).not.toBeNull();
    expect(ghost.last_seen_run).toBe(1);
    // Look-ahead teams also get the routine record refresh.
    expect(team(f.db, "ng1").record).toBe("1-0");
    expect(team(f.db, "lk1").record).toBe("1-1");

    // Both endpoints stop serving the ghost; every other date's output is
    // exactly what it was, and no row beyond gGhost gained a hidden_at.
    const games = await bodyOf(await apiGames(env, tomorrow, "natl"));
    expect(games.runId).toBe(1);
    expect(games.games).toEqual([]);
    const dates = await bodyOf(await apiDates(env, f.d2, dayAfter));
    expect(dates.natl).toEqual({ [f.d1]: 1, [f.d2]: 1 });
    const hiddenRows = f.db
      .prepare("SELECT contest_id FROM games WHERE hidden_at IS NOT NULL ORDER BY contest_id")
      .all() as { contest_id: string }[];
    expect(hiddenRows).toEqual([{ contest_id: "gGhost" }, { contest_id: "gHid" }]);
  });

  it("hides using the board's >= join: a row re-stamped by an in-flight full run still hides", async () => {
    const f = seedBase();
    const today = todayEt();
    // Full run 2 is mid-flight and re-saw this contest alive (stamping it
    // ABOVE the serving run 1) before MaxPreps deleted it. The board's
    // last_seen_run >= 1 join still serves the row, so the patch must hide
    // it; an exact-match guard would leak exactly this case.
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, engine) VALUES (2, ?, 'active', ?, 'ca-first')",
      )
      .run(new Date().toISOString(), BID);
    // Two pool teams with no other game, so gAhead seeds them only if the
    // patch selects gAhead itself.
    for (const id of ["fl1", "fl2"]) {
      f.db
        .prepare("INSERT INTO teams (school_id, name, team_url, tracked_run, natl_pool_run, updated_at) VALUES (?, ?, ?, 1, 1, ?)")
        .run(id, `Team ${id}`, teamUrl(id), OLD_ISO);
    }
    f.db
      .prepare(
        `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                            venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run)
         VALUES ('gAhead', ?, ?, ?, 'fl1', 'fl2', 0, 'City', 'GA', NULL, 'Pregame', 50.0, 0, 2)`,
      )
      .run(today, `${today}T19:30:00`, `${today}T19:30:00-04:00`);
    const schedules = baseSchedules(f);
    schedules[schedUrl("fl1")] = schedulePayload("1-0", [
      deadContestTuple("gAhead", "fl1", "fl2", `${today}T19:30:00`),
    ]);
    schedules[schedUrl("fl2")] = schedulePayload("0-1");
    const env = makeEnv(f.db, makeRoutes(schedules));

    const before = await bodyOf(await apiGames(env, today, "natl"));
    expect((before.games as { contestId: string }[]).map((g) => g.contestId)).toContain("gAhead");

    const report = await patchTick(env, "admin");
    expect(report.state).toBe("done");
    expect(report.hidden).toBe(1);
    expect(game(f.db, "gAhead")!.hidden_at).not.toBeNull();
    const after = await bodyOf(await apiGames(env, today, "natl"));
    expect(after.games).toEqual([]);
    expect(run(f.db, 2)?.status).toBe("active");
    const queued = f.db
      .prepare("SELECT json_extract(payload, '$.schoolId') AS id FROM scrape_queue WHERE run_id=3 AND kind='patch'")
      .all() as { id: string }[];
    expect(queued.map((q) => q.id)).toEqual(expect.arrayContaining(["fl1", "fl2"]));
  });

  it("never un-hides: alive re-listings and repeat deletions both keep the existing stamp", async () => {
    const f = seedBase();
    const firstHide = "2026-08-11T12:00:00.000Z";
    // g2 is already hidden and la1's payload re-lists it ALIVE (an un-hide
    // branch in the patch would clear it); gGone is already hidden and
    // ng1's payload marks it Deleted AGAIN (a hide without the IS NULL
    // guard would re-stamp it). Both must keep the original stamp exactly.
    f.db.prepare("UPDATE games SET hidden_at=? WHERE contest_id='g2'").run(firstHide);
    f.db
      .prepare(
        `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                            venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run, hidden_at)
         VALUES ('gGone', ?, ?, ?, 'ng1', 'gr1', 0, 'City', 'GA', NULL, 'Pregame', 50.0, 0, 1, ?)`,
      )
      .run(f.d1, `${f.d1}T20:00:00`, `${f.d1}T20:00:00-04:00`, firstHide);
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = schedulePayload("1-0", [
      deadContestTuple("gGone", "ng1", "gr1", `${f.d1}T20:00:00`),
    ]);
    const env = makeEnv(f.db, makeRoutes(schedules));

    const report = await patchTick(env, "admin");
    expect(report.state).toBe("done");
    expect(report.hidden).toBe(0);
    expect(game(f.db, "g2")!.hidden_at).toBe(firstHide);
    expect(game(f.db, "gGone")!.hidden_at).toBe(firstHide);
  });

  it("a stale straggler's duplicate finalize cannot un-hide a hide stamped in between", async () => {
    const f = seedBase();
    const patchIso = "2026-08-12T15:59:00.000Z";
    // gLate is board-visible under run 2, the run about to finalize twice.
    f.db
      .prepare(
        `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                            venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run)
         VALUES ('gLate', ?, ?, ?, 'la1', 'sg1', 0, 'City', 'GA', NULL, 'Pregame', 50.0, 0, 2)`,
      )
      .run(f.d1, `${f.d1}T20:00:00`, `${f.d1}T20:00:00-04:00`);
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')",
      )
      .run(new Date().toISOString(), BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = schedulePayload("1-0");
    const inner = makeRoutes(schedules);
    // Straggler tick A stalls at its one fetch long enough to go stale.
    // While it is stalled: competing tick B reclaims the row, drains it,
    // and finalizes run 2; then a patch hides gLate. When A resumes, its
    // claim-fenced settles no-op, but it still reaches the finalize block
    // (left=0) and re-runs the batch. The fences must make that a no-op:
    // gLate stays hidden and the runs row keeps B's finalize.
    let stalled = false;
    let env: Env;
    const routes: Routes = (url) => {
      if (url === schedUrl("ng1") && !stalled) {
        stalled = true;
        vi.setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
        return (async () => {
          const competing = await tick(env, "admin");
          expect(competing.state).toBe("done");
          expect(run(f.db, 2)?.status).toBe("done");
          f.db.prepare("UPDATE games SET hidden_at=? WHERE contest_id='gLate'").run(patchIso);
          return inner(url);
        })();
      }
      return inner(url);
    };
    env = makeEnv(f.db, routes);

    await tick(env, "admin");
    expect(run(f.db, 2)?.status).toBe("done");
    expect(game(f.db, "gLate")!.hidden_at).toBe(patchIso);
  });

  it("does nothing for Deleted contests that are off the board", async () => {
    const f = seedBase();
    const today = todayEt();
    // In games but below the serving run: not board-visible.
    f.db
      .prepare(
        `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                            venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run)
         VALUES ('gStale', ?, ?, ?, 'ng1', 'gr1', 0, 'City', 'GA', NULL, 'Pregame', 50.0, 0, 0)`,
      )
      .run(today, `${today}T19:30:00`, `${today}T19:30:00-04:00`);
    const schedules = baseSchedules(f);
    // ng1's page reports two dead contests: the off-board row above and an
    // id the games table has never seen.
    schedules[schedUrl("ng1")] = schedulePayload("1-0", [
      deadContestTuple("gStale", "ng1", "gr1", `${today}T19:30:00`),
      deadContestTuple("gNever", "ng1", "gr1", `${today}T20:00:00`),
    ]);
    const env = makeEnv(f.db, makeRoutes(schedules));
    const gamesBefore = dumpGames(f.db);

    const report = await patchTick(env, "admin");
    expect(report.state).toBe("done");
    expect(report.hidden).toBe(0);
    // Byte-identical games table: no hides, no inserts, no gNever row.
    expect(dumpGames(f.db)).toEqual(gamesBefore);
    expect(game(f.db, "gNever")).toBeUndefined();
    expect(game(f.db, "gStale")!.hidden_at).toBeNull();
  });

  it("preserves hidden_at through a full sweep's re-adoption and clears it only at finalize", async () => {
    const f = seedBase();
    const hiddenIso = hoursAgo(20);
    // g1 was hidden by an earlier patch; full run 2 is mid-flight and about
    // to re-see it alive. gDead2 was hidden too but stays deleted upstream,
    // so run 2 never re-stamps it.
    f.db.prepare("UPDATE games SET hidden_at=? WHERE contest_id='g1'").run(hiddenIso);
    f.db
      .prepare(
        `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                            venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run, hidden_at)
         VALUES ('gDead2', ?, ?, ?, 'la1', 'sg1', 0, 'City', 'GA', NULL, 'Pregame', 50.0, 0, 1, ?)`,
      )
      .run(f.d1, `${f.d1}T20:00:00`, `${f.d1}T20:00:00-04:00`, hiddenIso);
    // Run 2: active, schedule phase already enqueued, two pages to drain.
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 2, 'ca-first')",
      )
      .run(new Date().toISOString(), BID);
    const insQueue = f.db.prepare(
      "INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)",
    );
    insQueue.run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    insQueue.run(schedUrl("gr1"), JSON.stringify({ schoolId: "gr1", name: "Team gr1" }));
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = schedulePayload("1-0", [
      contestTuple("g1", "ng1", "gr1", `${f.d1}T19:30:00`),
    ]);
    // gr1's page fails once so the run stays mid-flight for a tick.
    let gr1Calls = 0;
    const inner = makeRoutes(schedules);
    const routes: Routes = (url) => {
      if (url === schedUrl("gr1")) {
        gr1Calls++;
        if (gr1Calls === 1) return { status: 500, body: "boom" };
        return schedulePayload("0-1");
      }
      return inner(url);
    };
    const env = makeEnv(f.db, routes);

    let report = await tick(env, "admin");
    expect(report.state).toBe("working");
    // Mid-flight: the upsert re-stamped g1 to run 2 but must NOT touch
    // hidden_at; the still-serving run-1 board keeps excluding it.
    const mid = game(f.db, "g1")!;
    expect(mid.last_seen_run).toBe(2);
    expect(mid.hidden_at).toBe(hiddenIso);
    const midBoard = await bodyOf(await apiGames(env, f.d1, "natl"));
    expect(midBoard.runId).toBe(1);
    expect(midBoard.games).toEqual([]);

    report = await tick(env, "admin");
    expect(report.state).toBe("done");
    expect(run(f.db, 2)?.status).toBe("done");
    // Finalize un-hid exactly the contest the sweep re-saw.
    const g1 = game(f.db, "g1")!;
    expect(g1.last_seen_run).toBe(2);
    expect(g1.hidden_at).toBeNull();
    const dead2 = game(f.db, "gDead2")!;
    expect(dead2.hidden_at).toBe(hiddenIso);
    expect(dead2.last_seen_run).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The live fixture behind the ghost sweep: Greenwood's schedule payload
// fetched 2026-08-18, holding the soft-deleted Aug 18 Greenwood at
// Fayetteville (AR) contest that ghosted the production board (still listed
// with full team data, but ContestState is Deleted and the game page 404s).

describe("ghost sweep against the live Greenwood fixture", () => {
  const GREENWOOD = "48fe03f8-71b5-4ade-849a-fb954175c89c";
  const FAYETTEVILLE = "136c5ec1-2298-46b9-94bf-56f6a566ef57";
  const GHOST = "fff4c53f-f869-487b-9e98-02347162f406";
  const NOV_DEAD = "77fe2f11-df4a-434b-bb59-c94ac4893601";
  const GREENWOOD_URL = "https://www.maxpreps.com/ar/greenwood/greenwood-bulldogs/football/";
  const FAYETTEVILLE_URL =
    "https://www.maxpreps.com/ar/fayetteville/fayetteville-purple-bulldogs/football/";

  it("a phone-triggered /admin/run?mode=patch&dates= request hides the deleted contest and nothing else", async () => {
    const f = seedBase();
    const insTeam = f.db.prepare(
      `INSERT INTO teams (school_id, name, city, state, state_rank, rating, record, team_url, mascot_url, tracked_run, natl_pool_run, updated_at)
       VALUES (?, ?, ?, 'AR', ?, 70.0, ?, ?, NULL, 1, 1, ?)`,
    );
    // Greenwood's seeded record deliberately differs from the fixture's
    // "0-0" so the record-refresh write is observable, not vacuous.
    insTeam.run(GREENWOOD, "Greenwood", "Greenwood", 3, "9-9", GREENWOOD_URL, OLD_ISO);
    insTeam.run(FAYETTEVILLE, "Fayetteville", "Fayetteville", 2, "9-9", FAYETTEVILLE_URL, OLD_ISO);
    f.db
      .prepare(
        `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                            venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run)
         VALUES (?, '2026-08-18', '2026-08-18T18:30:00', '2026-08-18T19:30:00-04:00', ?, ?, 0,
                 'Fayetteville', 'AR', NULL, 'Pregame', 73.36, 0, 1)`,
      )
      .run(GHOST, FAYETTEVILLE, GREENWOOD);
    const schedules = baseSchedules(f);
    schedules[scheduleUrl(BID, GREENWOOD_URL)] = {
      status: 200,
      body: readFileSync(join(HERE, "..", "fixtures", "schedule-ar-greenwood.json"), "utf8"),
    };
    schedules[scheduleUrl(BID, FAYETTEVILLE_URL)] = schedulePayload("0-0");
    const env = makeEnv(f.db, makeRoutes(schedules), "test-key");

    const before = await bodyOf(await apiGames(env, "2026-08-18", "natl"));
    expect((before.games as { contestId: string }[]).map((g) => g.contestId)).toContain(GHOST);
    const countBefore = (f.db.prepare("SELECT COUNT(*) AS n FROM games").get() as { n: number }).n;

    // Through the real worker routing, exactly as a phone would hit it.
    const res = await worker.fetch(
      new Request("https://hs-slate.test/admin/run?key=test-key&mode=patch&dates=2026-08-18"),
      env,
    );
    expect(res.status).toBe(200);
    const report = (await res.json()) as { state: string; hidden: number };
    expect(report.state).toBe("done");
    expect(report.hidden).toBe(1);

    const ghost = f.db.prepare("SELECT * FROM games WHERE contest_id=?").get(GHOST) as Record<
      string,
      unknown
    >;
    expect(ghost.hidden_at).not.toBeNull();
    const after = await bodyOf(await apiGames(env, "2026-08-18", "natl"));
    expect(after.games).toEqual([]);

    // The payload's ten live contests must not materialize as games rows,
    // and its second Deleted contest (Nov 6, never adopted) must not
    // either: the ghost sweep hides, only.
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM games").get() as { n: number }).n).toBe(
      countBefore,
    );
    const novRow = f.db.prepare("SELECT COUNT(*) AS n FROM games WHERE contest_id=?").get(NOV_DEAD) as {
      n: number;
    };
    expect(novRow.n).toBe(0);
    expect(team(f.db, GREENWOOD).record).toBe("0-0");
  });

  it("rejects bad admin patch requests before touching the engine", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)), "test-key");
    const url = "https://hs-slate.test/admin/run";

    expect((await worker.fetch(new Request(`${url}?key=wrong&mode=patch`), env)).status).toBe(401);
    expect(
      (await worker.fetch(new Request(`${url}?key=test-key&mode=patch&dates=2026-8-18`), env)).status,
    ).toBe(400);
    expect(
      (
        await worker.fetch(
          new Request(`${url}?key=test-key&mode=patch&dates=2026-08-18,2026-08-19,2026-08-20`),
          env,
        )
      ).status,
    ).toBe(400);
    // Nothing seeded by any of the rejected requests.
    const runs = f.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number };
    expect(runs.n).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// A full sweep over the live 2026-09-25 CA fixtures (see scrape.test.ts),
// each holding one junk contest: the skips are counted per tick like
// deadSkips, none of them reach games or teams, and finalize's natl_rank
// reset writes only rows that actually hold a stale rank.

describe("full sweep junk filters and the natl_rank reset", () => {
  const CA = [
    {
      file: "schedule-ca-vista-del-lago.json",
      schoolId: "e384a4ce-117d-4115-bca1-c2069c5ce362",
      url: "https://www.maxpreps.com/ca/moreno-valley/vista-del-lago-ravens/football/",
    },
    {
      file: "schedule-ca-central-west.json",
      schoolId: "f7c80b54-1b3a-4807-bbf6-2856524b9d0c",
      url: "https://www.maxpreps.com/ca/fresno/central-west-grizzlies/football/",
    },
    {
      file: "schedule-ca-florin.json",
      schoolId: "25f824fe-bb34-4aa4-8062-f1bbafb33e3a",
      url: "https://www.maxpreps.com/ca/sacramento/florin-panthers/football/",
    },
  ];

  // Run 2 active in its schedule phase with the three CA pages queued, so
  // one admin tick drains the queue and finalizes.
  function seedCaSweep(): { f: Fixture; env: Env } {
    const f = seedBase();
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 3, 'ca-first')",
      )
      .run(new Date().toISOString(), BID);
    const insQueue = f.db.prepare(
      "INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)",
    );
    const schedules: Record<string, RouteResult> = {};
    for (const t of CA) {
      const url = scheduleUrl(BID, t.url);
      insQueue.run(url, JSON.stringify({ schoolId: t.schoolId, name: t.file }));
      schedules[url] = {
        status: 200,
        body: readFileSync(join(HERE, "..", "fixtures", t.file), "utf8"),
      };
    }
    return { f, env: makeEnv(f.db, makeRoutes(schedules)) };
  }

  it("counts junk-date and placeholder skips alongside deadSkips and stores none of them", async () => {
    const { f, env } = seedCaSweep();
    const report = await tick(env, "admin");
    expect(report.state).toBe("done");
    expect(report.processed).toBe(3);
    // Florin's two Deleted contests, plus two contests that only the state
    // code and isDeleted flag mark dead (the dead check reads them first
    // since 2026-11-07): Vista del Lago's 1900-01-01 leftover, whose c[28]
    // reads "Date is TBA." and which used to count as tbaSkips, and Florin's
    // null-identity contest, which used to count as placeholderSkips.
    expect(report.deadSkips).toBe(4);
    expect(report.dateSkips).toBe(0);
    expect(report.tbaSkips).toBe(0);
    expect(report.tbdSkips).toBe(0);
    // Central West's "Varsity Opponent" contest, a live one.
    expect(report.placeholderSkips).toBe(1);

    const stamped = f.db
      .prepare("SELECT contest_id FROM games WHERE last_seen_run=2")
      .all() as { contest_id: string }[];
    // 10 + 9 + 8 real games; the three schedules share no contests.
    expect(stamped).toHaveLength(27);
    const ids = stamped.map((r) => r.contest_id);
    for (const junk of [
      "8700fc5f-8641-4bdc-a586-449d17ebe665",
      "c3c1351e-ed2a-4420-aeec-642323123d31",
      "f2a4f47c-af4e-4166-afd8-5a38bec20949",
    ]) {
      expect(ids).not.toContain(junk);
      expect(f.db.prepare("SELECT 1 FROM games WHERE contest_id=?").get(junk)).toBeUndefined();
    }
    expect(f.db.prepare("SELECT 1 FROM games WHERE home_id='' OR away_id=''").get()).toBeUndefined();
    expect(
      f.db.prepare("SELECT 1 FROM teams WHERE school_id='23bae8a4-95f3-4f43-99bb-9c0a28566b66'").get(),
    ).toBeUndefined();
  });

  it("keys the season window on the run's ET start, not the tick's clock or the UTC date", async () => {
    const f = seedBase();
    // Started 20:30 ET on Jan 31 (already Feb 1 in UTC); this tick runs on
    // Feb 1 ET. The run still belongs to the 2026 season throughout.
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')",
      )
      .run("2027-02-01T01:30:00.000Z", BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    vi.setSystemTime(new Date("2027-02-01T12:00:00.000Z"));
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = schedulePayload("9-3", [
      contestTuple("gOct", "ng1", "gr1", "2026-10-02T19:00:00"),
      contestTuple("gJan", "gr1", "ng1", "2027-01-15T12:00:00"),
      contestTuple("gNext", "ng1", "gr1", "2027-08-27T19:00:00"),
    ]);

    const report = await tick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(report.state).toBe("done");
    expect(report.dateSkips).toBe(1);
    const seen = (id: string) =>
      (f.db.prepare("SELECT last_seen_run FROM games WHERE contest_id=?").get(id) as
        | { last_seen_run: number }
        | undefined)?.last_seen_run;
    expect(seen("gOct")).toBe(2);
    expect(seen("gJan")).toBe(2);
    expect(seen("gNext")).toBeUndefined();
  });

  it("counts null-kickoff (TBD) contests per tick and stores none of them", async () => {
    const f = seedBase();
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')",
      )
      .run(new Date().toISOString(), BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    const tbd = contestTuple("gTbd", "ng1", "gr1", "2026-11-13T19:00:00");
    tbd[11] = null;
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = schedulePayload("9-0", [
      tbd,
      contestTuple("gDated", "gr1", "ng1", "2026-10-02T19:00:00"),
    ]);

    const report = await tick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(report.state).toBe("done");
    expect(report.tbdSkips).toBe(1);
    expect(f.db.prepare("SELECT 1 FROM games WHERE contest_id='gTbd'").get()).toBeUndefined();
    expect(f.db.prepare("SELECT last_seen_run FROM games WHERE contest_id='gDated'").get()).toEqual({
      last_seen_run: 2,
    });
  });

  it("finalize nulls stale national ranks without rewriting rows already NULL", async () => {
    const { f, env } = seedCaSweep();
    const insNatl = f.db.prepare("INSERT INTO teams (school_id, name, natl_rank, natl_run) VALUES (?, ?, ?, ?)");
    insNatl.run("natlCurrent", "Ranked by run 2", 5, 2);
    insNatl.run("natlStale", "Ranked by run 1", 9, 1);
    insNatl.run("natlNoRun", "Rank without a run", 12, null);
    insNatl.run("natlCleared", "Cleared by an earlier finalize", null, 1);
    // Every row the reset touches, changed value or not. seedBase's teams
    // (natl_rank and natl_run both NULL) must not appear either.
    f.db.exec(`
      CREATE TEMP TABLE natl_writes (school_id TEXT);
      CREATE TEMP TRIGGER natl_write_log AFTER UPDATE OF natl_rank ON teams
      BEGIN INSERT INTO natl_writes VALUES (old.school_id); END;
    `);

    const report = await tick(env, "admin");
    expect(report.state).toBe("done");
    const writes = f.db.prepare("SELECT school_id FROM natl_writes ORDER BY school_id").all() as {
      school_id: string;
    }[];
    expect(writes.map((w) => w.school_id)).toEqual(["natlNoRun", "natlStale"]);
    const rank = (id: string) => team(f.db, id).natl_rank;
    expect(rank("natlCurrent")).toBe(5);
    expect(rank("natlStale")).toBeNull();
    expect(rank("natlNoRun")).toBeNull();
    expect(rank("natlCleared")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// California-first full run (G Phase 3) end to end on a synthetic world.
// Pool size N = 27 and floors of 27 keep it small while still exercising
// every stage: California's list spans two pages (page 2 comes from page 1's
// totalCount), Truckee reaches California scope from Nevada's list, Texas
// needs one adaptive page, an Arizona opponent is enriched and its rating
// page fetched, Sierra (8-man) and Central West (11-man) get crossover
// checks, and a Nevada opponent's rating page is not refetched because
// Nevada is read in full.

describe("California-first full run", () => {
  type Row = { rank: number; id: string; st: string; rating: number | null; overall?: string };
  const link = (id: string, st: string) => `${ORIGIN}/${st.toLowerCase()}/city/${id}/football/`;
  const rankRow = (r: Row) => ({
    rank: r.rank,
    schoolId: r.id,
    schoolName: `School ${r.id}`,
    schoolFormattedName: `School ${r.id} (City, ${r.st})`,
    stateCode: r.st,
    overall: r.overall ?? "0-0",
    teamLink: link(r.id, r.st),
    teamSize: 11,
    rating: r.rating,
    schoolMascotUrl: null,
  });
  const rankPage = (rows: Row[], totalCount: number, lastUpdated?: string): RouteResult => ({
    status: 200,
    body: JSON.stringify({ pageProps: { rankingsListData: { totalCount, lastUpdated, rankings: rows.map(rankRow) } } }),
  });
  const stateUrl = (slug: string, page: number) => `${ORIGIN}/_next/data/${BID}/${slug}/football/rankings/${page}/.json`;
  const sched = (id: string, st: string) => scheduleUrl(BID, link(id, st));

  // A team tuple with a physical state, as MaxPreps sends it.
  const tuple = (id: string, st: string, isAway: 0 | 1): unknown[] => {
    const t: unknown[] = new Array(32).fill(null);
    t[1] = id;
    t[11] = isAway;
    t[13] = link(id, st.trim() || "xx");
    t[14] = `School ${id}`;
    t[15] = "City";
    t[16] = st;
    t[18] = null;
    return t;
  };
  const game = (cid: string, home: [string, string], away: [string, string], kickoff: string): unknown[] => {
    const c: unknown[] = new Array(41).fill(null);
    c[0] = [tuple(home[0], home[1], 0), tuple(away[0], away[1], 1)];
    c[1] = cid;
    c[11] = kickoff;
    c[21] = "Game";
    c[28] = "ContestState is Pregame.";
    return c;
  };
  interface Ctx {
    id: string;
    st: string;
    record: string;
    section?: string;
    division?: string;
    league?: string;
    teamSize?: number;
    rank?: { rank: number; list: string; url?: string };
  }
  const schedPayload = (ctx: Ctx, contests: unknown[][] = []): RouteResult => ({
    status: 200,
    body: JSON.stringify({
      pageProps: {
        contests,
        teamContext: {
          data: {
            teamId: ctx.id,
            schoolName: `School ${ctx.id}`,
            stateCode: ctx.st,
            teamSize: ctx.teamSize ?? 11,
            sectionName: ctx.section ?? "",
            sectionDivisionName: ctx.division ?? "",
            stateDivisionName: "",
            leagueName: ctx.league ?? "",
          },
          rankingsData: {
            data: ctx.rank
              ? [{ rankingType: 1, rank: ctx.rank.rank, contextId: ctx.rank.list, canonicalUrl: ctx.rank.url ?? "" }]
              : [],
          },
          standingsData: { overallStanding: { overallWinLossTies: ctx.record } },
        },
      },
    }),
  });

  // The world. Ratings: California 90 down; Texas 100 down; Nevada 60 down.
  const ca = Array.from({ length: 26 }, (_, i): Row => ({ rank: i + 1, id: `ca${i + 1}`, st: "CA", rating: 90 - i }));
  const tx = Array.from({ length: 30 }, (_, i): Row => ({ rank: i + 1, id: `tx${i + 1}`, st: "TX", rating: 100 - i }));
  const nvRows: Row[] = [
    { rank: 1, id: "nv1", st: "NV", rating: 60 },
    { rank: 18, id: "tru", st: "CA", rating: 40 },
    ...Array.from({ length: 23 }, (_, i): Row => ({ rank: i + 2, id: `nv${i + 2}`, st: "NV", rating: 59 - i })),
  ];
  const nvPage2: Row[] = [{ rank: 26, id: "reno", st: "NV", rating: 19.21, overall: "1-4" }];
  const azPage1 = Array.from({ length: 25 }, (_, i): Row => ({ rank: i + 1, id: `az${i + 1}`, st: "AZ", rating: 50 - i }));
  const azPage2: Row[] = [{ rank: 40, id: "yuma", st: "AZ", rating: 31.5, overall: "9-9" }];

  function world(
    tweak?: (routes: Record<string, RouteResult>, f: Fixture) => void,
  ): { f: Fixture; env: Env; log: FetchLog } {
    const f = seedBase();
    const routes: Record<string, RouteResult> = {
      [stateUrl("ca", 1)]: rankPage(ca.slice(0, 25), 26),
      [stateUrl("ca", 2)]: rankPage(ca.slice(25), 26),
      [stateUrl("tx", 1)]: rankPage(tx.slice(0, 25), 30),
      [stateUrl("tx", 2)]: rankPage(tx.slice(25), 30),
      [stateUrl("nv", 1)]: rankPage(nvRows, 26),
      [stateUrl("nv", 2)]: rankPage(nvPage2, 26),
      [stateUrl("az", 1)]: rankPage(azPage1, 40),
      [stateUrl("az", 2)]: rankPage(azPage2, 40),
      [sched("ca1", "CA")]: schedPayload(
        { id: "ca1", st: "CA", record: "4-0", section: "Southern Section", division: "Division 1", league: "Trinity",
          rank: { rank: 1, list: "CA" } },
        [
          game("g-ca", ["ca1", "CA"], ["ca2", "CA"], "2026-08-14T19:00:00"),
          game("g-az", ["ca1", "CA"], ["yuma", "AZ"], "2026-08-21T19:00:00"),
          game("g-8man", ["sierra", "CA"], ["ca1", "CA"], "2026-08-28T19:00:00"),
          game("g-cw", ["ca1", "CA"], ["cw", "CA"], "2026-09-04T19:00:00"),
          game("g-tx", ["tx1", "TX"], ["ca1", "CA"], "2026-09-11T19:00:00"),
          game("g-blank", ["ca1", "CA"], ["blank1", "  "], "2026-09-18T19:00:00"),
          game("g-tba", ["ca3", "CA"], ["ca1", "CA"], "1900-01-01T19:00:00"),
        ],
      ),
      [sched("tru", "CA")]: schedPayload({ id: "tru", st: "CA", record: "3-1" }, [
        game("g-nv", ["reno", "NV"], ["tru", "CA"], "2026-08-21T19:00:00"),
      ]),
      [sched("tx1", "TX")]: schedPayload({ id: "tx1", st: "TX", record: "5-0" }, [
        game("g-natl", ["tx1", "TX"], ["tx2", "TX"], "2026-08-21T19:00:00"),
        game("g-tx", ["tx1", "TX"], ["ca1", "CA"], "2026-09-11T19:00:00"),
      ]),
      [sched("yuma", "AZ")]: schedPayload({ id: "yuma", st: "AZ", record: "2-1", league: "Desert", rank: { rank: 40, list: "AZ" } }),
      [sched("reno", "NV")]: schedPayload({ id: "reno", st: "NV", record: "1-5", league: "4A Northern", rank: { rank: 26, list: "NV" } }),
      [sched("sierra", "CA")]: schedPayload({
        id: "sierra", st: "CA", record: "2-3", teamSize: 8, section: "Central Section",
        division: "Division 8 Man", league: "8-Man Freelance (8 Man)",
      }),
      [sched("cw", "CA")]: schedPayload({ id: "cw", st: "CA", record: "1-4", teamSize: 8, section: "Central Section", division: "Division V" }),
      [sched("blank1", "xx")]: schedPayload({ id: "blank1", st: "CA", record: "0-5", section: "Central Section", division: "Division VI", league: "Sequoia" }),
    };
    tweak?.(routes, f);
    const log: FetchLog = [];
    const base = makeRoutes(routes);
    // Any other tracked team's schedule: a plain payload with a record.
    const all: Routes = (url) => {
      if (!(url in routes) && url.endsWith("/schedule/.json")) {
        return { status: 200, body: JSON.stringify({ pageProps: { contests: [], teamContext: { standingsData: { overallStanding: { overallWinLossTies: "1-1" } } } } }) };
      }
      return base(url);
    };
    Object.assign(LIMITS, { caFloor: 27, poolFloorShare: 1, poolSize: 27 });
    return { f, env: makeEnv(f.db, all, undefined, log), log };
  }

  async function drive(env: Env, max = 40): Promise<TickReportLike[]> {
    const reports: TickReportLike[] = [];
    for (let i = 0; i < max; i++) {
      const r = await tick(env, "admin");
      reports.push(r);
      if (r.state === "done" || r.state === "failed") return reports;
    }
    throw new Error(`run did not finish in ${max} ticks: ${JSON.stringify(reports.at(-1))}`);
  }
  type TickReportLike = Awaited<ReturnType<typeof tick>>;
  const gameRow = (db: DatabaseSync, id: string) =>
    db.prepare("SELECT is_ca, avg_score, matchup_score, last_seen_run FROM games WHERE contest_id=?").get(id) as
      | { is_ca: number | null; avg_score: number | null; matchup_score: number | null; last_seen_run: number }
      | undefined;
  const queueState = (db: DatabaseSync) =>
    db.prepare("SELECT kind, url, payload, status FROM scrape_queue WHERE run_id=2 ORDER BY id").all() as {
      kind: string; url: string; payload: string; status: string;
    }[];

  it("runs every stage and finalizes the California and national lists", async () => {
    const { f, env } = world();
    const reports = await drive(env);
    expect(reports.at(-1)!.state).toBe("done");
    expect(run(f.db, 2)!.status).toBe("done");

    // Stage 1: California page 2 came from page 1's totalCount; Texas page 2
    // from the adaptive round (its last page-1 row, 76, rated above the
    // provisional 27th); no adaptive page for Arizona (its last row, 26,
    // rated below it).
    const q = queueState(f.db);
    const stateItems = q.filter((i) => i.kind === "state").map((i) => JSON.parse(i.payload));
    const has = (slug: string, page: number, rate?: boolean) =>
      stateItems.some((p) => p.slug === slug && p.page === page && (rate ? p.rate === true : p.rate === undefined));
    expect(has("ca", 2)).toBe(true);
    expect(has("tx", 2)).toBe(true);
    expect(has("az", 2)).toBe(false);
    expect(has("nv", 2)).toBe(true);
    // Stage 4: Arizona page 2 only as a rating page; Nevada's page 2 is not
    // fetched twice (read in full in stage 1).
    expect(has("az", 2, true)).toBe(true);
    expect(stateItems.filter((p) => p.slug === "nv" && p.page === 2)).toHaveLength(1);
    expect(q.filter((i) => i.url === stateUrl("tx", 3))).toHaveLength(0);

    // Stage 2: scopes. 26 California-list schools plus Truckee; the pool is
    // the top 27 non-California teams, all Texan (100 down to 74).
    const tracked = (sql: string) => (f.db.prepare(sql).all() as { school_id: string }[]).map((r) => r.school_id);
    const caScope = tracked("SELECT school_id FROM teams WHERE tracked_run=2 AND home_state='CA' ORDER BY school_id");
    expect(caScope).toHaveLength(27);
    expect(caScope).toContain("tru");
    const pool = tracked("SELECT school_id FROM teams WHERE natl_pool_run=2 ORDER BY rating DESC");
    expect(pool).toEqual(tx.slice(0, 27).map((t) => t.id));
    expect(team(f.db, "nv1").tracked_run).toBe(null);
    expect(team(f.db, "nv1").ranked_run).toBe(2);
    expect(team(f.db, "tru")).toMatchObject({ state: "NV", home_state: "CA", state_rank: 18 });
    expect(run(f.db, 2)!.notes).toContain("pool 27 of 27 (cut rating 74.00); CA scope 27");

    // Schedule context and records from the owner's payload.
    expect(team(f.db, "ca1")).toMatchObject({
      record: "4-0", section: "Southern Section", section_division: "Division 1", league: "Trinity",
    });
    expect(team(f.db, "ca1").schedule_at).toBeTruthy();

    // Stage 3: enrichment and crossover checks.
    const enriched = q.filter((i) => i.kind === "enrich").map((i) => JSON.parse(i.payload).schoolId).sort();
    expect(enriched).toEqual(["blank1", "cw", "reno", "sierra", "yuma"]);
    expect(team(f.db, "yuma")).toMatchObject({
      home_state: "AZ", state: "AZ", state_rank: 40, rating: 31.5, ranked_run: 2, league: "Desert",
      // The payload's 2-1 survives the rating page's lagging 9-9.
      record: "2-1",
    });
    expect(team(f.db, "yuma").enriched_at).toBeTruthy();
    expect(team(f.db, "reno")).toMatchObject({ state: "NV", state_rank: 26, rating: 19.21, record: "1-5" });
    expect(team(f.db, "sierra")).toMatchObject({ eight_man: 1, team_size: 8, league: "8-Man Freelance (8 Man)" });
    expect(team(f.db, "cw")).toMatchObject({ eight_man: 0, section_division: "Division V" });
    // A blank tuple state never blocked the payload's real one.
    expect(team(f.db, "blank1")).toMatchObject({ home_state: "CA", eight_man: 0 });

    // Stage 5: the lists.
    expect(gameRow(f.db, "g-ca")).toMatchObject({ is_ca: 1, avg_score: 89.5, matchup_score: 89 });
    expect(gameRow(f.db, "g-az")).toMatchObject({ is_ca: 1, avg_score: 60.75, matchup_score: null });
    expect(gameRow(f.db, "g-8man")).toMatchObject({ is_ca: 0 });
    // Central West is unrated, so the California side's own rating sorts it.
    expect(gameRow(f.db, "g-cw")).toMatchObject({ is_ca: 1, avg_score: 90 });
    expect(gameRow(f.db, "g-tx")).toMatchObject({ is_ca: 1, avg_score: 95, matchup_score: 90 });
    expect(gameRow(f.db, "g-natl")).toMatchObject({ is_ca: 0, matchup_score: 99 });
    expect(gameRow(f.db, "g-nv")).toMatchObject({ is_ca: 1, avg_score: (40 + 19.21) / 2 });
    expect(gameRow(f.db, "g-tba")).toBeUndefined();

    // The undated California contest, once, with the count in the notes.
    expect(f.db.prepare("SELECT contest_id, form, last_seen_run FROM undated_contests").all()).toEqual([
      { contest_id: "g-tba", form: "tba", last_seen_run: 2 },
    ]);
    expect(run(f.db, 2)!.notes).toContain("undated CA contests: 1");
    expect(run(f.db, 2)!.notes).toContain("failed items: 0");
  });

  it("fails at scope marking below the California floor and keeps the board", async () => {
    const { f, env } = world();
    LIMITS.caFloor = 28;
    const reports = await drive(env);
    expect(reports.at(-1)!.state).toBe("failed");
    expect(run(f.db, 2)!.status).toBe("failed");
    expect(run(f.db, 2)!.notes).toContain("below the floors (CA 28, pool 27)");
    expect(queueState(f.db).filter((i) => i.kind === "sched")).toHaveLength(0);
  });

  it("fails at scope marking below the pool floor", async () => {
    const { f, env } = world();
    LIMITS.poolSize = 200; // more than the world's rated non-CA teams
    const reports = await drive(env);
    expect(reports.at(-1)!.state).toBe("failed");
    expect(run(f.db, 2)!.notes).toMatch(/pool \d+ of 200/);
  });

  it("refuses to adopt a live run the pre-pivot engine seeded", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued) VALUES (2, ?, 'active', ?, 1)")
      .run(new Date().toISOString(), BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    const log: FetchLog = [];
    const report = await tick(makeEnv(f.db, makeRoutes(baseSchedules(f)), undefined, log), "admin");
    expect(report.state).toBe("failed");
    expect(report.note).toContain("pre-pivot engine");
    expect(run(f.db, 2)!.status).toBe("failed");
    expect(log).toHaveLength(0);
    expect(team(f.db, "ng1").record).toBe("0-0");
  });

  it("fails at finalize a run without its own scope picks, touching nothing", async () => {
    // Run 2 carries this engine's mark but made no picks (as a run adopted
    // before the engine mark existed would): the floor guard stops it.
    const f = seedBase();
    f.db.prepare("UPDATE teams SET natl_rank=9, natl_run=1 WHERE school_id='sg1'").run();
    Object.assign(LIMITS, { caFloor: 1, poolFloorShare: 1, poolSize: 1 });
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')")
      .run(new Date().toISOString(), BID);
    f.db.prepare("UPDATE teams SET tracked_run=2").run();
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    const report = await tick(makeEnv(f.db, makeRoutes(baseSchedules(f))), "admin");
    expect(report.state).toBe("failed");
    expect(run(f.db, 2)!.status).toBe("failed");
    expect(run(f.db, 2)!.notes).toContain("finalize guard");
    // Nothing a finalize writes happened: the board and its ranks stand.
    const done = f.db.prepare("SELECT MAX(run_id) AS id FROM runs WHERE status='done'").get() as { id: number };
    expect(done.id).toBe(1);
    // Only the fixture's own California game (g3) carries is_ca.
    expect(f.db.prepare("SELECT contest_id FROM games WHERE is_ca = 1").all()).toEqual([{ contest_id: "g3" }]);
    expect(team(f.db, "sg1").natl_rank).toBe(9);
    expect((f.db.prepare("SELECT matchup_score FROM games WHERE contest_id='g1'").get() as { matchup_score: number }).matchup_score).toBe(50);
  });

  it("lands an owner's record even after an overlapping tick bumped its updated_at", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')")
      .run(new Date().toISOString(), BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    // Another tick with a later clock listed ng1 as an opponent a moment ago.
    const later = new Date(FIXED_NOW.getTime() + 20).toISOString();
    f.db.prepare("UPDATE teams SET updated_at=? WHERE school_id='ng1'").run(later);
    await tick(makeEnv(f.db, makeRoutes(baseSchedules(f))), "admin");
    expect(team(f.db, "ng1")).toMatchObject({ record: "1-0", schedule_at: FIXED_NOW.toISOString(), updated_at: later });
  });

  it("keeps a payload record under 7 days old over a rankings row, and not an older one", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 0, 'ca-first')")
      .run(new Date().toISOString(), BID);
    f.db
      .prepare("UPDATE teams SET record='5-0', schedule_at=? WHERE school_id='ng1'")
      .run(hoursAgo(6 * 24));
    f.db
      .prepare("UPDATE teams SET record='5-0', schedule_at=? WHERE school_id='gr1'")
      .run(hoursAgo(8 * 24));
    const insQ = f.db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, ?)");
    insQ.run(stateUrl("ga", 1), JSON.stringify({ slug: "ga", page: 1 }));
    // A second page that errors stays pending, so this tick does not go on
    // to mark scopes and the upsert alone is observed.
    insQ.run(stateUrl("al", 1), JSON.stringify({ slug: "al", page: 1 }));
    const page = rankPage(
      [
        { rank: 1, id: "ng1", st: "GA", rating: 70, overall: "4-0" },
        { rank: 2, id: "gr1", st: "GA", rating: 69, overall: "4-0" },
      ],
      2,
    );
    await tick(makeEnv(f.db, makeRoutes({ [stateUrl("ga", 1)]: page, [stateUrl("al", 1)]: { status: 500, body: "x" } })), "admin");
    expect(team(f.db, "ng1").record).toBe("5-0");
    expect(team(f.db, "gr1").record).toBe("4-0");
    // Listed rows are ranked, never tracked, by the rankings upsert.
    expect(team(f.db, "ng1")).toMatchObject({ ranked_run: 2, tracked_run: 1, home_state: "GA" });
  });

  // --- Guards and publishing (Phase 3 review) --------------------------------

  const worldTeams = (db: DatabaseSync, col: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM teams WHERE ${col} IS NOT NULL AND school_id NOT IN ('ng1','gr1','la1','sg1','kx1','idle1','ut1')`).get() as { n: number }).n;

  it("records the California list's publish stamp in the run notes", async () => {
    const { f, env } = world((routes) => {
      routes[stateUrl("ca", 1)] = rankPage(ca.slice(0, 25), 26, "2026-09-24T09:16:39");
    });
    await drive(env);
    expect(run(f.db, 2)!.notes).toContain("CA list updated 2026-09-24T09:16:39");
    // Integers print as integers (a bound JS number would read 0.0).
    expect(run(f.db, 2)!.notes).toContain("failed items: 0; undated CA contests: 1");
  });

  it("publishes scope only at finalize: an in-flight run leaves the board as it was", async () => {
    const { f, env } = world();
    const caDate = "2026-08-14"; // g-ca: ca1 vs ca2, both California scope
    const before = await bodyOf(await apiGames(env, f.d1, "natl"));
    const caBefore = await bodyOf(await apiGames(env, caDate, "ca"));
    // Drive to the tick that marks scopes and enqueues the schedules.
    for (let i = 0; i < 20; i++) {
      const r = await tick(env, "admin");
      if (r.note?.startsWith("scopes:")) break;
    }
    expect(worldTeams(f.db, "ca_run")).toBe(27);
    expect(worldTeams(f.db, "pool_run")).toBe(27);
    expect(worldTeams(f.db, "tracked_run")).toBe(0);
    expect(worldTeams(f.db, "natl_pool_run")).toBe(0);
    expect(await bodyOf(await apiGames(env, f.d1, "natl"))).toEqual(before);
    // Drive on until every schedule is stored: the run's own games exist,
    // yet none reaches the served board before finalize.
    for (let i = 0; i < 20; i++) {
      const r = await tick(env, "admin");
      if (r.note?.startsWith("enrichment:")) break;
    }
    expect(run(f.db, 2)!.status).toBe("active");
    expect(gameRow(f.db, "g-ca")?.last_seen_run).toBe(2);
    expect(await bodyOf(await apiGames(env, caDate, "ca"))).toEqual(caBefore);
    expect((caBefore.games as unknown[]).length).toBe(0);
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(worldTeams(f.db, "tracked_run")).toBe(54);
    expect(worldTeams(f.db, "natl_pool_run")).toBe(27);
    const caAfter = await bodyOf(await apiGames(env, caDate, "ca"));
    expect((caAfter.games as { contestId: string }[]).map((g) => g.contestId)).toContain("g-ca");
  });

  it("a floor-failed run leaves no trace on any team", async () => {
    const { f, env } = world();
    LIMITS.caFloor = 28;
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("failed");
    for (const col of ["ca_run", "pool_run", "tracked_run", "natl_pool_run"]) expect(worldTeams(f.db, col)).toBe(0);
    expect(team(f.db, "ng1").tracked_run).toBe(1);
  });

  it("fails the run when a stage-1 rankings page failed for good, before any scope is picked", async () => {
    const { f, env } = world((routes) => {
      routes[stateUrl("tx", 1)] = { status: 500, body: "boom" };
    });
    const reports = await drive(env);
    expect(reports.at(-1)!.state).toBe("failed");
    expect(run(f.db, 2)!.notes).toContain("rankings pages failed: tx p1");
    expect(worldTeams(f.db, "ca_run")).toBe(0);
    expect(queueState(f.db).filter((i) => i.kind === "sched")).toHaveLength(0);
  });

  it("fails at finalize when more than the allowed share of schedules failed for good", async () => {
    const { f, env } = world((routes) => {
      routes[sched("ca5", "CA")] = { status: 500, body: "boom" };
      routes[sched("ca6", "CA")] = { status: 500, body: "boom" };
    });
    LIMITS.schedFailShare = 0.02; // 2 of 54 is over 1.08
    const reports = await drive(env);
    expect(reports.at(-1)!.state).toBe("failed");
    expect(run(f.db, 2)!.notes).toContain("finalize guard: 2 of 54 schedules failed");
    // Nothing was published.
    expect(worldTeams(f.db, "tracked_run")).toBe(0);
    // Only the fixture's own California game (g3) carries is_ca.
    expect(f.db.prepare("SELECT contest_id FROM games WHERE is_ca = 1").all()).toEqual([{ contest_id: "g3" }]);
  });

  it("publishes when the failed share is within the allowance", async () => {
    const { f, env } = world((routes) => {
      routes[sched("ca5", "CA")] = { status: 500, body: "boom" };
    });
    LIMITS.schedFailShare = 0.02; // 1 of 54 is under 1.08
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(run(f.db, 2)!.notes).toContain("failed items: 1");
  });

  it("ignores a payload whose teamContext names another school, and retries it next run", async () => {
    const other = (ctx: Ctx) => ({ ...ctx, id: "someone-else" });
    const { f, env } = world((routes) => {
      routes[sched("sierra", "CA")] = schedPayload(other({
        id: "sierra", st: "CA", record: "9-0", section: "Central Section", division: "Division 8 Man",
      }));
    });
    await drive(env);
    expect(team(f.db, "sierra")).toMatchObject({
      record: null, schedule_at: null, eight_man: null, size_checked_at: null, enriched_at: null,
    });
    // Unconfirmed as 8-man, so the crossover stays on the California list.
    expect(gameRow(f.db, "g-8man")).toMatchObject({ is_ca: 1 });
    // The next run targets it again.
    await drive(env);
    const run3 = f.db
      .prepare("SELECT json_extract(payload, '$.schoolId') AS id FROM scrape_queue WHERE run_id=3 AND kind='enrich'")
      .all() as { id: string }[];
    expect(run3.map((r) => r.id)).toContain("sierra");
  });

  it("retries a failed rating page on the next run and skips no-op is_ca rewrites", async () => {
    let azUp = false;
    const { f, env } = world((routes) => {
      const good = routes[stateUrl("az", 2)];
      Object.defineProperty(routes, stateUrl("az", 2), { get: () => (azUp ? good : { status: 500, body: "boom" }), enumerable: true });
    });
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(team(f.db, "yuma")).toMatchObject({ rating: null, ranked_run: null });
    // The fallback sorts the game by the California side alone.
    expect(gameRow(f.db, "g-az")).toMatchObject({ is_ca: 1, avg_score: 90 });

    azUp = true;
    f.db.exec(`
      CREATE TEMP TABLE is_ca_writes (contest_id TEXT);
      CREATE TEMP TRIGGER is_ca_log AFTER UPDATE OF is_ca ON games
      BEGIN INSERT INTO is_ca_writes VALUES (old.contest_id); END;
    `);
    await drive(env);
    expect(run(f.db, 3)!.status).toBe("done");
    // Yuma is not re-enriched inside its 6-day cadence, yet its page is read.
    const run3Enrich = f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=3 AND kind='enrich'").get();
    expect(run3Enrich).toEqual({ n: 0 });
    expect(team(f.db, "yuma")).toMatchObject({ rating: 31.5, ranked_run: 3 });
    expect(gameRow(f.db, "g-az")).toMatchObject({ avg_score: 60.75 });
    // No game changed lists, so the second finalize rewrote no is_ca value.
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM is_ca_writes").get()).toEqual({ n: 0 });
  });

  it("targets enrichment by the date window, the 6-day cadence and the season cache", async () => {
    const { f, env } = world((routes, fx) => {
      routes[sched("ca2", "CA")] = schedPayload({ id: "ca2", st: "CA", record: "3-1" }, [
        // Dated before ET-today minus 7 (the run starts 2026-08-12 ET).
        game("g-old", ["ca2", "CA"], ["oldaz", "AZ"], "2026-08-04T19:00:00"),
        game("g-in", ["ca2", "CA"], ["newaz", "AZ"], "2026-08-05T19:00:00"),
        game("g-recent", ["ca2", "CA"], ["recentaz", "AZ"], "2026-08-21T19:00:00"),
        game("g-stale", ["ca2", "CA"], ["staleaz", "AZ"], "2026-08-21T19:00:00"),
        game("g-cw2", ["ca2", "CA"], ["cwlast", "CA"], "2026-08-21T19:00:00"),
      ]);
      const ins = fx.db.prepare(
        "INSERT INTO teams (school_id, name, home_state, team_url, enriched_at, size_checked_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      ins.run("recentaz", "Recent AZ", "AZ", link("recentaz", "AZ"), hoursAgo(5 * 24), null);
      ins.run("staleaz", "Stale AZ", "AZ", link("staleaz", "AZ"), hoursAgo(7 * 24), null);
      // Checked last season: before this season's August 1 start.
      ins.run("cwlast", "CW Last", "CA", link("cwlast", "CA"), null, "2026-07-15T00:00:00.000Z");
    });
    await drive(env);
    const enriched = queueState(f.db).filter((i) => i.kind === "enrich").map((i) => JSON.parse(i.payload).schoolId);
    expect(enriched).toContain("newaz");
    expect(enriched).toContain("staleaz");
    expect(enriched).toContain("cwlast");
    expect(enriched).not.toContain("oldaz");
    expect(enriched).not.toContain("recentaz");
    // Pool teams are fetched as schedules, never enriched.
    expect(enriched).not.toContain("tx1");
  });

  it("maps a state rank to its rankings page and fetches each page once", async () => {
    const { f, env } = world((routes) => {
      routes[sched("ca3", "CA")] = schedPayload({ id: "ca3", st: "CA", record: "2-2" }, [
        game("g-az25", ["ca3", "CA"], ["az25x", "AZ"], "2026-08-21T19:00:00"),
        game("g-az50", ["ca3", "CA"], ["az50x", "AZ"], "2026-08-21T19:00:00"),
        game("g-az51", ["ca3", "CA"], ["az51x", "AZ"], "2026-08-21T19:00:00"),
      ]);
      routes[sched("az25x", "AZ")] = schedPayload({ id: "az25x", st: "AZ", record: "1-0", rank: { rank: 25, list: "AZ" } });
      routes[sched("az50x", "AZ")] = schedPayload({ id: "az50x", st: "AZ", record: "1-0", rank: { rank: 50, list: "AZ" } });
      routes[sched("az51x", "AZ")] = schedPayload({ id: "az51x", st: "AZ", record: "1-0", rank: { rank: 51, list: "AZ" } });
    });
    await drive(env);
    const rate = queueState(f.db)
      .filter((i) => i.kind === "state" && JSON.parse(i.payload).rate)
      .map((i) => `${JSON.parse(i.payload).slug} p${JSON.parse(i.payload).page}`)
      .sort();
    // Rank 25 sits on page 1 (read in stage 1); 40 and 50 share page 2; 51 is page 3.
    expect(rate).toEqual(["az p2", "az p3"]);
    // California's 26 rows need exactly 2 pages.
    expect(queueState(f.db).some((i) => i.url === stateUrl("ca", 3))).toBe(false);
  });

  it("records undated contests only from California owners, keeping the latest run", async () => {
    const { f, env } = world((routes) => {
      routes[sched("tx1", "TX")] = schedPayload({ id: "tx1", st: "TX", record: "5-0" }, [
        game("g-natl", ["tx1", "TX"], ["tx2", "TX"], "2026-08-21T19:00:00"),
        game("g-tx-tba", ["tx1", "TX"], ["tx3", "TX"], "1900-01-01T19:00:00"),
      ]);
    });
    await drive(env);
    await drive(env);
    expect(f.db.prepare("SELECT contest_id, last_seen_run FROM undated_contests").all()).toEqual([
      { contest_id: "g-tba", last_seen_run: 3 },
    ]);
  });

  it("breaks pool ties on school id", async () => {
    // Two Arizona teams share tx27's 74.0: the pool takes the smaller id.
    const { f, env } = world((routes) => {
      const az = azPage1.map((r) => ({ ...r }));
      az[0] = { ...az[0], id: "az-a", rating: 74 };
      az[1] = { ...az[1], id: "tx27x", rating: 74 };
      routes[stateUrl("az", 1)] = rankPage(az, 40);
    });
    await drive(env);
    const pool = (f.db.prepare("SELECT school_id FROM teams WHERE natl_pool_run=2 ORDER BY school_id").all() as {
      school_id: string;
    }[]).map((r) => r.school_id);
    // 74.0 is shared by tx27, az-a and tx27x; the 27th slot goes to az-a.
    expect(pool).toContain("az-a");
    expect(pool).not.toContain("tx27x");
    expect(pool).not.toContain("tx27");
  });

  it("keeps a known home state and a newer updated_at through a rankings upsert", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 0, 'ca-first')")
      .run(new Date().toISOString(), BID);
    const later = new Date(FIXED_NOW.getTime() + 60_000).toISOString();
    f.db.prepare("UPDATE teams SET home_state='GA', updated_at=? WHERE school_id='ng1'").run(later);
    const insQ = f.db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, ?)");
    insQ.run(stateUrl("ga", 1), JSON.stringify({ slug: "ga", page: 1 }));
    insQ.run(stateUrl("al", 1), JSON.stringify({ slug: "al", page: 1 }));
    const page = {
      status: 200,
      body: JSON.stringify({
        pageProps: {
          rankingsListData: {
            totalCount: 1,
            rankings: [{ ...rankRow({ rank: 1, id: "ng1", st: "GA", rating: 70 }), stateCode: null }],
          },
        },
      }),
    };
    await tick(makeEnv(f.db, makeRoutes({ [stateUrl("ga", 1)]: page, [stateUrl("al", 1)]: { status: 500, body: "x" } })), "admin");
    expect(team(f.db, "ng1")).toMatchObject({ home_state: "GA", updated_at: later, ranked_run: 2 });
  });

  it("fetches a row on the run's current buildId whatever id its url carries", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')")
      .run(new Date().toISOString(), BID);
    // Another tick recovered the run while this row was held: it kept the retired id.
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1").replace(BID, STALE_BID), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    const log: FetchLog = [];
    await tick(makeEnv(f.db, makeRoutes(baseSchedules(f)), undefined, log), "admin");
    expect(log.some((r) => r.url.includes(STALE_BID))).toBe(false);
    expect(team(f.db, "ng1").record).toBe("1-0");
    expect(run(f.db, 2)!.status).toBe("done");
  });

  it("claims one run when two seeders race past their checks", async () => {
    const f = seedBase();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let arrived = 0;
    const base = makeRoutes({});
    // Both seeders have passed every check before either claims.
    const routes: Routes = async (url) => {
      if (url.startsWith(`${BUILD_ID_SOURCE_URL}?cb=`)) {
        if (++arrived === 2) release();
        await gate;
      }
      return base(url);
    };
    const env = makeEnv(f.db, routes);
    const reports = await Promise.all([tick(env, "admin"), tick(env, "admin")]);
    expect(reports.map((r) => r.note).filter((n) => n === "lost seed race")).toHaveLength(1);
    expect(f.db.prepare("SELECT run_id, engine FROM runs WHERE run_id > 1").all()).toEqual([
      { run_id: 2, engine: "ca-first" },
    ]);
  });

  it("claims one patch run when two patch seeders race past their checks", async () => {
    const f = seedBase();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let arrived = 0;
    const base = makeRoutes(baseSchedules(f));
    const routes: Routes = async (url) => {
      if (url.startsWith(`${BUILD_ID_SOURCE_URL}?cb=`)) {
        if (++arrived === 2) release();
        await gate;
      }
      return base(url);
    };
    const env = makeEnv(f.db, routes);
    await Promise.all([patchTick(env, "admin"), patchTick(env, "admin")]);
    expect(f.db.prepare("SELECT run_id, status, engine FROM runs WHERE run_id > 1").all()).toEqual([
      { run_id: 2, status: "patch_done", engine: "ca-first" },
    ]);
  });

  it("trips the breaker before planning, even on a batch's last attempts", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 0, 'ca-first')")
      .run(new Date().toISOString(), BID);
    const ins = f.db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload, attempts) VALUES (2, 'state', ?, ?, 2)");
    const refused: Record<string, RouteResult> = {};
    for (const slug of ["al", "ar", "az", "co", "ct"]) {
      ins.run(stateUrl(slug, 1), JSON.stringify({ slug, page: 1 }));
      refused[stateUrl(slug, 1)] = { status: 403, body: "refused" };
    }
    await tick(makeEnv(f.db, makeRoutes(refused)), "admin");
    expect(run(f.db, 2)!.status).toBe("tripped");
  });

  // --- Round-3 review fixes --------------------------------------------------

  it("stops starting fetches after the budget and hands unstarted rows back with their attempt refunded", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 20, 'ca-first')")
      .run(new Date().toISOString(), BID);
    const ins = f.db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)");
    const ids = Array.from({ length: 20 }, (_, i) => `sl${i}`);
    const schedules: Record<string, RouteResult> = {};
    for (const id of ids) {
      ins.run(schedUrl(id), JSON.stringify({ schoolId: id, name: id }));
      schedules[schedUrl(id)] = schedulePayload("1-0");
    }
    let first = true;
    const base = makeRoutes(schedules);
    const log: FetchLog = [];
    // MaxPreps turns slow: the first response takes 4 minutes.
    const routes: Routes = (url) => {
      if (first && url.includes("/schedule/")) {
        first = false;
        vi.setSystemTime(new Date(Date.now() + 4 * 60 * 1000));
      }
      return base(url);
    };
    await tick(makeEnv(f.db, routes, undefined, log), "admin");
    const fetched = log.filter((r) => r.url.includes("/schedule/")).length;
    expect(fetched).toBeLessThan(20);
    const rows = f.db.prepare("SELECT status, attempts FROM scrape_queue WHERE run_id=2").all() as {
      status: string; attempts: number;
    }[];
    expect(rows.filter((r) => r.status === "done")).toHaveLength(fetched);
    const released = rows.filter((r) => r.status === "pending");
    expect(released).toHaveLength(20 - fetched);
    expect(released.every((r) => r.attempts === 0)).toBe(true);
  });

  it("fails at scope marking, before any write, when too many picks have no usable team url", async () => {
    const { f, env } = world((routes) => {
      const page = JSON.parse(routes[stateUrl("ca", 1)].body);
      for (const r of page.pageProps.rankingsListData.rankings) {
        if (r.schoolId === "ca5" || r.schoolId === "ca6") r.teamLink = `/ca/city/${r.schoolId}/football/`;
      }
      routes[stateUrl("ca", 1)] = { status: 200, body: JSON.stringify(page) };
    });
    LIMITS.schedFailShare = 0.02; // 2 of 54 is over 1.08
    const reports = await drive(env);
    expect(reports.at(-1)!.state).toBe("failed");
    expect(run(f.db, 2)!.notes).toContain("2 of 54 picked teams have no usable team_url");
    for (const col of ["ca_run", "pool_run", "tracked_run"]) expect(worldTeams(f.db, col)).toBe(0);
  });

  it("proceeds when unusable picks stay within the allowance", async () => {
    const { f, env } = world((routes) => {
      const page = JSON.parse(routes[stateUrl("ca", 1)].body);
      for (const r of page.pageProps.rankingsListData.rankings) {
        if (r.schoolId === "ca5") r.teamLink = "/ca/city/ca5/football/";
      }
      routes[stateUrl("ca", 1)] = { status: 200, body: JSON.stringify(page) };
    });
    LIMITS.schedFailShare = 0.02;
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(run(f.db, 2)!.schedules_enqueued).toBe(53);
  });

  it("a patch writes nothing for a payload whose teamContext names another school", async () => {
    const f = seedBase();
    const schedules = baseSchedules(f);
    schedules[schedUrl("ng1")] = {
      status: 200,
      body: JSON.stringify({
        pageProps: {
          contests: [],
          teamContext: {
            data: { teamId: "someone-else", schoolName: "Someone Else", stateCode: "GA" },
            standingsData: { overallStanding: { overallWinLossTies: "9-0" } },
          },
        },
      }),
    };
    await patchTick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(run(f.db, 2)!.status).toBe("patch_done");
    expect(team(f.db, "ng1")).toMatchObject({ record: "0-0", schedule_at: null });
    expect(team(f.db, "gr1").record).toBe("0-1");
  });

  it("a patch changes no teams column beyond record, schedule_at and updated_at, even from full payloads", async () => {
    const f = seedBase();
    const ctxPayload = (id: string, record: string): RouteResult => ({
      status: 200,
      body: JSON.stringify({
        pageProps: {
          contests: [],
          teamContext: {
            data: {
              teamId: id, schoolName: `Payload ${id}`, stateCode: "CA", teamSize: 8,
              sectionName: "Payload Section", sectionDivisionName: "Division 8 Man",
              stateDivisionName: "", leagueName: "Payload League (8 Man)",
            },
            rankingsData: { data: [{ rankingType: 1, rank: 77, contextId: "ca", canonicalUrl: "/ca/football/rankings/" }] },
            standingsData: { overallStanding: { overallWinLossTies: record } },
          },
        },
      }),
    });
    const schedules: Record<string, RouteResult> = {};
    for (const id of [...PATCHED, "ut1"]) schedules[schedUrl(id)] = ctxPayload(id, "7-7");
    const strip = (rows: Record<string, unknown>[]) =>
      rows.map(({ record: _r, schedule_at: _s, updated_at: _u, ...rest }) => rest);
    const before = strip(f.db.prepare("SELECT * FROM teams ORDER BY school_id").all() as Record<string, unknown>[]);
    await patchTick(makeEnv(f.db, makeRoutes(schedules)), "admin");
    expect(run(f.db, 2)!.status).toBe("patch_done");
    const after = strip(f.db.prepare("SELECT * FROM teams ORDER BY school_id").all() as Record<string, unknown>[]);
    expect(after).toEqual(before);
    expect(team(f.db, "ng1")).toMatchObject({ record: "7-7", schedule_at: FIXED_NOW.toISOString() });
  });

  // --- Mutation-testing kills (p3r-mutation) ---------------------------------

  // Runs a side effect right before the first statement whose SQL matches.
  function beforeSql(env: Env, match: (sql: string) => boolean, effect: () => void): () => boolean {
    const d1 = env.DB as unknown as { prepare: (sql: string) => unknown };
    const prepare = d1.prepare.bind(d1);
    let fired = false;
    d1.prepare = (sql: string) => {
      if (!fired && match(sql)) {
        fired = true;
        effect();
      }
      return prepare(sql);
    };
    return () => fired;
  }
  const isClaimReset = (sql: string) => sql.includes("SET status='pending'") && sql.includes("status='working'");
  // Another tick's maybeRecoverBuildId: pending rows and the run move to BID.
  const recoverTo = (db: DatabaseSync, runId: number) => () => {
    db.prepare("UPDATE scrape_queue SET url=replace(url, ?, ?), attempts=0 WHERE run_id=? AND status='pending'").run(STALE_BID, BID, runId);
    db.prepare("UPDATE runs SET build_id=? WHERE run_id=?").run(BID, runId);
  };

  it("K-M05a: fetches claimed rows on an id recovered between the run read and the claim", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')")
      .run(new Date().toISOString(), STALE_BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1").replace(BID, STALE_BID), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    const log: FetchLog = [];
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)), undefined, log);
    const fired = beforeSql(env, isClaimReset, recoverTo(f.db, 2));
    await tick(env, "admin");
    expect(fired()).toBe(true);
    expect(log.some((r) => r.url.includes(STALE_BID))).toBe(false);
    expect(team(f.db, "ng1").record).toBe("1-0");
  });

  it("K-M05c: a patch tick fetches claimed rows on an id recovered before its claim", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued) VALUES (2, ?, 'patch_active', ?, 0)")
      .run(new Date().toISOString(), STALE_BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'patch', ?, ?)")
      .run(schedUrl("ng1").replace(BID, STALE_BID), JSON.stringify({ schoolId: "ng1" }));
    const log: FetchLog = [];
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)), undefined, log);
    const fired = beforeSql(env, isClaimReset, recoverTo(f.db, 2));
    await patchTick(env, "admin");
    expect(fired()).toBe(true);
    expect(log.some((r) => r.url.includes(STALE_BID))).toBe(false);
    expect(team(f.db, "ng1").record).toBe("1-0");
    expect(run(f.db, 2)!.status).toBe("patch_done");
  });

  it("K-M05b: the planner enqueues on an id another tick recovered during this tick's fetch", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 0, 'ca-first')")
      .run(new Date().toISOString(), STALE_BID);
    f.db
      .prepare("INSERT INTO teams (school_id, name, home_state, rating, ranked_run, team_url) VALUES ('cax', 'CA X', 'CA', 50, 2, ?)")
      .run(link("cax", "CA"));
    const alStale = stateUrl("al", 1).replace(BID, STALE_BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, ?)")
      .run(alStale, JSON.stringify({ slug: "al", page: 1 }));
    const base = makeRoutes({});
    const routes: Routes = (url) => {
      if (url === alStale) {
        // The retired deploy still answers; another tick recovers meanwhile.
        f.db.prepare("UPDATE runs SET build_id=? WHERE run_id=2").run(BID);
        return { status: 200, body: EMPTY_RANKINGS };
      }
      return base(url);
    };
    const report = await tick(makeEnv(f.db, routes), "admin");
    expect(report.note).toMatch(/^scopes:/);
    const sched = f.db.prepare("SELECT url FROM scrape_queue WHERE run_id=2 AND kind='sched'").all() as { url: string }[];
    expect(sched.map((r) => r.url)).toEqual([scheduleUrl(BID, link("cax", "CA"))]);
  });

  it("K-M08d: a finalize-guard failure publishes neither scope column", async () => {
    const { f, env } = world((routes) => {
      routes[sched("ca5", "CA")] = { status: 500, body: "boom" };
      routes[sched("ca6", "CA")] = { status: 500, body: "boom" };
    });
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("failed");
    expect(worldTeams(f.db, "tracked_run")).toBe(0);
    expect(worldTeams(f.db, "natl_pool_run")).toBe(0);
  });

  it("K-M12b: fails the run when a national rankings page failed for good", async () => {
    const { f, env } = world((routes) => {
      routes[`${ORIGIN}/_next/data/${BID}/football/rankings/2/.json`] = { status: 500, body: "boom" };
    });
    const reports = await drive(env);
    expect(reports.at(-1)!.state).toBe("failed");
    expect(run(f.db, 2)!.notes).toContain("rankings pages failed: natl p2");
    expect(worldTeams(f.db, "ca_run")).toBe(0);
  });

  it("K-M13a: publishes a run with no failed schedule when no failure is allowed", async () => {
    const { f, env } = world();
    LIMITS.schedFailShare = 0;
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
  });

  it("K-M13b: failed enrichment fetches do not count toward the failed-schedule guard", async () => {
    const { f, env } = world((routes) => {
      routes[sched("yuma", "AZ")] = { status: 500, body: "boom" };
      routes[sched("reno", "NV")] = { status: 500, body: "boom" };
    });
    LIMITS.schedFailShare = 0.02; // 2 would exceed 54 x 0.02 if they counted
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(run(f.db, 2)!.notes).toContain("failed items: 2");
  });

  it("K-M14: claims the least-attempted rows first when more are pending than one batch takes", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 251, 'ca-first')")
      .run(new Date().toISOString(), BID);
    const ins = f.db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload, attempts) VALUES (2, 'sched', ?, ?, ?)");
    // The lowest id already burned two attempts; 250 fresh rows follow it.
    ins.run(schedUrl("tired"), JSON.stringify({ schoolId: "tired", name: "t" }), 2);
    const schedules: Record<string, RouteResult> = { [schedUrl("tired")]: schedulePayload("1-0") };
    for (let i = 0; i < 250; i++) {
      ins.run(schedUrl(`fresh${i}`), JSON.stringify({ schoolId: `fresh${i}`, name: "f" }), 0);
      schedules[schedUrl(`fresh${i}`)] = schedulePayload("1-0");
    }
    const log: FetchLog = [];
    await tick(makeEnv(f.db, makeRoutes(schedules), undefined, log), "admin");
    expect(log.filter((r) => r.url.includes("/schedule/"))).toHaveLength(250);
    expect(log.some((r) => r.url === schedUrl("tired"))).toBe(false);
  });

  it("K-M15d: leaves an enrichment target unchecked when its payload has no teamContext", async () => {
    const bare = { status: 200, body: JSON.stringify({ pageProps: { contests: [], teamContext: { standingsData: { overallStanding: { overallWinLossTies: "1-4" } } } } }) };
    const { f, env } = world((routes) => {
      routes[sched("cw", "CA")] = bare;
    });
    await drive(env);
    expect(team(f.db, "cw")).toMatchObject({ record: "1-4", eight_man: null, size_checked_at: null, enriched_at: null });
    await drive(env);
    const run3 = f.db
      .prepare("SELECT json_extract(payload, '$.schoolId') AS id FROM scrape_queue WHERE run_id=3 AND kind='enrich'")
      .all() as { id: string }[];
    expect(run3.map((r) => r.id)).toContain("cw");
  });

  it("K-M16a: retries a failed rating page on a later day inside the cadence", async () => {
    let azUp = false;
    const { f, env } = world((routes) => {
      const good = routes[stateUrl("az", 2)];
      Object.defineProperty(routes, stateUrl("az", 2), { get: () => (azUp ? good : { status: 500, body: "boom" }), enumerable: true });
    });
    await drive(env);
    expect(team(f.db, "yuma")).toMatchObject({ rating: null, ranked_run: null });
    azUp = true;
    vi.setSystemTime(new Date(FIXED_NOW.getTime() + 24 * 3600 * 1000));
    await drive(env);
    expect(run(f.db, 3)!.status).toBe("done");
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=3 AND kind='enrich' AND url LIKE '%yuma%'").get()).toEqual({ n: 0 });
    expect(team(f.db, "yuma")).toMatchObject({ rating: 31.5, ranked_run: 3 });
  });

  it("K-M16b: does not refetch a rating that is still fresh by the oldest fresh run", async () => {
    const { f, env } = world((_routes, fx) => {
      // Enriched a day ago, rated by run 1 (8 hours old: the oldest fresh run).
      fx.db
        .prepare(
          `INSERT INTO teams (school_id, name, state, home_state, state_rank, rating, team_url, ranked_run, enriched_at, size_checked_at)
           VALUES ('yuma', 'School yuma', 'AZ', 'AZ', 40, 31.5, ?, 1, ?, ?)`,
        )
        .run(link("yuma", "AZ"), hoursAgo(24), hoursAgo(24));
    });
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    const rate = queueState(f.db).filter((i) => i.kind === "state" && JSON.parse(i.payload).rate);
    expect(rate).toEqual([]);
    expect(team(f.db, "yuma")).toMatchObject({ ranked_run: 1, rating: 31.5 });
    expect(gameRow(f.db, "g-az")).toMatchObject({ avg_score: 60.75 });
  });

  it("K-M16c: refetches a stale rating of an opponent enriched inside the cadence", async () => {
    const { f, env } = world((_routes, fx) => {
      // Run 1 is now 8 days old, so its ratings are stale; yuma was
      // enriched a day ago by a run whose rating page failed.
      fx.db.prepare("UPDATE runs SET started_at=?, finished_at=? WHERE run_id=1").run(hoursAgo(8 * 24), hoursAgo(8 * 24));
      fx.db
        .prepare(
          `INSERT INTO teams (school_id, name, state, home_state, state_rank, rating, team_url, ranked_run, enriched_at, size_checked_at)
           VALUES ('yuma', 'School yuma', 'AZ', 'AZ', 40, 20.0, ?, 1, ?, ?)`,
        )
        .run(link("yuma", "AZ"), hoursAgo(24), hoursAgo(24));
    });
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(team(f.db, "yuma")).toMatchObject({ ranked_run: 2, rating: 31.5 });
    expect(gameRow(f.db, "g-az")).toMatchObject({ avg_score: 60.75 });
  });

  it("K-M17b: a second run over an unchanged world rewrites no avg_score", async () => {
    const { f, env } = world();
    await drive(env);
    f.db.exec(`
      CREATE TEMP TABLE avg_writes (contest_id TEXT);
      CREATE TEMP TRIGGER avg_log AFTER UPDATE OF avg_score ON games
      BEGIN INSERT INTO avg_writes VALUES (old.contest_id); END;
    `);
    await drive(env);
    expect(run(f.db, 3)!.status).toBe("done");
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM avg_writes").get()).toEqual({ n: 0 });
  });

  it("K-M21: a straggler's floor failure cannot flip a run another tick finished", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 0, 'ca-first')")
      .run(new Date().toISOString(), BID);
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, ?)")
      .run(stateUrl("al", 1), JSON.stringify({ slug: "al", page: 1 }));
    LIMITS.caFloor = 1;
    const base = makeRoutes({});
    const routes: Routes = (url) => {
      if (url === stateUrl("al", 1)) {
        // Another tick reclaimed this stale row and finished run 2 meanwhile.
        f.db.prepare("UPDATE runs SET status='done', finished_at=?, notes='failed items: 0' WHERE run_id=2").run(new Date().toISOString());
      }
      return base(url);
    };
    await tick(makeEnv(f.db, routes), "admin");
    expect(run(f.db, 2)).toMatchObject({ status: "done", notes: "failed items: 0" });
  });

  it("K-M27: a straggler's scope marking leaves a run another tick finished untouched", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 0, 'ca-first')")
      .run(new Date().toISOString(), BID);
    const insT = f.db.prepare("INSERT INTO teams (school_id, name, state, home_state, rating, ranked_run, team_url) VALUES (?, ?, ?, ?, ?, 2, ?)");
    insT.run("cax", "CA X", "CA", "CA", 50, link("cax", "CA"));
    insT.run("txx", "TX X", "TX", "TX", 60, link("txx", "TX"));
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, ?)")
      .run(stateUrl("al", 1), JSON.stringify({ slug: "al", page: 1 }));
    const base = makeRoutes({});
    const routes: Routes = (url) => {
      if (url === stateUrl("al", 1)) {
        f.db.prepare("UPDATE runs SET status='done', finished_at=?, notes='failed items: 0' WHERE run_id=2").run(new Date().toISOString());
      }
      return base(url);
    };
    await tick(makeEnv(f.db, routes), "admin");
    expect(run(f.db, 2)).toMatchObject({ status: "done", notes: "failed items: 0" });
    expect(team(f.db, "cax").ca_run).toBe(null);
    expect(team(f.db, "txx").pool_run).toBe(null);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND kind='sched'").get()).toEqual({ n: 0 });
  });

  it("K-M25: a listed California school keeps its games even after an earlier 8-man verdict", async () => {
    const { f, env } = world((routes, fx) => {
      routes[stateUrl("ca", 2)] = rankPage([...ca.slice(25), { rank: 27, id: "sierra", st: "CA", rating: 20 }], 27);
      routes[stateUrl("ca", 1)] = rankPage(ca.slice(0, 25), 27);
      // Checked this season while unlisted, and found 8-man then.
      fx.db
        .prepare("INSERT INTO teams (school_id, name, home_state, eight_man, size_checked_at) VALUES ('sierra', 'Sierra', 'CA', 1, ?)")
        .run(hoursAgo(24));
    });
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(team(f.db, "sierra")).toMatchObject({ ca_run: 2, eight_man: 1 });
    expect(gameRow(f.db, "g-8man")).toMatchObject({ is_ca: 1 });
  });

  it("rounds avg_score to 3 decimals, so float residue never breaks a tie", async () => {
    // (40 + 19.23) / 2 is 29.615000000000002 in binary floating point.
    const { f, env } = world((routes) => {
      routes[stateUrl("nv", 2)] = rankPage([{ ...nvPage2[0], rating: 19.23 }], 26);
    });
    await drive(env);
    expect(gameRow(f.db, "g-nv")).toMatchObject({ is_ca: 1, avg_score: 29.615 });
  });

  it("K-M24: an unrated California side gets no avg_score from a pool opponent", async () => {
    const { f, env } = world((routes) => {
      const rows = ca.slice(0, 25).map((r) => (r.id === "ca1" ? { ...r, rating: null } : r));
      routes[stateUrl("ca", 1)] = rankPage(rows, 26);
    });
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    expect(gameRow(f.db, "g-tx")).toMatchObject({ is_ca: 1, avg_score: null });
  });

  it("K-M16e: no rating page for an opponent enriched outside the 6-day cadence", async () => {
    const { f, env } = world((_routes, fx) => {
      // Enriched 10 days ago, never rated, and in no game of this run.
      fx.db
        .prepare(
          `INSERT INTO teams (school_id, name, state, home_state, state_rank, team_url, enriched_at, size_checked_at)
           VALUES ('oldaz', 'Old AZ', 'AZ', 'AZ', 60, ?, ?, ?)`,
        )
        .run(link("oldaz", "AZ"), hoursAgo(240), hoursAgo(240));
    });
    await drive(env);
    expect(run(f.db, 2)!.status).toBe("done");
    const rate = queueState(f.db)
      .filter((i) => i.kind === "state" && JSON.parse(i.payload).rate)
      .map((i) => `${JSON.parse(i.payload).slug} p${JSON.parse(i.payload).page}`);
    expect(rate).toEqual(["az p2"]);
  });

  it("K-M22b: the finalize floor guard counts the run's picks, not its ranked rows", async () => {
    const f = seedBase();
    Object.assign(LIMITS, { caFloor: 1, poolFloorShare: 1, poolSize: 1 });
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')")
      .run(new Date().toISOString(), BID);
    // Ranked by this run on both sides of the floors, but nothing was picked.
    f.db.prepare("UPDATE teams SET ranked_run=2, home_state='CA' WHERE school_id IN ('ng1','gr1')").run();
    f.db.prepare("UPDATE teams SET ranked_run=2, home_state='GA' WHERE school_id IN ('la1','sg1')").run();
    f.db
      .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)")
      .run(schedUrl("ng1"), JSON.stringify({ schoolId: "ng1", name: "Team ng1" }));
    await tick(makeEnv(f.db, makeRoutes(baseSchedules(f))), "admin");
    expect(run(f.db, 2)!.status).toBe("failed");
    expect(run(f.db, 2)!.notes).toContain("finalize guard: pool or CA scope below the floors");
  });

  it("K-M11: never enriches a scoped team whose schedule row kept a retired id", async () => {
    const f = seedBase();
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 3, 'ca-first')")
      .run(new Date().toISOString(), BID);
    const ins = f.db.prepare(
      "INSERT INTO teams (school_id, name, state, home_state, rating, team_url, ranked_run, ca_run, pool_run) VALUES (?, ?, ?, ?, 50, ?, 2, ?, ?)",
    );
    ins.run("caa", "CA A", "CA", "CA", link("caa", "CA"), 2, null);
    ins.run("cab", "CA B", "CA", "CA", link("cab", "CA"), 2, null);
    ins.run("txp", "TX P", "TX", "TX", link("txp", "TX"), null, 2);
    const g = f.db.prepare(
      "INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, last_seen_run) VALUES (?, '2026-08-21', '2026-08-21T19:00:00', '2026-08-21T22:00:00-04:00', ?, ?, 2)",
    );
    g.run("g-ab", "caa", "cab");
    g.run("g-ap", "caa", "txp");
    // Fetched before a mid-run rotation: done rows keep the retired id.
    const q = f.db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload, status, attempts) VALUES (2, 'sched', ?, ?, 'done', 1)");
    for (const [id, st] of [["caa", "CA"], ["cab", "CA"], ["txp", "TX"]]) {
      q.run(scheduleUrl(STALE_BID, link(id, st)), JSON.stringify({ schoolId: id, name: id }));
    }
    await tick(makeEnv(f.db, makeRoutes({})), "admin");
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND kind='enrich'").get()).toEqual({ n: 0 });
    expect(run(f.db, 2)!.status).toBe("done");
  });

  // --- Phase 4: the read API over a finished California-first run -----------

  type ApiTeam = {
    schoolId: string; state: string | null; homeState: string | null; section: string | null;
    sectionDivision: string | null; league: string | null; stateRank: number | null;
    rating: number | null; record: string | null;
  };
  type ApiGame = { contestId: string; avgScore: number | null; matchupScore: number | null; home: ApiTeam; away: ApiTeam };
  const gamesOf = async (env: Env, date: string, scope: string) =>
    (await bodyOf(await apiGames(env, date, scope))) as { games: ApiGame[]; cut?: number; pivotReady?: boolean; date: string; scope: string };

  // Twelve pool-vs-pool games on Thursday 2026-08-20 (a weekday: the cut is 10).
  const thursdayGames = (routes: Record<string, RouteResult>) => {
    const tx1 = JSON.parse(routes[sched("tx1", "TX")].body);
    for (let i = 0; i < 12; i++) {
      tx1.pageProps.contests.push(game(`g-thu-${i}`, [`tx${i + 3}`, "TX"], [`tx${i + 15}`, "TX"], "2026-08-20T19:00:00"));
    }
    routes[sched("tx1", "TX")] = { status: 200, body: JSON.stringify(tx1) };
  };

  it("serves the California list: every is_ca game, sorted by avg_score, with filter fields", async () => {
    const { env } = world();
    await drive(env);
    const res = await gamesOf(env, "2026-08-21", "ca");
    expect(res.scope).toBe("ca");
    expect(res.pivotReady).toBe(true);
    expect(res.games.map((g) => g.contestId)).toEqual(["g-az", "g-nv"]);
    const [az, nv] = res.games;
    expect(az.avgScore).toBe(60.75);
    expect(az.home).toMatchObject({ schoolId: "ca1", homeState: "CA", section: "Southern Section", league: "Trinity", record: "4-0" });
    // An enriched out-of-state opponent with a fresh rank and rating.
    expect(az.away).toMatchObject({ schoolId: "yuma", state: "AZ", homeState: "AZ", stateRank: 40, rating: 31.5, record: "2-1", league: "Desert" });
    // Truckee: listed in Nevada, physically California.
    const tru = nv.away.schoolId === "tru" ? nv.away : nv.home;
    expect(tru).toMatchObject({ state: "NV", homeState: "CA", stateRank: 18 });
    // The 8-man crossover is not on the California list.
    expect((await gamesOf(env, "2026-08-28", "ca")).games).toEqual([]);
  });

  it("serves the national list: pool games only, by matchup_score, cut at 10 on weekdays and 20 on Fridays", async () => {
    const { env } = world((routes) => thursdayGames(routes));
    await drive(env);
    const fri = await gamesOf(env, "2026-08-21", "natl");
    expect(fri.cut).toBe(20);
    expect(fri.games.map((g) => g.contestId)).toEqual(["g-natl"]);
    expect(fri.games[0].matchupScore).toBe(99);
    // The Texas venue's zone, for the local-kickoff hint.
    expect((fri.games[0] as unknown as { venueTz: string }).venueTz).toBe("America/Chicago");
    const thu = await gamesOf(env, "2026-08-20", "natl");
    expect(thu.cut).toBe(10);
    expect(thu.games).toHaveLength(10);
    // tx(i+3) vs tx(i+15): the weaker side is tx(i+15), rated 86 - i.
    expect(thu.games.map((g) => g.matchupScore)).toEqual([86, 85, 84, 83, 82, 81, 80, 79, 78, 77]);
    // A California game never shows nationally, even against a pool team.
    expect((await gamesOf(env, "2026-09-11", "natl")).games).toEqual([]);
    expect((await gamesOf(env, "2026-09-11", "ca")).games.map((g) => g.contestId)).toEqual(["g-tx"]);
  });

  it("counts each list per date, capping the national count at the day's cut", async () => {
    const { env } = world((routes) => thursdayGames(routes));
    await drive(env);
    const d = await bodyOf(await apiDates(env, "2026-08-10", "2026-09-30"));
    expect(d.ca).toEqual({
      "2026-08-14": 1, "2026-08-21": 2, "2026-09-04": 1, "2026-09-11": 1, "2026-09-18": 1,
    });
    expect(d.natl).toEqual({ "2026-08-20": 10, "2026-08-21": 1 });
  });

  it("hides a stale rank and rating, and a stale record, of a team no recent run listed", async () => {
    const { f, env } = world();
    await drive(env);
    // Yuma as if last listed and fetched long ago.
    f.db
      .prepare("UPDATE teams SET ranked_run=NULL, schedule_at=?1, enriched_at=?1 WHERE school_id='yuma'")
      .run("2026-07-01T00:00:00.000Z");
    const az = (await gamesOf(env, "2026-08-21", "ca")).games.find((g) => g.contestId === "g-az")!;
    expect(az.away).toMatchObject({ schoolId: "yuma", stateRank: null, rating: null, record: null, league: "Desert" });
    // A payload record under a week old still shows.
    f.db.prepare("UPDATE teams SET schedule_at=? WHERE school_id='yuma'").run(FIXED_NOW.toISOString());
    const again = (await gamesOf(env, "2026-08-21", "ca")).games.find((g) => g.contestId === "g-az")!;
    expect(again.away.record).toBe("2-1");
  });

  it("defaults to today in Pacific time, and rejects a bad scope", async () => {
    const { env } = world();
    await drive(env);
    // 10 PM PDT on Thursday Aug 20 is already Friday in the East.
    const late = Date.parse("2026-08-21T05:00:00.000Z");
    const res = (await bodyOf(await apiGames(env, null, null, late))) as { date: string; scope: string };
    expect(res).toMatchObject({ date: "2026-08-20", scope: "ca" });
    expect((await apiGames(env, "2026-08-21", "west")).status).toBe(400);
    // Through the worker's routing, as the frontend calls it.
    const routed = await worker.fetch(new Request("https://hs-slate.test/api/games?date=2026-08-21&scope=natl"), env);
    expect(((await routed.json()) as { games: { contestId: string }[] }).games.map((g) => g.contestId)).toEqual(["g-natl"]);
  });

  it("reports pivotReady false while the serving run predates the California-first engine", async () => {
    const f = seedBase();
    f.db.prepare("UPDATE games SET is_ca=NULL").run();
    f.db.prepare("UPDATE runs SET engine=NULL WHERE run_id=1").run();
    const env = makeEnv(f.db, makeRoutes({}));
    const games = await bodyOf(await apiGames(env, f.d1, "natl"));
    expect(games).toMatchObject({ runId: 1, pivotReady: false, games: [] });
    const dates = await bodyOf(await apiDates(env, f.d2, f.d1));
    expect(dates).toMatchObject({ runId: 1, pivotReady: false, ca: {}, natl: {} });
  });

  // --- Shared "Preview made" marks survive every run (spec 2026-10-01) -------

  const putMark = (env: Env, contestId: string, made: boolean) =>
    worker.fetch(
      new Request("https://hs-slate.test/api/marks", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contestId, made }),
      }),
      env,
    );
  const markRows = (db: DatabaseSync) => db.prepare("SELECT * FROM preview_marks ORDER BY contest_id").all();
  async function drivePatch(env: Env, dates: string[]): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const r = await patchTick(env, "admin", dates);
      if (r.state === "done" || r.state === "failed") return;
    }
    throw new Error("patch did not finish in 20 ticks");
  }
  // Tru's schedule with g-nv soft-deleted, so the next patch's ghost sweep
  // hides that marked game.
  const deadNv = (routes: Record<string, RouteResult>) => {
    const dead = game("g-nv", ["reno", "NV"], ["tru", "CA"], "2026-08-21T19:00:00");
    dead[28] = "ContestState is Deleted.";
    routes[sched("tru", "CA")] = schedPayload({ id: "tru", st: "CA", record: "3-1" }, [dead]);
  };

  it("a full sweep, a patch that hides a marked game, and another sweep leave every mark untouched", async () => {
    let routes: Record<string, RouteResult> = {};
    const { f, env } = world((r) => {
      routes = r;
    });
    await drive(env);
    // Marks through the real endpoint: two set, one set then cleared, and
    // one on an old game no run displays any more.
    for (const [id, made] of [["g-az", true], ["g-natl", true], ["g-nv", true], ["g-nv", false], ["g4", true]] as const) {
      expect((await putMark(env, id, made)).status).toBe(200);
    }
    const before = markRows(f.db);
    expect(before).toHaveLength(4);
    // Any write to the table from here on, even rewriting the same values, is logged.
    f.db.exec(`
      CREATE TEMP TABLE mark_writes (op TEXT, contest_id TEXT);
      CREATE TEMP TRIGGER mark_ins AFTER INSERT ON preview_marks BEGIN INSERT INTO mark_writes VALUES ('insert', new.contest_id); END;
      CREATE TEMP TRIGGER mark_upd AFTER UPDATE ON preview_marks BEGIN INSERT INTO mark_writes VALUES ('update', old.contest_id); END;
      CREATE TEMP TRIGGER mark_del AFTER DELETE ON preview_marks BEGIN INSERT INTO mark_writes VALUES ('delete', old.contest_id); END;
    `);

    // A patch over the marked games' date: records, the national refresh,
    // and the ghost sweep hiding marked g-nv.
    deadNv(routes);
    await drivePatch(env, ["2026-08-21"]);
    expect(run(f.db, 3)!.status).toBe("patch_done");
    expect((f.db.prepare("SELECT hidden_at FROM games WHERE contest_id='g-nv'").get() as { hidden_at: string | null }).hidden_at).not.toBeNull();
    // Another full sweep, through its finalize.
    await drive(env);
    expect(run(f.db, 4)!.status).toBe("done");

    expect(f.db.prepare("SELECT * FROM mark_writes").all()).toEqual([]);
    expect(markRows(f.db)).toEqual(before);
    // And the board still reports them.
    const marked = (await worker.fetch(new Request("https://hs-slate.test/api/marks?date=2026-08-21"), env).then((r) => r.json())) as { made: string[] };
    expect(marked.made).toEqual(["g-az", "g-natl"]);
    const ca = await gamesOf(env, "2026-08-21", "ca");
    expect(ca.games.map((g) => [g.contestId, (g as unknown as { made: boolean }).made])).toEqual([["g-az", true]]);
    const natl = await gamesOf(env, "2026-08-21", "natl");
    expect(natl.games.map((g) => [g.contestId, (g as unknown as { made: boolean }).made])).toEqual([["g-natl", true]]);
  });

  it("the engine never reads preview_marks: sweeps and patches finish with the table renamed away", async () => {
    let routes: Record<string, RouteResult> = {};
    const { f, env } = world((r) => {
      routes = r;
    });
    await drive(env);
    expect((await putMark(env, "g-az", true)).status).toBe(200);
    const before = markRows(f.db);
    // Any statement naming preview_marks now fails ("no such table").
    f.db.exec("ALTER TABLE preview_marks RENAME TO preview_marks_away");
    deadNv(routes);
    await drivePatch(env, ["2026-08-21"]);
    expect(run(f.db, 3)!.status).toBe("patch_done");
    await drive(env);
    expect(run(f.db, 4)!.status).toBe("done");
    // Every queue item of both runs succeeded (an item that touched the
    // missing table would have failed into an anomaly, not the run), and
    // the patch's ghost sweep ran.
    expect(
      f.db.prepare("SELECT run_id, status, COUNT(*) AS n FROM scrape_queue WHERE run_id IN (3, 4) AND status <> 'done' GROUP BY run_id, status").all(),
    ).toEqual([]);
    expect((f.db.prepare("SELECT hidden_at FROM games WHERE contest_id='g-nv'").get() as { hidden_at: string | null }).hidden_at).not.toBeNull();
    f.db.exec("ALTER TABLE preview_marks_away RENAME TO preview_marks");
    expect(markRows(f.db)).toEqual(before);
  });

  it("no engine module names preview_marks; only the read API does", () => {
    const srcDir = join(HERE, "..", "src");
    const naming = readdirSync(srcDir)
      .filter((file) => readFileSync(join(srcDir, file), "utf8").includes("preview_marks"))
      .sort();
    expect(naming).toEqual(["api.ts"]);
  });

  // --- Final scores and "Final made" marks survive every run (spec 2026-11-07)

  // ca1's schedule with g-ca as a final, Truckee's with g-nv deleted.
  const finalCa = (routes: Record<string, RouteResult>, points: [number, number] = [28, 7]) => {
    const payload = JSON.parse(routes[sched("ca1", "CA")].body);
    const c = payload.pageProps.contests.find((x: unknown[]) => x[1] === "g-ca") as unknown[];
    const [home, away] = c[0] as unknown[][];
    [c[15], c[4], c[28]] = [4, true, ""];
    [home[5], home[6], away[5], away[6]] = [points[0] > points[1] ? "W" : "L", points[0], points[0] > points[1] ? "L" : "W", points[1]];
    routes[sched("ca1", "CA")] = { status: 200, body: JSON.stringify(payload) };
  };
  const finalRowsOf = (db: DatabaseSync) => db.prepare("SELECT * FROM game_finals ORDER BY contest_id").all();
  const finalMarkRows = (db: DatabaseSync) => db.prepare("SELECT * FROM final_marks ORDER BY contest_id").all();
  const putFinalMark = (env: Env, contestId: string, made: boolean) =>
    worker.fetch(
      new Request("https://hs-slate.test/api/final-marks", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contestId, made }),
      }),
      env,
    );

  it("a full sweep stores a final; a patch that hides the game and another sweep never delete or rewrite it, or a Final made mark", async () => {
    let routes: Record<string, RouteResult> = {};
    const { f, env } = world((r) => {
      routes = r;
      finalCa(r);
    });
    await drive(env);
    expect(f.db.prepare("SELECT final, away_id, away_score, home_id, home_score, winner_id FROM game_finals WHERE contest_id = 'g-ca'").get()).toEqual({
      final: 1, away_id: "ca2", away_score: 7, home_id: "ca1", home_score: 28, winner_id: "ca1",
    });
    expect((await putFinalMark(env, "g-ca", true)).status).toBe(200);
    expect((await putFinalMark(env, "g-nv", true)).status).toBe(200);
    const before = { finals: finalRowsOf(f.db), marks: finalMarkRows(f.db) };
    f.db.exec(`
      CREATE TEMP TABLE final_writes (op TEXT, tbl TEXT, contest_id TEXT);
      CREATE TEMP TRIGGER gf_upd AFTER UPDATE ON game_finals BEGIN INSERT INTO final_writes VALUES ('update', 'game_finals', old.contest_id); END;
      CREATE TEMP TRIGGER gf_del AFTER DELETE ON game_finals BEGIN INSERT INTO final_writes VALUES ('delete', 'game_finals', old.contest_id); END;
      CREATE TEMP TRIGGER fm_ins AFTER INSERT ON final_marks BEGIN INSERT INTO final_writes VALUES ('insert', 'final_marks', new.contest_id); END;
      CREATE TEMP TRIGGER fm_upd AFTER UPDATE ON final_marks BEGIN INSERT INTO final_writes VALUES ('update', 'final_marks', old.contest_id); END;
      CREATE TEMP TRIGGER fm_del AFTER DELETE ON final_marks BEGIN INSERT INTO final_writes VALUES ('delete', 'final_marks', old.contest_id); END;
    `);
    // The patch hides marked g-nv; ca1's final is read again by both runs.
    deadNv(routes);
    await drivePatch(env, ["2026-08-14", "2026-08-21"]);
    expect(run(f.db, 3)!.status).toBe("patch_done");
    await drive(env);
    expect(run(f.db, 4)!.status).toBe("done");
    expect(f.db.prepare("SELECT * FROM final_writes").all()).toEqual([]);
    expect(finalRowsOf(f.db)).toEqual(before.finals);
    expect(finalMarkRows(f.db)).toEqual(before.marks);
  });

  it("the engine never reads final_marks, and runs ahead of migration 0006 store no finals but finish", async () => {
    let routes: Record<string, RouteResult> = {};
    const { f, env } = world((r) => {
      routes = r;
      finalCa(r);
    });
    await drive(env);
    expect((await putFinalMark(env, "g-ca", true)).status).toBe(200);
    const marks = finalMarkRows(f.db);
    f.db.exec("ALTER TABLE final_marks RENAME TO final_marks_away");
    f.db.exec("ALTER TABLE game_finals RENAME TO game_finals_away");
    deadNv(routes);
    await drivePatch(env, ["2026-08-14", "2026-08-21"]);
    expect(run(f.db, 3)!.status).toBe("patch_done");
    await drive(env);
    expect(run(f.db, 4)!.status).toBe("done");
    expect(
      f.db.prepare("SELECT run_id, status, COUNT(*) AS n FROM scrape_queue WHERE run_id IN (3, 4) AND status <> 'done' GROUP BY run_id, status").all(),
    ).toEqual([]);
    f.db.exec("ALTER TABLE final_marks_away RENAME TO final_marks");
    expect(finalMarkRows(f.db)).toEqual(marks);
  });

  it("no engine module names final_marks (only the read API does), and nothing deletes from game_finals", () => {
    const srcDir = join(HERE, "..", "src");
    const files = readdirSync(srcDir).map((file) => ({ file, text: readFileSync(join(srcDir, file), "utf8") }));
    expect(files.filter((x) => x.text.includes("final_marks")).map((x) => x.file)).toEqual(["api.ts"]);
    expect(files.filter((x) => /DELETE\s+FROM\s+game_finals/i.test(x.text)).map((x) => x.file)).toEqual([]);
  });

  describe("Phase 4 mutation killers", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const listAt = async (env: Env, date: string, scope: string, nowMs?: number) =>
      (await bodyOf(await apiGames(env, date, scope, nowMs))) as { games: ApiGame[]; cut?: number };
    const ids = (r: { games: ApiGame[] }) => r.games.map((g) => g.contestId);

    it("sorts the California list by avg_score, NULLs last, then kickoff, never by matchup_score", async () => {
      const { f, env } = world((routes) => {
        routes[sched("tru", "CA")] = schedPayload({ id: "tru", st: "CA", record: "3-1" }, [
          game("g-nv", ["reno", "NV"], ["tru", "CA"], "2026-08-21T19:00:00"),
          // Both California scope, so both tracked: matchup MIN(65, 40) = 40, avg 52.5.
          game("g-tru26", ["ca26", "CA"], ["tru", "CA"], "2026-08-21T18:00:00"),
        ]);
      });
      await drive(env);
      expect(gameRow(f.db, "g-tru26")).toMatchObject({ matchup_score: 40, avg_score: 52.5 });
      expect(gameRow(f.db, "g-az")).toMatchObject({ matchup_score: null, avg_score: 60.75 });
      const res = await listAt(env, "2026-08-21", "ca");
      expect(ids(res)).toEqual(["g-az", "g-tru26", "g-nv"]);
      // The kickoff the frontend formats in Pacific time is the stored ET instant.
      expect(res.games[0]).toMatchObject({ kickoffLocal: "2026-08-21T19:00:00", kickoffEt: "2026-08-21T22:00:00-04:00" });
      // No fresh rating on the California side: last, not first.
      f.db.prepare("UPDATE games SET avg_score=NULL WHERE contest_id='g-az'").run();
      expect(ids(await listAt(env, "2026-08-21", "ca"))).toEqual(["g-tru26", "g-nv", "g-az"]);
      // Equal scores: the earlier kickoff first (contest id alone would put g-nv first).
      f.db.prepare("UPDATE games SET avg_score=52.5 WHERE contest_id='g-nv'").run();
      expect(ids(await listAt(env, "2026-08-21", "ca"))).toEqual(["g-tru26", "g-nv", "g-az"]);
    });

    it("keeps pool-vs-non-pool games off the national list and caps each date by its own cut", async () => {
      const { env } = world((routes) => {
        const tx1 = JSON.parse(routes[sched("tx1", "TX")].body);
        // A pool team against a non-pool Nevada team, on each side.
        tx1.pageProps.contests.push(game("g-tx-nv", ["tx1", "TX"], ["nv5", "NV"], "2026-08-21T19:00:00"));
        tx1.pageProps.contests.push(game("g-nv-tx", ["nv6", "NV"], ["tx2", "TX"], "2026-08-21T19:00:00"));
        // Twelve pool games on Friday 2026-08-28, plus two tied at matchup 74 (tx27).
        for (let i = 0; i < 12; i++) {
          tx1.pageProps.contests.push(game(`g-fri-${String(i).padStart(2, "0")}`, [`tx${i + 3}`, "TX"], [`tx${i + 15}`, "TX"], "2026-08-28T19:00:00"));
        }
        tx1.pageProps.contests.push(game("g-fri-late", ["tx3", "TX"], ["tx27", "TX"], "2026-08-28T20:00:00"));
        tx1.pageProps.contests.push(game("g-fri-early", ["tx4", "TX"], ["tx27", "TX"], "2026-08-28T18:00:00"));
        routes[sched("tx1", "TX")] = { status: 200, body: JSON.stringify(tx1) };
        // Twelve California games on Saturday 2026-08-22 (a cut-10 day).
        routes[sched("ca2", "CA")] = schedPayload(
          { id: "ca2", st: "CA", record: "1-1" },
          Array.from({ length: 12 }, (_, i) => game(`g-sat-${i}`, [`ca${i + 3}`, "CA"], [`ca${i + 15}`, "CA"], "2026-08-22T19:00:00")),
        );
      });
      await drive(env);
      expect(ids(await listAt(env, "2026-08-21", "natl"))).toEqual(["g-natl"]);
      const fri = await listAt(env, "2026-08-28", "natl");
      expect(fri.cut).toBe(20);
      expect(fri.games.map((g) => g.matchupScore)).toEqual([86, 85, 84, 83, 82, 81, 80, 79, 78, 77, 76, 75, 74, 74]);
      expect(ids(fri).slice(-2)).toEqual(["g-fri-early", "g-fri-late"]);
      const d = await bodyOf(await apiDates(env, "2026-08-10", "2026-09-30"));
      expect(d.natl).toEqual({ "2026-08-21": 1, "2026-08-28": 14 });
      expect((d.ca as Record<string, number>)["2026-08-22"]).toBe(12);
    });

    it("shows a rank, rating and record that any run of the last 7 days listed, not only the serving run", async () => {
      const { f, env } = world();
      await drive(env);
      const yumaAt = async (nowMs?: number) =>
        (await listAt(env, "2026-08-21", "ca", nowMs)).games.find((g) => g.contestId === "g-az")!;
      // Listed by run 1 (8 hours old), not by serving run 2; no recent payload.
      f.db.prepare("UPDATE teams SET ranked_run=1, schedule_at=? WHERE school_id='yuma'").run("2026-07-01T00:00:00.000Z");
      expect((await yumaAt()).away).toMatchObject({ stateRank: 40, rating: 31.5, record: "2-1" });
      // A failed run's listing counts as well: it did list the team.
      f.db.prepare("UPDATE runs SET status='failed' WHERE run_id=1").run();
      expect((await yumaAt()).away).toMatchObject({ stateRank: 40, rating: 31.5 });
      // The serving run's own listings never go stale, even with a newer
      // failed run inside the window and the serving run 8 days old.
      f.db
        .prepare("INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (3, ?, 'failed', ?, 0, 'ca-first')")
        .run(new Date(FIXED_NOW.getTime() + 8 * DAY).toISOString(), BID);
      const late = await yumaAt(FIXED_NOW.getTime() + 8 * DAY + 3600 * 1000);
      expect(late.home).toMatchObject({ schoolId: "ca1", stateRank: 1, rating: 90, record: "4-0" });
    });

    it("counts a payload record fresh for exactly 7 days before the serving run finished, whenever it is read", async () => {
      const { f, env } = world();
      await drive(env);
      const finished = Date.parse(run(f.db, 2)!.finished_at as string);
      const recordWith = async (scheduleMs: number, nowMs: number) => {
        f.db
          .prepare("UPDATE teams SET ranked_run=NULL, enriched_at=NULL, schedule_at=? WHERE school_id='yuma'")
          .run(new Date(scheduleMs).toISOString());
        return (await listAt(env, "2026-08-21", "ca", nowMs)).games.find((g) => g.contestId === "g-az")!.away.record;
      };
      expect(await recordWith(finished - 7 * DAY + 60_000, finished + 5 * DAY)).toBe("2-1");
      expect(await recordWith(finished - 7 * DAY - 60_000, finished + 5 * DAY)).toBeNull();
    });

    it("an in-flight run that re-sees games and adds a new pool game leaves both lists and counts as they were", async () => {
      let R!: Record<string, RouteResult>;
      const { f, env } = world((routes) => {
        R = routes;
      });
      await drive(env);
      const snap = async () => ({
        ca: await listAt(env, "2026-08-21", "ca"),
        natl: await listAt(env, "2026-08-21", "natl"),
        dates: await bodyOf(await apiDates(env, "2026-08-10", "2026-09-30")),
      });
      const before = await snap();
      expect(ids(before.ca)).toEqual(["g-az", "g-nv"]);
      const tx1 = JSON.parse(R[sched("tx1", "TX")].body);
      tx1.pageProps.contests.push(game("g-new", ["tx3", "TX"], ["tx4", "TX"], "2026-08-21T20:00:00"));
      R[sched("tx1", "TX")] = { status: 200, body: JSON.stringify(tx1) };
      for (let i = 0; i < 20; i++) {
        await tick(env, "admin");
        if (gameRow(f.db, "g-new") && gameRow(f.db, "g-az")?.last_seen_run === 3) break;
      }
      expect(run(f.db, 3)!.status).toBe("active");
      expect(gameRow(f.db, "g-new")).toMatchObject({ last_seen_run: 3, is_ca: null });
      expect(gameRow(f.db, "g-natl")?.last_seen_run).toBe(3);
      expect(await snap()).toEqual(before);
    });

    it("never serves a hidden California game or counts it", async () => {
      const { f, env } = world();
      await drive(env);
      f.db.prepare("UPDATE games SET hidden_at=? WHERE contest_id='g-az'").run(FIXED_NOW.toISOString());
      expect(ids(await listAt(env, "2026-08-21", "ca"))).toEqual(["g-nv"]);
      const d = await bodyOf(await apiDates(env, "2026-08-10", "2026-09-30"));
      expect((d.ca as Record<string, number>)["2026-08-21"]).toBe(1);
    });

    it("defaults the date strip to 7 days back and 21 ahead of today in Pacific time", async () => {
      const { env } = world();
      await drive(env);
      const late = Date.parse("2026-08-21T05:00:00.000Z"); // Thu Aug 20, 10 PM PDT
      expect(await bodyOf(await apiDates(env, null, null, late))).toMatchObject({ from: "2026-08-13", to: "2026-09-10" });
    });
  });

  it("shows a state rank the opponent's own payload gave even when its rating page failed", async () => {
    const { f, env } = world((routes) => {
      routes[stateUrl("az", 2)] = { status: 500, body: "boom" };
    });
    await drive(env);
    expect(team(f.db, "yuma")).toMatchObject({ state_rank: 40, ranked_run: null });
    const az = (await gamesOf(env, "2026-08-21", "ca")).games.find((g) => g.contestId === "g-az")!;
    expect(az.away).toMatchObject({ stateRank: 40, rating: null, record: "2-1" });
    expect(az.avgScore).toBe(90);
  });

  it("reads pivotReady from the serving run's engine mark, even off-season with no game stored", async () => {
    vi.setSystemTime(new Date("2027-02-10T17:00:00.000Z"));
    const { f, env } = world();
    await drive(env);
    expect(run(f.db, 2)).toMatchObject({ status: "done", engine: "ca-first" });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM games WHERE last_seen_run >= 2").get()).toEqual({ n: 0 });
    expect(await bodyOf(await apiGames(env, null, "ca"))).toMatchObject({ runId: 2, pivotReady: true, games: [] });
    expect(await bodyOf(await apiDates(env, null, null))).toMatchObject({ runId: 2, pivotReady: true, ca: {}, natl: {} });
  });

  it("keeps showing a rating the served avg_score used, however long the board serves", async () => {
    const { f, env } = world();
    await drive(env);
    // Yuma as listed by run 1 (8 hours before run 2 finished): fresh at finalize.
    f.db.prepare("UPDATE teams SET ranked_run=1 WHERE school_id='yuma'").run();
    const eightDaysOn = FIXED_NOW.getTime() + 8 * 24 * 3600 * 1000;
    const az = (await bodyOf(await apiGames(env, "2026-08-21", "ca", eightDaysOn))) as { games: ApiGame[] };
    const g = az.games.find((x) => x.contestId === "g-az")!;
    expect(g.avgScore).toBe(60.75);
    expect(g.away).toMatchObject({ stateRank: 40, rating: 31.5 });
  });
});

// ---------------------------------------------------------------------------
// Circuit breaker: a batch that sees BREAKER_THRESHOLD (5) responses of 403
// or 429 stops fetching, closes its run as tripped, and holds cron seeding
// of both run types for two hours. The board stays on the last done run.

describe("the venue zone for the local-kickoff hint", () => {
  it("recovers the scraper's zone, zip overrides included, from the stored kickoff pair", () => {
    // Games store no zip. The stored local and ET kickoffs carry the offset
    // the scraper applied, so a state's split zones resolve correctly.
    expect(venueTzOf("TN", "2026-10-30T19:30:00", "2026-10-30T19:30:00-04:00")).toBe("America/New_York"); // Knoxville
    expect(venueTzOf("TN", "2026-10-30T19:30:00", "2026-10-30T20:30:00-04:00")).toBe("America/Chicago"); // Nashville
    // North Idaho is Pacific (no hint), south Idaho Mountain.
    expect(venueTzOf("ID", "2026-10-30T19:00:00", "2026-10-30T22:00:00-04:00")).toBe("America/Los_Angeles");
    expect(venueTzOf("ID", "2026-10-30T19:00:00", "2026-10-30T21:00:00-04:00")).toBe("America/Boise");
    // Arizona in summer shares Pacific's offset and keeps its own zone.
    expect(venueTzOf("AZ", "2026-08-21T19:00:00", "2026-08-21T22:00:00-04:00")).toBe("America/Phoenix");
    // El Paso, and the Florida panhandle in winter.
    expect(venueTzOf("TX", "2026-10-30T19:00:00", "2026-10-30T21:00:00-04:00")).toBe("America/Denver");
    expect(venueTzOf("FL", "2026-11-06T19:00:00", "2026-11-06T20:00:00-05:00")).toBe("America/Chicago");
    // An unknown state falls to the zone that fits; an unreadable time to the state's.
    expect(venueTzOf(null, "2026-10-30T19:00:00", "2026-10-30T22:00:00-04:00")).toBe("America/Los_Angeles");
    expect(venueTzOf("GA", "TBA", "2026-10-30T19:30:00-04:00")).toBe("America/New_York");
  });
});

describe("circuit breaker on 403 and 429", () => {
  const ids = Array.from({ length: 20 }, (_, i) => `bk${i}`);

  // Full run 2 active in its schedule phase with 20 schedule pages queued.
  function seedScheduleRun(status: (id: string, i: number) => number): { f: Fixture; env: Env; log: FetchLog } {
    const f = seedBase();
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 20, 'ca-first')",
      )
      .run(new Date().toISOString(), BID);
    const ins = f.db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)");
    const schedules: Record<string, RouteResult> = {};
    ids.forEach((id, i) => {
      ins.run(schedUrl(id), JSON.stringify({ schoolId: id, name: id }));
      const code = status(id, i);
      schedules[schedUrl(id)] = code === 200 ? schedulePayload("1-0") : { status: code, body: "refused" };
    });
    const log: FetchLog = [];
    return { f, env: makeEnv(f.db, makeRoutes(schedules), undefined, log), log };
  }
  const dataFetches = (log: FetchLog) => log.filter((r) => r.url.includes("/_next/data/")).length;

  it("trips on the fifth refusal, stops fetching the batch, and keeps the board", async () => {
    const { f, env, log } = seedScheduleRun(() => 403);
    const report = await tick(env, "admin");
    expect(report.state).toBe("failed");
    expect(report.note).toContain("circuit breaker");
    // Six workers each stop once five refusals are in: far fewer than 20.
    expect(dataFetches(log)).toBeLessThanOrEqual(10);
    expect(dataFetches(log)).toBeGreaterThanOrEqual(5);
    const r2 = run(f.db, 2)!;
    expect(r2.status).toBe("tripped");
    expect(r2.finished_at).toBeTruthy();
    expect(String(r2.notes)).toMatch(/\d+ x 403, 0 x 429/);
    // Nothing reached done, so the latest done run (the board) is still 1.
    const done = f.db.prepare("SELECT MAX(run_id) AS id FROM runs WHERE status='done'").get() as { id: number };
    expect(done.id).toBe(1);
  });

  it("counts 429 the same as 403", async () => {
    const { f, env } = seedScheduleRun((_, i) => (i % 2 === 0 ? 429 : 403));
    await tick(env, "admin");
    expect(run(f.db, 2)!.status).toBe("tripped");
    expect(String(run(f.db, 2)!.notes)).toMatch(/x 403, \d+ x 429/);
  });

  it("does not trip on four refusals; those pages retry like any failure", async () => {
    const { f, env } = seedScheduleRun((_, i) => (i < 4 ? 403 : 200));
    const report = await tick(env, "admin");
    expect(report.state).not.toBe("failed");
    expect(run(f.db, 2)!.status).not.toBe("tripped");
    const retrying = f.db
      .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND status='pending' AND attempts=1")
      .get() as { n: number };
    expect(retrying.n).toBe(4);
  });

  it("holds cron seeding of both run types for two hours, lets admin through, then resumes", async () => {
    const { f, env } = seedScheduleRun(() => 403);
    await tick(env, "admin");
    expect(run(f.db, 2)!.status).toBe("tripped");

    const full = await tick(env, "cron");
    expect(full.state).toBe("idle");
    expect(full.note).toContain("cooling down");
    const patch = await patchTick(env, "cron");
    expect(patch.state).toBe("idle");
    expect(patch.note).toContain("cooling down");
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 2 });

    // Past the cooldown, cron ticks seed again (run 3 here).
    vi.setSystemTime(new Date(FIXED_NOW.getTime() + 2 * 3600 * 1000 + 60 * 1000));
    const later = await tick(env, "cron");
    expect(later.runId).toBe(3);
  });

  it("does not hold admin ticks during the cooldown", async () => {
    const { f, env } = seedScheduleRun(() => 403);
    await tick(env, "admin");
    const admin = await tick(env, "admin");
    expect(admin.runId).toBe(3);
    expect(run(f.db, 3)).toBeDefined();
  });

  it("trips a patch run as patch_tripped and holds both cron gates", async () => {
    const f = seedBase();
    const schedules: Record<string, RouteResult> = {};
    for (const id of PATCHED) schedules[schedUrl(id)] = { status: 403, body: "refused" };
    const env = makeEnv(f.db, makeRoutes(schedules));
    const report = await patchTick(env, "admin");
    expect(report.state).toBe("failed");
    expect(run(f.db, 2)!.status).toBe("patch_tripped");
    // No record was written by the refused patch.
    expect(team(f.db, "ng1").record).toBe("0-0");
    expect((await tick(env, "cron")).note).toContain("cooling down");
    expect((await patchTick(env, "cron")).note).toContain("cooling down");
  });
});

// ---------------------------------------------------------------------------
// Phase 6 patch seeding (report G Phase 6): the patch fetches the teams of
// displayed games only, both sides, with the API's own national cut, and
// skips look-ahead teams the serving sweep just fetched and record teams
// already refreshed after their games. Admin dates skip nothing.

describe("patch seeding from displayed games (Phase 6)", () => {
  // FIXED_NOW is Wednesday 2026-08-12 16:00 UTC, 12:00 EDT: records for Tue
  // 08-11 and Mon 08-10, look-ahead for Wed 08-12, Thu 08-13 and Fri 08-14.
  const TUE = "2026-08-11";
  const MON = "2026-08-10";
  const WED = "2026-08-12";
  const THU = "2026-08-13";
  const FRI = "2026-08-14";
  const at = (iso: string) => new Date(iso).toISOString();

  interface TeamOpts {
    pool?: boolean;
    tracked?: boolean;
    scheduleAt?: string | null;
    noUrl?: boolean;
  }
  interface GameOpts {
    ca?: boolean;
    score?: number | null;
    hidden?: boolean;
    kickoffEt?: string;
    lastSeen?: number | null;
  }

  // Run 1 is the serving run; by default it started 8h ago, outside the 6h
  // sweep window, so only the record rule can skip.
  function patchWorld(run1: { started?: string; finished?: string; engine?: string | null } = {}) {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    db.prepare(
      `INSERT INTO runs (run_id, started_at, finished_at, status, build_id, engine)
       VALUES (1, ?, ?, 'done', 'bid-old', ?)`,
    ).run(run1.started ?? hoursAgo(8), run1.finished ?? hoursAgo(7), run1.engine === undefined ? "ca-first" : run1.engine);
    const insTeam = db.prepare(
      `INSERT OR IGNORE INTO teams (school_id, name, team_url, tracked_run, natl_pool_run, schedule_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insGame = db.prepare(
      `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                          venue_city, venue_state, box_url, status, matchup_score, is_ca, last_seen_run, hidden_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'City', 'CA', NULL, 'Pregame', ?, ?, ?, ?)`,
    );
    const team = (id: string, o: TeamOpts = {}) => {
      insTeam.run(
        id,
        `Team ${id}`,
        o.noUrl ? null : teamUrl(id),
        o.tracked || o.pool ? 1 : null,
        o.pool ? 1 : null,
        o.scheduleAt ?? null,
        OLD_ISO,
      );
    };
    const game = (id: string, date: string, home: string, away: string, o: GameOpts = {}) => {
      insGame.run(
        id,
        date,
        `${date}T19:30:00`,
        o.kickoffEt ?? `${date}T19:30:00-04:00`,
        home,
        away,
        o.score === undefined ? null : o.score,
        o.ca ? 1 : 0,
        o.lastSeen === undefined ? 1 : o.lastSeen,
        o.hidden ? OLD_ISO : null,
      );
    };
    return {
      db,
      team,
      game,
      // A national game between two fresh pool teams, <id>h and <id>a.
      natl(id: string, date: string, score: number | null, o: GameOpts = {}) {
        team(`${id}h`, { pool: true });
        team(`${id}a`, { pool: true });
        game(id, date, `${id}h`, `${id}a`, { score, ...o });
      },
      // A California game: a tracked home side and an untracked,
      // out-of-pool visitor (as enriched opponents are).
      ca(id: string, date: string, o: GameOpts & { home?: TeamOpts; away?: TeamOpts } = {}) {
        team(`${id}h`, { tracked: true, ...o.home });
        team(`${id}a`, { ...o.away });
        game(id, date, `${id}h`, `${id}a`, { ca: true, ...o });
      },
    };
  }

  // Every schedule page answers with a record; everything else as usual.
  const routes: Routes = (url) =>
    url.includes(`/_next/data/${BID}/`) && url.endsWith("/schedule/.json")
      ? schedulePayload("1-0")
      : makeRoutes({})(url);

  const seededIds = (db: DatabaseSync) =>
    new Set(
      (
        db
          .prepare("SELECT json_extract(payload, '$.schoolId') AS id FROM scrape_queue WHERE kind='patch'")
          .all() as { id: string }[]
      ).map((r) => r.id),
    );
  const sides = (...games: string[]) => games.flatMap((g) => [`${g}h`, `${g}a`]);
  const range = (prefix: string, from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);

  it("takes the national top N on record days and N plus 10 on look-ahead days, per day, in the API's order", async () => {
    const w = patchWorld();
    // Tuesday (record, cut 10): ten scored games (a tie at the cut; the tie
    // test below checks the order itself), unscored games last, and a
    // higher-scored game with a side outside the pool that the national
    // list never shows.
    for (let i = 1; i <= 9; i++) w.natl(`n${i}`, TUE, 100 - i);
    w.natl("n10", TUE, 90, { kickoffEt: `${TUE}T19:00:00-04:00` });
    w.natl("n11", TUE, 90, { kickoffEt: `${TUE}T19:30:00-04:00` });
    w.natl("n12", TUE, null);
    w.natl("n13", TUE, null);
    w.team("nXh", { pool: true });
    w.team("nXa", { tracked: true });
    w.game("nX", TUE, "nXh", "nXa", { score: 200 });
    // Thursday (look-ahead, cut 10 + 10): the top game is hidden and takes
    // no slot, so 22 games leave t2..t21.
    for (let i = 1; i <= 22; i++) w.natl(`t${i}`, THU, 80 - i, i === 1 ? { hidden: true } : {});
    // Friday (look-ahead, cut 20 + 10): 31 games leave f1..f30.
    for (let i = 1; i <= 31; i++) w.natl(`f${i}`, FRI, 70 - i / 2);
    const env = makeEnv(w.db, routes);

    const report = await patchTick(env, "admin");
    expect(report.runId).toBe(2);
    const seeded = seededIds(w.db);
    expect(seeded).toEqual(
      new Set([...sides(...range("n", 1, 10)), ...sides(...range("t", 2, 21)), ...sides(...range("f", 1, 30))]),
    );

    // The record window is exactly what the API serves for that day.
    const api = (await bodyOf(await apiGames(env, TUE, "natl"))) as {
      games: { home: { schoolId: string }; away: { schoolId: string } }[];
    };
    const shown = new Set(api.games.flatMap((g) => [g.home.schoolId, g.away.schoolId]));
    expect(shown).toEqual(new Set(sides(...range("n", 1, 10))));
    expect(new Set([...seeded].filter((id) => id.startsWith("n")))).toEqual(shown);
  });

  it("a full tie at the national cut resolves by kickoff, then contest id", async () => {
    const w = patchWorld();
    for (let i = 1; i <= 8; i++) w.natl(`n${i}`, TUE, 100 - i);
    // Inserted out of order; the earliest kickoff has the largest contest id.
    w.natl("tC", TUE, 90, { kickoffEt: `${TUE}T19:30:00-04:00` });
    w.natl("tA", TUE, 90, { kickoffEt: `${TUE}T19:30:00-04:00` });
    w.natl("tZ", TUE, 90, { kickoffEt: `${TUE}T19:00:00-04:00` });
    const env = makeEnv(w.db, routes);
    await patchTick(env, "admin");
    expect(seededIds(w.db)).toEqual(new Set(sides(...range("n", 1, 8), "tZ", "tA")));
    const api = (await bodyOf(await apiGames(env, TUE, "natl"))) as { games: { contestId: string }[] };
    expect(api.games.map((g) => g.contestId).slice(8)).toEqual(["tZ", "tA"]);
  });

  it("filters both arms like the API: stale, in-flight and California games between pool teams", async () => {
    const w = patchWorld();
    for (let i = 1; i <= 10; i++) w.natl(`n${i}`, TUE, 100 - i);
    w.natl("sOld", TUE, 300, { lastSeen: 0 }); // stale: never takes a national slot
    w.natl("cPool", TUE, 250, { ca: true }); // California game between pool teams: California list only
    w.natl("fly", THU, 50, { lastSeen: 2 }); // re-stamped by an in-flight run: still shown
    w.ca("cfly", THU, { lastSeen: 2 });
    const env = makeEnv(w.db, routes);
    await patchTick(env, "admin");
    expect(seededIds(w.db)).toEqual(new Set([...sides(...range("n", 1, 10)), ...sides("cPool", "fly", "cfly")]));
    const api = (await bodyOf(await apiGames(env, TUE, "natl"))) as { games: { contestId: string }[] };
    expect(api.games.map((g) => g.contestId)).toEqual(range("n", 1, 10));
  });

  it("never counts or seeds a displayed team with no team_url", async () => {
    const w = patchWorld();
    w.ca("c1", WED);
    w.ca("cNoUrl", THU, { away: { noUrl: true } });
    await patchTick(makeEnv(w.db, routes), "admin");
    expect(run(w.db, 2)!.notes).toContain("3 of 3 teams;");

    // The only other team is swept: a run of the national pages alone that
    // counts one team.
    const w2 = patchWorld({ started: hoursAgo(5), finished: hoursAgo(3) });
    w2.ca("a1", THU, { home: { scheduleAt: hoursAgo(4) }, away: { noUrl: true } });
    const report = await patchTick(makeEnv(w2.db, routes), "admin");
    expect(report).toMatchObject({ state: "done", runId: 2, processed: 4 });
    expect(run(w2.db, 2)!.notes).toContain("record patch; 0 of 1 teams;");
    expect(seededIds(w2.db)).toEqual(new Set());
  });

  it("takes every California game, both sides, with no tracked_run test and no cut", async () => {
    const w = patchWorld();
    // 40 California games on one day, more than any national cut; the
    // visitors are untracked and outside the pool.
    for (let i = 1; i <= 40; i++) w.ca(`c${i}`, WED);
    w.ca("cHid", WED, { hidden: true });
    w.ca("cStale", WED, { lastSeen: null });
    w.ca("cOld", THU, { lastSeen: 0 });
    w.ca("cNoUrl", THU, { away: { noUrl: true } });
    // A pool team's game against a non-pool side, not flagged California:
    // on neither list.
    w.team("xh", { pool: true });
    w.team("xa");
    w.game("x", THU, "xh", "xa", { score: 99 });
    const env = makeEnv(w.db, routes);

    await patchTick(env, "admin");
    expect(seededIds(w.db)).toEqual(new Set([...sides(...range("c", 1, 40)), "cNoUrlh"]));
  });

  it("skips look-ahead teams the serving run fetched within 6 hours, and only those", async () => {
    // Run 1 started 5h ago and finished 3h ago.
    const w = patchWorld({ started: hoursAgo(5), finished: hoursAgo(3) });
    w.ca("a1", THU, { home: { scheduleAt: hoursAgo(4) }, away: { scheduleAt: hoursAgo(5) } }); // inside: skipped
    w.ca("a2", THU, { home: { scheduleAt: hoursAgo(5.5) }, away: { scheduleAt: hoursAgo(1) } }); // before, after: fetched
    w.ca("a3", FRI); // never fetched: both fetched
    // A record-window team the sweep fetched before its record counts as
    // post-game (Tuesday's games need a stamp from 13:00 UTC Wednesday on;
    // run 1 fetched it at 12:00): the 6h rule does not apply to records.
    // Its visitor was refreshed at 13:30, after the game: skipped.
    w.ca("r1", TUE, {
      home: { scheduleAt: at("2026-08-12T12:00:00Z") },
      away: { scheduleAt: at("2026-08-12T13:30:00Z") },
    });
    const env = makeEnv(w.db, routes);

    const report = await patchTick(env, "admin");
    expect(seededIds(w.db)).toEqual(new Set(["a2h", "a2a", "a3h", "a3a", "r1h"]));
    expect(report.runId).toBe(2);
    expect(run(w.db, 2)!.notes).toContain(
      "5 of 8 teams; skipped 2 fetched by run 1 within 6h and 1 refreshed after their games",
    );
  });

  it("does not skip look-ahead teams when the serving run started over 6 hours ago or a newer run failed", async () => {
    const stamps = (w: ReturnType<typeof patchWorld>) => {
      w.ca("a1", THU, { home: { scheduleAt: hoursAgo(6.5) }, away: { scheduleAt: hoursAgo(1) } });
      return w;
    };
    // Serving run 1 started 7h ago and finished 5h ago: its stamps are its
    // own, but the rule counts from its start.
    const old = stamps(patchWorld({ started: hoursAgo(7), finished: hoursAgo(5) }));
    await patchTick(makeEnv(old.db, routes), "admin");
    expect(seededIds(old.db)).toEqual(new Set(["a1h", "a1a"]));

    // Just past the 6h window, stamps inside the run's own span: fetched.
    const past = patchWorld({ started: hoursAgo(6.25), finished: hoursAgo(5) });
    past.ca("a1", THU, { home: { scheduleAt: hoursAgo(5.5) }, away: { scheduleAt: hoursAgo(5.5) } });
    await patchTick(makeEnv(past.db, routes), "admin");
    expect(seededIds(past.db)).toEqual(new Set(["a1h", "a1a"]));

    // Just inside it, the same stamps: skipped, so nothing is fetched.
    const inside = patchWorld({ started: hoursAgo(5.75), finished: hoursAgo(5) });
    inside.ca("a1", THU, { home: { scheduleAt: hoursAgo(5.5) }, away: { scheduleAt: hoursAgo(5.5) } });
    const r = await patchTick(makeEnv(inside.db, routes), "admin");
    expect(r).toMatchObject({ state: "done", processed: 4 });
    expect(seededIds(inside.db)).toEqual(new Set());

    // Run 2 fetched a1a an hour ago and failed: it published nothing, so
    // its fetch removed no ghost from the board run 1 serves.
    const failed = stamps(patchWorld({ started: hoursAgo(7), finished: hoursAgo(6) }));
    failed.db
      .prepare("INSERT INTO runs (run_id, started_at, finished_at, status, engine) VALUES (2, ?, ?, 'failed', 'ca-first')")
      .run(hoursAgo(2), hoursAgo(0.5));
    await patchTick(makeEnv(failed.db, routes), "admin");
    expect(seededIds(failed.db)).toEqual(new Set(["a1h", "a1a"]));
  });

  it("skips a record refresh only after the later of kickoff plus 6 hours and 13:00 UTC the next day", async () => {
    const w = patchWorld();
    // Tuesday 7:30 PM EDT kickoff: 23:30 UTC, plus 6h is 05:30 Wednesday,
    // so the 13:00 UTC Wednesday floor rules.
    w.ca("t1", TUE, {
      home: { scheduleAt: at("2026-08-12T13:00:00Z") }, // at the floor: skipped
      away: { scheduleAt: at("2026-08-12T12:59:59Z") }, // a sweep hours after the game: fetched
    });
    // A Monday Hawaii night game at 04:00 EDT Tuesday (08:00 UTC): plus 6h is
    // 14:00 UTC Tuesday, past the 13:00 floor.
    w.ca("h1", MON, {
      kickoffEt: "2026-08-11T04:00:00-04:00",
      home: { scheduleAt: at("2026-08-11T13:30:00Z") }, // past the floor, before kickoff + 6h: fetched
      away: { scheduleAt: at("2026-08-11T14:00:00Z") }, // skipped
    });
    // Time not set (T00:00:00): a game-morning fetch is 6h past "kickoff"
    // but before the floor, so it does not count.
    w.ca("z1", MON, {
      kickoffEt: `${MON}T00:00:00-04:00`,
      home: { scheduleAt: at("2026-08-10T15:00:00Z") },
      away: { scheduleAt: at("2026-08-11T13:00:00Z") }, // skipped
    });
    // An unreadable kickoff never counts as refreshed.
    w.ca("u1", TUE, { kickoffEt: "TBA", home: { scheduleAt: at("2026-08-12T15:00:00Z") } });
    // m plays both days: refreshed after Monday's game but not Tuesday's.
    w.team("m", { tracked: true, scheduleAt: at("2026-08-11T20:00:00Z") });
    w.team("mMon");
    w.team("mTue", { scheduleAt: at("2026-08-12T14:00:00Z") });
    w.game("m1", MON, "m", "mMon", { ca: true });
    w.game("m2", TUE, "mTue", "m", { ca: true });
    const env = makeEnv(w.db, routes);

    await patchTick(env, "admin");
    expect(seededIds(w.db)).toEqual(new Set(["t1a", "h1h", "z1h", "u1h", "u1a", "m", "mMon"]));
  });

  it("national rows take their window's skip rule and their own kickoff", async () => {
    // Run 1 started 11:00 UTC Wednesday and finished 13:00 UTC.
    const w = patchWorld({ started: hoursAgo(5), finished: hoursAgo(3) });
    const pair = (id: string, date: string, score: number, h: string, a: string, kickoffEt?: string) => {
      w.team(`${id}h`, { pool: true, scheduleAt: at(h) });
      w.team(`${id}a`, { pool: true, scheduleAt: at(a) });
      w.game(id, date, `${id}h`, `${id}a`, { score, ...(kickoffEt ? { kickoffEt } : {}) });
    };
    // Record day: swept at 12:30 but before the 13:00 floor, so fetched; 13:00 counts as refreshed.
    pair("nr", TUE, 90, "2026-08-12T12:30:00Z", "2026-08-12T13:00:00Z");
    // Look-ahead: swept by run 1, so skipped; stamped after run 1 finished, so fetched.
    pair("na", THU, 80, hoursAgo(4), hoursAgo(1));
    // Late kickoff (08:00 UTC Tuesday): kickoff plus 6h (14:00) beats the 13:00 floor.
    pair("nh", MON, 70, "2026-08-11T13:30:00Z", "2026-08-11T14:00:00Z", "2026-08-11T04:00:00-04:00");
    await patchTick(makeEnv(w.db, routes), "admin");
    expect(seededIds(w.db)).toEqual(new Set(["nrh", "naa", "nhh"]));
  });

  it("does not count stamps a patch wrote inside the serving run's window as that run's sweep", async () => {
    const stamped = (w: ReturnType<typeof patchWorld>) => {
      w.ca("g", THU, { home: { scheduleAt: hoursAgo(2.5) }, away: { scheduleAt: hoursAgo(2) } });
      return w;
    };
    // Run 1 ran from 3h to 1h ago; patch run 2 ran inside it.
    const w = stamped(patchWorld({ started: hoursAgo(3), finished: hoursAgo(1) }));
    w.db
      .prepare("INSERT INTO runs (run_id, started_at, finished_at, status, engine) VALUES (2, ?, ?, 'patch_done', 'ca-first')")
      .run(hoursAgo(2), hoursAgo(1.9));
    await patchTick(makeEnv(w.db, routes), "admin");
    expect(seededIds(w.db)).toEqual(new Set(["gh", "ga"]));

    // A patch that started 2h before run 1 could still write into its window.
    const early = stamped(patchWorld({ started: hoursAgo(3), finished: hoursAgo(1) }));
    early.db
      .prepare("INSERT INTO runs (run_id, started_at, status, engine) VALUES (2, ?, 'patch_failed', 'ca-first')")
      .run(hoursAgo(5));
    await patchTick(makeEnv(early.db, routes), "admin");
    expect(seededIds(early.db)).toEqual(new Set(["gh", "ga"]));

    // A failed patch from long before (no finished_at) leaves the skip on.
    const old = stamped(patchWorld({ started: hoursAgo(3), finished: hoursAgo(1) }));
    old.db
      .prepare("INSERT INTO runs (run_id, started_at, status, engine) VALUES (2, ?, 'patch_failed', 'ca-first')")
      .run(hoursAgo(240));
    await patchTick(makeEnv(old.db, routes), "admin");
    expect(run(old.db, 3)!.notes).toContain("0 of 2 teams; skipped 2 fetched by run 1 within 6h");
  });

  it("keeps the seed counts and notes the kept national ranks when a patch trips, is superseded or times out", async () => {
    // Stamped national pages, so the notes can name the list the patch read.
    const natlPages: Record<string, RouteResult> = {};
    for (let p = 1; p <= 4; p++) natlPages[natlUrl(p)] = natlPagePayload([[`x${p}`, p]], NATL_STAMPS[p - 1]);
    const answer = (status: number): Routes => (url) =>
      url.includes(`/_next/data/${BID}/`) && url.endsWith("/schedule/.json")
        ? { status, body: "no" }
        : makeRoutes(natlPages)(url);
    const counts = "of \\d+ teams; skipped 0 fetched by run 1 within 6h and 0 refreshed after their games";
    const natl = "national ranks kept \\(patch did not finish\\); national list updated 2026-09-28T19:33:01";

    const tripped = patchWorld();
    for (let i = 1; i <= 5; i++) tripped.ca(`c${i}`, THU);
    await patchTick(makeEnv(tripped.db, answer(403)), "admin");
    expect(run(tripped.db, 2)!.status).toBe("patch_tripped");
    expect(run(tripped.db, 2)!.notes).toMatch(
      new RegExp(`^10 ${counts}; circuit breaker: 10 x 403, 0 x 429 in one batch; cron ticks idle for 2h; ${natl}$`),
    );

    const superseded = patchWorld();
    superseded.ca("c1", THU);
    const env = makeEnv(superseded.db, answer(500));
    await patchTick(env, "admin");
    expect(run(superseded.db, 2)!.status).toBe("patch_active");
    superseded.db
      .prepare("INSERT INTO runs (run_id, started_at, finished_at, status, engine) VALUES (3, ?, ?, 'done', 'ca-first')")
      .run(hoursAgo(1), hoursAgo(0.5));
    await patchTick(env, "admin");
    expect(run(superseded.db, 2)!.notes).toMatch(new RegExp(`^2 ${counts}; superseded by a newer completed run; ${natl}$`));

    const timedOut = patchWorld();
    timedOut.ca("c1", THU);
    const env2 = makeEnv(timedOut.db, answer(500));
    await patchTick(env2, "admin");
    vi.setSystemTime(new Date(FIXED_NOW.getTime() + 4 * 3600 * 1000));
    await patchTick(env2, "cron");
    expect(run(timedOut.db, 2)!.status).toBe("patch_failed");
    expect(run(timedOut.db, 2)!.notes).toMatch(new RegExp(`^2 ${counts}; patch timed out; ${natl}$`));
  });

  it("fetches every displayed team on explicit admin dates, with the margin and neither skip", async () => {
    const w = patchWorld({ started: hoursAgo(5), finished: hoursAgo(3) });
    w.ca("a1", THU, { home: { scheduleAt: hoursAgo(4) }, away: { scheduleAt: hoursAgo(4) } });
    w.ca("t1", TUE, { home: { scheduleAt: at("2026-08-12T15:00:00Z") } });
    for (let i = 1; i <= 21; i++) w.natl(`t${i}x`, TUE, 80 - i);
    const env = makeEnv(w.db, routes);

    // A repeated date must not double the day's rows (which would halve
    // its national cut).
    const report = await patchTick(env, "admin", [TUE, TUE]);
    expect(report.runId).toBe(2);
    expect(seededIds(w.db)).toEqual(new Set(["t1h", "t1a", ...sides(...range("t", 1, 20).map((t) => `${t}x`))]));
    expect(run(w.db, 2)!.notes).toContain(`42 teams on ${TUE}, explicit dates (no skips)`);

    const w2 = patchWorld({ started: hoursAgo(5), finished: hoursAgo(3) });
    w2.ca("a1", THU, { home: { scheduleAt: hoursAgo(4) }, away: { scheduleAt: hoursAgo(4) } });
    await patchTick(makeEnv(w2.db, routes), "admin", [THU]);
    expect(seededIds(w2.db)).toEqual(new Set(["a1h", "a1a"]));
  });

  it("fetches only the national pages for an all-fresh window, and idles cron after it", async () => {
    const w = patchWorld({ started: hoursAgo(5), finished: hoursAgo(3) });
    w.ca("a1", THU, { home: { scheduleAt: hoursAgo(4) }, away: { scheduleAt: hoursAgo(4) } });
    w.ca("t1", TUE, { home: { scheduleAt: hoursAgo(2.5) }, away: { scheduleAt: hoursAgo(2.5) } });
    const log: FetchLog = [];
    const env = makeEnv(w.db, routes, undefined, log);
    const report = await patchTick(env, "admin");
    expect(report).toMatchObject({ state: "done", runId: 2, processed: 4 });
    // The routes serve empty national pages, so the ranks are kept.
    expect(run(w.db, 2)).toMatchObject({
      status: "patch_done",
      pages: 4,
      engine: "ca-first",
      notes:
        "record patch; 0 of 4 teams; skipped 2 fetched by run 1 within 6h and 2 refreshed after their games; " +
        "failed items: 0; national ranks kept (0 entries for 0 schools, expected 100); national list updated unknown",
    });
    // The buildId lookup and the 4 national pages, no schedule page.
    expect(log.map((l) => l.url.replace(/\?cb=\d+$/, ""))).toEqual([
      BUILD_ID_SOURCE_URL,
      ...[1, 2, 3, 4].map((p) => `${ORIGIN}/_next/data/${BID}/football/rankings/${p}/.json`),
    ]);
    // Cron idles the rest of the window on the recent-patch guard, and the
    // board keeps serving run 1.
    expect((await patchTick(env, "cron")).note).toContain("recent patch exists");
    expect(w.db.prepare("SELECT MAX(run_id) AS id FROM runs WHERE status='done'").get()).toEqual({ id: 1 });
  });

  it("idles while the serving run predates the California-first engine", async () => {
    const w = patchWorld({ engine: null });
    w.ca("a1", THU);
    const log: FetchLog = [];
    const report = await patchTick(makeEnv(w.db, routes, undefined, log), "admin");
    expect(report).toMatchObject({ state: "idle", runId: null, note: "waiting for the first California-first sweep" });
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 1 });
    expect(log).toEqual([]);
  });

  it("keeps the seed note through finalize", async () => {
    const w = patchWorld();
    w.ca("a1", THU);
    const report = await patchTick(makeEnv(w.db, routes), "admin");
    expect(report.state).toBe("done");
    expect(run(w.db, 2)).toMatchObject({
      status: "patch_done",
      notes:
        "record patch; 2 of 2 teams; skipped 0 fetched by run 1 within 6h and 0 refreshed after their games; " +
        "failed items: 0; national ranks kept (0 entries for 0 schools, expected 100); national list updated unknown",
    });
  });

  it("seeks each day through idx_games_ca_date instead of walking the season", () => {
    const w = patchWorld();
    const plan = (
      w.db.prepare(`EXPLAIN QUERY PLAN ${PATCH_CANDIDATES_SQL}`).all("[]", 1, null, null) as { detail: string }[]
    ).map((r) => r.detail);
    // Once per list: the California arm and the national arm.
    expect(plan.filter((d) => d.includes("idx_games_ca_date (is_ca=? AND date_local=?)"))).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Failure alerts (src/alerts.ts; report G Phase 7): an outbox swept after
// every tick. Each alert is claimed once by key, posted to the Discord
// webhook, and released for a retry when the post fails.

describe("failure alerts", () => {
  const HOOK = "https://discord.test/api/webhooks/1/secret";
  let posts: string[];
  let calls: string[];
  let status: number;
  beforeEach(() => {
    posts = [];
    calls = [];
    status = 204;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push(url);
      expect(url).toBe(HOOK);
      posts.push(JSON.parse(String(init.body)).content as string);
      return new Response(null, { status });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const NOW = FIXED_NOW.getTime();
  function alertDb(): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    // The serving run: a California-first sweep that finished an hour ago.
    addRun(db, 1, "done", hoursAgo(2), hoursAgo(1), "ca-first", "failed items: 0");
    return db;
  }
  function addRun(
    db: DatabaseSync, id: number, status: string, started: string, finished: string | null,
    engine: string | null, notes: string | null,
  ): void {
    db.prepare(
      "INSERT INTO runs (run_id, started_at, finished_at, status, notes, engine) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, started, finished, status, notes, engine);
  }
  // hook null means no webhook configured.
  const envOf = (db: DatabaseSync, hook: string | null = HOOK): Env => {
    const env = makeEnv(db, makeRoutes({}), "test-key");
    env.ALERT_WEBHOOK_URL = hook ?? undefined;
    return env;
  };
  const alertRows = (db: DatabaseSync) =>
    db.prepare("SELECT key, sent_at IS NOT NULL AS sent, text IS NOT NULL AS has_text FROM alerts ORDER BY key").all();

  it("alerts once for each failed or tripped California-first run, and never for history", async () => {
    const db = alertDb();
    addRun(db, 2, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "finalize guard: 2 of 54 schedules failed");
    addRun(db, 3, "tripped", hoursAgo(2.4), hoursAgo(2.3), "ca-first", "circuit breaker: 5 x 403, 0 x 429 in one batch");
    addRun(db, 4, "patch_tripped", hoursAgo(2.2), hoursAgo(2.1), "ca-first", "circuit breaker: 6 x 429");
    addRun(db, 5, "failed", hoursAgo(2), hoursAgo(1.9), null, "pre-pivot failure");
    addRun(db, 6, "failed", hoursAgo(8 * 24), hoursAgo(8 * 24), "ca-first", "too old");
    addRun(db, 7, "patch_failed", hoursAgo(1.8), hoursAgo(1.7), "ca-first", "patch timed out");
    const env = envOf(db);

    const first = await alertSweep(env, "admin", NOW);
    expect(first).toEqual({ sent: ["run:2:failed", "run:3:tripped", "run:4:patch_tripped"], failed: [] });
    expect(posts[0]).toBe(
      "hs-slate: full run 2 FAILED (started 2026-08-12 13:00 UTC): finalize guard: 2 of 54 schedules failed. " +
        "The board keeps serving run 1.",
    );
    expect(posts[1]).toContain("circuit breaker tripped full run 3");
    expect(posts[2]).toBe(
      "hs-slate: circuit breaker tripped patch run 4 (started 2026-08-12 13:48 UTC): circuit breaker: 6 x 429.",
    );
    // The run-1 double-booking check found nothing: recorded, never posted.
    expect(alertRows(db)).toContainEqual({ key: "doubles:1", sent: 1, has_text: 0 });

    expect(await alertSweep(env, "admin", NOW + 60_000)).toEqual({ sent: [], failed: [] });
    expect(posts).toHaveLength(3);
  });

  it("releases a claim when the post fails, so the next tick retries it, and retakes a claim left unsent", async () => {
    const db = alertDb();
    addRun(db, 2, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "abandoned seed");
    const env = envOf(db);
    status = 500;
    expect(await alertSweep(env, "admin", NOW)).toEqual({ sent: [], failed: ["run:2:failed"] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE key='run:2:failed'").get()).toEqual({ n: 0 });
    status = 204;
    expect((await alertSweep(env, "admin", NOW + 60_000)).sent).toEqual(["run:2:failed"]);
    expect(posts).toHaveLength(2);

    // A claim whose invocation died before posting: left alone while fresh,
    // retaken once it is 10 minutes old.
    const db2 = alertDb();
    addRun(db2, 2, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "abandoned seed");
    db2.prepare("INSERT INTO alerts (key, created_at) VALUES ('run:2:failed', ?)").run(new Date(NOW - 5 * 60_000).toISOString());
    const env2 = envOf(db2);
    expect((await alertSweep(env2, "admin", NOW)).sent).toEqual([]);
    expect((await alertSweep(env2, "admin", NOW + 6 * 60_000)).sent).toEqual(["run:2:failed"]);
  });

  it("warns once about a full run still unfinished 3 hours after it started", async () => {
    const db = alertDb();
    addRun(db, 2, "active", hoursAgo(3.5), null, "ca-first", null);
    db.prepare("INSERT INTO scrape_queue (run_id, kind, url, status) VALUES (2, 'sched', 'u1', 'pending'), (2, 'sched', 'u2', 'done')").run();
    addRun(db, 3, "patch_active", hoursAgo(4), null, "ca-first", null);
    const env = envOf(db);
    expect((await alertSweep(env, "admin", NOW)).sent).toEqual(["run:2:stuck"]);
    expect(posts[0]).toBe(
      'hs-slate: full run 2 is still active 3h after it started (2026-08-12 12:30 UTC). Queue {"done":1,"pending":1}. ' +
        "The board keeps serving run 1.",
    );
    expect((await alertSweep(env, "admin", NOW + 3_600_000)).sent).toEqual([]);

    const db2 = alertDb();
    addRun(db2, 2, "active", hoursAgo(2.5), null, "ca-first", null);
    expect((await alertSweep(envOf(db2), "admin", NOW)).sent).toEqual([]);
  });

  it("fires the dead man once per UTC day while no full run has finished for 4 days", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    addRun(db, 1, "done", hoursAgo(5 * 24 + 1), hoursAgo(5 * 24), "ca-first", null);
    const env = envOf(db);
    expect((await alertSweep(env, "admin", NOW)).sent).toEqual(["deadman:2026-08-12"]);
    expect(posts[0]).toBe(
      "hs-slate: no full run has finished in 5 days (last 2026-08-07 16:00 UTC). " +
        "The full-run crons may have stopped firing, or every seed fails before creating a run. Check /admin/status.",
    );
    expect((await alertSweep(env, "admin", NOW + 3_600_000)).sent).toEqual([]);
    expect((await alertSweep(env, "admin", NOW + 24 * 3_600_000)).sent).toEqual(["deadman:2026-08-13"]);

    const fresh = new DatabaseSync(":memory:");
    fresh.exec(MIGRATION);
    addRun(fresh, 1, "done", hoursAgo(3 * 24 + 1), hoursAgo(3 * 24), "ca-first", null);
    expect((await alertSweep(envOf(fresh), "admin", NOW)).sent).toEqual([]);
  });

  it("lists California teams with two games on one upcoming date, once per finished run", async () => {
    const db = alertDb();
    const insTeam = db.prepare("INSERT INTO teams (school_id, name, home_state, city) VALUES (?, ?, ?, ?)");
    for (const [id, name, st] of [["ar", "Arroyo", "CA"], ["mk", "Mark Keppel", "CA"], ["rs", "Rosemead", "CA"],
      ["lc", "Layton Christian", "UT"], ["mu", "Muir", "CA"], ["x1", "Nevada A", "NV"], ["x2", "Nevada B", "NV"]]) {
      insTeam.run(id, name, st, id === "ar" ? "El Monte" : null);
    }
    const insGame = db.prepare(
      `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral, is_ca, last_seen_run, hidden_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    );
    const g = (id: string, d: string, t: string, home: string, away: string, o: { neutral?: number; isCa?: number; hidden?: string } = {}) =>
      insGame.run(id, d, `${d}T${t}:00`, `${d}T${t}:00-04:00`, home, away, o.neutral ?? 0, o.isCa ?? 1, o.hidden ?? null);
    g("g1", "2026-08-14", "19:00", "ar", "mk"); // Arroyo's double on Friday
    g("g2", "2026-08-14", "19:00", "ar", "rs");
    g("g3", "2026-08-15", "19:00", "lc", "mu"); // Muir's double, one of them neutral
    g("g4", "2026-08-15", "18:00", "rs", "mu", { neutral: 1 });
    g("g5", "2026-08-11", "19:00", "ar", "mk"); // a past double: ignored
    g("g6", "2026-08-11", "19:00", "ar", "rs");
    g("g7", "2026-08-21", "19:00", "ar", "mk"); // a hidden second game: ignored
    g("g8", "2026-08-21", "19:00", "ar", "rs", { hidden: OLD_ISO });
    g("g9", "2026-08-22", "19:00", "x1", "x2", { isCa: 0 }); // no California list game
    g("g10", "2026-08-22", "20:00", "x1", "mk", { isCa: 0 });
    const env = envOf(db);

    expect((await alertSweep(env, "admin", NOW)).sent).toEqual(["doubles:1"]);
    const text = posts[0];
    // Two team-dates: Arroyo on Aug 14 and Muir on Aug 15. Their opponents
    // play once per date, so they are not listed.
    expect(text.split("\n")).toHaveLength(3);
    expect(text.split("\n")[0]).toBe(
      "hs-slate (low priority): run 1 lists 2 California team-date(s) with two games; MaxPreps still lists both, so check before posting:",
    );
    // Names carry the city when known (three California schools are named Arroyo).
    expect(text).toContain("- Arroyo (El Monte), 2026-08-14: ");
    expect(text).toContain("Mark Keppel at Arroyo 19:00");
    expect(text).toContain("Rosemead at Arroyo 19:00");
    expect(text).toContain("- Muir, 2026-08-15: ");
    expect(text).toContain("Muir at Layton Christian 19:00");
    expect(text).toContain("Muir vs Rosemead 18:00");
    expect(text).not.toContain("2026-08-11");
    expect(text).not.toContain("2026-08-21");
    expect(text).not.toContain("Nevada");
    expect((await alertSweep(env, "admin", NOW + 60_000)).sent).toEqual([]);

    // The next finished run gets its own check.
    addRun(db, 2, "done", hoursAgo(0.5), hoursAgo(0.2), "ca-first", null);
    db.prepare("UPDATE games SET last_seen_run = 2").run();
    expect((await alertSweep(env, "admin", NOW + 120_000)).sent).toEqual(["doubles:2"]);
  });

  it("without a webhook only logs, then sends once one is set", async () => {
    const db = alertDb();
    addRun(db, 2, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "abandoned seed");
    expect(await alertSweep(envOf(db, null), "admin", NOW)).toEqual({ sent: [], failed: [] });
    expect(posts).toEqual([]);
    // Nothing is claimed, and the double-booking check does not even run.
    expect(alertRows(db)).toEqual([]);
    expect((await alertSweep(envOf(db), "admin", NOW + 60_000)).sent).toEqual(["run:2:failed"]);
  });

  it("posts at most four alerts per sweep and truncates long texts", async () => {
    const db = alertDb();
    for (let i = 2; i <= 7; i++) addRun(db, i, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "x".repeat(3000));
    const env = envOf(db);
    expect((await alertSweep(env, "admin", NOW)).sent).toHaveLength(4);
    expect((await alertSweep(env, "admin", NOW + 60_000)).sent).toHaveLength(2);
    for (const p of posts) expect(p.length).toBeLessThanOrEqual(1903);
  });

  it("never throws into a tick", async () => {
    const broken = { ...envOf(alertDb()), DB: { prepare: () => { throw new Error("D1 down"); } } } as unknown as Env;
    expect(await alertSweep(broken, "admin", NOW)).toEqual({ sent: [], failed: [] });
    const db = alertDb();
    addRun(db, 2, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "abandoned seed");
    vi.stubGlobal("fetch", async () => {
      throw new Error("network down");
    });
    expect(await alertSweep(envOf(db), "admin", NOW)).toEqual({ sent: [], failed: ["run:2:failed"] });
  });

  it("runs after every admin and cron tick, and /admin/alert-test posts a test message", async () => {
    const db = alertDb();
    addRun(db, 2, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "abandoned seed");
    const env = envOf(db);
    // An admin patch tick ends with the sweep (this one, with no displayed
    // game, fetches only the national pages as patch run 3).
    const res = await worker.fetch(
      new Request("https://hs-slate.test/admin/run?key=test-key&mode=patch&dates=2001-01-01"),
      env,
    );
    const body = (await res.json()) as { state: string; runId: number; alerts?: { sent: string[] } };
    expect(body).toMatchObject({ state: "done", runId: 3 });
    expect(body.alerts?.sent).toEqual(["run:2:failed"]);

    // A cron tick too.
    addRun(db, 4, "tripped", hoursAgo(1), hoursAgo(0.9), "ca-first", "circuit breaker: 5 x 403");
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
    await worker.scheduled({ cron: PATCH_CRON, scheduledTime: Date.now() } as unknown as ScheduledController, env, ctx);
    await Promise.all(pending);
    expect(posts).toContainEqual(expect.stringContaining("circuit breaker tripped full run 4"));
    // The first cron sweep with a webhook proves the cron egress path once.
    expect(posts.at(-1)).toBe(
      "hs-slate: failure alerts are armed. This message was posted from a cron tick, the path real alerts use.",
    );

    const status = (await (await worker.fetch(new Request("https://hs-slate.test/admin/status?key=test-key"), env)).json()) as {
      alerts: { key: string }[];
    };
    expect(status.alerts.map((a) => a.key)).toEqual(expect.arrayContaining(["run:2:failed", "run:4:tripped"]));

    expect((await worker.fetch(new Request("https://hs-slate.test/admin/alert-test"), env)).status).toBe(401);
    const test = await worker.fetch(new Request("https://hs-slate.test/admin/alert-test?key=test-key"), env);
    expect(await test.json()).toEqual({ configured: true, sent: true, status: 204 });
    expect(posts.at(-1)).toMatch(/^hs-slate: test alert from \/admin\/alert-test at 2026-08-12 16:00 UTC/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE key LIKE '%test%'").get()).toEqual({ n: 0 });
    const unset = await worker.fetch(new Request("https://hs-slate.test/admin/alert-test?key=test-key"), envOf(db, null));
    expect(await unset.json()).toEqual({ configured: false, sent: false, status: null });
  });

  it("says the board is empty when the serving run predates the California-first engine", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    addRun(db, 71, "done", hoursAgo(20), hoursAgo(19.9), null, "failed items: 0");
    addRun(db, 72, "failed", hoursAgo(1), hoursAgo(0.5), "ca-first", "finalize guard: CA scope 900 of floor 1000");
    expect((await alertSweep(envOf(db), "admin", NOW)).sent).toEqual(["run:72:failed"]);
    expect(posts[0]).toBe(
      "hs-slate: full run 72 FAILED (started 2026-08-12 15:00 UTC): finalize guard: CA scope 900 of floor 1000. " +
        'The board is empty ("waiting for the first California-first sweep"); the latest done run, 71, is pre-pivot.',
    );
  });

  it("posts the one-time armed message only from a cron sweep with a webhook", async () => {
    const db = alertDb();
    expect((await alertSweep(envOf(db), "admin", NOW)).sent).toEqual([]);
    expect((await alertSweep(envOf(db, null), "cron", NOW)).sent).toEqual([]);
    expect((await alertSweep(envOf(db), "cron", NOW)).sent).toEqual(["armed:cron"]);
    expect((await alertSweep(envOf(db), "cron", NOW + 60_000)).sent).toEqual([]);
    expect(posts).toHaveLength(1);
  });

  it("never logs the webhook URL, and logs a refused post's status", async () => {
    const db = alertDb();
    addRun(db, 2, "failed", hoursAgo(3), hoursAgo(2.5), "ca-first", "abandoned seed");
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(" "));
    });
    try {
      // A secret pasted with quotes: rejected before any fetch.
      expect((await alertSweep(envOf(db, `"${HOOK}"`), "admin", NOW)).failed).toEqual(["run:2:failed"]);
      // A plain-http URL: rejected too.
      expect((await alertSweep(envOf(db, HOOK.replace("https:", "http:")), "admin", NOW + 60_000)).failed).toEqual([
        "run:2:failed",
      ]);
      // Neither bad value was ever fetched.
      expect(calls).toEqual([]);
      expect(posts).toEqual([]);
      // Discord refusing the post: the status and retry hint are logged.
      status = 429;
      expect((await alertSweep(envOf(db), "admin", NOW + 120_000)).failed).toEqual(["run:2:failed"]);
      // A network error whose message quotes the URL: only its name is logged.
      vi.stubGlobal("fetch", async () => {
        throw new TypeError(`Fetch API cannot load: ${HOOK}`);
      });
      expect((await alertSweep(envOf(db), "admin", NOW + 180_000)).failed).toEqual(["run:2:failed"]);
    } finally {
      spy.mockRestore();
    }
    expect(logged.some((l) => l.includes("alert post HTTP 429"))).toBe(true);
    expect(logged.some((l) => l === "alert post failed: TypeError")).toBe(true);
    for (const l of logged) expect(l).not.toContain("discord.test");
  });

  it("caps the double-booking list and says how many there are", async () => {
    const db = alertDb();
    const insTeam = db.prepare("INSERT INTO teams (school_id, name, home_state) VALUES (?, ?, 'CA')");
    const insGame = db.prepare(
      `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral, is_ca, last_seen_run)
       VALUES (?, '2026-08-14', '2026-08-14T19:00:00', '2026-08-14T22:00:00-04:00', ?, ?, 0, 1, 1)`,
    );
    for (let i = 1; i <= 17; i++) {
      for (const suffix of ["", "a", "b"]) insTeam.run(`t${i}${suffix}`, `Team ${i}${suffix}`);
      insGame.run(`d${i}a`, `t${i}`, `t${i}a`);
      insGame.run(`d${i}b`, `t${i}`, `t${i}b`);
    }
    expect((await alertSweep(envOf(db), "admin", NOW)).sent).toEqual(["doubles:1"]);
    const lines = posts[0].split("\n");
    expect(lines[0]).toBe(
      "hs-slate (low priority): run 1 lists 17 California team-date(s) with two games (the first 15 below); " +
        "MaxPreps still lists both, so check before posting:",
    );
    expect(lines).toHaveLength(16);
  });

  it("keeps /admin/status answering when the alerts table is missing", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    db.exec("DROP TABLE alerts");
    addRun(db, 1, "done", hoursAgo(2), hoursAgo(1), "ca-first", null);
    const res = await worker.fetch(new Request("https://hs-slate.test/admin/status?key=test-key"), envOf(db));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { latestRun: { run_id: number }; alerts: { error: string } };
    expect(body.latestRun.run_id).toBe(1);
    expect(body.alerts.error).toContain("no such table: alerts");
  });

  it("migration 0004 adds only the alerts outbox", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    const cols = db.prepare("SELECT name, pk, [notnull] AS nn FROM pragma_table_info('alerts') ORDER BY cid").all();
    expect(cols).toEqual([
      { name: "key", pk: 1, nn: 0 },
      { name: "created_at", pk: 0, nn: 1 },
      { name: "sent_at", pk: 0, nn: 0 },
      { name: "text", pk: 0, nn: 0 },
    ]);
    db.prepare("INSERT INTO alerts (key, created_at) VALUES ('a', 'x')").run();
    expect(() => db.prepare("INSERT INTO alerts (key, created_at) VALUES ('a', 'y')").run()).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Migration 0003 (California-first schema) is additive: rows written before
// it keep their values with every pivot column NULL, and the pre-pivot
// engine's statements (exercised by every other test in this file, which
// runs on the full migrated schema) keep working.

describe("migration 0003 (California-first schema)", () => {
  const byFile = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => ({ f, sql: readFileSync(join(MIGRATIONS_DIR, f), "utf8") }));
  const before = byFile.filter((m) => m.f < "0003").map((m) => m.sql).join("\n");
  const m0003 = byFile.find((m) => m.f.startsWith("0003"))!.sql;

  it("adds nullable pivot columns under existing rows without rewriting them", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(before);
    db.prepare(
      `INSERT INTO teams (school_id, name, state, state_rank, rating, record, tracked_run, updated_at)
       VALUES ('t1', 'Truckee', 'NV', 18, 40.5, '3-1', 67, ?)`,
    ).run(OLD_ISO);
    db.prepare(
      `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, matchup_score, last_seen_run)
       VALUES ('c1', '2026-10-02', '2026-10-02T19:00:00', '2026-10-02T22:00:00-04:00', 't1', 't2', 40.5, 67)`,
    ).run();
    db.exec(m0003);

    expect(db.prepare("SELECT * FROM teams WHERE school_id='t1'").get()).toEqual({
      school_id: "t1", name: "Truckee", city: null, state: "NV", state_rank: 18, natl_rank: null,
      natl_run: null, rating: 40.5, record: "3-1", team_url: null, mascot_url: null, tracked_run: 67,
      updated_at: OLD_ISO, home_state: null, team_size: null, section: null, section_division: null,
      league: null, eight_man: null, size_checked_at: null, natl_pool_run: null, ca_run: null, pool_run: null,
      ranked_run: null, enriched_at: null, schedule_at: null,
    });
    const game = db.prepare("SELECT matchup_score, last_seen_run, is_ca, avg_score FROM games").get();
    expect(game).toEqual({ matchup_score: 40.5, last_seen_run: 67, is_ca: null, avg_score: null });
    expect(db.prepare("SELECT COUNT(*) AS n FROM undated_contests").get()).toEqual({ n: 0 });
  });

  it("serves the California tab and the per-scope date strip from idx_games_ca_date", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
    expect(plan("SELECT contest_id FROM games WHERE is_ca = 1 AND date_local = '2026-10-02'")).toContain(
      "idx_games_ca_date",
    );
    expect(
      plan("SELECT date_local, COUNT(*) FROM games WHERE is_ca = 0 AND date_local BETWEEN '2026-09-25' AND '2026-10-16' GROUP BY date_local"),
    ).toContain("idx_games_ca_date");
  });

  it("finds the API's fresh-run floor through idx_runs_started over a long run history", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    const ins = db.prepare("INSERT INTO runs (run_id, started_at, finished_at, status, engine) VALUES (?, ?, ?, ?, 'ca-first')");
    // 300 runs older than a week, then 5 inside it; the newest is done.
    for (let i = 1; i <= 300; i++) ins.run(i, hoursAgo(200 + (300 - i) * 17), hoursAgo(200 + (300 - i) * 17), "done");
    for (let i = 301; i <= 305; i++) ins.run(i, hoursAgo(305 - i + 1), hoursAgo(305 - i + 0.5), "done");
    const binds = ["ca-first", FIXED_NOW.toISOString(), 7] as const;
    const row = db.prepare(SERVING_SQL).get(...binds) as { run_id: number; ready: number; fresh: number };
    expect(row).toMatchObject({ run_id: 305, ready: 1, fresh: 301 });
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${SERVING_SQL}`).all(...binds) as { detail: string }[])
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("idx_runs_started");
  });

  it("keeps the first sighting of an undated contest", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(MIGRATION);
    const upsert = db.prepare(
      `INSERT INTO undated_contests (contest_id, form, first_seen_at, last_seen_run) VALUES (?, ?, ?, ?)
       ON CONFLICT(contest_id) DO UPDATE SET form=excluded.form,
         last_seen_run=MAX(undated_contests.last_seen_run, excluded.last_seen_run)`,
    );
    upsert.run("c9", "tba", "2026-11-08T03:05:00.000Z", 80);
    upsert.run("c9", "tba", "2026-11-09T03:05:00.000Z", 81);
    expect(db.prepare("SELECT * FROM undated_contests").get()).toEqual({
      contest_id: "c9", form: "tba", first_seen_at: "2026-11-08T03:05:00.000Z", last_seen_run: 81,
    });
    expect(() => db.prepare("INSERT INTO undated_contests (contest_id) VALUES ('c10')").run()).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Stale CDN edges (2026-09-25): after a MaxPreps deploy, the Fetcher DO's
// edge kept serving the buildId page with the retired id for ~20 minutes,
// so a seed took the dead id and the recovery path re-read it. Unattended
// cron sweeps are the case that matters, so these drive the real scheduled
// handler; makeRoutes serves STALE_BID to any un-busted lookup.

describe("buildId lookups bypass stale CDN edges on the scheduled paths", () => {
  async function fireCron(env: Env, cron: string): Promise<void> {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
    await worker.scheduled({ cron, scheduledTime: Date.now() } as unknown as ScheduledController, env, ctx);
    await Promise.all(pending);
  }

  // Each lookup must be cache-busted and carry the no-cache directives.
  function expectBustedLookups(log: FetchLog, count: number): void {
    const lookups = log.filter((r) => r.url.split("?")[0] === BUILD_ID_SOURCE_URL);
    expect(lookups).toHaveLength(count);
    for (const r of lookups) {
      expect(r.url).toMatch(/\?cb=\d+$/);
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(r.headers.get("pragma")).toBe("no-cache");
    }
    // Data-route fetches carry no cache directives.
    for (const r of log.filter((x) => x.url.includes("/_next/data/"))) {
      expect(r.headers.get("cache-control")).toBeNull();
    }
  }

  it("a cron full sweep seeds with the current buildId", async () => {
    const f = seedBase();
    const log: FetchLog = [];
    // Run 1 finished 8h ago, outside the cron reseed guard, so this seeds.
    await fireCron(makeEnv(f.db, makeRoutes({}), undefined, log), "* 3-4 * * MON");
    expect(run(f.db, 2)!.build_id).toBe(BID);
    // All 54 seed pages were fetched on the current id; none 404'd.
    const done = f.db
      .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND status='done' AND url LIKE ?")
      .get(`%/_next/data/${BID}/%`) as { n: number };
    expect(done.n).toBe(54);
    expect(log.some((r) => r.url.includes(STALE_BID))).toBe(false);
    expectBustedLookups(log, 1);
  });

  it("a cron patch seeds with the current buildId and refreshes records", async () => {
    const f = seedBase();
    const log: FetchLog = [];
    await fireCron(makeEnv(f.db, makeRoutes(baseSchedules(f)), undefined, log), PATCH_CRON);
    const run2 = run(f.db, 2)!;
    expect(run2.status).toBe("patch_done");
    expect(run2.build_id).toBe(BID);
    // Schedule routes only exist under BID, so records prove the fetches hit.
    expect(team(f.db, "ng1").record).toBe("1-0");
    expect(team(f.db, "gr1").record).toBe("0-1");
    expect(log.some((r) => r.url.includes(STALE_BID))).toBe(false);
    expectBustedLookups(log, 1);
  });

  it("a cron tick recovers a run seeded on a stale buildId", async () => {
    const f = seedBase();
    // Run 2 was seeded while the edge was stale: its ranking URLs 404.
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 0, 'ca-first')",
      )
      .run(new Date().toISOString(), STALE_BID);
    const insQueue = f.db.prepare(
      "INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'state', ?, ?)",
    );
    for (const slug of ["ga", "tx", "pa"]) {
      insQueue.run(
        `${ORIGIN}/_next/data/${STALE_BID}/${slug}/football/rankings/1/.json`,
        JSON.stringify({ slug, page: 1 }),
      );
    }
    const log: FetchLog = [];
    await fireCron(makeEnv(f.db, makeRoutes({}), undefined, log), "* 3-4 * * MON");

    expect(run(f.db, 2)!.build_id).toBe(BID);
    const rows = f.db
      .prepare("SELECT url, status, attempts FROM scrape_queue WHERE run_id=2 ORDER BY id")
      .all() as { url: string; status: string; attempts: number }[];
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.url).toContain(`/_next/data/${BID}/`);
      expect(r.status).toBe("pending");
      expect(r.attempts).toBe(0);
    }
    expectBustedLookups(log, 1);
  });

  it("a cron patch tick recovers a patch run seeded on a stale buildId, then drains", async () => {
    const f = seedBase();
    f.db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued) VALUES (2, ?, 'patch_active', ?, 0)",
      )
      .run(new Date().toISOString(), STALE_BID);
    const insQueue = f.db.prepare(
      "INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)",
    );
    for (const id of ["ng1", "gr1", "la1"]) {
      insQueue.run(schedUrl(id).replace(BID, STALE_BID), JSON.stringify({ schoolId: id, name: `Team ${id}` }));
    }
    const log: FetchLog = [];
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)), undefined, log);

    await fireCron(env, PATCH_CRON);
    expect(run(f.db, 2)!.build_id).toBe(BID);
    const rows = f.db
      .prepare("SELECT url, status, attempts FROM scrape_queue WHERE run_id=2 ORDER BY id")
      .all() as { url: string; status: string; attempts: number }[];
    expect(rows.map((r) => r.url)).toEqual(["ng1", "gr1", "la1"].map(schedUrl));
    for (const r of rows) {
      expect(r.status).toBe("pending");
      expect(r.attempts).toBe(0);
    }
    expectBustedLookups(log, 1);

    // The next cron tick drains the rewritten queue on the current id.
    await fireCron(env, PATCH_CRON);
    expect(run(f.db, 2)!.status).toBe("patch_done");
    expect(team(f.db, "ng1").record).toBe("1-0");
    expect(team(f.db, "la1").record).toBe("1-0");
  });
});

// ---------------------------------------------------------------------------
// Shared "Preview made" marks (spec 2026-10-01): PUT /api/marks sets one
// game's mark to an explicit state, GET /api/marks lists a date's marked
// games, and /api/games carries each game's flag. The engine never touches
// the table (see "leave every mark untouched" above).

describe("preview marks API", () => {
  const MARKS = "https://hs-slate.test/api/marks";
  const put = (env: Env, body: unknown, init: RequestInit = {}) =>
    worker.fetch(
      new Request(MARKS, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
        ...init,
      }),
      env,
    );
  const rows = (db: DatabaseSync) => db.prepare("SELECT * FROM preview_marks ORDER BY contest_id").all();
  const get = async (env: Env, query: string) => {
    const res = await worker.fetch(new Request(`${MARKS}${query}`), env);
    return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as Record<string, unknown> };
  };

  it("sets a mark true, then false, keeping one row with the latest state", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    const on = await put(env, { contestId: "g1", made: true });
    expect(on.status).toBe(200);
    expect(on.headers.get("cache-control")).toBe("no-store");
    expect(await on.json()).toEqual({ contestId: "g1", made: true, updatedAt: FIXED_NOW.toISOString() });
    expect(rows(f.db)).toEqual([{ contest_id: "g1", made: 1, updated_at: FIXED_NOW.toISOString() }]);
    const later = new Date(FIXED_NOW.getTime() + 60_000);
    vi.setSystemTime(later);
    const off = await put(env, { contestId: "g1", made: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ contestId: "g1", made: false, updatedAt: later.toISOString() });
    expect(rows(f.db)).toEqual([{ contest_id: "g1", made: 0, updated_at: later.toISOString() }]);
  });

  it("is idempotent: the same state twice is one row in that state", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    for (let i = 0; i < 2; i++) {
      const res = await put(env, { contestId: "g2", made: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ contestId: "g2", made: true });
      expect(rows(f.db)).toEqual([{ contest_id: "g2", made: 1, updated_at: FIXED_NOW.toISOString() }]);
    }
    for (let i = 0; i < 2; i++) {
      const res = await put(env, { contestId: "g2", made: false });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ contestId: "g2", made: false });
      expect(rows(f.db)).toEqual([{ contest_id: "g2", made: 0, updated_at: FIXED_NOW.toISOString() }]);
    }
  });

  it("rejects a contest that is not in games, writing nothing", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    // gNEW is only ever offered in a payload; ids match exactly (G1 is not g1).
    for (const contestId of ["00000000-0000-0000-0000-000000000000", "gNEW", "G1"]) {
      const res = await put(env, { contestId, made: true });
      expect(res.status, contestId).toBe(404);
      expect(await res.json()).toEqual({ error: "unknown contestId" });
    }
    expect(rows(f.db)).toEqual([]);
  });

  it("rejects anything but {contestId: string, made: boolean}, writing nothing", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    const bad: unknown[] = [
      { contestId: "g1", made: "true" },
      { contestId: "g1", made: 1 },
      { contestId: "g1", made: 0 },
      { contestId: "g1", made: null },
      { contestId: "g1", made: [true] },
      { contestId: "g1" },
      { made: true },
      { contestId: 1, made: true },
      { contestId: "", made: true },
      { contestId: "g1' OR 1=1 --", made: true },
      { contestId: "g".repeat(65), made: true },
      [{ contestId: "g1", made: true }],
      "null",
      "true",
      '"g1"',
      "{not json",
      "",
    ];
    for (const body of bad) {
      const res = await put(env, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(rows(f.db)).toEqual([]);
  });

  it("caps the body: a declared length over the cap, or a longer stream, is refused unread", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    // A declared length over the cap is refused without reading a byte, even
    // when the body itself would be small.
    let touched = 0;
    // highWaterMark 0: the stream is pulled only when someone reads it.
    const unread = new ReadableStream<Uint8Array>(
      {
        pull() {
          touched++;
          throw new Error("read");
        },
      },
      { highWaterMark: 0 },
    );
    const declared = await worker.fetch(
      new Request(MARKS, {
        method: "PUT",
        headers: { "content-type": "application/json", "content-length": String(MARK_BODY_MAX + 1) },
        body: unread,
        duplex: "half",
      } as RequestInit),
      env,
    );
    expect(declared.status).toBe(413);
    expect(touched).toBe(0);
    // A 64 KB body streamed with no length header.
    const bytes = new TextEncoder().encode(JSON.stringify({ contestId: "g1", made: true, pad: "x".repeat(65_536) }));
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        const at = pulls++ * 256;
        if (at >= bytes.length) ctl.close();
        else ctl.enqueue(bytes.slice(at, at + 256));
      },
    });
    const res = await put(env, "", { body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    // Reading stopped just past the cap (4 chunks of 256 bytes, plus what
    // the stream pulls ahead), far short of its 257 chunks.
    expect(pulls).toBeLessThan(12);
    expect(rows(f.db)).toEqual([]);
    // Bodies with their true length, as browsers send them, are read: a
    // plain one, and one exactly at the cap.
    const plain = JSON.stringify({ contestId: "g2", made: true });
    const fits = JSON.stringify({ contestId: "g1", made: true, pad: "" });
    const atCap = fits.slice(0, -2) + "x".repeat(MARK_BODY_MAX - fits.length) + '"}';
    expect(new TextEncoder().encode(atCap).length).toBe(MARK_BODY_MAX);
    for (const body of [plain, atCap]) {
      const res = await put(env, body, {
        headers: { "content-type": "application/json", "content-length": String(new TextEncoder().encode(body).length) },
      });
      expect(res.status).toBe(200);
    }
    expect(rows(f.db)).toMatchObject([{ contest_id: "g1", made: 1 }, { contest_id: "g2", made: 1 }]);
  });

  it("requires a JSON content type, and answers only GET and PUT", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    const body = JSON.stringify({ contestId: "g1", made: true });
    for (const type of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
      "application/jsonp",
      "application/json-patch+json",
      // A CORS-safelisted type with application/json only as a parameter.
      "text/plain;application/json",
      "text/plain; x=application/json",
    ]) {
      expect((await put(env, body, { headers: { "content-type": type } })).status, type).toBe(415);
    }
    expect(rows(f.db)).toEqual([]);
    expect((await put(env, body, { headers: { "content-type": "application/json; charset=utf-8" } })).status).toBe(200);
    for (const method of ["POST", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await worker.fetch(
        new Request(MARKS, {
          method,
          headers: { "content-type": "application/json" },
          body: method === "OPTIONS" ? undefined : JSON.stringify({ contestId: "g1", made: false }),
        }),
        env,
      );
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, PUT");
    }
    expect(rows(f.db)).toMatchObject([{ contest_id: "g1", made: 1 }]);
  });

  it("lists a date's checked and cleared games for the poll, and only that date's", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    expect(await get(env, `?date=${f.d1}`)).toEqual({ status: 200, cache: "no-store", body: { date: f.d1, made: [], unmade: [] } });
    for (const [id, made] of [["g3", true], ["g1", true], ["g2", true], ["g1", false]] as const) {
      expect((await put(env, { contestId: id, made })).status).toBe(200);
    }
    // Checked and cleared games both report; a never-marked game in neither.
    expect((await get(env, `?date=${f.d1}`)).body).toEqual({ date: f.d1, made: ["g3"], unmade: ["g1"] });
    expect((await get(env, `?date=${f.d2}`)).body).toEqual({ date: f.d2, made: ["g2"], unmade: [] });
    for (const q of ["", "?date=", "?date=2026-8-1", "?date=today"]) {
      const r = await get(env, q);
      expect(r.status, q).toBe(400);
      expect(r.cache).toBe("no-store");
    }
  });

  it("the poll query walks the marks, not the date's games", () => {
    const f = seedBase();
    const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${MARKS_ON_DATE_SQL}`).all(f.d1) as { detail: string }[];
    expect(plan[0].detail).toMatch(/^SCAN m\b/);
    expect(plan[1].detail).toMatch(/^SEARCH g USING (INDEX sqlite_autoindex_games_1|PRIMARY KEY) \(contest_id=\?\)/);
  });

  it("carries each game's flag in /api/games, and leaves the board's lists and counts as they were", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    type List = { games: ({ contestId: string; made: boolean } & Record<string, unknown>)[] };
    const list = async (scope: string) => (await bodyOf(await apiGames(env, f.d1, scope))) as List;
    const flags = (r: List) => r.games.map((g) => [g.contestId, g.made]);
    const strip = (r: List) => ({ ...r, games: r.games.map(({ made: _made, ...g }) => g) });
    const natlBefore = await list("natl");
    const caBefore = await list("ca");
    const datesBefore = await bodyOf(await apiDates(env, f.d2, f.d1));
    expect(flags(natlBefore)).toEqual([["g1", false]]);
    expect(flags(caBefore)).toEqual([["g3", false]]);

    for (const [id, made] of [["g1", true], ["g3", true], ["g3", false]] as const) {
      expect((await put(env, { contestId: id, made })).status).toBe(200);
    }
    const natlAfter = await list("natl");
    const caAfter = await list("ca");
    expect(flags(natlAfter)).toEqual([["g1", true]]);
    expect(flags(caAfter)).toEqual([["g3", false]]);
    // Only the flag differs: same games, order and fields; same counts.
    expect(strip(natlAfter)).toEqual(strip(natlBefore));
    expect(strip(caAfter)).toEqual(strip(caBefore));
    expect(await bodyOf(await apiDates(env, f.d2, f.d1))).toEqual(datesBefore);
    // Through the worker's routing, as the frontend calls it.
    const routed = await worker.fetch(new Request(`https://hs-slate.test/api/games?date=${f.d1}&scope=natl`), env);
    expect(((await routed.json()) as List).games.map((g) => g.made)).toEqual([true]);
  });

  it("keeps the board up without migration 0005: lists come unmarked, counts unchanged", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    expect((await put(env, { contestId: "g1", made: true })).status).toBe(200);
    const natl = await bodyOf(await apiGames(env, f.d1, "natl"));
    const ca = await bodyOf(await apiGames(env, f.d1, "ca"));
    const dates = await bodyOf(await apiDates(env, f.d2, f.d1));
    f.db.exec("DROP TABLE preview_marks");
    const unmark = (r: Record<string, unknown>) => ({
      ...r,
      games: (r.games as Record<string, unknown>[]).map((g) => ({ ...g, made: false })),
    });
    const routed = await worker.fetch(new Request(`https://hs-slate.test/api/games?date=${f.d1}&scope=natl`), env);
    expect(routed.status).toBe(200);
    expect(await routed.json()).toEqual(unmark(natl));
    expect(await bodyOf(await apiGames(env, f.d1, "ca"))).toEqual(unmark(ca));
    expect(await bodyOf(await apiDates(env, f.d2, f.d1))).toEqual(dates);
  });

  it("falls back only for a missing marks table: any other error in the marked query still surfaces", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}));
    expect((await put(env, { contestId: "g1", made: true })).status).toBe(200);
    // The marked query alone breaks (the unmarked one would work): it must
    // fail, never answer with every game unchecked.
    f.db.exec("ALTER TABLE preview_marks RENAME COLUMN made TO made_away");
    await expect(apiGames(env, f.d1, "natl")).rejects.toThrow(/no such column: pm.made/);
    await expect(apiGames(env, f.d1, "ca")).rejects.toThrow(/no such column: pm.made/);
  });

  it("keeps the admin endpoints behind the key", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes({}), "test-key");
    for (const path of ["/admin/status", "/admin/run", "/admin/run?mode=patch", "/admin/alert-test"]) {
      expect((await worker.fetch(new Request(`https://hs-slate.test${path}`), env)).status, path).toBe(401);
      const sep = path.includes("?") ? "&" : "?";
      expect((await worker.fetch(new Request(`https://hs-slate.test${path}${sep}key=wrong`), env)).status, path).toBe(401);
    }
    expect((await worker.fetch(new Request("https://hs-slate.test/admin/status?key=test-key"), env)).status).toBe(200);
    // No rejected request seeded a run.
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Upstream duplicates and the shared Hide (spec 2026-12-12, migration 0007).

describe("duplicate flag and hides API", () => {
  const HIDES = "https://hs-slate.test/api/hides";
  const put = (env: Env, body: unknown) =>
    worker.fetch(
      new Request(HIDES, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
    );
  type DupGame = { contestId: string; duplicate: Record<string, unknown> | null };
  const ca = async (env: Env, d: string) =>
    ((await bodyOf(await apiGames(env, d, "ca"))).games as DupGame[]);

  // ut1 plays twice on d1: g3 against kx1 (whose last earlier game is 3
  // days before) and g5 against idle1 (11 days before), as San Gabriel did
  // against two Alhambras on 2026-12-12.
  function seedDup() {
    const f = seedBase();
    const ins = f.db.prepare(
      `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                          venue_city, venue_state, status, matchup_score, is_ca, last_seen_run)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'City', 'CA', 'Scheduled', 40.0, ?, 1)`,
    );
    ins.run("g5", f.d1, `${f.d1}T19:30:00`, `${f.d1}T22:30:00-04:00`, "idle1", "ut1", 1);
    const p = addDays(f.d1, -3);
    ins.run("p1", p, `${p}T19:30:00`, `${p}T22:30:00-04:00`, "ng1", "kx1", 0);
    return f;
  }

  it("flags both games of a team's same-day pair and guesses the real one from the opponents' last games", async () => {
    const f = seedDup();
    const env = makeEnv(f.db, makeRoutes({}));
    const games = await ca(env, f.d1);
    const by = Object.fromEntries(games.map((g) => [g.contestId, g.duplicate]));
    expect(by.g3).toMatchObject({ team: "Team ut1", others: ["g5"], likely: true });
    expect(by.g5).toMatchObject({ team: "Team ut1", others: ["g3"], likely: false });
    expect(String(by.g3?.reason)).toMatch(/Team kx1 \(City\) last played/);
  });

  it("makes no guess when the opponents' last games are close and records do not separate them", async () => {
    const f = seedDup();
    f.db.prepare("UPDATE games SET date_local = ? WHERE contest_id = 'g4'").run(addDays(f.d1, -5));
    const env = makeEnv(f.db, makeRoutes({}));
    const games = await ca(env, f.d1);
    expect(games.find((g) => g.contestId === "g5")?.duplicate).toMatchObject({ likely: null, reason: "" });
  });

  it("hides a game for good: the list leaves it out, and the pair's flag clears; undo restores it", async () => {
    const f = seedDup();
    const env = makeEnv(f.db, makeRoutes({}));
    const res = await put(env, { contestId: "g5", hidden: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ contestId: "g5", hidden: true, updatedAt: FIXED_NOW.toISOString() });
    let games = await ca(env, f.d1);
    expect(games.map((g) => g.contestId)).not.toContain("g5");
    expect(games.find((g) => g.contestId === "g3")?.duplicate).toBeNull();
    // Undo puts it back.
    expect((await put(env, { contestId: "g5", hidden: false })).status).toBe(200);
    games = await ca(env, f.d1);
    expect(games.map((g) => g.contestId)).toContain("g5");
  });

  it("refuses unknown games and bad bodies", async () => {
    const f = seedDup();
    const env = makeEnv(f.db, makeRoutes({}));
    expect((await put(env, { contestId: "nope", hidden: true })).status).toBe(404);
    expect((await put(env, { contestId: "g5", hidden: "yes" })).status).toBe(400);
    expect((await worker.fetch(new Request(HIDES), env)).status).toBe(405);
  });

  it("keeps the board up without migration 0007: nothing hidden, hides answer 503", async () => {
    const f = seedDup();
    const env = makeEnv(f.db, makeRoutes({}));
    f.db.exec("DROP TABLE game_hides");
    expect((await ca(env, f.d1)).map((g) => g.contestId)).toContain("g5");
    expect((await put(env, { contestId: "g5", hidden: true })).status).toBe(503);
  });

  it("no engine module names game_hides; only the read API does", () => {
    const srcDir = join(HERE, "..", "src");
    const naming = readdirSync(srcDir).filter((file) => readFileSync(join(srcDir, file), "utf8").includes("game_hides"));
    expect(naming).toEqual(["api.ts"]);
  });
});
