// The final scores' API contract (spec 2026-11-07) with both sides real: the
// worker's own answers (src/index.ts over the node:sqlite world of
// test/finals-world.ts) read by the site's own readers and stores
// (web/src/lib.ts, finals.ts and marks.ts), with nothing in between. The
// other finals tests check each side against the contract as written; this
// one checks that the two agree on field names, shapes and status codes.

import { afterEach, describe, expect, it } from "vitest";
import type { Env } from "../src/engine";
import { finalsHarvest } from "../src/finals";
import worker from "../src/index";
import { parseSchedule, seasonWindow } from "../src/scrape";
import { Finals, fetchHint, fetchLabel, retryClock, type FetchStatus } from "../web/src/finals";
import { finalNote, finalText, forfeitTeam, gameFinal, hasStarted, startsAtMs, type Game } from "../web/src/lib";
import { FINAL_MARKS, Marks } from "../web/src/marks";
import {
  addRun,
  board,
  contestTuple,
  finalRow,
  finalTuple,
  game,
  schedPath,
  scheduleFetches,
  schedulePayload,
  type Board,
} from "./finals-world";

const ORIGIN_TEST = "https://hs-slate.test";
// A Friday long past and a date far ahead, so which games have started does
// not depend on when the suite runs.
const FRIDAY = "2026-11-06";
const LOCAL = `${FRIDAY}T19:00:00`;
const LATER = "2030-11-15";
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The site's browser hooks, its fetch going straight to the worker.
function siteEnv(env: Env) {
  const quiet = { addEventListener: () => undefined, removeEventListener: () => undefined };
  return {
    fetch: (url: string, init: RequestInit) => worker.fetch(new Request(`${ORIGIN_TEST}${url}`, init), env),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
    doc: { ...quiet, visibilityState: "visible" },
    win: quiet,
  };
}

const stores: { dispose(): void }[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.dispose();
});

async function until(ok: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(5);
  }
}

async function list(env: Env, date: string): Promise<Game[]> {
  const res = await worker.fetch(new Request(`${ORIGIN_TEST}/api/games?date=${date}&scope=ca`), env);
  expect(res.status).toBe(200);
  return ((await res.json()) as { games: Game[] }).games;
}

// Stores a schedule payload's finals as a sweep would.
async function harvest(b: Board, owner: string, contests: unknown[][]): Promise<void> {
  const payload = JSON.parse(schedulePayload(owner, contests).body);
  const statement = finalsHarvest(b.env.DB, parseSchedule(payload, seasonWindow("2026-11-07")).results, iso(Date.now()));
  if (!statement) throw new Error("no finals to store");
  await statement.run();
}

// Friday's board: a 51-14 road win, a forfeit by the away team (posted
// 0-2), a 35-35 tie (all three stored), a time-TBA game with no score
// reported, a deleted game, one whose page MaxPreps refuses, two more for
// the limits, and one game far ahead.
async function friday(): Promise<Board> {
  const b = board();
  for (const n of [1, 2, 3, 7]) game(b, { id: `g${n}`, home: `h${n}`, away: `a${n}`, date: FRIDAY }, null);
  game(b, { id: "g4", home: "h4", away: "a4", date: FRIDAY, time: "00:00" }, contestTuple("g4", { id: "h4" }, { id: "a4" }, `${FRIDAY}T00:00:00`, { state: 5, reason: "" }));
  game(b, { id: "g5", home: "h5", away: "a5", date: LATER });
  game(b, { id: "g6", home: "h6", away: "a6", date: FRIDAY }, contestTuple("g6", { id: "h6" }, { id: "a6" }, LOCAL, { state: 1, deleted: true }));
  b.pages[schedPath("h7")] = { status: 403, body: "" };
  for (const n of [8, 9]) game(b, { id: `g${n}`, home: `h${n}`, away: `a${n}`, date: FRIDAY });
  await harvest(b, "h1", [
    finalTuple("g1", ["h1", 14], ["a1", 51], LOCAL),
    finalTuple("g2", ["h2", 2], ["a2", 0], LOCAL, { forfeit: "away" }),
    finalTuple("g3", ["h3", 35], ["a3", 35], LOCAL),
  ]);
  return b;
}

describe("the site reads the worker's finals", () => {
  it("a list's games: each final on the board's own teams as the board shows it, the kickoff, the marks", async () => {
    const b = await friday();
    const games = Object.fromEntries((await list(b.env, FRIDAY)).map((g) => [g.contestId, g]));
    expect(gameFinal(games.g1)).toMatchObject({ away: 51, home: 14, winner: "away", forfeit: null });
    expect(finalText(gameFinal(games.g1)!)).toBe("51-14 F");
    expect(finalNote(games.g1)).toBeNull();
    expect(finalText(gameFinal(games.g2)!)).toBe("0-2 FFT");
    expect(forfeitTeam(games.g2, gameFinal(games.g2))?.name).toBe("School a2");
    expect(finalNote(games.g2)).toBe("MaxPreps lists this game as a forfeit by School a2 (posted 0-2).");
    expect(finalText(gameFinal(games.g3)!)).toBe("35-35 F");
    expect(finalNote(games.g3)).toBe("MaxPreps lists this game as a 35-35 tie.");
    // No final yet, and started: a time-TBA game starts at 7:00 PM at the
    // venue, so the site offers Fetch final from then on.
    expect(games.g4.final).toBeNull();
    expect(gameFinal(games.g4)).toBeNull();
    expect(games.g4.startsAt).toBe("2026-11-07T03:00:00.000Z");
    expect(startsAtMs(games.g4)).toBe(Date.parse("2026-11-07T03:00:00.000Z"));
    expect(hasStarted(games.g4, Date.now())).toBe(true);
    for (const g of Object.values(games)) {
      expect(g.finalMade, g.contestId).toBe(false);
      expect(g.finalChanged, g.contestId).toBe(false);
      expect(Number.isFinite(Date.parse(g.startsAt ?? "")), g.contestId).toBe(true);
    }
    const [later] = await list(b.env, LATER);
    expect(hasStarted(later, Date.now())).toBe(false);
  });

  it("Fetch final: every answer the worker gives, as the button shows it", async () => {
    const b = await friday();
    const finals = new Finals(siteEnv(b.env));
    stores.push(finals);
    const press = async (id: string): Promise<FetchStatus> => {
      finals.fetch(id, id);
      await until(() => finals.status(id).kind !== "busy");
      return finals.status(id);
    };
    const shown = (s: FetchStatus) => ({ label: fetchLabel(s), hint: fetchHint(s) });

    // A stored final: answered at once, without reading MaxPreps.
    expect(await press("g1")).toEqual({ kind: "idle" });
    expect(finals.finalOf({ contestId: "g1" })).toMatchObject({ away: 51, home: 14, winner: "away", forfeit: null });
    expect(scheduleFetches(b.log)).toHaveLength(0);
    // Kicked off with no score reported: No final yet. Again within 5
    // minutes: Try at the time the worker gives, on the Pacific clock.
    const t0 = Date.now();
    expect(shown(await press("g4"))).toEqual({ label: "No final yet", hint: "MaxPreps has not posted this game's final yet." });
    expect(finals.status("g4")).toEqual({ kind: "pending", gameState: "no result" });
    const again = await press("g4");
    expect(again).toMatchObject({ kind: "retry", limit: "game" });
    const retryAt = Date.parse((again as { retryAt: string }).retryAt);
    expect(retryAt).toBeGreaterThanOrEqual(t0 + 5 * MIN);
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 5 * MIN);
    expect(shown(again)).toEqual({ label: `Try at ${retryClock(iso(retryAt))}`, hint: "This game was fetched in the last 5 minutes." });
    // Deleted on MaxPreps (its checks stop); MaxPreps refusing the page
    // (403); not started yet by the worker's clock (409); no such game (404).
    expect(shown(await press("g6"))).toEqual({ label: "Deleted on MaxPreps", hint: "MaxPreps deleted this game." });
    expect(finalRow(b.db, "g6")).toMatchObject({ final: 0, stop_reason: "deleted" });
    expect(shown(await press("g7"))).toEqual({ label: "Fetch failed", hint: "MaxPreps refused this read. Try again in a few minutes." });
    const early = await press("g5");
    expect(early).toMatchObject({ kind: "early", startsAt: expect.any(String) });
    const startsAt = (early as { startsAt: string }).startsAt;
    expect(Date.parse(startsAt)).toBeGreaterThan(Date.now());
    expect(shown(early)).toEqual({ label: `Starts ${retryClock(startsAt)}`, hint: "This game has not started yet; Fetch final works from its kickoff on." });
    expect(await press("nope")).toEqual({ kind: "failed" });

    // The site's own limit, 30 presses in 10 minutes.
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      b.db.prepare("INSERT INTO finals_log (kind, contest_id, started_at, status) VALUES ('fetch', ?, ?, 'done')").run(`x${i}`, iso(now - 2 * MIN));
    }
    const all = await press("g8");
    expect(all).toMatchObject({ kind: "retry", limit: "all" });
    expect(Date.parse((all as { retryAt: string }).retryAt)).toBe(now - 2 * MIN + 10 * MIN);
    expect(fetchHint(all)).toBe("The site's fetch limit (30 every 10 minutes) is used up.");

    // The circuit breaker's cooldown, 2 hours from a trip.
    addRun(b.db, 2, "tripped", iso(now - 20 * MIN), { finishedAt: iso(now - 10 * MIN) });
    const cooling = await press("g9");
    expect(cooling).toMatchObject({ kind: "retry", limit: "breaker" });
    expect(Date.parse((cooling as { retryAt: string }).retryAt)).toBe(now - 10 * MIN + 120 * MIN);
    expect(fetchHint(cooling)).toBe("MaxPreps refused recent requests, so fetching pauses for a while.");
  });

  it("a press that reads a final: the site shows it at once, and the next list carries it", async () => {
    const b = board();
    game(b, { id: "g1", home: "h1", away: "a1", date: FRIDAY }, finalTuple("g1", ["h1", 21], ["a1", 28], LOCAL, { forfeit: "home", homeResult: "L" }));
    const finals = new Finals(siteEnv(b.env));
    stores.push(finals);
    const [before] = await list(b.env, FRIDAY);
    expect(finals.finalOf(before)).toBeNull();
    finals.fetch("g1", "School a1 at School h1");
    await until(() => finals.finalOf({ contestId: "g1" }) !== null);
    const pressed = finals.finalOf({ contestId: "g1" })!;
    expect(finalText(pressed)).toBe("28-21 FFT");
    expect(finals.lastOutcome()).toMatchObject({ contestId: "g1", final: pressed });
    const [after] = await list(b.env, FRIDAY);
    expect(after.final).toEqual(pressed);
    expect(forfeitTeam(after, gameFinal(after))?.name).toBe("School h1");
  });

  it("Final made: set through the site, polled back, and score changed until unchecked and checked again", async () => {
    const b = await friday();
    const marks = new Marks(siteEnv(b.env), FINAL_MARKS);
    stores.push(marks);
    // The store's writes still out (a private field, read only here).
    const settled = () => until(() => (marks as unknown as { sending: Set<string> }).sending.size === 0);
    const stored = () => b.db.prepare("SELECT made, updated_at FROM final_marks WHERE contest_id = 'g1'").get() as { made: number; updated_at: string } | undefined;
    marks.ingest(await list(b.env, FRIDAY), marks.readStamp());
    expect(marks.isMade("g1")).toBe(false);

    marks.set("g1", true);
    await settled();
    expect([marks.isMade("g1"), marks.isChanged("g1"), stored()?.made]).toEqual([true, false, 1]);
    const checkedAt = stored()!.updated_at;

    // A correction read from MaxPreps after the box was checked: the poll
    // and the list both say score changed.
    await sleep(5);
    await harvest(b, "h1", [finalTuple("g1", ["h1", 17], ["a1", 51], LOCAL)]);
    const unwatch = marks.watch(FRIDAY);
    await until(() => marks.isChanged("g1"));
    const [g1] = (await list(b.env, FRIDAY)).filter((g) => g.contestId === "g1");
    expect(g1).toMatchObject({ finalMade: true, finalChanged: true, final: { away: 51, home: 17 } });
    // Checking it again keeps updated_at, so it stays changed; unchecking
    // and checking again clears it.
    marks.set("g1", true);
    await settled();
    expect([marks.isChanged("g1"), stored()?.updated_at]).toEqual([true, checkedAt]);
    await sleep(5);
    marks.set("g1", false);
    expect(marks.isChanged("g1")).toBe(false);
    await settled();
    await sleep(5);
    marks.set("g1", true);
    await settled();
    expect([marks.isMade("g1"), marks.isChanged("g1")]).toEqual([true, false]);
    unwatch();
    const poll = await worker.fetch(new Request(`${ORIGIN_TEST}/api/final-marks?date=${FRIDAY}`), b.env);
    expect(await poll.json()).toEqual({ date: FRIDAY, made: ["g1"], unmade: [], changed: [] });
    const [g1After] = (await list(b.env, FRIDAY)).filter((g) => g.contestId === "g1");
    expect(g1After).toMatchObject({ finalMade: true, finalChanged: false });

    // A game the worker does not have: 404, so the box goes back and the
    // site reports the failure.
    marks.set("missing-game", true);
    await settled();
    expect(marks.isMade("missing-game")).toBe(false);
    expect(marks.failure()).toMatchObject({ contestId: "missing-game", made: true });
  });

  it("Final made from an out-of-date page: the check carries the score shown, and the worker flags it at once", async () => {
    const b = await friday();
    const marks = new Marks(siteEnv(b.env), FINAL_MARKS);
    const shown = new Finals(siteEnv(b.env));
    stores.push(marks, shown);
    const settled = () => until(() => (marks as unknown as { sending: Set<string> }).sending.size === 0);
    const heard: string[][] = [];
    marks.onChanged((ids) => heard.push(ids));
    // The page loads Friday: a1 51 at h1 14.
    const games = await list(b.env, FRIDAY);
    marks.ingest(games, marks.readStamp());
    shown.ingest(games, shown.readStamp());
    const before = shown.finalOf(games.find((g) => g.contestId === "g1")!)!;
    expect(before).toMatchObject({ away: 51, home: 14 });
    // A correction lands while the page still shows 51-14, and the graphic
    // is made from the page and the box checked.
    await sleep(5);
    await harvest(b, "h1", [finalTuple("g1", ["h1", 17], ["a1", 51], LOCAL)]);
    marks.set("g1", true, { away: before.away, home: before.home });
    await settled();
    expect([marks.isMade("g1"), marks.isChanged("g1"), marks.failure()]).toEqual([true, true, null]);
    // onChanged asks for the lists again, and they carry the stored score.
    expect(heard).toEqual([["g1"]]);
    const [g1] = (await list(b.env, FRIDAY)).filter((g) => g.contestId === "g1");
    expect(g1).toMatchObject({ finalMade: true, finalChanged: true, final: { away: 51, home: 17 } });
    // Unchecked and checked again from the stored score: clear.
    marks.set("g1", false);
    await settled();
    await sleep(5);
    marks.set("g1", true, { away: 51, home: 17 });
    await settled();
    expect([marks.isMade("g1"), marks.isChanged("g1")]).toEqual([true, false]);
    // A check from the score a page shows now raises nothing.
    marks.set("g3", true, { away: 35, home: 35 });
    await settled();
    expect([marks.isMade("g3"), marks.isChanged("g3")]).toEqual([true, false]);
  });
});
