// The dead check reads the state code (c[15] === 1) and the isDeleted flag
// (c[3] === true) first since 2026-11-07, keeping the old c[28] text match
// as a fallback. Over every schedule fixture, old and new, these tests show
// the change stores exactly the games the old rule stored: the only
// contests it reclassifies are deleted ones the old rule already skipped
// for another reason. test/dead-proof.test.ts runs the same comparison on a
// full capture of live payloads. The synthetic tuples below also show that
// a contest whose signals disagree is still dead, and is logged as drift,
// down to the line a patch logs when its ghost sweep hides such a game.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchTick, tick } from "../src/engine";
import { finalsDrift } from "../src/finals";
import { CONTEST_STATE, parseSchedule, seasonWindow } from "../src/scrape";
import {
  addRun,
  addTeam,
  BID,
  contestTuple,
  makeEnv,
  makeRoutes,
  newDb,
  schedPath,
  schedulePayload,
  seedFromPayload,
} from "./finals-world";
import { oldParseSchedule, type OldParsedSchedule } from "./old-dead-rule";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const SCHEDULES = readdirSync(FIXTURES_DIR)
  .filter((f) => /^schedule-.*\.json$/.test(f))
  .sort();

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8"));

// Every schedule fixture belongs to the 2026-27 season.
const SEASON = seasonWindow("2026-09-25");

// Mater Dei's real 2026-10-30 final against St. John Bosco, and its
// 2026-11-13 playoff game against Centennial, still pregame.
const MATER_DEI = "2b6b45d3-4465-4750-ba48-a273b674e37c";
const BOSCO_AT_MATER_DEI = "465916c3-0ffe-4bd9-a3fb-fd87e32a4993";
const CENTENNIAL_AT_MATER_DEI = "c2370397-f001-4b1c-b869-1b2ff7484660";

// The drift line of a contest dead on some signals but not all.
const disagree = (contestId: string, state: number, isDeleted: boolean, reason: string) =>
  `state ${contestId}: dead signals disagree (contest state ${state}, isDeleted ${isDeleted}, ` +
  `c[28] ${JSON.stringify(reason)}), skipped as dead`;

// Where the old rule put a contest, for the reclassification report.
function oldClass(old: OldParsedSchedule, id: string): string {
  if (old.games.some((g) => g.contestId === id)) return "games";
  for (const k of ["deadSkips", "tbaSkips", "tbdSkips", "dateSkips", "placeholderSkips"] as const) {
    const list = old[k] as (string | { contestId: string })[];
    if (list.some((x) => (typeof x === "string" ? x : x.contestId) === id)) return k;
  }
  return "anomalies";
}

describe("dead detection over every schedule fixture", () => {
  it("finds the schedule fixtures", () => {
    // 9 from August and September, 9 from 2026-11-07.
    expect(SCHEDULES.length).toBeGreaterThanOrEqual(18);
  });

  describe.each(SCHEDULES)("%s", (name) => {
    const payload = fixture(name);
    const now = parseSchedule(payload, SEASON);
    const old = oldParseSchedule(payload, SEASON);
    const oldDead = new Set(old.deadSkips.map((d) => d.contestId));
    const newlyDead = now.deadSkips.filter((d) => !oldDead.has(d.contestId)).map((d) => d.contestId);

    it("stores exactly the games and team rows the old rule stored", () => {
      expect(now.games).toEqual(old.games);
      expect(now.teamsSeen).toEqual(old.teamsSeen);
      // Real payloads raise no drift anomaly, so the lists stay the same.
      expect(now.anomalies).toEqual(old.anomalies);
    });

    it("keeps every old dead skip, with its c[28] text", () => {
      expect(now.deadSkips.filter((d) => oldDead.has(d.contestId))).toEqual(old.deadSkips);
    });

    it("moves newly dead contests out of the other skip lists only, never out of the games", () => {
      const oldGames = new Set(old.games.map((g) => g.contestId));
      for (const id of newlyDead) expect(oldGames.has(id)).toBe(false);
      const without = (list: string[]) => list.filter((id) => !newlyDead.includes(id));
      expect(now.tbaSkips).toEqual(without(old.tbaSkips));
      expect(now.tbdSkips).toEqual(without(old.tbdSkips));
      expect(now.dateSkips).toEqual(without(old.dateSkips));
      expect(now.placeholderSkips).toEqual(without(old.placeholderSkips));
    });
  });

  it("reclassifies exactly the four deleted contests whose c[28] does not say Deleted", () => {
    const moved: Record<string, Record<string, string>> = {};
    for (const name of SCHEDULES) {
      const payload = fixture(name);
      const now = parseSchedule(payload, SEASON);
      const old = oldParseSchedule(payload, SEASON);
      for (const d of now.deadSkips) {
        const before = oldClass(old, d.contestId);
        if (before !== "deadSkips") (moved[name] ??= {})[d.contestId] = `${before}, c[28] ${JSON.stringify(d.state)}`;
      }
    }
    expect(moved).toEqual({
      "schedule-ca-florin.json": {
        "f2a4f47c-af4e-4166-afd8-5a38bec20949":
          'placeholderSkips, c[28] "Game has multi teams or invalid dual teams."',
      },
      "schedule-ca-pasadena.json": {
        "818f5b7a-2563-4bc3-926d-9e1020f472ec": 'tbaSkips, c[28] "Date is TBA."',
      },
      "schedule-ca-rancho-dominguez.json": {
        "f22f9add-6584-4aa6-9132-613b54c19338":
          'placeholderSkips, c[28] "Game has multi teams or invalid dual teams."',
      },
      "schedule-ca-vista-del-lago.json": {
        "8700fc5f-8641-4bdc-a586-449d17ebe665": 'tbaSkips, c[28] "Date is TBA."',
      },
    });
  });

  it("finds the state code and the isDeleted flag in agreement on every fixture contest", () => {
    for (const name of SCHEDULES) {
      const contests = (fixture(name) as { pageProps: { contests: unknown[][] } }).pageProps.contests;
      for (const c of contests) expect(c[3] === true).toBe(c[15] === CONTEST_STATE.deleted);
    }
  });
});

describe("dead detection on synthetic tuples", () => {
  // Mutations of the two Mater Dei contests above.
  const RESTRICTED = "State for which the Game is being played in, has set restriction on providing scores.";
  const parseWith = (change: (c: unknown[]) => void, contestId = BOSCO_AT_MATER_DEI) => {
    const p = structuredClone(fixture("schedule-ca-mater-dei.json")) as { pageProps: { contests: unknown[][] } };
    const c = p.pageProps.contests.find((x) => x[1] === contestId)!;
    change(c);
    const parsed = parseSchedule(p, SEASON);
    return {
      dead: parsed.deadSkips.find((d) => d.contestId === contestId),
      stored: parsed.games.some((g) => g.contestId === contestId),
      result: parsed.results.find((r) => r.contestId === contestId),
      parsed,
    };
  };

  it("is live as served: a final with an empty c[28]", () => {
    const { dead, stored, result, parsed } = parseWith(() => {});
    expect(dead).toBeUndefined();
    expect(stored).toBe(true);
    expect(result?.final).not.toBeNull();
    expect(parsed.anomalies).toEqual([]);
  });

  it("is dead on the isDeleted flag alone, with an empty c[28], and logs the disagreement", () => {
    const { dead, stored, result, parsed } = parseWith((c) => {
      c[3] = true;
      c[28] = "";
    });
    expect(dead).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: "deleted flag" });
    expect(stored).toBe(false);
    expect(result).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: 4, dead: true, final: null });
    expect(parsed.anomalies).toEqual([disagree(BOSCO_AT_MATER_DEI, 4, true, "")]);
  });

  it("is dead on state code 1 alone, with an empty c[28], and logs the disagreement", () => {
    const { dead, stored, parsed } = parseWith((c) => {
      c[15] = CONTEST_STATE.deleted;
      c[28] = "";
    });
    expect(dead).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: "state code 1" });
    expect(stored).toBe(false);
    expect(parsed.anomalies).toEqual([disagree(BOSCO_AT_MATER_DEI, 1, false, "")]);
  });

  it("is dead on state code 1 alone under a pregame c[28], and logs the disagreement", () => {
    const { dead, stored, result, parsed } = parseWith((c) => {
      // As served: pregame, not deleted.
      expect([c[3], c[15], c[28]]).toEqual([false, CONTEST_STATE.pregame, "ContestState is Pregame."]);
      c[15] = CONTEST_STATE.deleted;
    }, CENTENNIAL_AT_MATER_DEI);
    expect(dead).toEqual({ contestId: CENTENNIAL_AT_MATER_DEI, state: "ContestState is Pregame." });
    expect(stored).toBe(false);
    expect(result).toEqual({ contestId: CENTENNIAL_AT_MATER_DEI, state: 1, dead: true, final: null });
    expect(parsed.anomalies).toEqual([disagree(CENTENNIAL_AT_MATER_DEI, 1, false, "ContestState is Pregame.")]);
  });

  it("is dead on state code 1 under a 'Date is TBA.' c[28], not undated", () => {
    const { dead, stored, parsed } = parseWith((c) => {
      c[15] = CONTEST_STATE.deleted;
      c[28] = "Date is TBA.";
      c[11] = "1900-01-01T19:00:00";
    });
    expect(dead).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: "Date is TBA." });
    expect(stored).toBe(false);
    expect(parsed.tbaSkips).toEqual([]);
  });

  it("is dead on the c[28] fallback alone, with isDeleted false and state code 4, and logs the disagreement", () => {
    const { dead, stored, result, parsed } = parseWith((c) => {
      c[3] = false;
      c[15] = CONTEST_STATE.final;
      c[28] = "ContestState is Deleted.";
    });
    expect(dead).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: "ContestState is Deleted." });
    expect(stored).toBe(false);
    expect(result).toMatchObject({ dead: true, final: null });
    expect(parsed.anomalies).toEqual([disagree(BOSCO_AT_MATER_DEI, 4, false, "ContestState is Deleted.")]);
  });

  it("keeps the disagreement in the drift that patches, enrichment pages and finals fetches log", () => {
    for (const change of [
      (c: unknown[]) => (c[3] = true),
      (c: unknown[]) => (c[15] = CONTEST_STATE.deleted),
      (c: unknown[]) => (c[28] = "ContestState is Deleted."),
    ]) {
      const { parsed } = parseWith(change);
      expect(parsed.anomalies).toHaveLength(1);
      expect(finalsDrift(parsed.anomalies)).toEqual(parsed.anomalies);
    }
  });

  it("is live with the state-restriction sentence in c[28], final read", () => {
    const { dead, stored, result } = parseWith((c) => (c[28] = RESTRICTED));
    expect(dead).toBeUndefined();
    expect(stored).toBe(true);
    expect(result?.final).toMatchObject({ homeScore: 36, awayScore: 35 });
  });

  it("is live with the tournament sentence in c[28]", () => {
    const { dead, stored } = parseWith((c) => (c[28] = "Contest is bound to a tournament."));
    expect(dead).toBeUndefined();
    expect(stored).toBe(true);
  });

  it("checks the dead signals before the teams, so a null-identity opponent cannot crash or count twice", () => {
    const { dead, parsed } = parseWith((c) => {
      c[3] = true;
      c[15] = CONTEST_STATE.deleted;
      c[28] = "Game has multi teams or invalid dual teams.";
      (c[0] as unknown[][])[0] = new Array(32).fill(null);
    });
    expect(dead?.state).toBe("Game has multi teams or invalid dual teams.");
    expect(parsed.placeholderSkips).toEqual([]);
    expect(parsed.anomalies).toEqual([]);
  });
});

describe("a patch whose ghost sweep hides a game dead on one signal", () => {
  // Saturday 2026-11-07, 10:00 AM PST, the finals tests' clock.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-07T18:00:00.000Z"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("logs why the game left the board", async () => {
    const db = newDb();
    addRun(db, 1, "done", "2026-11-05T19:00:00.000Z");
    const payload = structuredClone(fixture("schedule-ca-mater-dei.json")) as { pageProps: { contests: unknown[][] } };
    seedFromPayload(db, payload, [MATER_DEI]);
    // The played final comes back with isDeleted set and state code 4.
    payload.pageProps.contests.find((c) => c[1] === BOSCO_AT_MATER_DEI)![3] = true;
    const env = makeEnv(db, makeRoutes({ [schedPath(MATER_DEI)]: { status: 200, body: JSON.stringify(payload) } }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect((await patchTick(env, "admin", ["2026-10-30"])).state).toBe("done");
    expect(db.prepare("SELECT hidden_at FROM games WHERE contest_id = ?").get(BOSCO_AT_MATER_DEI)).not.toEqual({
      hidden_at: null,
    });
    const anomalies = log.mock.calls.find((call) => call[0] === "patch run 2 anomalies:")?.[1];
    expect(anomalies).toEqual([disagree(BOSCO_AT_MATER_DEI, 4, true, "")]);
  });
});

describe("a full sweep tick whose pages carry a contest dead on one signal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-07T18:00:00.000Z"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("logs the drift on its own line, which routine neutral-site lines cannot crowd out", async () => {
    const db = newDb();
    addRun(db, 1, "done", "2026-11-05T19:00:00.000Z");
    // A page read first whose 25 neutral-site games each add a routine
    // "neutral ..." line, more than the 20 lines a tick prints.
    const NEUTRAL_OWNER = "neutral-owner";
    const neutral = Array.from({ length: 25 }, (_, i) =>
      contestTuple(`neutral-${i}`, { id: NEUTRAL_OWNER }, { id: `opp-${i}` }, "2026-11-13T19:00:00", { neutral: true }),
    );
    addTeam(db, NEUTRAL_OWNER);
    // Then Mater Dei's real payload, its played final against St. John
    // Bosco back with isDeleted set and state code 4.
    const payload = structuredClone(fixture("schedule-ca-mater-dei.json")) as { pageProps: { contests: unknown[][] } };
    seedFromPayload(db, payload, [MATER_DEI]);
    payload.pageProps.contests.find((c) => c[1] === BOSCO_AT_MATER_DEI)![3] = true;
    const env = makeEnv(
      db,
      makeRoutes({
        [schedPath(NEUTRAL_OWNER)]: schedulePayload(NEUTRAL_OWNER, neutral),
        [schedPath(MATER_DEI)]: { status: 200, body: JSON.stringify(payload) },
      }),
    );
    db.prepare(
      "INSERT INTO runs (run_id, started_at, status, build_id, schedules_enqueued, engine) VALUES (2, ?, 'active', ?, 2, 'ca-first')",
    ).run(new Date().toISOString(), BID);
    const queue = db.prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (2, 'sched', ?, ?)");
    for (const owner of [NEUTRAL_OWNER, MATER_DEI]) queue.run(schedPath(owner), JSON.stringify({ schoolId: owner, name: owner }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await tick(env, "admin");
    const line = (label: string) => log.mock.calls.find((call) => call[0] === label)?.[1] as string[] | undefined;
    expect(line("run 2 drift:")).toEqual([disagree(BOSCO_AT_MATER_DEI, 4, true, "")]);
    const routine = line("run 2 anomalies:");
    expect(routine).toHaveLength(20);
    expect(routine!.every((a) => a.startsWith("neutral "))).toBe(true);
    // The game left the board: this sweep did not stamp it.
    expect(db.prepare("SELECT last_seen_run FROM games WHERE contest_id = ?").get(BOSCO_AT_MATER_DEI)).toEqual({
      last_seen_run: 1,
    });
  });
});
