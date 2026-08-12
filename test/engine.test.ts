// Integration tests for the queue engine's patch path, run against a real
// SQLite database (node:sqlite) behind a minimal D1 adapter and a fake
// Fetcher DO. These exist chiefly as regressions for the board-visibility
// invariants: a patch run must never reach status 'done', the read API's
// latest-done-run selection must ignore patch runs, and the patch path must
// never write games rows (or anything else beyond teams.record/updated_at).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiDates, apiGames } from "../src/api";
import { patchTick, tick, type Env } from "../src/engine";
import { BUILD_ID_SOURCE_URL, ORIGIN } from "../src/scrape";
import { addDays, todayEt } from "../src/util";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATION = readFileSync(join(HERE, "..", "migrations", "0001_init.sql"), "utf8");

// The engine reads the clock itself (todayEt for the default seed window,
// Date.now for sweeps and claims), so the suite pins time to a fixed midday
// ET instant. Otherwise a run straddling ET midnight would compute a
// different "yesterday" in the fixture than in patchTick and flake.
const FIXED_NOW = new Date("2026-08-12T16:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
});
afterEach(() => {
  vi.useRealTimers();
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

type RouteResult = { status: number; body: string };
type Routes = (url: string) => RouteResult;

function makeEnv(db: DatabaseSync, routes: Routes): Env {
  return {
    DB: new FakeD1(db) as unknown as D1Database,
    FETCHER: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (proxyUrl: string) => {
          const target = new URL(proxyUrl).searchParams.get("url") ?? "";
          const r = routes(target);
          return new Response(r.body, { status: r.status });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
}

const BID = "bid-fresh-1";
const teamUrl = (id: string) => `${ORIGIN}/xx/city/${id}/football/`;
const schedUrl = (id: string) => `${ORIGIN}/_next/data/${BID}/xx/city/${id}/football/schedule/.json`;

const EMPTY_RANKINGS = JSON.stringify({
  pageProps: { rankingsListData: { rankings: [], totalCount: 0 } },
});

function makeRoutes(schedules: Record<string, RouteResult>): Routes {
  return (url) => {
    if (url === BUILD_ID_SOURCE_URL) {
      return { status: 200, body: `<script>{"buildId":"${BID}","x":1}</script>` };
    }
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
    `INSERT INTO runs (run_id, started_at, finished_at, status, build_id, schedules_enqueued, pages, notes)
     VALUES (1, ?, ?, 'done', 'bid-old', 7, 118, 'failed items: 0')`,
  ).run(run1Iso, run1Iso);
  const insTeam = db.prepare(
    `INSERT INTO teams (school_id, name, city, state, state_rank, rating, record, team_url, mascot_url, tracked_run, updated_at)
     VALUES (?, ?, 'City', 'GA', 1, 50.0, '0-0', ?, NULL, ?, ?)`,
  );
  for (const id of [...PATCHED, "idle1"]) insTeam.run(id, `Team ${id}`, teamUrl(id), 1, OLD_ISO);
  db.prepare(
    "INSERT INTO teams (school_id, name, team_url, tracked_run, updated_at) VALUES ('ut1', 'Team ut1', ?, NULL, ?)",
  ).run(teamUrl("ut1"), OLD_ISO);
  const insGame = db.prepare(
    `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                        venue_city, venue_state, box_url, status, matchup_score, last_seen_run)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'City', 'GA', NULL, 'Scheduled', 50.0, 1)`,
  );
  const kick = (d: string) => [`${d}T19:30:00`, `${d}T19:30:00-04:00`];
  insGame.run("g1", d1, ...kick(d1), "ng1", "gr1");
  insGame.run("g2", d2, ...kick(d2), "la1", "sg1");
  // Tracked kx1 seeds even though its opponent is untracked; ut1 must not.
  insGame.run("g3", d1, ...kick(d1), "ut1", "kx1");
  // idle1's only game sits outside the window, so idle1 must not seed.
  insGame.run("g4", addDays(d2, -10), ...kick(addDays(d2, -10)), "idle1", "kx1");
  return { db, d1, d2 };
}

// Schedule payloads for every patched team. ng1's page carries a brand-new
// contest against brand9, a school that does not exist in teams (so any
// teamsSeen insert regression materializes as a new row), and la1's
// re-lists g2 with a shifted kickoff: a compliant patch ignores all of it.
// kx1's page has no parseable record.
function baseSchedules(f: Fixture): Record<string, RouteResult> {
  return {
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
    expect(report.processed).toBe(5);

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
    // No harvestable record: kx1 completes without a write.
    expect(team(f.db, "kx1").record).toBe("0-0");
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

    // The queue held exactly the five patched teams, all settled done.
    const q = f.db
      .prepare("SELECT kind, status, COUNT(*) AS n FROM scrape_queue WHERE run_id=2 GROUP BY kind, status")
      .all() as { kind: string; status: string; n: number }[];
    expect(q).toEqual([{ kind: "patch", status: "done", n: 5 }]);
  });

  it("keeps the read API on the last done full run (latestDoneRunId ignores patch runs)", async () => {
    const f = seedBase();
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    await patchTick(env, "admin");

    const games = await bodyOf(await apiGames(env, f.d1));
    expect(games.runId).toBe(1);
    const gameRows = games.games as { home: { record: string }; away: { record: string } }[];
    expect(gameRows).toHaveLength(1); // g1 only: g3 has an untracked side
    expect(gameRows[0].home.record).toBe("1-0");
    expect(gameRows[0].away.record).toBe("0-1");

    const dates = await bodyOf(await apiDates(env, f.d2, f.d1));
    expect(dates.runId).toBe(1);
    expect(dates.dates).toEqual({ [f.d1]: 1, [f.d2]: 1 });
  });

  it("honors explicit seed dates from the admin trigger", async () => {
    const f = seedBase({ d1: "2026-09-04", d2: "2026-09-03" });
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const report = await patchTick(env, "admin", ["2026-09-04"]);
    expect(report.state).toBe("done");
    // Only the d1 games seed: ng1, gr1, kx1.
    const seeded = f.db
      .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=2 AND kind='patch'")
      .get() as { n: number };
    expect(seeded.n).toBe(3);
    expect(team(f.db, "ng1").record).toBe("1-0");
    expect(team(f.db, "la1").record).toBe("0-0");
  });

  it("creates nothing when no tracked team played in the window", async () => {
    const f = seedBase({ d1: "2026-09-04", d2: "2026-09-03" });
    const env = makeEnv(f.db, makeRoutes(baseSchedules(f)));
    const report = await patchTick(env, "admin", ["2001-01-01"]);
    expect(report.state).toBe("idle");
    expect(report.note).toContain("no tracked teams played");
    const runs = f.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number };
    expect(runs.n).toBe(1);
    const queue = f.db.prepare("SELECT COUNT(*) AS n FROM scrape_queue").get() as { n: number };
    expect(queue.n).toBe(0);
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
    // it fails on the tracked floor; only the hygiene behavior matters here.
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
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (2, ?, 'active', 'bid-old')")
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
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (2, ?, 'active', 'bid-old')")
      .run(hoursAgo(4));
    f.db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (3, ?, 'patch_active', 'bid-old')")
      .run(hoursAgo(4));
    const report = await patchTick(env, "cron");
    expect(run(f.db, 3)?.status).toBe("patch_failed");
    expect(run(f.db, 3)?.notes).toBe("patch timed out");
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
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (2, ?, 'active', 'bid-old')")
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
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (2, ?, 'active', 'bid-old')")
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
    expect(run(f.db, 2)?.notes).toBe("superseded by a newer completed run");
    // The fixture's teams are tracked by run 1 only, so relative to run 3
    // nothing qualifies and the tick idles instead of reseeding.
    expect(report.state).toBe("idle");
  });
});
