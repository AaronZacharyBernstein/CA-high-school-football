// Final scores, request side (spec 2026-11-07): the Fetch final button
// (POST /api/finals/fetch, src/finals.ts) with its limits, the circuit
// breaker and every answer of the API contract; the shared "Final made"
// marks (GET and PUT /api/final-marks) with their "score changed" flag; the
// finals fields of /api/games; /api/finals/latest; /api/meta's finals list;
// /admin/finals; and the scheduled handler's routing of all seven crons in
// wrangler.jsonc. The storage side and the hourly check are in
// test/finals.test.ts.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectAlerts } from "../src/alerts";
import { FINAL_MARKS_ON_DATE_SQL, MARK_BODY_MAX, apiGames } from "../src/api";
import { PATCH_CRON, tick, type Env } from "../src/engine";
import { BLOCKED_WINDOW_MS, FETCH_BODY_MAX, FINALS_CRON, GAME_PRESS_MS, PRESS_LIMIT, PRESS_WINDOW_MS, finalsHarvest, finalsTick } from "../src/finals";
import worker from "../src/index";
import { parseSchedule, seasonWindow } from "../src/scrape";
import {
  BID,
  REPO,
  STALE_BID,
  addGame,
  addRun,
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
  schedPath,
  scheduleFetches,
  schedulePayload,
  seedFromPayload,
  snapshot,
  type Board,
} from "./finals-world";

// Saturday 2026-11-07, 10:00 AM PST.
const FIXED_NOW = new Date("2026-11-07T18:00:00.000Z");
const T = FIXED_NOW.getTime();
const MIN = 60_000;
const H = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const at = (ms: number) => vi.setSystemTime(new Date(ms));
// Friday 2026-11-06, 7:00 PM PST.
const FRIDAY = "2026-11-06";
const LOCAL = `${FRIDAY}T19:00:00`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ORIGIN_TEST = "https://hs-slate.test";

async function call(env: Env, path: string, init: RequestInit = {}) {
  const res = await worker.fetch(new Request(`${ORIGIN_TEST}${path}`, init), env);
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON: left empty.
  }
  return { status: res.status, cache: res.headers.get("cache-control"), allow: res.headers.get("allow"), body };
}

const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const press = (env: Env, contestId: unknown) => call(env, "/api/finals/fetch", json({ contestId }));

// ---------------------------------------------------------------------------
// The Fetch final button

describe("Fetch final", () => {
  it("reads the home team's page, stores every final on it, and answers the final on the board's teams", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY }, finalTuple("g1", ["h1", 21], ["a1", 14], LOCAL));
    addGame(b.db, { id: "old", home: "h1", away: "x1", date: "2026-10-30" });
    b.pages[schedPath("h1")] = schedulePayload("h1", [
      finalTuple("g1", ["h1", 21], ["a1", 14], LOCAL),
      finalTuple("old", ["h1", 0], ["x1", 3], "2026-10-30T19:00:00"),
    ]);
    const final = { away: 14, home: 21, winner: "home", forfeit: null, at: FIXED_NOW.toISOString() };
    expect(await press(b.env, "g1")).toMatchObject({ status: 200, cache: "no-store", body: { contestId: "g1", state: "final", final } });
    expect(finalRow(b.db, "g1")).toMatchObject({ final: 1, away_id: "a1", away_score: 14, home_id: "h1", home_score: 21, winner_id: "h1" });
    expect(finalRow(b.db, "old")).toMatchObject({ final: 1, home_score: 0, away_score: 3 });
    expect(logRows(b.db)).toMatchObject([{ kind: "fetch", contest_id: "g1", status: "done", pages: 1, finals: 1, started_at: iso(T) }]);
    const fetches = scheduleFetches(b.log);
    expect(fetches).toHaveLength(1);
    expect(fetches[0].url).toMatch(new RegExp(`^${schedPath("h1").replace(/[.?]/g, "\\$&")}\\?cb=\\d+$`));
    // Pressed again at once: answered from storage, no fetch, no limit used.
    expect(await press(b.env, "g1")).toMatchObject({ status: 200, body: { contestId: "g1", state: "final", final } });
    expect(scheduleFetches(b.log)).toHaveLength(1);
    expect(logRows(b.db)).toHaveLength(1);
  });

  it("answers the real finals of the fixtures: a one-pointer, a forfeit won with fewer points, a tie, a time-TBA forfeit", async () => {
    const cases = [
      { file: "schedule-ca-mater-dei.json", owner: "2b6b45d3-4465-4750-ba48-a273b674e37c", id: "465916c3-0ffe-4bd9-a3fb-fd87e32a4993", final: { away: 35, home: 36, winner: "home", forfeit: null } },
      { file: "schedule-ca-buchanan.json", owner: "54ef2b21-237c-4544-804f-af1d8e056c2b", id: "12acffc3-540a-4a79-826d-7f62526a2168", final: { away: 27, home: 63, winner: "away", forfeit: "home" } },
      { file: "schedule-ca-gahr.json", owner: "bfee28fb-b0e5-4eb3-86f5-d89e57191cbf", id: "dfd05fc0-bc5a-44a0-8b48-a7adab250629", final: { away: 35, home: 35, winner: null, forfeit: null } },
      { file: "schedule-ca-pasadena.json", owner: "d48f5cb6-2373-4265-b369-9d30cbcc6fc6", id: "d6b02663-7d26-40dc-8bae-e55053faff49", final: { away: 2, home: 0, winner: "away", forfeit: "home" } },
    ];
    for (const c of cases) {
      const b = board();
      seedFromPayload(b.db, fixture(c.file), [c.owner]);
      b.pages[schedPath(c.owner)] = { status: 200, body: JSON.stringify(fixture(c.file)) };
      const res = await press(b.env, c.id);
      expect(res, c.file).toMatchObject({ status: 200, body: { contestId: c.id, state: "final", final: { ...c.final, at: iso(T) } } });
    }
  });

  it("answers in progress and no result from the real payloads, pregame, and missing after reading both teams", async () => {
    const live = board();
    const wpc = "cad9b3b0-2c5e-448d-be29-8bfdc54e1e59";
    seedFromPayload(live.db, fixture("schedule-pa-william-penn-charter.json"), [wpc]);
    live.pages[schedPath(wpc)] = { status: 200, body: JSON.stringify(fixture("schedule-pa-william-penn-charter.json")) };
    expect((await press(live.env, "ac8e3b30-ccea-4dee-bb3e-8a8d4cc6e197")).body).toEqual({
      contestId: "ac8e3b30-ccea-4dee-bb3e-8a8d4cc6e197", state: "pending", final: null, gameState: "in progress",
    });
    const unscored = board();
    const sl = "bf856da2-e3b3-4ab4-a46b-39606e30bb46";
    seedFromPayload(unscored.db, fixture("schedule-ca-san-lorenzo.json"), [sl]);
    unscored.pages[schedPath(sl)] = { status: 200, body: JSON.stringify(fixture("schedule-ca-san-lorenzo.json")) };
    expect((await press(unscored.env, "78e53868-c3f2-42ee-89b2-026acc6dc661")).body).toMatchObject({ state: "pending", gameState: "no result" });
    // Neither press stored anything for its game, or scheduled it.
    expect(finalRow(unscored.db, "78e53868-c3f2-42ee-89b2-026acc6dc661")).toBeUndefined();

    const b = board();
    game(b, { id: "pre", home: "h1", away: "a1", date: FRIDAY });
    expect((await press(b.env, "pre")).body).toEqual({ contestId: "pre", state: "pending", final: null, gameState: "pregame" });
    game(b, { id: "gone", home: "h2", away: "a2", date: FRIDAY }, null);
    b.pages[schedPath("h2")] = schedulePayload("h2", []);
    b.pages[schedPath("a2")] = schedulePayload("a2", []);
    expect((await press(b.env, "gone")).body).toEqual({ contestId: "gone", state: "pending", final: null, gameState: "missing" });
    expect(scheduleFetches(b.log).map((r) => r.url.split("?")[0])).toEqual([schedPath("h1"), schedPath("h2"), schedPath("a2")]);
  });

  it("reads the away team's page only when the home team's does not list the game, or has none", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY }, null);
    b.pages[schedPath("h1")] = schedulePayload("h1", []);
    b.pages[schedPath("a1")] = schedulePayload("a1", [finalTuple("g1", ["h1", 6], ["a1", 7], LOCAL)]);
    expect((await press(b.env, "g1")).body).toMatchObject({ state: "final", final: { away: 7, home: 6, winner: "away" } });
    expect(scheduleFetches(b.log).map((r) => r.url.split("?")[0])).toEqual([schedPath("h1"), schedPath("a1")]);
    expect(logRows(b.db)).toMatchObject([{ status: "done", pages: 2, finals: 1 }]);
    // A home team with no page: the away team's is read first.
    const c = board();
    game(c, { id: "g2", home: "h2", away: "a2", date: FRIDAY }, null);
    c.db.prepare("UPDATE teams SET team_url = NULL WHERE school_id = 'h2'").run();
    c.pages[schedPath("a2")] = schedulePayload("a2", [finalTuple("g2", ["h2", 0], ["a2", 1], LOCAL)]);
    expect((await press(c.env, "g2")).body).toMatchObject({ state: "final", final: { away: 1, home: 0 } });
    expect(scheduleFetches(c.log).map((r) => r.url.split("?")[0])).toEqual([schedPath("a2")]);
  });

  it("answers deleted when MaxPreps deleted the contest, and stops its scheduled checks", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY }, contestTuple("g1", { id: "h1" }, { id: "a1" }, LOCAL, { state: 1, deleted: true }));
    // Checked once by the hourly check already.
    b.db.prepare("INSERT INTO game_finals (contest_id, final, attempts, next_check_at) VALUES ('g1', 0, 2, ?)").run(iso(T + H));
    expect((await press(b.env, "g1")).body).toEqual({ contestId: "g1", state: "deleted", final: null });
    expect(finalRow(b.db, "g1")).toMatchObject({ final: 0, attempts: 2, next_check_at: null, stop_reason: "deleted" });
    expect((await finalsTick(b.env, "cron", T + 2 * H)).note).toBe("no game is due for a finals check");
    // A game with no row yet gets one with no attempt counted.
    game(b, { id: "g2", home: "h2", away: "a2", date: FRIDAY }, contestTuple("g2", { id: "h2" }, { id: "a2" }, LOCAL, { state: 1, deleted: true }));
    at(T + 10 * MIN);
    await press(b.env, "g2");
    expect(finalRow(b.db, "g2")).toMatchObject({ final: 0, attempts: 0, next_check_at: null, stop_reason: "deleted" });
  });

  it("refuses a game that has not started, 7:00 PM venue local for a time-TBA one, with its start", async () => {
    const b = board();
    game(b, { id: "tonight", home: "h1", away: "a1", date: "2026-11-07" });
    game(b, { id: "tba", home: "h2", away: "a2", date: "2026-11-07", time: "00:00" });
    for (const id of ["tonight", "tba"]) {
      expect(await press(b.env, id)).toMatchObject({ status: 409, cache: "no-store", body: { startsAt: "2026-11-08T03:00:00.000Z" } });
    }
    expect(b.log).toEqual([]);
    expect(logRows(b.db)).toEqual([]);
    at(Date.parse("2026-11-08T03:00:00.000Z"));
    expect((await press(b.env, "tba")).status).toBe(200);
  });

  it("limits each game to one press per 5 minutes, with the exact time to try again", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    expect((await press(b.env, "g1")).status).toBe(200);
    at(T + GAME_PRESS_MS - 1);
    expect(await press(b.env, "g1")).toMatchObject({ status: 429, cache: "no-store", body: { retryAt: iso(T + GAME_PRESS_MS), limit: "game" } });
    expect(scheduleFetches(b.log)).toHaveLength(1);
    expect(logRows(b.db)).toHaveLength(1);
    at(T + GAME_PRESS_MS);
    expect((await press(b.env, "g1")).status).toBe(200);
    expect(scheduleFetches(b.log)).toHaveLength(2);
  });

  it("limits all presses to 30 per 10 minutes, retrying when the oldest leaves the window, and still answers stored finals", async () => {
    const b = board();
    for (let i = 0; i <= PRESS_LIMIT; i++) game(b, { id: `g${String(i).padStart(2, "0")}`, home: `h${i}`, away: `a${i}`, date: FRIDAY });
    game(b, { id: "done", home: "hd", away: "ad", date: FRIDAY }, finalTuple("done", ["hd", 1], ["ad", 0], LOCAL));
    await finalsHarvest(b.env.DB, parseSchedule(JSON.parse((b.pages[schedPath("hd")] as { body: string }).body), seasonWindow(FRIDAY)).results, iso(T - H))!.run();
    for (let i = 0; i < PRESS_LIMIT; i++) {
      at(T + i * 1000);
      expect((await press(b.env, `g${String(i).padStart(2, "0")}`)).status, `press ${i}`).toBe(200);
    }
    at(T + 40_000);
    const over = { status: 429, body: { retryAt: iso(T + PRESS_WINDOW_MS), limit: "all" } };
    expect(await press(b.env, "g30")).toMatchObject(over);
    // Both limits on one game: the later time is the one that passes.
    expect(await press(b.env, "g29")).toMatchObject(over);
    // A stored final needs neither a fetch nor the limit.
    expect(await press(b.env, "done")).toMatchObject({ status: 200, body: { state: "final", final: { away: 0, home: 1 } } });
    expect(scheduleFetches(b.log)).toHaveLength(PRESS_LIMIT);
    at(T + PRESS_WINDOW_MS - 1);
    expect((await press(b.env, "g30")).status).toBe(429);
    at(T + PRESS_WINDOW_MS);
    expect((await press(b.env, "g30")).status).toBe(200);
    expect(logRows(b.db)).toHaveLength(PRESS_LIMIT + 1);
  });

  it("validates like the marks endpoints: 404, 400, 413, 415 and 405, writing nothing", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    expect(await press(b.env, "nope")).toMatchObject({ status: 404, body: { error: "unknown contestId" } });
    for (const body of [{ contestId: 1 }, { contestId: "" }, { contestId: "g1' OR 1=1 --" }, { contest: "g1" }, ["g1"], "null", '"g1"', "{bad", ""]) {
      const r = await call(b.env, "/api/finals/fetch", json(body));
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.cache).toBe("no-store");
    }
    const big = JSON.stringify({ contestId: "g1", pad: "x".repeat(FETCH_BODY_MAX) });
    expect((await call(b.env, "/api/finals/fetch", json(big))).status).toBe(413);
    expect((await call(b.env, "/api/finals/fetch", { method: "POST", headers: { "content-type": "text/plain" }, body: '{"contestId":"g1"}' })).status).toBe(415);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const r = await call(b.env, "/api/finals/fetch", method === "GET" ? { method } : json({ contestId: "g1" }, method));
      expect(r, method).toMatchObject({ status: 405, allow: "POST" });
    }
    expect(b.log).toEqual([]);
    expect(logRows(b.db)).toEqual([]);
    expect(finalRows(b.db)).toEqual([]);
  });

  it("refuses during the breaker's cooldown with when it ends, fetching nothing", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    addRun(b.db, 2, "tripped", iso(T - 2 * H), { finishedAt: iso(T - H) });
    expect(await press(b.env, "g1")).toMatchObject({ status: 503, body: { retryAt: iso(T + H) } });
    expect(b.log).toEqual([]);
    expect(logRows(b.db)).toEqual([]);
    at(T + H);
    expect((await press(b.env, "g1")).status).toBe(200);
  });

  it("answers 503 for a press MaxPreps refuses, and the fifth refused press in 10 minutes trips the breaker", async () => {
    const b = board();
    for (let i = 0; i < 7; i++) {
      game(b, { id: `g${i}`, home: `h${i}`, away: `a${i}`, date: FRIDAY }, null);
      b.pages[schedPath(`h${i}`)] = { status: i % 2 ? 429 : 403, body: "refused" };
    }
    // Four refusals over 11 minutes ago no longer count.
    const ins = b.db.prepare("INSERT INTO finals_log (kind, contest_id, started_at, finished_at, status) VALUES ('fetch', 'old', ?, ?, 'blocked')");
    for (let i = 0; i < 4; i++) ins.run(iso(T - BLOCKED_WINDOW_MS - MIN), iso(T - BLOCKED_WINDOW_MS - MIN));
    for (let i = 0; i < 4; i++) {
      at(T + i * MIN);
      const r = await press(b.env, `g${i}`);
      expect(r, `press ${i}`).toMatchObject({ status: 503, body: { error: `MaxPreps refused this fetch (HTTP ${i % 2 ? 429 : 403})` } });
      expect(r.body.retryAt).toBeUndefined();
    }
    expect(logRows(b.db).slice(4).map((r) => r.status)).toEqual(["blocked", "blocked", "blocked", "blocked"]);
    at(T + 4 * MIN);
    const fifth = await press(b.env, "g4");
    expect(fifth).toMatchObject({ status: 503, body: { retryAt: iso(T + 4 * MIN + 2 * H) } });
    expect(logRows(b.db).at(-1)).toMatchObject({ contest_id: "g4", status: "tripped", finished_at: iso(T + 4 * MIN) });
    // Everything that fetches from MaxPreps now waits.
    at(T + 5 * MIN);
    expect(await press(b.env, "g5")).toMatchObject({ status: 503, body: { retryAt: iso(T + 4 * MIN + 2 * H) } });
    expect(scheduleFetches(b.log)).toHaveLength(5);
    expect((await finalsTick(b.env, "cron")).note).toContain("cooling down");
    expect((await tick(b.env, "cron")).note).toContain("cooling down");
    expect(finalRows(b.db)).toEqual([]);
  });

  it("re-resolves the buildId once on a 404 and keeps the new one for the next fetch", async () => {
    const b = board({ buildId: STALE_BID });
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY }, finalTuple("g1", ["h1", 2], ["a1", 0], LOCAL));
    expect((await press(b.env, "g1")).body).toMatchObject({ state: "final" });
    expect(b.log.map((r) => r.url.split("?")[0])).toEqual([
      schedPath("h1", STALE_BID),
      "https://www.maxpreps.com/pa/football/rankings/1/",
      schedPath("h1"),
    ]);
    expect(logRows(b.db)).toMatchObject([{ status: "done", build_id: BID }]);
  });

  it("answers 502 when MaxPreps cannot be reached, keeping the row's limit", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY }, null);
    b.pages[schedPath("h1")] = { status: 500, body: "boom" };
    expect((await press(b.env, "g1")).status).toBe(502);
    expect(logRows(b.db)).toMatchObject([{ status: "failed" }]);
    at(T + MIN);
    expect(await press(b.env, "g1")).toMatchObject({ status: 429, body: { limit: "game" } });
  });

  it("writes only game_finals and finals_log", async () => {
    const b = board();
    game(b, { id: "f", home: "h1", away: "a1", date: FRIDAY }, finalTuple("f", ["h1", 3], ["a1", 0], LOCAL));
    game(b, { id: "d", home: "h2", away: "a2", date: FRIDAY }, contestTuple("d", { id: "h2" }, { id: "a2" }, LOCAL, { state: 1, deleted: true }));
    game(b, { id: "p", home: "h3", away: "a3", date: FRIDAY });
    b.pages[schedPath("h3")] = schedulePayload("h3", [contestTuple("p", { id: "h3" }, { id: "a3" }, "2026-11-06T20:00:00"), contestTuple("new", { id: "h3" }, { id: "zz" }, "2026-11-13T19:00:00")], "9-0");
    const before = snapshot(b.db);
    const writes = logWrites(b.db, ["games", "teams", "runs", "scrape_queue"]);
    for (const id of ["f", "d", "p"]) expect((await press(b.env, id)).status).toBe(200);
    expect(writes()).toEqual([]);
    expect(snapshot(b.db)).toEqual(before);
  });

  it("answers 503 without migration 0006", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    b.db.exec("DROP TABLE game_finals");
    expect((await press(b.env, "g1")).status).toBe(503);
    expect(b.log).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// "Final made" marks

describe("Final made marks", () => {
  const put = (env: Env, body: unknown, init: RequestInit = {}) => call(env, "/api/final-marks", { ...json(body, "PUT"), ...init });
  const get = (env: Env, q: string) => call(env, `/api/final-marks${q}`);
  const rows = (b: Board) => b.db.prepare("SELECT * FROM final_marks ORDER BY contest_id").all();
  // A game's final (g1's by default), harvested at the given time.
  async function harvest(b: Board, home: number, away: number, when: number, id = "g1", teams: [string, string] = ["h1", "a1"]) {
    const p = JSON.parse(schedulePayload(teams[0], [finalTuple(id, [teams[0], home], [teams[1], away], LOCAL)]).body);
    await finalsHarvest(b.env.DB, parseSchedule(p, seasonWindow(FRIDAY)).results, iso(when))?.run();
  }
  const listed = async (b: Board) => {
    const list = (await bodyOf(await apiGames(b.env, FRIDAY, "ca"))) as { games: Record<string, unknown>[] };
    const g = list.games.find((x) => x.contestId === "g1")!;
    return { finalMade: g.finalMade, finalChanged: g.finalChanged };
  };

  it("sets explicit states; updated_at moves only when made changes", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    const step = async (ms: number, made: boolean, updatedAt: number) => {
      at(ms);
      const r = await put(b.env, { contestId: "g1", made });
      expect(r, `${made} at ${iso(ms)}`).toEqual({
        status: 200, cache: "no-store", allow: null,
        body: { contestId: "g1", made, updatedAt: iso(updatedAt), changed: false },
      });
      expect(rows(b)).toEqual([{ contest_id: "g1", made: made ? 1 : 0, updated_at: iso(updatedAt) }]);
    };
    await step(T, true, T);
    await step(T + MIN, true, T);
    await step(T + 2 * MIN, false, T + 2 * MIN);
    await step(T + 3 * MIN, false, T + 2 * MIN);
    await step(T + 4 * MIN, true, T + 4 * MIN);
  });

  it("rejects unknown games and bad bodies as /api/marks does, writing nothing, and answers only GET and PUT", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    expect(await put(b.env, { contestId: "nope", made: true })).toMatchObject({ status: 404, body: { error: "unknown contestId" } });
    for (const body of [{ contestId: "g1", made: "true" }, { contestId: "g1", made: 1 }, { contestId: "g1" }, { made: true }, { contestId: "", made: true }, [{ contestId: "g1", made: true }], "{bad", ""]) {
      expect((await put(b.env, body)).status, JSON.stringify(body)).toBe(400);
    }
    const big = JSON.stringify({ contestId: "g1", made: true, pad: "x".repeat(MARK_BODY_MAX) });
    expect((await put(b.env, big)).status).toBe(413);
    expect((await put(b.env, { contestId: "g1", made: true }, { headers: { "content-type": "text/plain" } })).status).toBe(415);
    for (const method of ["POST", "DELETE"]) {
      expect(await call(b.env, "/api/final-marks", json({ contestId: "g1", made: true }, method)), method).toMatchObject({ status: 405, allow: "GET, PUT" });
    }
    expect(rows(b)).toEqual([]);
    for (const q of ["", "?date=", "?date=2026-11-6", "?date=today"]) {
      expect(await get(b.env, q), q).toMatchObject({ status: 400, cache: "no-store" });
    }
  });

  it("flags a final corrected after its box was checked until the box is unchecked and checked again; checking again alone keeps it", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    game(b, { id: "g2", home: "h2", away: "a2", date: FRIDAY });
    await harvest(b, 21, 14, T - H);
    await harvest(b, 10, 3, T - H, "g2", ["h2", "a2"]);
    // Checked after the final was read: not changed.
    expect((await put(b.env, { contestId: "g1", made: true })).body).toMatchObject({ made: true, changed: false });
    expect((await put(b.env, { contestId: "g2", made: true })).body).toMatchObject({ made: true, changed: false });
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: false });
    expect((await get(b.env, `?date=${FRIDAY}`)).body).toEqual({ date: FRIDAY, made: ["g1", "g2"], unmade: [], changed: [] });
    // The same final read again is no change.
    await harvest(b, 21, 14, T + MIN);
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: false });
    // A correction lands.
    await harvest(b, 24, 14, T + 2 * MIN);
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: true });
    expect((await get(b.env, `?date=${FRIDAY}`)).body).toEqual({ date: FRIDAY, made: ["g1", "g2"], unmade: [], changed: ["g1"] });
    // Checking again without unchecking keeps the flag (and updated_at).
    at(T + 3 * MIN);
    expect((await put(b.env, { contestId: "g1", made: true })).body).toEqual({ contestId: "g1", made: true, updatedAt: iso(T), changed: true });
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: true });
    // Unchecked: no flag.
    at(T + 4 * MIN);
    expect((await put(b.env, { contestId: "g1", made: false })).body).toMatchObject({ made: false, changed: false });
    expect(await listed(b)).toEqual({ finalMade: false, finalChanged: false });
    expect((await get(b.env, `?date=${FRIDAY}`)).body).toEqual({ date: FRIDAY, made: ["g2"], unmade: ["g1"], changed: [] });
    // Checked again: the graphic is redone from the corrected final.
    at(T + 5 * MIN);
    expect((await put(b.env, { contestId: "g1", made: true })).body).toEqual({ contestId: "g1", made: true, updatedAt: iso(T + 5 * MIN), changed: false });
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: false });
    // The preview mark is a separate flag.
    const g1 = ((await bodyOf(await apiGames(b.env, FRIDAY, "ca"))) as { games: Record<string, unknown>[] }).games.find((g) => g.contestId === "g1")!;
    expect(g1.made).toBe(false);
  });

  // Spec 2026-11-08: a checking write names the score its page showed.
  const check = (env: Env, shown: unknown, id = "g1") => put(env, { contestId: id, made: true, shown });

  it("flags at once a box checked from a score other than the stored final, until it is checked again from the stored one", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    // Stored: a1 14 at h1 21, read an hour ago.
    await harvest(b, 21, 14, T - H);
    // Checked from the stored score: no flag, the usual updated_at.
    expect((await check(b.env, { away: 14, home: 21 })).body).toEqual({ contestId: "g1", made: true, updatedAt: iso(T), changed: false });
    at(T + MIN);
    expect((await put(b.env, { contestId: "g1", made: false })).body).toMatchObject({ made: false, changed: false });
    // Checked from a page still showing an older score: flagged at once, the
    // box counting as checked one second before the final was stored.
    at(T + 2 * MIN);
    expect((await check(b.env, { away: 14, home: 17 })).body).toEqual({
      contestId: "g1", made: true, updatedAt: iso(T - H - 1000), changed: true,
    });
    expect(rows(b)).toEqual([{ contest_id: "g1", made: 1, updated_at: iso(T - H - 1000) }]);
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: true });
    expect((await get(b.env, `?date=${FRIDAY}`)).body).toEqual({ date: FRIDAY, made: ["g1"], unmade: [], changed: ["g1"] });
    // Checking again without unchecking, even from the stored score, keeps it.
    at(T + 3 * MIN);
    expect((await check(b.env, { away: 14, home: 21 })).body).toMatchObject({ updatedAt: iso(T - H - 1000), changed: true });
    // Unchecked and checked again from the stored score: cleared.
    at(T + 4 * MIN);
    await put(b.env, { contestId: "g1", made: false });
    at(T + 5 * MIN);
    expect((await check(b.env, { away: 14, home: 21 })).body).toEqual({ contestId: "g1", made: true, updatedAt: iso(T + 5 * MIN), changed: false });
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: false });
  });

  it("flags a checked box when another page checks it again from an outdated score", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    await harvest(b, 21, 14, T - H);
    expect((await check(b.env, { away: 14, home: 21 })).body).toMatchObject({ changed: false });
    // A second page, its view a poll behind, checks it from the old score.
    at(T + MIN);
    expect((await check(b.env, { away: 7, home: 21 })).body).toMatchObject({ made: true, changed: true });
    expect(await listed(b)).toEqual({ finalMade: true, finalChanged: true });
  });

  it("compares on the board's own teams, whichever team the stored final calls home", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    // MaxPreps lists a1 as home: a1 30, h1 7. The board shows a1 30 at h1 7.
    await harvest(b, 30, 7, T - H, "g1", ["a1", "h1"]);
    expect((await check(b.env, { away: 30, home: 7 })).body).toMatchObject({ changed: false });
    at(T + MIN);
    await put(b.env, { contestId: "g1", made: false });
    at(T + 2 * MIN);
    expect((await check(b.env, { away: 7, home: 30 })).body).toMatchObject({ changed: true });
  });

  it("ignores the shown score of an unchecking write, of a game with no final, and of a final on other teams", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    game(b, { id: "g2", home: "h2", away: "a2", date: FRIDAY });
    game(b, { id: "g3", home: "h3", away: "a3", date: FRIDAY });
    await harvest(b, 21, 14, T - H);
    await harvest(b, 10, 3, T - H, "g3", ["x3", "y3"]);
    expect((await put(b.env, { contestId: "g1", made: false, shown: { away: 0, home: 0 } })).body).toEqual({
      contestId: "g1", made: false, updatedAt: iso(T), changed: false,
    });
    expect((await check(b.env, { away: 1, home: 2 }, "g2")).body).toEqual({ contestId: "g2", made: true, updatedAt: iso(T), changed: false });
    expect((await check(b.env, { away: 1, home: 2 }, "g3")).body).toEqual({ contestId: "g3", made: true, updatedAt: iso(T), changed: false });
    // A write that names no score, or null, works as before.
    expect((await check(b.env, null)).body).toEqual({ contestId: "g1", made: true, updatedAt: iso(T), changed: false });
  });

  it("refuses a shown score that is not two whole numbers of points, writing nothing", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    await harvest(b, 21, 14, T - H);
    for (const shown of ["14-21", [14, 21], { away: 14 }, { away: "14", home: 21 }, { away: -1, home: 21 }, { away: 1.5, home: 21 }, { away: 14, home: 1000 }, true]) {
      expect(await check(b.env, shown), JSON.stringify(shown)).toMatchObject({ status: 400, cache: "no-store" });
    }
    expect(rows(b)).toEqual([]);
  });

  it("the poll query walks the marks, not the date's games", () => {
    const b = board();
    const plan = b.db.prepare(`EXPLAIN QUERY PLAN ${FINAL_MARKS_ON_DATE_SQL}`).all(FRIDAY) as { detail: string }[];
    expect(plan[0].detail).toMatch(/^SCAN m\b/);
    expect(plan[1].detail).toMatch(/^SEARCH g USING (INDEX sqlite_autoindex_games_1|PRIMARY KEY) \(contest_id=\?\)/);
  });
});

// ---------------------------------------------------------------------------
// The finals fields of /api/games

describe("/api/games finals fields", () => {
  type ListGame = Record<string, unknown> & { contestId: string };
  const list = async (env: Env, date = FRIDAY, scope = "ca") =>
    ((await bodyOf(await apiGames(env, date, scope))) as { games: ListGame[] }).games;
  const storeFinal = (b: Board, id: string, awayId: string, away: number, homeId: string, home: number, o: { winner?: string | null; forfeit?: string | null } = {}) =>
    b.db
      .prepare(
        `INSERT INTO game_finals (contest_id, final, away_id, away_score, home_id, home_score, winner_id, forfeit_id, fetched_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, awayId, away, homeId, home, o.winner === undefined ? (away > home ? awayId : home > away ? homeId : null) : o.winner, o.forfeit ?? null, iso(T - H));

  it("maps a stored final onto the board's away and home by school id in either order, and none for other teams", async () => {
    const b = board();
    for (const [id, i] of [["inorder", 1], ["swapped", 2], ["other", 3], ["forfeit", 4], ["tie", 5], ["none", 6], ["checking", 7]] as const) {
      game(b, { id, home: `h${i}`, away: `a${i}`, date: FRIDAY });
    }
    const before = await list(b.env);
    storeFinal(b, "inorder", "a1", 14, "h1", 21);
    // Stored with the teams the other way round (MaxPreps turned home and away around since).
    storeFinal(b, "swapped", "h2", 21, "a2", 14);
    storeFinal(b, "other", "zz", 3, "h3", 0);
    storeFinal(b, "forfeit", "a4", 63, "h4", 27, { winner: "h4", forfeit: "a4" });
    storeFinal(b, "tie", "a5", 35, "h5", 35);
    b.db.prepare("INSERT INTO game_finals (contest_id, final, attempts, next_check_at) VALUES ('checking', 0, 2, ?)").run(iso(T + H));
    const after = await list(b.env);
    const finals = Object.fromEntries(after.map((g) => [g.contestId, g.final]));
    const at = iso(T - H);
    expect(finals).toEqual({
      inorder: { away: 14, home: 21, winner: "home", forfeit: null, at },
      swapped: { away: 14, home: 21, winner: "home", forfeit: null, at },
      other: null,
      forfeit: { away: 63, home: 27, winner: "home", forfeit: "away", at },
      tie: { away: 35, home: 35, winner: null, forfeit: null, at },
      none: null,
      checking: null,
    });
    // Everything else stays as it was: the same games, order and fields.
    const strip = (gs: ListGame[]) => gs.map(({ final: _f, ...g }) => g);
    expect(strip(after)).toEqual(strip(before));
    expect(after.every((g) => g.finalMade === false && g.finalChanged === false)).toBe(true);
  });

  it("gives startsAt, 7:00 PM venue local for a time-TBA game", async () => {
    const b = board();
    game(b, { id: "set", home: "h1", away: "a1", date: FRIDAY, time: "15:30" });
    game(b, { id: "tba", home: "h2", away: "a2", date: FRIDAY, time: "00:00" });
    const starts = Object.fromEntries((await list(b.env)).map((g) => [g.contestId, [g.kickoffEt, g.startsAt]]));
    expect(starts).toEqual({
      set: ["2026-11-06T18:30:00-05:00", "2026-11-06T23:30:00.000Z"],
      tba: ["2026-11-06T03:00:00-05:00", "2026-11-07T03:00:00.000Z"],
    });
  });

  it("keeps the board up without migration 0006: no finals and no Final made marks, Preview made marks still read", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    storeFinal(b, "g1", "a1", 7, "h1", 0);
    b.db.prepare("INSERT INTO final_marks (contest_id, made, updated_at) VALUES ('g1', 1, ?)").run(iso(T));
    b.db.prepare("INSERT INTO preview_marks (contest_id, made, updated_at) VALUES ('g1', 1, ?)").run(iso(T));
    const full = (await list(b.env))[0];
    expect(full).toMatchObject({ made: true, finalMade: true, final: { away: 7, home: 0 } });
    b.db.exec("DROP TABLE final_marks");
    expect((await list(b.env))[0]).toEqual({ ...full, finalMade: false, finalChanged: false });
    b.db.exec("DROP TABLE game_finals");
    const bare = (await list(b.env))[0];
    expect(bare).toEqual({ ...full, final: null, finalMade: false, finalChanged: false });
    // And without 0005 too.
    b.db.exec("DROP TABLE preview_marks");
    expect((await list(b.env))[0]).toEqual({ ...bare, made: false });
    const routed = await call(b.env, `/api/games?date=${FRIDAY}&scope=ca`);
    expect(routed.status).toBe(200);
  });

  it("falls back only for a missing table: any other error in the finals join still surfaces", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    b.db.exec("ALTER TABLE game_finals RENAME COLUMN away_score TO away_points");
    await expect(apiGames(b.env, FRIDAY, "ca")).rejects.toThrow(/no such column: gf.away_score/);
  });
});

// ---------------------------------------------------------------------------
// /api/finals/latest and /api/meta

describe("/api/finals/latest", () => {
  const latest = (env: Env) => call(env, "/api/finals/latest");
  const store = (b: Board, id: string, away: string, home: string) =>
    b.db
      .prepare(
        `INSERT INTO game_finals (contest_id, final, away_id, away_score, home_id, home_score, winner_id, fetched_at)
         VALUES (?, 1, ?, 7, ?, 0, ?, ?)`,
      )
      .run(id, away, home, away, iso(T));

  it("is the latest date on or before today (Pacific) of a board game with a final on its own teams", async () => {
    const b = board();
    expect(await latest(b.env)).toMatchObject({ status: 200, cache: "no-store", body: { date: null } });
    game(b, { id: "thu", home: "h1", away: "a1", date: "2026-11-05" });
    store(b, "thu", "a1", "h1");
    // A national game between pool teams.
    game(b, { id: "fri", home: "n1", away: "n2", date: FRIDAY, isCa: 0, matchup: 80, venueState: "TX", zone: "America/Chicago" }, undefined, { pool: true });
    store(b, "fri", "n2", "n1");
    expect((await latest(b.env)).body).toEqual({ date: FRIDAY });
    // None of these counts: tomorrow, hidden, off the board, a national game
    // with a team outside the pool, a final on other teams, a final = 0 row.
    game(b, { id: "sun", home: "h2", away: "a2", date: "2026-11-08" });
    store(b, "sun", "a2", "h2");
    for (const [id, o] of [
      ["hid", { hidden: iso(T) }],
      ["stale", { lastSeenRun: 0 }],
      ["half", { isCa: 0 as const, matchup: 99 }],
      ["mix", {}],
      ["zero", {}],
    ] as const) {
      game(b, { id, home: `h-${id}`, away: `a-${id}`, date: "2026-11-07", ...o });
    }
    for (const id of ["hid", "stale", "half"]) store(b, id, `a-${id}`, `h-${id}`);
    store(b, "mix", "zz", "h-mix");
    b.db.prepare("INSERT INTO game_finals (contest_id, final, attempts) VALUES ('zero', 0, 1)").run();
    expect((await latest(b.env)).body).toEqual({ date: FRIDAY });
    b.db.prepare("DELETE FROM game_finals WHERE contest_id = 'fri'").run();
    expect((await latest(b.env)).body).toEqual({ date: "2026-11-05" });
    expect(await call(b.env, "/api/finals/latest", { method: "POST" })).toMatchObject({ status: 405, allow: "GET" });
    b.db.exec("DROP TABLE game_finals");
    expect((await latest(b.env)).body).toEqual({ date: null });
  });
});

describe("/api/meta finals", () => {
  it("lists the 10 newest finals_log rows newest first, plus any still running beyond them; [] without the table", async () => {
    const b = board();
    const ins = b.db.prepare(
      "INSERT INTO finals_log (kind, contest_id, started_at, finished_at, status, pages, finals, notes) VALUES (?, ?, ?, ?, ?, 1, 0, 'n')",
    );
    // id 1 is a check still running; 2..12 are finished presses.
    ins.run("check", null, iso(T - 2 * MIN), null, "running");
    for (let i = 2; i <= 12; i++) ins.run("fetch", `g${i}`, iso(T - MIN), iso(T - MIN), "done");
    const meta = await call(b.env, "/api/meta");
    const finals = meta.body.finals as Record<string, unknown>[];
    expect(finals.map((r) => r.id)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 1]);
    expect(finals.at(-1)).toEqual({
      id: 1, kind: "check", contest_id: null, status: "running", started_at: iso(T - 2 * MIN), finished_at: null, pages: 1, finals: 0, notes: "n",
    });
    expect((meta.body.runs as unknown[]).length).toBe(1);
    b.db.exec("DROP TABLE finals_log");
    expect((await call(b.env, "/api/meta")).body.finals).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Routing: /admin/finals and the seven crons

describe("routing", () => {
  const WRANGLER = readFileSync(join(REPO, "wrangler.jsonc"), "utf8");
  const CRONS = JSON.parse(/"crons":\s*(\[[^\]]*\])/.exec(WRANGLER)![1]) as string[];

  it("FINALS_CRON is one of wrangler.jsonc's crons, exactly once, and every cron routes to one tick", () => {
    expect(FINALS_CRON).toBe("30 * * * *");
    expect(CRONS.filter((c) => c === FINALS_CRON)).toHaveLength(1);
    expect(CRONS.filter((c) => c === PATCH_CRON)).toHaveLength(1);
    expect(CRONS).toHaveLength(7);
  });

  it("every window fires each minute from minute 0 of its hours, so a check at minute 30 never starts with a window's seed", () => {
    // A window seeds its run at its first tick, minute 0, and the runs of
    // 2026-10 and 2026-11 finished in 11 minutes at most: by minute 30 the
    // window's ticks are idle. A window starting at minute 30 would seed
    // beside the check.
    for (const cron of CRONS.filter((c) => c !== FINALS_CRON)) {
      expect(cron.split(/\s+/)[0], cron).toBe("*");
      expect(cron.split(/\s+/)[1], cron).toMatch(/^\d{1,2}(-\d{1,2})?$/);
    }
    expect(FINALS_CRON.split(/\s+/).slice(0, 2)).toEqual(["30", "*"]);
  });

  it("runs one finals check from /admin/finals, behind the admin key, ignoring the cooldown", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
    addRun(b.db, 2, "tripped", iso(T - 2 * H), { finishedAt: iso(T - H) });
    for (const q of ["", "?key=wrong"]) expect((await call(b.env, `/admin/finals${q}`)).status).toBe(401);
    expect(logRows(b.db)).toEqual([]);
    expect(await call(b.env, "/admin/finals?key=k")).toMatchObject({ status: 200, body: { state: "done", due: 1, fetched: 1 } });
  });

  it("routes each of the seven crons: the finals cron to the check, the patch cron to the patch, the rest to full sweeps, each then the alert sweep", async () => {
    for (const cron of CRONS) {
      const b = board();
      game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY });
      const posts: string[] = [];
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        posts.push(JSON.parse(String(init.body)).content as string);
        return new Response(null, { status: 204 });
      });
      b.env.ALERT_WEBHOOK_URL = "https://discord.test/api/webhooks/1/secret";
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
      await worker.scheduled({ cron, scheduledTime: T } as unknown as ScheduledController, b.env, ctx);
      await Promise.all(pending);
      const runs = (b.db.prepare("SELECT status FROM runs WHERE run_id > 1").all() as { status: string }[]).map((r) => r.status);
      const checks = logRows(b.db).filter((r) => r.kind === "check");
      if (cron === FINALS_CRON) {
        expect(runs, cron).toEqual([]);
        expect(checks, cron).toMatchObject([{ status: "done" }]);
      } else {
        expect(runs, cron).toHaveLength(1);
        expect(runs[0].startsWith("patch_"), cron).toBe(cron === PATCH_CRON);
        expect(checks, cron).toEqual([]);
      }
      // The alert sweep ran after the tick (the one-time armed message).
      expect(posts.some((p) => p.includes("alerts are armed")), cron).toBe(true);
      vi.unstubAllGlobals();
    }
  });

  it("alerts once on a finals check or press that tripped the breaker, from the finals cron itself", async () => {
    const b = board();
    for (let i = 0; i < 6; i++) {
      game(b, { id: `g${i}`, home: `h${i}`, away: `a${i}`, date: FRIDAY }, null);
      b.pages[schedPath(`h${i}`)] = { status: 403, body: "refused" };
    }
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      posts.push(JSON.parse(String(init.body)).content as string);
      return new Response(null, { status: 204 });
    });
    b.env.ALERT_WEBHOOK_URL = "https://discord.test/api/webhooks/1/secret";
    const fire = async (ms: number) => {
      at(ms);
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
      await worker.scheduled({ cron: FINALS_CRON, scheduledTime: ms } as unknown as ScheduledController, b.env, ctx);
      await Promise.all(pending);
    };
    // 18:30: the check gets 5 x 403 and trips the breaker.
    await fire(T + 30 * MIN);
    expect(logRows(b.db).filter((r) => r.kind === "check")).toMatchObject([{ status: "tripped" }]);
    const trip = posts.filter((p) => p.includes("circuit breaker tripped by finals check 1"));
    expect(trip).toHaveLength(1);
    expect(trip[0]).toMatch(/^hs-slate: circuit breaker tripped by finals check 1 \(started 2026-11-07 18:30 UTC\): .*circuit breaker: \d x 403.*Cron sweeps, patches and finals checks idle for 2 hours\./);
    // The next hour's cron (cooling down) does not repeat it.
    await fire(T + 90 * MIN);
    expect(posts.filter((p) => p.includes("circuit breaker tripped by finals"))).toHaveLength(1);
    vi.unstubAllGlobals();
    // A press that trips it alerts too, naming its game; a database without
    // migration 0006 has no finals trip to report.
    const c = board();
    c.db.prepare("INSERT INTO finals_log (kind, contest_id, started_at, finished_at, status, notes) VALUES ('fetch', 'g9', ?, ?, 'tripped', 'MaxPreps refused the page (HTTP 429)')").run(
      iso(T - MIN), iso(T - MIN),
    );
    const due = await collectAlerts(c.env.DB, T, { doubles: false, armed: false });
    expect(due.filter((a) => a.key.startsWith("finals:"))).toEqual([
      {
        key: "finals:1:tripped",
        text: expect.stringMatching(/^hs-slate: circuit breaker tripped by Fetch final press 1 \(game g9\) \(started 2026-11-07 17:59 UTC\): MaxPreps refused the page \(HTTP 429\)\./),
      },
    ]);
    c.db.exec("DROP TABLE finals_log");
    expect((await collectAlerts(c.env.DB, T, { doubles: false, armed: false })).filter((a) => a.key.startsWith("finals:"))).toEqual([]);
  });
});
