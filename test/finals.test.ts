// Final scores, storage side (spec 2026-11-07; src/finals.ts): the harvest
// every sweep and patch runs on the payloads it parses (on the real
// payloads of fixtures/RECON.md's 2026-11-07 addendum), the rule that a
// stored final is never replaced by nothing, and the hourly finals check:
// its schedule (12 hours after kickoff, then every 6 hours, 9 checks), the
// 7:00 PM assumption for a time-TBA kickoff, deleted and off-board games,
// deferral to live runs (only while a tick works them), the circuit
// breaker, its lease and the log's housekeeping, the set cover and its page
// cap, the cache buster, the buildId re-resolve and the other team's page
// for a game whose page is gone, the national cut, and that it writes
// nothing but game_finals and finals_log. Last, the harvest's timing: a
// final stamped when it is written, and never taken back by an older read.
// The button, the "Final made" marks and the read API are in
// test/finals-api.test.ts.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FINALS_META_SQL, apiFinalMarks, apiGames, apiSetFinalMark, effectiveKickoffMs } from "../src/api";
import { LIMITS, patchTick, tick, type Env } from "../src/engine";
import {
  FIRST_CHECK_MS,
  KNOWN_BUILD_ID_SQL,
  LAST_CHECK_MS,
  LEASE_MS,
  LOG_KEEP_MS,
  MAX_CHECKS,
  MAX_PAGES,
  RETRY_MS,
  RETRY_SLACK_MS,
  coverTeams,
  fetchFinal,
  finalsHarvest,
  finalsTick,
  type DueGame,
} from "../src/finals";
import { parseSchedule, seasonWindow, type ContestResult } from "../src/scrape";
import {
  BID,
  STALE_BID,
  addGame,
  addRun,
  addTeam,
  board,
  bodyOf,
  contestTuple,
  finalRow,
  finalRows,
  finalTuple,
  fixture,
  game,
  logRows,
  logWrites,
  makeEnv,
  makeRoutes,
  newDb,
  schedPath,
  scheduleFetches,
  schedulePayload,
  seedFromPayload,
  snapshot,
  teamUrl,
  type RouteResult,
} from "./finals-world";

// Saturday 2026-11-07, 10:00 AM PST: the morning after a Friday slate.
const FIXED_NOW = new Date("2026-11-07T18:00:00.000Z");
const H = 3600 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
// Friday 2026-11-06, 7:00 PM PST, as a UTC instant: kickoff of the games below.
const K = Date.parse("2026-11-07T03:00:00.000Z");

const PROD_LIMITS = { ...LIMITS };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
  // The production floors would fail every small synthetic sweep.
  Object.assign(LIMITS, { caFloor: 0, poolFloorShare: 0, poolSize: null });
});
afterEach(() => {
  vi.useRealTimers();
  Object.assign(LIMITS, PROD_LIMITS);
});

// Real school ids from the fixtures.
const ID = {
  materDei: "2b6b45d3-4465-4750-ba48-a273b674e37c",
  stJohnBosco: "229cf8e5-737c-418e-8f4e-f3ac3d566af4",
  buchanan: "54ef2b21-237c-4544-804f-af1d8e056c2b",
  goldenWest: "e9bf89d7-9117-487d-a272-8176fb7d0bbb",
  gahr: "bfee28fb-b0e5-4eb3-86f5-d89e57191cbf",
  valleyChristian: "ed4250e7-f247-417a-b94e-3067163f2d90",
  jamesLick: "f0fce34f-ad2a-43af-9d22-3672ae34f237",
  jefferson: "c88b0d9e-48e6-4dc5-86b0-274410c5823a",
  gunn: "bc239f20-79b3-42db-a2f0-0a8ec0ec0821",
  ayala: "a043c498-a9f5-4cf1-aaf0-9dffb641ec11",
};
const C = {
  // St. John Bosco 35 at Mater Dei 36, listed by both teams' payloads.
  boscoAtMaterDei: "465916c3-0ffe-4bd9-a3fb-fd87e32a4993",
  // Golden West W 27 at Buchanan L 63: Buchanan's forfeit, applied after play.
  goldenWestAtBuchanan: "12acffc3-540a-4a79-826d-7f62526a2168",
  // Valley Christian T 35 at Gahr T 35.
  tie: "dfd05fc0-bc5a-44a0-8b48-a7adab250629",
  // James Lick 0 at Jefferson 2, a forfeit with no flag; 0 at Gunn 2, flagged.
  unflagged: "595e9d5f-f244-45f9-bb8e-bd97a3c693d2",
  flagged: "ff20e1b9-a280-40f4-ae03-9182530b31f5",
  // Deleted, with a phantom Ayala W 60, St. John Bosco L 59.
  phantom: "51091a64-9199-44ec-9519-8f875838526b",
  // Mater Dei's Nov 13 playoff game, Pregame.
  playoff: "c2370397-f001-4b1c-b869-1b2ff7484660",
};
const FILES: Record<string, string> = {
  [ID.materDei]: "schedule-ca-mater-dei.json",
  [ID.stJohnBosco]: "schedule-ca-st-john-bosco.json",
  [ID.buchanan]: "schedule-ca-buchanan.json",
  [ID.gahr]: "schedule-ca-gahr.json",
  [ID.jamesLick]: "schedule-ca-james-lick.json",
};

type Payload = { pageProps: { contests: unknown[][] } };
const load = (owner: string): Payload => structuredClone(fixture(FILES[owner])) as Payload;
const asRoute = (p: unknown): RouteResult => ({ status: 200, body: JSON.stringify(p) });
const contestOf = (p: Payload, id: string) => {
  const c = p.pageProps.contests.find((x) => x[1] === id);
  if (!c) throw new Error(`contest ${id} not in payload`);
  return c;
};
const SEASON = seasonWindow("2026-11-07");
const resultsOf = (p: unknown): ContestResult[] => parseSchedule(p, SEASON).results;

// ---------------------------------------------------------------------------
// The harvest statement

describe("finalsHarvest", () => {
  function harvestDb() {
    const db = newDb();
    addRun(db, 1, "done", "2026-11-05T19:00:00.000Z");
    const ids = seedFromPayload(db, load(ID.materDei), [ID.materDei]);
    return { db, ids, d1: makeEnv(db, makeRoutes({})).DB };
  }
  const run = (d1: D1Database, results: ContestResult[], at: string) => finalsHarvest(d1, results, at)?.run();

  it("stores every final of a real payload whose contest is in games, keyed by school id, in one statement", async () => {
    const { db, d1 } = harvestDb();
    const results = resultsOf(load(ID.materDei));
    const stmt = finalsHarvest(d1, results, FIXED_NOW.toISOString());
    expect(stmt).not.toBeNull();
    await stmt!.run();
    const rows = finalRows(db);
    // The 10 finals; the 2 deleted Middlesboro rows and the Pregame playoff game write nothing.
    expect(rows).toHaveLength(10);
    expect(finalRow(db, C.boscoAtMaterDei)).toEqual({
      contest_id: C.boscoAtMaterDei, final: 1,
      away_id: ID.stJohnBosco, away_score: 35, home_id: ID.materDei, home_score: 36,
      winner_id: ID.materDei, forfeit_id: null, fetched_at: FIXED_NOW.toISOString(),
      attempts: 0, next_check_at: null, stop_reason: null,
    });
    expect(finalRow(db, C.playoff)).toBeUndefined();
  });

  it("returns no statement for a payload without a final, and skips contests not in games", async () => {
    const { db, d1 } = harvestDb();
    const pregameOnly = resultsOf(load(ID.materDei)).filter((r) => !r.final);
    expect(pregameOnly.length).toBeGreaterThan(0);
    expect(finalsHarvest(d1, pregameOnly, FIXED_NOW.toISOString())).toBeNull();
    // A final of a contest no payload stored (Gahr's tie) is not written.
    await run(d1, resultsOf(fixture("schedule-ca-gahr.json")), FIXED_NOW.toISOString());
    expect(finalRow(db, C.tie)).toBeUndefined();
    expect(finalRows(db)).toEqual([]);
  });

  it("never writes a dead contest's junk result: the phantom 60-59 stays out", async () => {
    const db = newDb();
    seedFromPayload(db, fixture("schedule-ca-st-john-bosco.json"), [ID.stJohnBosco]);
    // Even with a games row for it, as an old adoption would have left.
    addGame(db, { id: C.phantom, home: ID.stJohnBosco, away: ID.ayala, date: "2026-09-05" });
    const d1 = makeEnv(db, makeRoutes({})).DB;
    await run(d1, resultsOf(fixture("schedule-ca-st-john-bosco.json")), FIXED_NOW.toISOString());
    expect(finalRow(db, C.phantom)).toBeUndefined();
    expect(finalRow(db, C.boscoAtMaterDei)).toMatchObject({ away_score: 35, home_score: 36 });
    // The harvest's own guard, whatever a parser hands it: a dead result is
    // never written, even one carrying a final.
    const junk = { awayId: ID.ayala, awayScore: 60, homeId: ID.stJohnBosco, homeScore: 59, winnerId: ID.ayala, forfeitId: null };
    expect(finalsHarvest(d1, [{ contestId: C.phantom, state: 1, dead: true, final: junk }], FIXED_NOW.toISOString())).toBeNull();
  });

  it("writes nothing for the same final again, nor for a pure home/away swap with the same points per team", async () => {
    const { db, d1 } = harvestDb();
    await run(d1, resultsOf(load(ID.materDei)), FIXED_NOW.toISOString());
    const before = finalRows(db);
    const writes = logWrites(db, ["game_finals"]);
    // The same payload an hour later, and St. John Bosco's own copy.
    await run(d1, resultsOf(load(ID.materDei)), iso(FIXED_NOW.getTime() + H));
    await run(d1, resultsOf(fixture("schedule-ca-st-john-bosco.json")), iso(FIXED_NOW.getTime() + H));
    // Mater Dei's copy with home and away turned around (t[11] swapped).
    const swapped = load(ID.materDei);
    const teams = contestOf(swapped, C.boscoAtMaterDei)[0] as unknown[][];
    [teams[0][11], teams[1][11]] = [teams[1][11], teams[0][11]];
    const swappedResult = resultsOf(swapped).find((r) => r.contestId === C.boscoAtMaterDei)!;
    expect(swappedResult.final).toMatchObject({ homeId: ID.stJohnBosco, homeScore: 35, awayId: ID.materDei, awayScore: 36 });
    await run(d1, [swappedResult], iso(FIXED_NOW.getTime() + 2 * H));
    expect(writes().filter((w) => w.id === C.boscoAtMaterDei)).toEqual([]);
    expect(finalRows(db)).toEqual(before);
  });

  it("replaces a final with a different one (a correction), restamping fetched_at and keeping attempts", async () => {
    const { db, d1 } = harvestDb();
    // A game the check looked at 3 times before MaxPreps posted a final.
    db.prepare("INSERT INTO game_finals (contest_id, final, attempts, next_check_at) VALUES (?, 0, 3, ?)").run(
      C.boscoAtMaterDei, iso(K + H),
    );
    await run(d1, resultsOf(load(ID.materDei)), FIXED_NOW.toISOString());
    expect(finalRow(db, C.boscoAtMaterDei)).toMatchObject({ final: 1, attempts: 3, next_check_at: null, stop_reason: null });
    const corrected = (mutate: (teams: unknown[][]) => void) => {
      const p = load(ID.materDei);
      mutate(contestOf(p, C.boscoAtMaterDei)[0] as unknown[][]);
      return resultsOf(p).filter((r) => r.contestId === C.boscoAtMaterDei);
    };
    // The points change (Mater Dei is c[0][1] in this payload).
    const at1 = iso(FIXED_NOW.getTime() + H);
    await run(d1, corrected((t) => { t[1][6] = 37; }), at1);
    expect(finalRow(db, C.boscoAtMaterDei)).toMatchObject({ home_score: 37, away_score: 35, fetched_at: at1, attempts: 3 });
    // Only the forfeit flag changes: a correction too.
    const at2 = iso(FIXED_NOW.getTime() + 2 * H);
    await run(d1, corrected((t) => { t[1][6] = 37; t[0][8] = true; }), at2);
    expect(finalRow(db, C.boscoAtMaterDei)).toMatchObject({ forfeit_id: ID.stJohnBosco, fetched_at: at2 });
    // Only the winner changes (an overturned result keeps its points).
    const at3 = iso(FIXED_NOW.getTime() + 3 * H);
    await run(d1, corrected((t) => { t[1][6] = 37; t[0][8] = true; t[0][5] = "W"; t[1][5] = "L"; }), at3);
    expect(finalRow(db, C.boscoAtMaterDei)).toMatchObject({ winner_id: ID.stJohnBosco, fetched_at: at3 });
  });

  it("leaves a stored final as it is when the game is later pregame, live, unscored, deleted or missing", async () => {
    const { db, d1 } = harvestDb();
    await run(d1, resultsOf(load(ID.materDei)), FIXED_NOW.toISOString());
    const before = finalRow(db, C.boscoAtMaterDei);
    const later = iso(FIXED_NOW.getTime() + H);
    for (const [state, deleted] of [[2, false], [3, false], [5, false], [1, true]] as const) {
      const p = load(ID.materDei);
      const c = contestOf(p, C.boscoAtMaterDei);
      c[15] = state;
      c[3] = deleted;
      if (state !== 1) c[4] = false;
      for (const t of c[0] as unknown[][]) [t[5], t[6]] = [null, null];
      const r = resultsOf(p).find((x) => x.contestId === C.boscoAtMaterDei)!;
      expect(r.final).toBeNull();
      await run(d1, resultsOf(p), later);
      expect(finalRow(db, C.boscoAtMaterDei), `state ${state}`).toEqual(before);
    }
    const missing = load(ID.materDei);
    missing.pageProps.contests = missing.pageProps.contests.filter((x) => x[1] !== C.boscoAtMaterDei);
    await run(d1, resultsOf(missing), later);
    expect(finalRow(db, C.boscoAtMaterDei)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// The harvest in the engine: a full sweep's schedule and enrichment pages
// and a patch's pages, on real payloads.

describe("the harvest in sweeps and patches", () => {
  const OWNERS = [ID.materDei, ID.stJohnBosco, ID.buchanan, ID.jamesLick];

  function sweepWorld() {
    const db = newDb();
    addRun(db, 1, "done", "2026-11-05T19:00:00.000Z");
    const pages: Record<string, RouteResult> = {};
    for (const o of OWNERS) {
      addTeam(db, o);
      pages[schedPath(o)] = asRoute(load(o));
    }
    // Gahr comes as an enrichment page; its tie is a game a California
    // team's payload stored.
    addTeam(db, ID.gahr);
    addTeam(db, ID.valleyChristian);
    pages[schedPath(ID.gahr)] = asRoute(fixture("schedule-ca-gahr.json"));
    addGame(db, { id: C.tie, home: ID.gahr, away: ID.valleyChristian, date: "2026-08-21" });
    const env = makeEnv(db, makeRoutes(pages));
    return { db, env, pages };
  }

  // A full run in its schedule stage over the given pages, driven to done.
  async function sweep(db: DatabaseSync, env: Env, runId: number, items: [string, "sched" | "enrich"][]) {
    db.prepare(
      "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (?, ?, 'active', ?, ?, 'ca-first')",
    ).run(runId, new Date().toISOString(), BID, items.length);
    const ins = db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (?, ?, ?, ?)");
    for (const [id, kind] of items) ins.run(runId, kind, schedPath(id), JSON.stringify({ schoolId: id, name: id }));
    for (let i = 0; i < 20; i++) {
      const r = await tick(env, "admin");
      if (r.state === "done" || r.state === "failed") return r;
    }
    throw new Error("sweep did not finish");
  }

  // Every distinct final of these payloads whose contest the sweep stored.
  const expectedFinals = (db: DatabaseSync, payloads: unknown[]) => {
    const games = new Set((db.prepare("SELECT contest_id FROM games").all() as { contest_id: string }[]).map((r) => r.contest_id));
    const ids = new Set<string>();
    for (const p of payloads) for (const r of resultsOf(p)) if (r.final && games.has(r.contestId)) ids.add(r.contestId);
    return [...ids].sort();
  };

  it("a full sweep stores the finals of every schedule and enrichment page, once each, in the batch that stores the games", async () => {
    const { db, env } = sweepWorld();
    const writes = logWrites(db, ["game_finals"]);
    const report = await sweep(db, env, 2, [...OWNERS.map((o) => [o, "sched"] as [string, "sched"]), [ID.gahr, "enrich"]]);
    expect(report.state).toBe("done");
    const want = expectedFinals(db, [...OWNERS.map(load), fixture("schedule-ca-gahr.json")]);
    expect(want.length).toBeGreaterThan(30);
    expect(finalRows(db).map((r) => r.contest_id)).toEqual(want);
    // One insert per final: the game both Mater Dei and St. John Bosco list
    // is not written again by the second payload.
    expect(writes().filter((w) => w.op !== "insert")).toEqual([]);
    expect(writes().filter((w) => w.id === C.boscoAtMaterDei)).toHaveLength(1);
    const at = FIXED_NOW.toISOString();
    expect(finalRow(db, C.boscoAtMaterDei)).toMatchObject({ away_id: ID.stJohnBosco, away_score: 35, home_id: ID.materDei, home_score: 36, winner_id: ID.materDei, forfeit_id: null, fetched_at: at });
    // The forfeit won with fewer points, the tie (from the enrichment page),
    // and the flagged and unflagged 2-0 forfeits.
    expect(finalRow(db, C.goldenWestAtBuchanan)).toMatchObject({ away_id: ID.goldenWest, away_score: 27, home_score: 63, winner_id: ID.goldenWest, forfeit_id: ID.buchanan });
    expect(finalRow(db, C.tie)).toMatchObject({ away_score: 35, home_score: 35, winner_id: null, forfeit_id: null });
    expect(finalRow(db, C.unflagged)).toMatchObject({ away_id: ID.jamesLick, away_score: 0, home_id: ID.jefferson, home_score: 2, winner_id: ID.jefferson, forfeit_id: null });
    expect(finalRow(db, C.flagged)).toMatchObject({ home_id: ID.gunn, home_score: 2, forfeit_id: ID.jamesLick });
    expect(finalRow(db, C.phantom)).toBeUndefined();
    // And the board shows it, on the board's own teams.
    db.prepare("UPDATE games SET is_ca = 1 WHERE contest_id = ?").run(C.boscoAtMaterDei);
    const list = (await bodyOf(await apiGames(env, "2026-10-30", "ca"))) as { games: { contestId: string; final: unknown }[] };
    expect(list.games.find((g) => g.contestId === C.boscoAtMaterDei)?.final).toEqual({ away: 35, home: 36, winner: "home", forfeit: null, at });
  });

  it("a later sweep that sees the game pregame or deleted, or no longer at all, leaves its final, and the game leaving the board does too", async () => {
    const { db, env, pages } = sweepWorld();
    await sweep(db, env, 2, OWNERS.map((o) => [o, "sched"]));
    const before = finalRows(db);
    const writes = logWrites(db, ["game_finals"]);
    // Run 3: Mater Dei's copy pregame, St. John Bosco's deleted.
    const md = load(ID.materDei);
    const mdc = contestOf(md, C.boscoAtMaterDei);
    [mdc[15], mdc[4]] = [2, false];
    for (const t of mdc[0] as unknown[][]) [t[5], t[6]] = [null, null];
    pages[schedPath(ID.materDei)] = asRoute(md);
    const sjb = load(ID.stJohnBosco);
    const sjbc = contestOf(sjb, C.boscoAtMaterDei);
    [sjbc[15], sjbc[3], sjbc[28]] = [1, true, "ContestState is Deleted."];
    pages[schedPath(ID.stJohnBosco)] = asRoute(sjb);
    expect((await sweep(db, env, 3, OWNERS.map((o) => [o, "sched"]))).state).toBe("done");
    // Run 4: neither lists it, so its row stops at last_seen_run 3 and the
    // game leaves the board at run 4's finalize.
    for (const o of [ID.materDei, ID.stJohnBosco]) {
      const p = load(o);
      p.pageProps.contests = p.pageProps.contests.filter((x) => x[1] !== C.boscoAtMaterDei);
      pages[schedPath(o)] = asRoute(p);
    }
    expect((await sweep(db, env, 4, OWNERS.map((o) => [o, "sched"]))).state).toBe("done");
    expect(db.prepare("SELECT last_seen_run FROM games WHERE contest_id = ?").get(C.boscoAtMaterDei)).toEqual({ last_seen_run: 3 });
    expect(writes()).toEqual([]);
    expect(finalRows(db)).toEqual(before);
  });

  it("a patch stores the finals of the payloads it fetches, writing no games row", async () => {
    const db = newDb();
    addRun(db, 1, "done", "2026-11-05T19:00:00.000Z");
    seedFromPayload(db, load(ID.materDei), [ID.materDei]);
    seedFromPayload(db, load(ID.stJohnBosco), [ID.stJohnBosco]);
    const pages = { [schedPath(ID.materDei)]: asRoute(load(ID.materDei)), [schedPath(ID.stJohnBosco)]: asRoute(load(ID.stJohnBosco)) };
    const env = makeEnv(db, makeRoutes(pages));
    const gamesBefore = snapshot(db).games;
    const report = await patchTick(env, "admin", ["2026-10-30"]);
    expect(report.state).toBe("done");
    expect(db.prepare("SELECT status FROM runs WHERE run_id = 2").get()).toEqual({ status: "patch_done" });
    expect(finalRows(db).map((r) => r.contest_id)).toEqual(expectedFinals(db, [load(ID.materDei), load(ID.stJohnBosco)]));
    expect(finalRow(db, C.boscoAtMaterDei)).toMatchObject({ away_score: 35, home_score: 36, winner_id: ID.materDei });
    expect(snapshot(db).games).toEqual(gamesBefore);
  });

  it("a patch whose ghost sweep hides a game with a final leaves the final, and neither runs nor the check delete a final or a Final made mark", async () => {
    const db = newDb();
    addRun(db, 1, "done", "2026-11-05T19:00:00.000Z");
    seedFromPayload(db, load(ID.materDei), [ID.materDei]);
    const pages: Record<string, RouteResult> = { [schedPath(ID.materDei)]: asRoute(load(ID.materDei)) };
    const env = makeEnv(db, makeRoutes(pages));
    await patchTick(env, "admin", ["2026-10-30"]);
    db.prepare("INSERT INTO final_marks (contest_id, made, updated_at) VALUES (?, 1, ?)").run(C.boscoAtMaterDei, FIXED_NOW.toISOString());
    const before = { finals: finalRows(db), marks: db.prepare("SELECT * FROM final_marks").all() };
    const writes = logWrites(db, ["game_finals", "final_marks"]);
    // MaxPreps deletes the game: the next patch's ghost sweep hides it.
    const dead = load(ID.materDei);
    const c = contestOf(dead, C.boscoAtMaterDei);
    [c[15], c[3], c[28]] = [1, true, "ContestState is Deleted."];
    pages[schedPath(ID.materDei)] = asRoute(dead);
    vi.setSystemTime(new Date(FIXED_NOW.getTime() + 7 * H));
    expect((await patchTick(env, "admin", ["2026-10-30"])).state).toBe("done");
    expect(db.prepare("SELECT hidden_at FROM games WHERE contest_id = ?").get(C.boscoAtMaterDei)).not.toEqual({ hidden_at: null });
    // A full sweep over the same page, and a finals check.
    db.prepare(
      "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (4, ?, 'active', ?, 1, 'ca-first')",
    ).run(new Date().toISOString(), BID);
    db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (4, 'sched', ?, ?)").run(
      schedPath(ID.materDei), JSON.stringify({ schoolId: ID.materDei }),
    );
    for (let i = 0; i < 10 && (await tick(env, "admin")).state !== "done"; i++);
    expect(db.prepare("SELECT status FROM runs WHERE run_id = 4").get()).toEqual({ status: "done" });
    await finalsTick(env, "admin");
    expect(writes()).toEqual([]);
    expect(finalRows(db)).toEqual(before.finals);
    expect(db.prepare("SELECT * FROM final_marks").all()).toEqual(before.marks);
  });

  it("skips the harvest without migration 0006, so a deploy ahead of it never fails a sweep or a patch", async () => {
    const { db, env } = sweepWorld();
    db.exec("DROP TABLE game_finals");
    expect((await sweep(db, env, 2, OWNERS.map((o) => [o, "sched"]))).state).toBe("done");
    expect(db.prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id = 2 AND status <> 'done'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM games WHERE last_seen_run = 2").get()).not.toEqual({ n: 0 });
    // A patch over the game's teams, which list finals.
    db.prepare("UPDATE games SET is_ca = 1 WHERE contest_id = ?").run(C.boscoAtMaterDei);
    expect((await patchTick(env, "admin", ["2026-10-30"])).state).toBe("done");
    expect(db.prepare("SELECT kind, status, COUNT(*) AS n FROM scrape_queue WHERE run_id = 3 GROUP BY kind, status").all()).toEqual([
      { kind: "natl", status: "done", n: 4 },
      { kind: "patch", status: "done", n: 2 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// The hourly finals check

const NOTHING_DUE = "no game is due for a finals check";

describe("the finals check's schedule", () => {
  it("checks first at exactly 12 hours after kickoff, then every 6 hours, 9 times, then stops as exhausted", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    expect(await finalsTick(b.env, "cron", K + FIRST_CHECK_MS - 1)).toMatchObject({ state: "idle", note: NOTHING_DUE });
    expect(finalRow(b.db, "g1")).toBeUndefined();
    for (let k = 1; k <= MAX_CHECKS; k++) {
      const at = K + FIRST_CHECK_MS + (k - 1) * RETRY_MS;
      if (k > 1) {
        // Earlier than the retry's slack: not yet.
        expect((await finalsTick(b.env, "cron", at - RETRY_SLACK_MS - 1)).note).toBe(NOTHING_DUE);
      }
      const r = await finalsTick(b.env, "cron", at);
      expect(r, `check ${k}`).toMatchObject({ state: "done", due: 1, fetched: 1, finals: 0 });
      expect(finalRow(b.db, "g1"), `check ${k}`).toMatchObject({
        final: 0,
        attempts: k,
        next_check_at: k < MAX_CHECKS ? iso(at + RETRY_MS) : null,
        stop_reason: k < MAX_CHECKS ? null : "exhausted",
      });
    }
    expect(K + FIRST_CHECK_MS + (MAX_CHECKS - 1) * RETRY_MS).toBe(K + LAST_CHECK_MS);
    expect(LAST_CHECK_MS).toBe(60 * H);
    // Stopped: no check after the 9th.
    expect((await finalsTick(b.env, "cron", K + LAST_CHECK_MS + RETRY_MS)).note).toBe(NOTHING_DUE);
    expect(scheduleFetches(b.log)).toHaveLength(MAX_CHECKS);
    expect(logRows(b.db).map((r) => r.status)).toEqual(Array(MAX_CHECKS).fill("done"));
  });

  it("a retry due within the slack is due: the cron's start moves by seconds from hour to hour", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    // The first check started 400 ms into minute 30, the next one 100 ms in.
    const first = Date.parse("2026-11-07T15:30:00.400Z");
    await finalsTick(b.env, "cron", first);
    expect(finalRow(b.db, "g1")).toMatchObject({ attempts: 1, next_check_at: "2026-11-07T21:30:00.400Z" });
    await finalsTick(b.env, "cron", Date.parse("2026-11-07T21:30:00.100Z"));
    expect(finalRow(b.db, "g1")).toMatchObject({ attempts: 2 });
  });

  it("never schedules a game first seen 60 hours or more after kickoff; one seen just before keeps its checks", async () => {
    const b = board();
    game(b, { id: "late", home: "h1", away: "a1", date: "2026-11-06" });
    expect((await finalsTick(b.env, "cron", K + LAST_CHECK_MS)).note).toBe(NOTHING_DUE);
    expect(finalRow(b.db, "late")).toBeUndefined();
    const c = board();
    game(c, { id: "edge", home: "h1", away: "a1", date: "2026-11-06" });
    await finalsTick(c.env, "cron", K + LAST_CHECK_MS - 1);
    expect(finalRow(c.db, "edge")).toMatchObject({ attempts: 1, next_check_at: iso(K + LAST_CHECK_MS - 1 + RETRY_MS) });
    // A checked game keeps its retries past 60 hours.
    await finalsTick(c.env, "cron", K + LAST_CHECK_MS - 1 + RETRY_MS);
    expect(finalRow(c.db, "edge")).toMatchObject({ attempts: 2 });
  });

  it("stores the final it finds and stops checking; a final found for one game stores every other final on the page", async () => {
    const b = board();
    const local = "2026-11-06T19:00:00";
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" }, finalTuple("g1", ["h1", 21], ["a1", 14], local));
    // An older game on h1's page with a final nobody had stored.
    addGame(b.db, { id: "old", home: "h1", away: "x1", date: "2026-10-30" });
    b.pages[schedPath("h1")] = schedulePayload("h1", [
      finalTuple("g1", ["h1", 21], ["a1", 14], local),
      finalTuple("old", ["h1", 7], ["x1", 9], "2026-10-30T19:00:00"),
    ]);
    const r = await finalsTick(b.env, "cron");
    expect(r).toMatchObject({ state: "done", due: 1, finals: 1, rescheduled: 0 });
    expect(finalRow(b.db, "g1")).toMatchObject({ final: 1, away_score: 14, home_score: 21, winner_id: "h1", attempts: 0, fetched_at: FIXED_NOW.toISOString() });
    expect(finalRow(b.db, "old")).toMatchObject({ final: 1, away_score: 9, home_score: 7, winner_id: "x1" });
    expect(logRows(b.db)).toMatchObject([{ kind: "check", status: "done", pages: 1, finals: 1 }]);
    expect((await finalsTick(b.env, "cron", FIXED_NOW.getTime() + RETRY_MS)).note).toBe(NOTHING_DUE);
  });

  it("counts a contest missing from its team's payload, a live game and an unscored one as a check without a final", async () => {
    const b = board();
    const local = "2026-11-06T19:00:00";
    game(b, { id: "miss", home: "h1", away: "a1", date: "2026-11-06" }, null);
    b.pages[schedPath("h1")] = schedulePayload("h1", []);
    game(b, { id: "live", home: "h2", away: "a2", date: "2026-11-06" }, contestTuple("live", { id: "h2" }, { id: "a2" }, local, { state: 3 }));
    game(b, { id: "unscored", home: "h3", away: "a3", date: "2026-11-06" }, contestTuple("unscored", { id: "h3" }, { id: "a3" }, local, { state: 5 }));
    // A state code outside MaxPreps' five is drift: no final, checked again.
    game(b, { id: "odd", home: "h4", away: "a4", date: "2026-11-06" }, contestTuple("odd", { id: "h4" }, { id: "a4" }, local, { state: 9 }));
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", due: 4, rescheduled: 4 });
    for (const id of ["miss", "live", "unscored", "odd"]) {
      expect(finalRow(b.db, id), id).toMatchObject({ final: 0, attempts: 1, next_check_at: iso(FIXED_NOW.getTime() + RETRY_MS) });
    }
  });
});

describe("the effective kickoff of a time-TBA game", () => {
  const kick = (date: string, state: string, zone: string, time = "00:00") => {
    const b = board();
    addGame(b.db, { id: "x", home: "h", away: "a", date, time, venueState: state, zone });
    return effectiveKickoffMs(b.db.prepare("SELECT * FROM games WHERE contest_id = 'x'").get() as never);
  };

  it("is 7:00 PM at the venue on its date, in the venue's zone, also on and right after a DST change", () => {
    // A California and an Eastern game on Friday 2026-11-06 (standard time).
    expect(iso(kick("2026-11-06", "CA", "America/Los_Angeles")!)).toBe("2026-11-07T03:00:00.000Z");
    expect(iso(kick("2026-11-06", "PA", "America/New_York")!)).toBe("2026-11-07T00:00:00.000Z");
    // Sunday 2026-11-01, when DST ended at 2 AM: midnight was PDT, 7:00 PM
    // is PST (midnight plus 19 hours would be an hour early).
    expect(iso(kick("2026-11-01", "CA", "America/Los_Angeles")!)).toBe("2026-11-02T03:00:00.000Z");
    expect(iso(kick("2026-11-01", "PA", "America/New_York")!)).toBe("2026-11-02T00:00:00.000Z");
    // The day after.
    expect(iso(kick("2026-11-02", "CA", "America/Los_Angeles")!)).toBe("2026-11-03T03:00:00.000Z");
    // Sunday 2026-03-08, when DST began: 7:00 PM is EDT.
    expect(iso(kick("2026-03-08", "PA", "America/New_York")!)).toBe("2026-03-08T23:00:00.000Z");
    // A game with its time set keeps its own kickoff.
    expect(iso(kick("2026-11-06", "CA", "America/Los_Angeles", "15:30")!)).toBe("2026-11-06T23:30:00.000Z");
  });

  it("schedules a time-TBA game's first check 12 hours after 7:00 PM venue local", async () => {
    const b = board();
    // California, on the DST change day.
    game(b, { id: "ca-tba", home: "h1", away: "a1", date: "2026-11-01", time: "00:00" });
    expect((await finalsTick(b.env, "cron", Date.parse("2026-11-02T14:59:59.999Z"))).note).toBe(NOTHING_DUE);
    expect(await finalsTick(b.env, "cron", Date.parse("2026-11-02T15:00:00.000Z"))).toMatchObject({ state: "done", due: 1 });
    // Eastern.
    const e = board();
    game(e, { id: "pa-tba", home: "h2", away: "a2", date: "2026-11-06", time: "00:00", venueState: "PA", zone: "America/New_York" });
    expect((await finalsTick(e.env, "cron", Date.parse("2026-11-07T11:59:59.999Z"))).note).toBe(NOTHING_DUE);
    expect(await finalsTick(e.env, "cron", Date.parse("2026-11-07T12:00:00.000Z"))).toMatchObject({ state: "done", due: 1 });
  });

  it("skips an undated game", () => {
    expect(effectiveKickoffMs({ date_local: "1900-01-01", kickoff_local: "1900-01-01T19:00:00", kickoff_est: "1900-01-01T22:00:00-05:00", venue_state: "CA" })).toBeNull();
    expect(effectiveKickoffMs({ date_local: "TBA", kickoff_local: "TBA", kickoff_est: "TBA", venue_state: "CA" })).toBeNull();
  });
});

describe("games the check never looks at", () => {
  it("skips hidden games, games off the board and games outside the last five Pacific days", async () => {
    const b = board();
    game(b, { id: "hidden", home: "h1", away: "a1", date: "2026-11-06", hidden: FIXED_NOW.toISOString() });
    game(b, { id: "stale", home: "h2", away: "a2", date: "2026-11-06", lastSeenRun: 0 });
    // A game whose first check went missing for days (a long cooldown).
    game(b, { id: "old", home: "h3", away: "a3", date: "2026-11-01" });
    b.db.prepare("INSERT INTO game_finals (contest_id, final, attempts, next_check_at) VALUES ('old', 0, 2, ?)").run(iso(K));
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "idle", note: NOTHING_DUE });
    expect(scheduleFetches(b.log)).toEqual([]);
    expect(logRows(b.db)).toEqual([]);
  });

  it("stops checking a game MaxPreps deleted (how it cancels or reschedules one)", async () => {
    const b = board();
    const local = "2026-11-06T19:00:00";
    game(b, { id: "gone", home: "h1", away: "a1", date: "2026-11-06" }, contestTuple("gone", { id: "h1" }, { id: "a1" }, local, { state: 1, deleted: true }));
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", deleted: 1 });
    expect(finalRow(b.db, "gone")).toMatchObject({ final: 0, attempts: 1, next_check_at: null, stop_reason: "deleted" });
    expect((await finalsTick(b.env, "cron", FIXED_NOW.getTime() + RETRY_MS)).note).toBe(NOTHING_DUE);
  });

  it("takes the national list as displayed: the day's top N between pool teams, no other national game", async () => {
    const b = board();
    // Thursday 2026-11-05 (cut 10): twelve pool games, matchup 90 down to 79.
    for (let i = 0; i < 12; i++) {
      game(b, { id: `n${String(i).padStart(2, "0")}`, home: `nh${i}`, away: `na${i}`, date: "2026-11-05", isCa: 0, matchup: 90 - i, venueState: "TX", zone: "America/Chicago" }, undefined, { pool: true });
    }
    // A pool team against a non-pool team, and a California game that day.
    game(b, { id: "half", home: "nh0", away: "out1", date: "2026-11-05", isCa: 0, matchup: 99, venueState: "TX", zone: "America/Chicago" }, null);
    game(b, { id: "ca", home: "c1", away: "c2", date: "2026-11-05" });
    const r = await finalsTick(b.env, "cron");
    expect(r).toMatchObject({ state: "done", due: 11 });
    const checked = finalRows(b.db).map((x) => x.contest_id);
    expect(checked).toEqual(["ca", ...Array.from({ length: 10 }, (_, i) => `n${String(i).padStart(2, "0")}`)]);
  });
});

describe("when the check idles", () => {
  // A queue row of the run, claimed by a tick at ms (claimBatch's $.ts).
  const claimed = (db: DatabaseSync, runId: number, ms: number) =>
    db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload, status, attempts) VALUES (?, 'sched', 'u', ?, 'done', 1)").run(
      runId, JSON.stringify({ schoolId: "x", ts: iso(ms) }),
    );

  it("defers to every live sweep and patch status, writing nothing, but not to a run past its timeout", async () => {
    for (const status of ["seeding", "active", "patch_seeding", "patch_active"]) {
      const b = board();
      game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
      addRun(b.db, 2, status, iso(FIXED_NOW.getTime() - 60_000), { finishedAt: null });
      // An active run's tick claimed its last batch a minute ago.
      if (status.endsWith("active")) claimed(b.db, 2, FIXED_NOW.getTime() - 60_000);
      for (const trigger of ["cron", "admin"] as const) {
        const r = await finalsTick(b.env, trigger);
        expect(r.state, status).toBe("idle");
        expect(r.note).toContain(`${status} run 2 is live`);
      }
      expect(logRows(b.db)).toEqual([]);
      expect(finalRows(b.db)).toEqual([]);
      expect(scheduleFetches(b.log)).toEqual([]);
    }
    // A wedged run the next tick of its type will fail does not hold it.
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    addRun(b.db, 2, "active", iso(FIXED_NOW.getTime() - 25 * H), { finishedAt: null });
    addRun(b.db, 3, "patch_active", iso(FIXED_NOW.getTime() - 4 * H), { finishedAt: null });
    expect((await finalsTick(b.env, "cron")).state).toBe("done");
    // Nor does a live run older than the latest done run (the next tick
    // fails it as superseded).
    const c = board();
    game(c, { id: "g1", home: "h1", away: "a1", date: "2026-11-06", lastSeenRun: 3 });
    addRun(c.db, 2, "active", iso(FIXED_NOW.getTime() - 60_000), { finishedAt: null });
    claimed(c.db, 2, FIXED_NOW.getTime() - 60_000);
    addRun(c.db, 3, "done", iso(FIXED_NOW.getTime() - 30 * 60_000));
    expect((await finalsTick(c.env, "cron")).state).toBe("done");
  });

  it("does not wait on a run left active that no tick works: one seeded late in its window, days from the next", async () => {
    // The SAT 16-17 sweep seeded at 17:52 (a breaker cooldown ended then),
    // claimed its batches until 17:59, and stays active until the TUE window.
    const seeded = Date.parse("2026-11-07T17:52:00.000Z");
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    addRun(b.db, 2, "active", iso(seeded), { finishedAt: null });
    for (let m = 0; m < 8; m++) claimed(b.db, 2, seeded + m * 60_000);
    const at = (ms: number) => vi.setSystemTime(new Date(ms));
    // 18:09: its last claim (17:59) is 10 minutes old less a minute: live.
    at(Date.parse("2026-11-07T18:08:59.000Z"));
    expect(await finalsTick(b.env, "cron", Date.now())).toMatchObject({ state: "idle", note: "active run 2 is live and stores the finals it parses; no finals check" });
    expect(scheduleFetches(b.log)).toEqual([]);
    // 18:30, the next hourly check: nothing ticks the run, so the check runs
    // (before, it idled for the run's whole 24-hour timeout).
    at(Date.parse("2026-11-07T18:30:00.000Z"));
    expect(await finalsTick(b.env, "cron", Date.now())).toMatchObject({ state: "done", due: 1, fetched: 1 });
    expect(finalRow(b.db, "g1")).toMatchObject({ final: 0, attempts: 1 });
  });

  it("does nothing without migration 0006", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    b.db.exec("DROP TABLE game_finals");
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "idle", note: expect.stringContaining("0006") });
    expect(b.log).toEqual([]);
  });

  it("waits out the breaker's cooldown after a tripped run (cron only), and after a tripped finals row", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    addRun(b.db, 2, "tripped", iso(FIXED_NOW.getTime() - 2 * H), { finishedAt: iso(FIXED_NOW.getTime() - H) });
    const cron = await finalsTick(b.env, "cron");
    expect(cron).toMatchObject({ state: "idle" });
    expect(cron.note).toMatch(/circuit breaker tripped by run 2 at .*; cooling down/);
    expect(logRows(b.db)).toEqual([]);
    // Past the cooldown it runs.
    expect((await finalsTick(b.env, "cron", FIXED_NOW.getTime() + H + 1)).state).toBe("done");

    const c = board();
    game(c, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    c.db.prepare("INSERT INTO finals_log (kind, contest_id, started_at, finished_at, status) VALUES ('fetch', 'g1', ?, ?, 'tripped')").run(
      iso(FIXED_NOW.getTime() - 30 * 60_000), iso(FIXED_NOW.getTime() - 29 * 60_000),
    );
    expect((await finalsTick(c.env, "cron")).note).toMatch(/circuit breaker tripped by finals fetch 1 at .*; cooling down/);
    // A finals trip holds the sweeps' and patches' cron seeding too.
    expect((await tick(c.env, "cron")).note).toContain("cooling down");
    expect((await patchTick(c.env, "cron")).note).toContain("cooling down");
    // An admin check ignores the cooldown, as admin runs do.
    expect((await finalsTick(c.env, "admin")).state).toBe("done");
  });

  it("trips the breaker at 5 x 403: stops fetching, closes as tripped and holds every cron fetcher for 2 hours", async () => {
    const b = board();
    for (let i = 0; i < 12; i++) {
      game(b, { id: `g${i}`, home: `h${String(i).padStart(2, "0")}`, away: `a${i}`, date: "2026-11-06" }, null);
      b.pages[schedPath(`h${String(i).padStart(2, "0")}`)] = { status: 403, body: "refused" };
    }
    const r = await finalsTick(b.env, "cron");
    expect(r.state).toBe("tripped");
    expect(r.note).toMatch(/circuit breaker: \d+ x 403, 0 x 429; cron ticks idle for 2h/);
    // Six workers each stop once five refusals are in: far fewer than 12.
    expect(scheduleFetches(b.log).length).toBeGreaterThanOrEqual(5);
    expect(scheduleFetches(b.log).length).toBeLessThanOrEqual(10);
    expect(logRows(b.db)).toMatchObject([{ kind: "check", status: "tripped", finished_at: FIXED_NOW.toISOString() }]);
    // Refused pages answer nothing: no attempt written.
    expect(finalRows(b.db)).toEqual([]);
    expect((await finalsTick(b.env, "cron", FIXED_NOW.getTime() + H)).note).toContain("cooling down");
    expect((await tick(b.env, "cron")).note).toContain("cooling down");
    expect((await finalsTick(b.env, "cron", FIXED_NOW.getTime() + 2 * H)).state).not.toBe("idle");
  });
});

describe("the check's lease and log", () => {
  it("a second check while one runs does nothing; the first then finishes", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    const page = b.pages[schedPath("h1")] as RouteResult;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let fetching!: () => void;
    const started = new Promise<void>((r) => (fetching = r));
    b.pages[schedPath("h1")] = async () => {
      fetching();
      await held;
      return page;
    };
    const first = finalsTick(b.env, "cron");
    await started;
    expect(logRows(b.db)).toMatchObject([{ kind: "check", status: "running" }]);
    expect(await finalsTick(b.env, "admin")).toMatchObject({ state: "idle", note: "another finals check is running" });
    release();
    expect((await first).state).toBe("done");
    expect(logRows(b.db)).toMatchObject([{ status: "done" }]);
    expect(scheduleFetches(b.log)).toHaveLength(1);
  });

  it("a check that died 10 minutes ago holds nothing: it is marked failed, and rows past 30 days are pruned", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    const ins = b.db.prepare("INSERT INTO finals_log (kind, started_at, status) VALUES ('check', ?, ?)");
    ins.run(iso(FIXED_NOW.getTime() - LOG_KEEP_MS - 60_000), "done");
    ins.run(iso(FIXED_NOW.getTime() - LOG_KEEP_MS + 60_000), "done");
    ins.run(iso(FIXED_NOW.getTime() - LEASE_MS), "running");
    expect((await finalsTick(b.env, "cron")).state).toBe("done");
    expect(logRows(b.db).map((r) => [r.id, r.status])).toEqual([[2, "done"], [3, "failed"], [4, "done"]]);
    expect(logRows(b.db)[1].notes).toContain("marked failed");
  });

  it("keeps the log about 30 days long on every tick, also with nothing due (between seasons) or a run live", async () => {
    for (const setup of ["nothing due", "a run live"] as const) {
      const b = board();
      if (setup === "a run live") {
        game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
        addRun(b.db, 2, "seeding", iso(FIXED_NOW.getTime() - 60_000), { finishedAt: null });
      }
      const ins = b.db.prepare("INSERT INTO finals_log (kind, contest_id, started_at, status) VALUES (?, ?, ?, ?)");
      for (let i = 0; i < 50; i++) ins.run("fetch", `old${i}`, iso(FIXED_NOW.getTime() - LOG_KEEP_MS - (i + 1) * 60_000), "done");
      ins.run("fetch", "kept", iso(FIXED_NOW.getTime() - LOG_KEEP_MS + 60_000), "done");
      ins.run("fetch", "dead", iso(FIXED_NOW.getTime() - LEASE_MS - 1), "running");
      ins.run("check", null, iso(FIXED_NOW.getTime() - 60_000), "running");
      const r = await finalsTick(b.env, "cron");
      expect(r.state, setup).toBe("idle");
      expect(logRows(b.db).map((x) => [x.contest_id, x.status]), setup).toEqual([
        ["kept", "done"],
        ["dead", "failed"],
        // A check a minute in may still be running: left as it is.
        [null, "running"],
      ]);
    }
  });

  it("reads the log through its index: the buildId lookup and /api/meta's list", () => {
    const b = board();
    const ins = b.db.prepare("INSERT INTO finals_log (kind, contest_id, started_at, status) VALUES (?, ?, ?, 'done')");
    for (let i = 0; i < 2000; i++) ins.run(i % 2 ? "fetch" : "check", i % 2 ? `g${i}` : null, iso(FIXED_NOW.getTime() - i * 60_000));
    // With statistics, as D1 keeps them, SQLite would scan for an OR.
    b.db.exec("ANALYZE");
    // The plan's steps that read finals_log (each query binds at most ?1).
    const reads = (sql: string, ...params: string[]) =>
      (b.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
        .map((r) => r.detail)
        .filter((d) => /\bfinals_log\b/.test(d));
    expect(reads(KNOWN_BUILD_ID_SQL)).toEqual(["SEARCH finals_log USING INDEX idx_finals_log_started (kind=? AND started_at>?)"]);
    expect(reads(FINALS_META_SQL, iso(FIXED_NOW.getTime()))).toEqual([
      "SEARCH finals_log USING INTEGER PRIMARY KEY (rowid=?)",
      // The newest 10 rows: a walk down the rowid that stops at 10.
      "SCAN finals_log",
      "SEARCH finals_log USING INDEX idx_finals_log_started (kind=? AND started_at>?)",
    ]);
  });

  it("writes only game_finals and finals_log: no games, teams, runs or queue row changes", async () => {
    const b = board();
    const local = "2026-11-06T19:00:00";
    game(b, { id: "f", home: "h1", away: "a1", date: "2026-11-06" }, finalTuple("f", ["h1", 3], ["a1", 0], local));
    game(b, { id: "p", home: "h2", away: "a2", date: "2026-11-06" });
    game(b, { id: "d", home: "h3", away: "a3", date: "2026-11-06" }, contestTuple("d", { id: "h3" }, { id: "a3" }, local, { state: 1, deleted: true }));
    // Payloads that would change games and teams rows if any of it were read.
    b.pages[schedPath("h2")] = schedulePayload("h2", [contestTuple("p", { id: "h2" }, { id: "a2" }, "2026-11-06T20:00:00"), contestTuple("new", { id: "h2" }, { id: "zz" }, "2026-11-13T19:00:00")], "9-0");
    const before = snapshot(b.db);
    const writes = logWrites(b.db, ["games", "teams", "runs", "scrape_queue"]);
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", finals: 1, rescheduled: 1, deleted: 1 });
    expect(writes()).toEqual([]);
    expect(snapshot(b.db)).toEqual(before);
  });
});

describe("what the check fetches", () => {
  const due = (id: string, home: string, away: string, attempts: number | null = null): DueGame => ({
    contest_id: id, home_id: home, away_id: away, home_url: teamUrl(home), away_url: teamUrl(away),
    checked: attempts === null ? 0 : 1, attempts, startMs: K,
    date_local: "2026-11-06", kickoff_local: "2026-11-06T19:00:00", kickoff_est: "2026-11-06T22:00:00-05:00", venue_state: "CA",
  });

  it("covers the due games greedily: the team that answers the most first, then the one seen first (home before away), capped", () => {
    const games = [due("g1", "A", "B"), due("g2", "C", "A"), due("g3", "A", "D", 3), due("g4", "F", "E")];
    const all = coverTeams(games, MAX_PAGES);
    expect(all.pages.map((p) => [p.schoolId, p.games.map((g) => g.contest_id)])).toEqual([
      ["A", ["g1", "g2", "g3"]],
      ["F", ["g4"]],
    ]);
    expect(all.left).toEqual([]);
    const capped = coverTeams([due("x1", "a", "b"), due("x2", "c", "d"), due("x3", "e", "f")], 2);
    expect(capped.pages.map((p) => p.schoolId)).toEqual(["a", "c"]);
    expect(capped.left.map((g) => g.contest_id)).toEqual(["x3"]);
    // A game whose teams have no usable page can be answered by none.
    const orphan = { ...due("o", "p", "q"), home_url: null, away_url: "not a url" };
    expect(coverTeams([orphan], MAX_PAGES)).toMatchObject({ pages: [], left: [], unreachable: [orphan] });
  });

  it("fetches one page per team of the cover, each with a cache buster, and reads every due game its page lists", async () => {
    const b = board();
    const local = "2026-11-06T19:00:00";
    // A plays three due games: tonight's two and a retry from Wednesday.
    game(b, { id: "g1", home: "A", away: "B", date: "2026-11-06" }, null);
    game(b, { id: "g2", home: "C", away: "A", date: "2026-11-06", time: "10:00" }, null);
    game(b, { id: "g3", home: "A", away: "D", date: "2026-11-04" }, null);
    b.db.prepare("INSERT INTO game_finals (contest_id, final, attempts, next_check_at) VALUES ('g3', 0, 3, ?)").run(iso(FIXED_NOW.getTime() - H));
    game(b, { id: "g4", home: "F", away: "E", date: "2026-11-06" }, null);
    b.pages[schedPath("A")] = schedulePayload("A", [
      finalTuple("g1", ["A", 28], ["B", 7], local),
      contestTuple("g2", { id: "C" }, { id: "A" }, "2026-11-06T10:00:00", { state: 5 }),
      contestTuple("g3", { id: "A" }, { id: "D" }, "2026-11-04T19:00:00", { state: 1, deleted: true }),
    ]);
    b.pages[schedPath("F")] = schedulePayload("F", [finalTuple("g4", ["F", 10], ["E", 13], local)]);
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", due: 4, pages: 2, fetched: 2, finals: 2, rescheduled: 1, deleted: 1 });
    expect(scheduleFetches(b.log).map((r) => r.url.replace(/\?cb=\d+$/, ""))).toEqual([schedPath("A"), schedPath("F")]);
    for (const r of scheduleFetches(b.log)) expect(r.url).toMatch(/\/schedule\/\.json\?cb=\d+$/);
    expect(finalRow(b.db, "g3")).toMatchObject({ attempts: 4, stop_reason: "deleted" });
    expect(finalRow(b.db, "g2")).toMatchObject({ attempts: 1, stop_reason: null });
    expect(logRows(b.db)[0].notes).toContain("due 4 (3 first checks, 1 retries)");
  });

  it("takes the best answer when two fetched pages list a due game: a final over a pregame copy", async () => {
    const b = board();
    const local = "2026-11-06T19:00:00";
    // A answers g1, g2 and g4, B answers g1 and g3: A first, then B for g3,
    // so both pages list g1. A's copy, read first, is stale (pregame); B's
    // has the final.
    game(b, { id: "g1", home: "A", away: "B", date: "2026-11-06" }, null);
    game(b, { id: "g2", home: "A", away: "X", date: "2026-11-05" }, null);
    game(b, { id: "g3", home: "B", away: "Y", date: "2026-11-05", time: "18:00" }, null);
    game(b, { id: "g4", home: "Z", away: "A", date: "2026-11-05", time: "20:00" }, null);
    b.pages[schedPath("A")] = schedulePayload("A", [
      contestTuple("g1", { id: "A" }, { id: "B" }, local),
      contestTuple("g2", { id: "A" }, { id: "X" }, "2026-11-05T19:00:00", { state: 5 }),
      contestTuple("g4", { id: "Z" }, { id: "A" }, "2026-11-05T20:00:00", { state: 5 }),
    ]);
    b.pages[schedPath("B")] = schedulePayload("B", [
      finalTuple("g1", ["A", 14], ["B", 17], local),
      contestTuple("g3", { id: "B" }, { id: "Y" }, "2026-11-05T18:00:00", { state: 5 }),
    ]);
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", due: 4, fetched: 2, finals: 1, rescheduled: 3 });
    expect(scheduleFetches(b.log).map((r) => r.url.split("?")[0])).toEqual([schedPath("A"), schedPath("B")]);
    expect(finalRow(b.db, "g1")).toMatchObject({ final: 1, attempts: 0, away_score: 17, home_score: 14 });
  });

  it("fetches at most 100 pages a check and leaves the rest for the next one", async () => {
    const b = board();
    for (let i = 0; i < MAX_PAGES + 5; i++) game(b, { id: `g${String(i).padStart(3, "0")}`, home: `h${String(i).padStart(3, "0")}`, away: `a${i}`, date: "2026-11-06" });
    const r = await finalsTick(b.env, "cron");
    expect(r).toMatchObject({ state: "done", due: MAX_PAGES + 5, pages: MAX_PAGES, fetched: MAX_PAGES, left: 5 });
    expect(scheduleFetches(b.log)).toHaveLength(MAX_PAGES);
    expect(logRows(b.db)[0].notes).toContain("5 left for the next check (cap 100 pages)");
    expect(finalRows(b.db)).toHaveLength(MAX_PAGES);
    // The next hour's check takes them.
    expect(await finalsTick(b.env, "cron", FIXED_NOW.getTime() + H)).toMatchObject({ due: 5, fetched: 5, left: 0 });
  });

  it("re-resolves the buildId once on a 404, retries those pages on the new id, and keeps it for the next check", async () => {
    // The serving run's id is retired: its data routes 404.
    const b = board({ buildId: STALE_BID });
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" });
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", fetched: 1, rescheduled: 1 });
    const urls = b.log.map((r) => r.url);
    expect(urls[0]).toContain(`/_next/data/${STALE_BID}/`);
    expect(urls[1]).toMatch(/\/pa\/football\/rankings\/1\/\?cb=\d+$/);
    expect(urls[2]).toContain(`/_next/data/${BID}/`);
    expect(logRows(b.db)[0]).toMatchObject({ build_id: BID, notes: expect.stringContaining(`buildId re-resolved to ${BID}`) });
    // The next check starts on it: no lookup, no 404.
    b.log.length = 0;
    await finalsTick(b.env, "cron", FIXED_NOW.getTime() + RETRY_MS);
    expect(b.log.map((r) => r.url.replace(/\?cb=\d+$/, ""))).toEqual([schedPath("h1")]);
  });

  it("leaves a due game untouched when its page fails; one whose page is gone is read from its other team's page", async () => {
    const b = board();
    const local = "2026-11-06T19:00:00";
    // g1: h1's page fails. g2: h2's page is gone (a 404 the buildId lookup
    // does not fix: the id is current), a2's lists the final. g3: both
    // teams' pages are gone.
    game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" }, null);
    b.pages[schedPath("h1")] = { status: 500, body: "boom" };
    game(b, { id: "g2", home: "h2", away: "a2", date: "2026-11-06" }, null);
    b.pages[schedPath("a2")] = schedulePayload("a2", [finalTuple("g2", ["h2", 21], ["a2", 24], local)]);
    game(b, { id: "g3", home: "h3", away: "a3", date: "2026-11-06" }, null);
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", due: 3, pages: 5, fetched: 1, finals: 1, rescheduled: 1, unanswered: 1 });
    // One buildId lookup confirmed the id; then the other teams' pages.
    const fetches = scheduleFetches(b.log).map((r) => r.url.split("?")[0]);
    expect(new Set(fetches.slice(0, 3))).toEqual(new Set([schedPath("h1"), schedPath("h2"), schedPath("h3")]));
    expect(new Set(fetches.slice(3))).toEqual(new Set([schedPath("a2"), schedPath("a3")]));
    expect(b.log.filter((r) => r.url.includes("/rankings/"))).toHaveLength(1);
    expect(finalRow(b.db, "g1")).toBeUndefined();
    expect(finalRow(b.db, "g2")).toMatchObject({ final: 1, away_score: 24, home_score: 21, winner_id: "a2" });
    // g3 has no page left: a check without a final, next one in 6 hours, so
    // it stops after 9 instead of being read every hour until it ages out.
    expect(finalRow(b.db, "g3")).toMatchObject({ final: 0, attempts: 1, next_check_at: iso(FIXED_NOW.getTime() + RETRY_MS) });
    const notes = String(logRows(b.db)[0].notes);
    expect(notes).toContain("fetched 1 of 5 pages (3 not found, 0 refused, 1 failed, 0 not started)");
    expect(notes).toContain("2 of them the other team's, for games whose page is gone");
    expect(notes).toContain("1 with every team page gone (404), counted as checks without a final");
    // Only g1 is still due at the next check.
    expect(await finalsTick(b.env, "cron", FIXED_NOW.getTime() + H)).toMatchObject({ due: 1 });
  });

  it("reads at most 10 other teams' pages a check, so a MaxPreps-wide 404 does not double its requests", async () => {
    const b = board();
    for (let i = 0; i < 12; i++) game(b, { id: `g${String(i).padStart(2, "0")}`, home: `h${String(i).padStart(2, "0")}`, away: `a${String(i).padStart(2, "0")}`, date: "2026-11-06" }, null);
    expect(await finalsTick(b.env, "cron")).toMatchObject({ state: "done", due: 12, pages: 22, fetched: 0, rescheduled: 10, unanswered: 2 });
    expect(scheduleFetches(b.log)).toHaveLength(22);
    // The two left over are still due at the next hour's check.
    expect(await finalsTick(b.env, "cron", FIXED_NOW.getTime() + H)).toMatchObject({ due: 2 });
  });

  it("leaves a game whose page 404s untouched when the buildId lookup fails: the 404 may be a retired id", async () => {
    const b = board();
    game(b, { id: "g2", home: "h2", away: "a2", date: "2026-11-06" }, null);
    b.pages[schedPath("a2")] = schedulePayload("a2", [finalTuple("g2", ["h2", 21], ["a2", 24], "2026-11-06T19:00:00")]);
    const routes = makeRoutes(b.pages);
    const env = makeEnv(b.db, (url) => (url.includes("/rankings/") ? { status: 500, body: "down" } : routes(url)), { log: b.log });
    expect(await finalsTick(env, "cron")).toMatchObject({ state: "done", fetched: 0, unanswered: 1 });
    expect(scheduleFetches(b.log).map((r) => r.url.split("?")[0])).toEqual([schedPath("h2")]);
    expect(finalRows(b.db)).toEqual([]);
  });
});

describe("a final is never replaced by nothing", () => {
  it("the check's attempt writes after a final landed meanwhile leave the final: no attempt, no stop", async () => {
    const local = "2026-11-06T19:00:00";
    for (const copy of [
      contestTuple("g1", { id: "h1" }, { id: "a1" }, local),
      contestTuple("g1", { id: "h1" }, { id: "a1" }, local, { state: 1, deleted: true }),
    ]) {
      const b = board();
      game(b, { id: "g1", home: "h1", away: "a1", date: "2026-11-06" }, copy);
      const stale = b.pages[schedPath("h1")] as RouteResult;
      // While the check waits on its stale page, a sweep stores the final.
      b.pages[schedPath("h1")] = async () => {
        const results = resultsOf(JSON.parse(schedulePayload("h1", [finalTuple("g1", ["h1", 20], ["a1", 17], local)]).body));
        await finalsHarvest(b.env.DB, results, "2026-11-07T17:59:00.000Z")!.run();
        return stale;
      };
      expect((await finalsTick(b.env, "cron")).state).toBe("done");
      expect(finalRow(b.db, "g1")).toEqual({
        contest_id: "g1", final: 1, away_id: "a1", away_score: 17, home_id: "h1", home_score: 20,
        winner_id: "h1", forfeit_id: null, fetched_at: "2026-11-07T17:59:00.000Z",
        attempts: 0, next_check_at: null, stop_reason: null,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// When a final is written: stamped when it lands (so a "Final made" box
// checked while the read was in flight shows the correction as changed), and
// never taken back by a read older than it (a sweep tick that fetched before
// a press stored a correction, or MaxPreps' edge copy of a page).

describe("the harvest's timing", () => {
  const T0 = FIXED_NOW.getTime();
  const S = 1000;
  const at = (ms: number) => vi.setSystemTime(new Date(ms));
  // Friday 7:00 PM PST game G (A at H); Thursday game X (B at H), unscored.
  const G_LOCAL = "2026-11-06T19:00:00";
  const X_LOCAL = "2026-11-05T19:00:00";
  const gFinal = (home: number, away: number) => finalTuple("G", ["H", home], ["A", away], G_LOCAL);
  const xUnscored = () => contestTuple("X", { id: "H" }, { id: "B" }, X_LOCAL, { state: 5, reason: "" });

  function world() {
    const b = board();
    for (const t of ["H", "A", "B"]) addTeam(b.db, t);
    addGame(b.db, { id: "G", home: "H", away: "A", date: "2026-11-06" });
    addGame(b.db, { id: "X", home: "H", away: "B", date: "2026-11-05" });
    return b;
  }
  // The graphic was made from H 21, A 14, read at 15:00.
  const stored2114 = (db: DatabaseSync, fetchedAt = "2026-11-07T15:00:00.000Z") =>
    db.prepare(
      `INSERT INTO game_finals (contest_id, final, away_id, away_score, home_id, home_score, winner_id, fetched_at)
       VALUES ('G', 1, 'A', 14, 'H', 21, 'H', ?)`,
    ).run(fetchedAt);
  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }
  // An active full run (run 2) with one schedule page queued, the way a
  // sweep's schedule stage holds it.
  const queueSweep = (db: DatabaseSync, owner: string, startedMs: number) => {
    db.prepare(
      "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 1, 'ca-first')",
    ).run(iso(startedMs), BID);
    db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)").run(
      schedPath(owner), JSON.stringify({ schoolId: owner, name: owner }),
    );
  };
  const putMark = async (env: Env, made: boolean) =>
    bodyOf(
      await apiSetFinalMark(
        env,
        new Request("https://hs-slate.test/api/final-marks", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ contestId: "G", made }),
        }),
      ),
    );
  const press = async (env: Env, contestId: string) =>
    bodyOf(
      await fetchFinal(
        env,
        new Request("https://hs-slate.test/api/finals/fetch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ contestId }),
        }),
      ),
    );
  const changedOn = async (env: Env) => (await bodyOf(await apiFinalMarks(env, "2026-11-06"))).changed;
  const boardG = async (env: Env) => {
    const list = (await bodyOf(await apiGames(env, "2026-11-06", "ca"))) as { games: Record<string, unknown>[] };
    return list.games.find((g) => g.contestId === "G")!;
  };

  // Each reader: start it with H's page held, check the box 40 s in, land
  // the corrected page (24-14) at 90 s. The correction is stamped when it is
  // written, after the box was checked, so the badge shows. (The sweep's run
  // finishes as the serving run without G on its lists, so only the others
  // read the board.)
  const readers: [string, (b: ReturnType<typeof world>) => Promise<unknown>, boolean][] = [
    ["a sweep tick", (b) => {
      queueSweep(b.db, "H", T0 - 60 * S);
      return tick(b.env, "admin");
    }, false],
    ["a patch tick", (b) => patchTick(b.env, "admin", ["2026-11-06"]), true],
    ["the hourly check", (b) => finalsTick(b.env, "cron", T0), true],
    ["a Fetch final press", (b) => press(b.env, "X"), true],
  ];
  for (const [name, start, onBoard] of readers) {
    it(`a correction that ${name} writes after the box was checked flags it as changed`, async () => {
      const b = world();
      stored2114(b.db);
      const hold = deferred<RouteResult>();
      b.pages[schedPath("H")] = () => hold.promise;
      const running = start(b);
      await vi.advanceTimersByTimeAsync(0);
      at(T0 + 40 * S);
      const mark = await putMark(b.env, true);
      expect(mark).toMatchObject({ made: true, changed: false });
      at(T0 + 90 * S);
      hold.resolve(schedulePayload("H", [gFinal(24, 14), xUnscored()]));
      await running;
      const row = finalRow(b.db, "G")!;
      expect(row).toMatchObject({ home_score: 24, away_score: 14 });
      expect(String(row.fetched_at) > String(mark.updatedAt)).toBe(true);
      expect(await changedOn(b.env)).toEqual(["G"]);
      if (onBoard) expect(await boardG(b.env)).toMatchObject({ final: { away: 14, home: 24 }, finalMade: true, finalChanged: true });
    });
  }

  it("an older read that lands after a newer final leaves the newer one, and raises no badge", async () => {
    const b = world();
    // A sweep tick starts at T0 and reads A's page while MaxPreps still has
    // 21-14; its write is held.
    const hold = deferred<RouteResult>();
    b.pages[schedPath("A")] = () => hold.promise;
    queueSweep(b.db, "A", T0 - 60 * S);
    const running = tick(b.env, "admin");
    await vi.advanceTimersByTimeAsync(0);
    // The coach corrects it to 24-14, and a press on X at 30 s reads H's
    // page and stores the corrected G.
    at(T0 + 30 * S);
    b.pages[schedPath("H")] = schedulePayload("H", [gFinal(24, 14), xUnscored()]);
    expect(await press(b.env, "X")).toMatchObject({ state: "pending" });
    expect(finalRow(b.db, "G")).toMatchObject({ home_score: 24, fetched_at: iso(T0 + 30 * S) });
    // The board shows 24-14; the graphic is made and the box checked at 60 s.
    at(T0 + 60 * S);
    expect(await boardG(b.env)).toMatchObject({ final: { home: 24 } });
    await putMark(b.env, true);
    // The tick's older read (21-14) lands at 100 s.
    at(T0 + 100 * S);
    hold.resolve(schedulePayload("A", [gFinal(21, 14)]));
    await running;
    expect(finalRow(b.db, "G")).toMatchObject({ home_score: 24, away_score: 14, fetched_at: iso(T0 + 30 * S) });
    expect(await changedOn(b.env)).toEqual([]);
  });

  it("a sweep's page, possibly MaxPreps' 10-minute edge copy, never takes back a final stored less than 10 minutes before its tick", async () => {
    const b = world();
    // A press at T0 stores the corrected 24-14, read fresh (cache-busted).
    stored2114(b.db);
    b.pages[schedPath("H")] = schedulePayload("H", [gFinal(24, 14), xUnscored()]);
    expect(await press(b.env, "X")).toMatchObject({ state: "pending" });
    expect(finalRow(b.db, "G")).toMatchObject({ home_score: 24, fetched_at: iso(T0) });
    // A sweep tick 9 minutes later reads A's page from the edge: still 21-14.
    at(T0 + 9 * 60 * S);
    b.pages[schedPath("A")] = schedulePayload("A", [gFinal(21, 14)]);
    queueSweep(b.db, "A", T0);
    await tick(b.env, "admin");
    expect(finalRow(b.db, "G")).toMatchObject({ home_score: 24, fetched_at: iso(T0) });
    // A sweep tick more than 10 minutes after the press reads a later
    // correction (28-14): that one replaces it.
    at(T0 + 11 * 60 * S);
    b.db.exec("DELETE FROM scrape_queue; DELETE FROM runs WHERE run_id = 2");
    b.pages[schedPath("A")] = schedulePayload("A", [gFinal(28, 14)]);
    queueSweep(b.db, "A", T0 + 10 * 60 * S);
    await tick(b.env, "admin");
    expect(finalRow(b.db, "G")).toMatchObject({ home_score: 28, fetched_at: iso(T0 + 11 * 60 * S) });
  });

  it("the statement itself: a different final replaces a stored one only when that was written before the read's start", async () => {
    const b = world();
    stored2114(b.db, iso(T0));
    const corrected = resultsOf(JSON.parse(schedulePayload("H", [gFinal(24, 14)]).body));
    // Read from T0 on: the stored final, written at T0, may be newer.
    await finalsHarvest(b.env.DB, corrected, iso(T0 + 60 * S), iso(T0))!.run();
    expect(finalRow(b.db, "G")).toMatchObject({ home_score: 21, fetched_at: iso(T0) });
    // Read from a millisecond later: a correction.
    await finalsHarvest(b.env.DB, corrected, iso(T0 + 60 * S), iso(T0 + 1))!.run();
    expect(finalRow(b.db, "G")).toMatchObject({ home_score: 24, fetched_at: iso(T0 + 60 * S) });
    // A game without a final yet takes the first one whatever the read's age.
    b.db.prepare("INSERT INTO game_finals (contest_id, final, attempts, next_check_at) VALUES ('X', 0, 2, ?)").run(iso(T0));
    const xFinal = resultsOf(JSON.parse(schedulePayload("H", [finalTuple("X", ["H", 7], ["B", 3], X_LOCAL)]).body));
    await finalsHarvest(b.env.DB, xFinal, iso(T0 + 60 * S), iso(T0 - 60 * 60 * S))!.run();
    expect(finalRow(b.db, "X")).toMatchObject({ final: 1, home_score: 7, attempts: 2, next_check_at: null });
  });
});
