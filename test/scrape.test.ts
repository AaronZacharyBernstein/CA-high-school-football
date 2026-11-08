import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BUILD_ID_SOURCE_URL,
  FULL_LIST_SLUGS,
  NATL_PAGES,
  NATL_POOL_SIZE,
  NATL_POOL_SIZE_LATE,
  STATE_SLUGS,
  buildIdSourceUrl,
  cityFromFormattedName,
  extractBuildId,
  isEightManProgram,
  isForeignOrderRank,
  natlPoolSize,
  natlRankingsUrl,
  pagesForTotal,
  parseNatlRankings,
  parseRankingsList,
  parseSchedule,
  scheduleUrl,
  seasonWindow,
  seedQueueItems,
  stateRankingsUrl,
  type TeamContext,
} from "../src/scrape";
import { toEtIso } from "../src/util";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8"));

const BID = "54856773-f793413a";

// Every schedule fixture was captured in the 2026-27 season.
const SEASON = seasonWindow("2026-09-25");

describe("slugs and the seed", () => {
  it("tracks 50 slugs, excluding Alaska", () => {
    expect(STATE_SLUGS).toHaveLength(50);
    expect(STATE_SLUGS).not.toContain("ak");
    expect(new Set(STATE_SLUGS).size).toBe(50);
  });

  it("seeds page 1 of every state list plus the 4 national pages: 54 items", () => {
    const items = seedQueueItems(BID);
    expect(items).toHaveLength(54);
    const state = items.filter((i) => i.kind === "state");
    expect(state.map((i) => i.slug)).toEqual([...STATE_SLUGS]);
    expect(state.every((i) => i.page === 1 && i.url === stateRankingsUrl(BID, i.slug!, 1))).toBe(true);
    const natl = items.filter((i) => i.kind === "natl");
    expect(natl.map((i) => i.page)).toEqual([...Array(NATL_PAGES)].map((_, i) => i + 1));
    expect(natl.every((i) => i.url === natlRankingsUrl(BID, i.page))).toBe(true);
    expect(new Set(items.map((i) => i.url)).size).toBe(54);
  });
});

describe("URL builders", () => {
  it("builds the exact data-route URLs", () => {
    expect(stateRankingsUrl(BID, "pa", 1)).toBe(
      `https://www.maxpreps.com/_next/data/${BID}/pa/football/rankings/1/.json`,
    );
    expect(natlRankingsUrl(BID, 3)).toBe(
      `https://www.maxpreps.com/_next/data/${BID}/football/rankings/3/.json`,
    );
  });

  it("builds schedule URLs from absolute teamLinks", () => {
    expect(
      scheduleUrl(BID, "https://www.maxpreps.com/pa/philadelphia/st-josephs-prep-hawks/football/"),
    ).toBe(
      `https://www.maxpreps.com/_next/data/${BID}/pa/philadelphia/st-josephs-prep-hawks/football/schedule/.json`,
    );
  });
});

describe("extractBuildId", () => {
  it("extracts the id from the live HTML fixture without escape bleed", () => {
    const html = readFileSync(join(FIXTURES_DIR, "buildid-page.html"), "utf8");
    expect(extractBuildId(html)).toBe(BID);
  });

  it("returns null when absent", () => {
    expect(extractBuildId("<html>nothing here</html>")).toBeNull();
  });

  it("strips the trailing escaped newline present in live page HTML", () => {
    // Observed live 2026-08-10 after a buildId rotation: the raw HTML value
    // is "63448f28-5f00cc6a\n" (literal backslash n, a JSON escape sequence
    // in the embedded page props). A greedy [^"]+ capture returns the id
    // plus the escape and 404s every data route built from it.
    expect(extractBuildId('"buildId":"63448f28-5f00cc6a\\n"')).toBe("63448f28-5f00cc6a");
  });
});

describe("buildIdSourceUrl", () => {
  it("cache-busts the buildId page with a per-call query string on the same path", () => {
    expect(buildIdSourceUrl(1790000000000)).toBe(`${BUILD_ID_SOURCE_URL}?cb=1790000000000`);
    expect(buildIdSourceUrl(1)).not.toBe(buildIdSourceUrl(2));
    expect(new URL(buildIdSourceUrl(5)).pathname).toBe(new URL(BUILD_ID_SOURCE_URL).pathname);
  });
});

describe("cityFromFormattedName", () => {
  it("parses the city out of the parenthetical", () => {
    expect(cityFromFormattedName("St. Joseph's Prep (Philadelphia, PA)", "St. Joseph's Prep")).toBe(
      "Philadelphia",
    );
    expect(cityFromFormattedName("Skyline (Dallas, TX)", "Skyline")).toBe("Dallas");
  });

  it("falls back to the school name for state-only parentheticals", () => {
    expect(cityFromFormattedName("Duncanville (TX)", "Duncanville")).toBe("Duncanville");
    expect(cityFromFormattedName("Harrisburg (PA)", "Harrisburg")).toBe("Harrisburg");
  });
});

describe("parseRankingsList basics", () => {
  it("parses PA page 1 with the sanity anchors", () => {
    const { rows, totalCount } = parseRankingsList(fixture("rankings-pa-1.json"), "pa");
    expect(totalCount).toBe(567);
    expect(rows).toHaveLength(25);
    const top = rows[0];
    expect(top.schoolId).toBe("e6ce254d-240b-4081-a66e-26e1ced9a095");
    expect(top.name).toBe("St. Joseph's Prep");
    expect(top.city).toBe("Philadelphia");
    expect(top.state).toBe("PA");
    expect(top.stateRank).toBe(1);
    expect(top.rating).toBeCloseTo(102.78, 2);
    expect(top.teamLink).toBe(
      "https://www.maxpreps.com/pa/philadelphia/st-josephs-prep-hawks/football/",
    );
  });

  it("keeps every row of a deeper page: no rank cutoff", () => {
    const payload = structuredClone(fixture("rankings-pa-1.json")) as {
      pageProps: { rankingsListData: { rankings: { rank: number }[] } };
    };
    for (const r of payload.pageProps.rankingsListData.rankings) r.rank += 25;
    const { rows } = parseRankingsList(payload, "pa"); // ranks 26..50
    expect(rows).toHaveLength(25);
    expect(rows.map((r) => r.stateRank)).toEqual([...Array(25)].map((_, i) => i + 26));
  });

  it("stamps the ranking list's state on every row", () => {
    const { rows } = parseRankingsList(fixture("rankings-tx-1.json"), "dc");
    expect(rows).toHaveLength(25);
    // Border schools can be ranked in a neighboring state's list; the row
    // carries the LIST's state (here the TX fixture parsed under the dc
    // slug), not the school's physical stateCode.
    expect(rows.every((r) => r.state === "DC")).toBe(true);
  });

  it("applies the one-token city fallback through the parser", () => {
    const { rows } = parseRankingsList(fixture("rankings-tx-1.json"), "tx");
    expect(rows).toHaveLength(25);
    expect(rows[0].name).toBe("Duncanville");
    expect(rows[0].city).toBe("Duncanville");
  });

  it("handles the empty DC preseason payload", () => {
    const { rows, totalCount } = parseRankingsList(fixture("rankings-dc-1.json"), "dc");
    expect(rows).toEqual([]);
    expect(totalCount).toBe(0);
  });
});

describe("parseNatlRankings", () => {
  it("parses the editorial Top 100 page despite null ratings", () => {
    const rows = parseNatlRankings(fixture("rankings-natl-1.json"));
    expect(rows).toHaveLength(25);
    expect(rows[0]).toEqual({
      schoolId: "229cf8e5-737c-418e-8f4e-f3ac3d566af4",
      natlRank: 1,
    });
    expect(rows.map((r) => r.natlRank)).toEqual([...Array(25)].map((_, i) => i + 1));
  });
});

describe("parseSchedule", () => {
  const pa = parseSchedule(fixture("schedule-pa1.json"), SEASON);
  const tx = parseSchedule(fixture("schedule-tx.json"), SEASON);

  const homeName = (parsed: ReturnType<typeof parseSchedule>, contestId: string): string => {
    const game = parsed.games.find((g) => g.contestId === contestId);
    if (!game) throw new Error(`game ${contestId} not found`);
    const team = parsed.teamsSeen.find((t) => t.schoolId === game.homeId);
    if (!team) throw new Error(`home team for ${contestId} not found`);
    return team.name;
  };

  it("skips Deleted contests entirely", () => {
    expect(pa.games).toHaveLength(8);
    expect(tx.games).toHaveLength(10);
    const ids = [...pa.games, ...tx.games].map((g) => g.contestId);
    expect(ids).not.toContain("231d5933-8220-423b-a021-8a5b6fd08bd4");
    expect(ids).not.toContain("42d38baa-4981-4613-afd4-de38ebc229b5");
    expect(ids).not.toContain("57ea0d4a-fc13-486f-9cf1-ee3af31d58bf");
  });

  it("skips Canceled contests in any casing or spelling and counts each skip", () => {
    const payload = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { contests: unknown[][] };
    };
    const byId = (id: string) => payload.pageProps.contests.find((c) => c[1] === id)!;
    byId("d8398537-8e3f-41f6-91ef-caa6013687b6")[28] = "ContestState is Canceled.";
    byId("0e59e141-1893-470f-8909-22f2011a227b")[28] = "contestState is deleted";
    byId("e6e86aa1-5c4d-4e81-9530-001cfe8e8e0a")[28] = "ContestState is Cancelled.";
    const parsed = parseSchedule(payload, SEASON);
    const ids = parsed.games.map((g) => g.contestId);
    expect(parsed.games).toHaveLength(7);
    expect(ids).not.toContain("d8398537-8e3f-41f6-91ef-caa6013687b6");
    expect(ids).not.toContain("0e59e141-1893-470f-8909-22f2011a227b");
    expect(ids).not.toContain("e6e86aa1-5c4d-4e81-9530-001cfe8e8e0a");
    // Three mutated skips plus the fixture's own Deleted contest. Dead skips
    // are routine and stay out of the anomaly stream, as the fixture's own
    // one (state code 1 and isDeleted) does. The mutated three are dead on
    // their c[28] text alone, under state code 2 and isDeleted false, which
    // is drift, so each logs one line (see deadReason).
    expect(parsed.deadSkips).toHaveLength(4);
    expect(parsed.anomalies).toEqual(
      [
        ["d8398537-8e3f-41f6-91ef-caa6013687b6", "ContestState is Canceled."],
        ["0e59e141-1893-470f-8909-22f2011a227b", "contestState is deleted"],
        ["e6e86aa1-5c4d-4e81-9530-001cfe8e8e0a", "ContestState is Cancelled."],
      ].map(
        ([id, text]) =>
          `state ${id}: dead signals disagree (contest state 2, isDeleted false, c[28] ${JSON.stringify(text)}), skipped as dead`,
      ),
    );
  });

  it("derives home teams matching the c[29] description sentences (PA)", () => {
    // Expected homes read independently from each contest's description.
    const expected: Record<string, string> = {
      "ed5acb23-ac8e-4678-b125-34e32de77c48": "Brentwood Academy",
      "0bdce5b4-f7a7-4332-9273-5eedf7503395": "Bergen Catholic",
      "bfaec86f-a0a0-4082-a66a-62613ce966c7": "St. Joseph's Prep",
      "302697d4-3e2c-4698-a2ba-20984cbcf7de": "Cardinal O'Hara",
      "5923ef84-c37b-4b12-b0ef-d296f2fb5387": "La Salle College",
      "72a23f25-d6cf-46b3-a4f8-148c83e8f9c3": "St. Joseph's Prep",
      "d75815f6-9d1e-4ed6-8be5-0167c24917c7": "St. Joseph's Prep",
      "691790f9-ae26-4328-a785-910eeb4ca495": "St. Joseph's Prep",
    };
    for (const [id, name] of Object.entries(expected)) expect(homeName(pa, id)).toBe(name);
  });

  it("derives home teams matching the c[29] description sentences (TX)", () => {
    const expected: Record<string, string> = {
      "d8398537-8e3f-41f6-91ef-caa6013687b6": "Allen",
      "0e59e141-1893-470f-8909-22f2011a227b": "Duncanville",
      "e6e86aa1-5c4d-4e81-9530-001cfe8e8e0a": "DeSoto",
      "eae84978-ac1b-4dc2-8571-f65204f0dbda": "Duncanville",
      "c8b5bd68-3b27-46de-8cf0-6e591a7a1608": "Red Oak",
      "2f844321-2df5-4585-a4af-8f0cbf9437fc": "Duncanville",
      "efcf0142-08a3-435d-8ea5-3284e5630b40": "Duncanville",
      "cdfe15b3-c0a4-4882-97fd-00642cde777e": "Waxahachie",
      "6f3d14be-40b4-43f8-8768-b40118e74ae4": "Duncanville",
      "f9669fe1-11a2-4854-a5a9-ebced6226573": "Skyline",
    };
    for (const [id, name] of Object.entries(expected)) expect(homeName(tx, id)).toBe(name);
  });

  const SJP_ID = "e6ce254d-240b-4081-a66e-26e1ced9a095";
  const DUNC_ID = "556cde7f-6469-4bd0-934c-fe78b5949f68";

  it("assigns the away side correctly on every game", () => {
    // Every game on a team's own schedule includes that team exactly once.
    for (const g of pa.games) {
      expect(g.awayId).not.toBe(g.homeId);
      expect([g.homeId, g.awayId].filter((id) => id === SJP_ID)).toHaveLength(1);
    }
    for (const g of tx.games) {
      expect(g.awayId).not.toBe(g.homeId);
      expect([g.homeId, g.awayId].filter((id) => id === DUNC_ID)).toHaveLength(1);
    }
    // Description-derived spot checks of the away side.
    const brentwood = pa.games.find((g) => g.contestId === "ed5acb23-ac8e-4678-b125-34e32de77c48")!;
    expect(brentwood.awayId).toBe(SJP_ID); // SJP has an away game at Brentwood
    const cedarHill = tx.games.find((g) => g.contestId === "0e59e141-1893-470f-8909-22f2011a227b")!;
    expect(cedarHill.homeId).toBe(DUNC_ID); // Cedar Hill visits Duncanville
    expect(cedarHill.awayId).not.toBe(DUNC_ID);
  });

  it("applies zip3 overrides to the venue timezone", () => {
    const payload = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { contests: unknown[][] };
    };
    const contest = payload.pageProps.contests.find(
      (c) => c[1] === "d8398537-8e3f-41f6-91ef-caa6013687b6",
    )!;
    const teams = contest[0] as unknown[][];
    // Relocate the home team (Allen, listed second) to El Paso: zip 79936.
    teams[1][18] = "79936";
    const parsed = parseSchedule(payload, SEASON);
    const game = parsed.games.find((g) => g.contestId === "d8398537-8e3f-41f6-91ef-caa6013687b6")!;
    // 7pm Mountain kickoff is 9pm ET, not Central's 8pm.
    expect(game.kickoffEt).toBe("2026-08-28T21:00:00-04:00");
  });

  it("computes date buckets and ET kickoffs from the venue zone", () => {
    // SJP at Brentwood Academy (TN, east of the Central line: zip 370xx is
    // Central) on 2026-09-04 at 7pm local = 8pm ET.
    const brentwood = pa.games.find((g) => g.contestId === "ed5acb23-ac8e-4678-b125-34e32de77c48")!;
    expect(brentwood.dateLocal).toBe("2026-09-04");
    expect(brentwood.kickoffLocal).toBe("2026-09-04T19:00:00");
    expect(brentwood.kickoffEt).toBe("2026-09-04T20:00:00-04:00");

    // Duncanville at Allen (TX, Central) 2026-08-28 7pm local = 8pm ET.
    const allen = tx.games.find((g) => g.contestId === "d8398537-8e3f-41f6-91ef-caa6013687b6")!;
    expect(allen.kickoffEt).toBe("2026-08-28T20:00:00-04:00");
    // November game after DST ends: 7:30pm Central = 8:30pm ET, offset -05:00.
    const skyline = tx.games.find((g) => g.contestId === "f9669fe1-11a2-4854-a5a9-ebced6226573")!;
    expect(skyline.kickoffEt).toBe("2026-11-06T20:30:00-05:00");
  });

  it("collects minimal team rows for both sides of every game", () => {
    expect(pa.teamsSeen.length).toBeGreaterThanOrEqual(9);
    const sjp = pa.teamsSeen.find((t) => t.schoolId === "e6ce254d-240b-4081-a66e-26e1ced9a095")!;
    expect(sjp.name).toBe("St. Joseph's Prep");
    expect(sjp.city).toBe("Philadelphia");
    expect(sjp.state).toBe("PA");
    expect(sjp.teamLink).toContain("/pa/philadelphia/");
  });

  it("carries status and box URLs", () => {
    for (const g of [...pa.games, ...tx.games]) {
      expect(g.status).toBe("Pregame");
      expect(g.boxUrl).toMatch(/^https:\/\/www\.maxpreps\.com\/.+\?c=/);
    }
  });

  it("flags synthetic neutral-site games and keeps first-listed as venue", () => {
    const payload = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { contests: unknown[][] };
    };
    const contest = payload.pageProps.contests.find(
      (c) => c[1] === "d8398537-8e3f-41f6-91ef-caa6013687b6",
    )!;
    const teams = contest[0] as unknown[][];
    teams[0][11] = 0;
    teams[1][11] = 0;
    const parsed = parseSchedule(payload, SEASON);
    const game = parsed.games.find((g) => g.contestId === "d8398537-8e3f-41f6-91ef-caa6013687b6")!;
    expect(game.neutral).toBe(true);
    // First-listed team (Duncanville) supplies the venue and home slot; the
    // second-listed team (Allen) takes the away slot.
    expect(game.homeId).toBe("556cde7f-6469-4bd0-934c-fe78b5949f68");
    const allen = parsed.teamsSeen.find((t) => t.name === "Allen")!;
    expect(game.awayId).toBe(allen.schoolId);
    expect(game.venueCity).toBe("Duncanville");
    expect(parsed.anomalies.some((a) => a.includes("neutral"))).toBe(true);
  });

  it("counts null (TBD) kickoffs apart from anomalies and flags malformed ones and non-Game types", () => {
    const payload = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { contests: unknown[][] };
    };
    const live = payload.pageProps.contests.filter((c) => !/deleted/i.test(String(c[28])));
    live[0][11] = null; // TBD kickoff: routine, counted
    live[1][21] = "Scrimmage"; // non-Game
    live[2][11] = "TBD"; // non-null but unparseable: payload drift
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.games).toHaveLength(7);
    expect(parsed.tbdSkips).toEqual([live[0][1]]);
    expect(parsed.anomalies).toHaveLength(2);
    expect(parsed.anomalies.some((a) => a.includes("Scrimmage"))).toBe(true);
    expect(parsed.anomalies.some((a) => a.includes(`${live[2][1]}: malformed kickoff`))).toBe(true);
    expect(parsed.anomalies.some((a) => a.includes(String(live[0][1])))).toBe(false);
  });

  it("counts a TBD contest once, before the date and placeholder checks", () => {
    const payload = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { contests: unknown[][] };
    };
    const c = payload.pageProps.contests.find((x) => !/deleted/i.test(String(x[28])))!;
    c[11] = null;
    (c[0] as unknown[][])[0][14] = "Tournament Opponent";
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.tbdSkips).toEqual([c[1]]);
    expect(parsed.placeholderSkips).toEqual([]);
    expect(parsed.dateSkips).toEqual([]);
  });

  it("counts deleted-contest skips separately and keeps anomalies empty on the untouched fixtures", () => {
    expect(pa.anomalies).toEqual([]);
    expect(tx.anomalies).toEqual([]);
    expect(pa.deadSkips).toHaveLength(2);
    expect(tx.deadSkips).toHaveLength(1);
    for (const s of [...pa.deadSkips, ...tx.deadSkips]) {
      expect(s.contestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(s.state).toBe("ContestState is Deleted.");
    }
  });
});

describe("owner record harvest (standingsData.overallStanding.overallWinLossTies)", () => {
  it("reads the current-season record from the fresh Campbell fixture, not last year's", () => {
    const hi = parseSchedule(fixture("schedule-hi-campbell.json"), SEASON);
    // Live-validated 2026-08-12: Campbell lost to Waipahu on Aug 7, so the
    // current season reads 0-1 while the rankings lists still said 0-0. The
    // payload also carries lastYearStandingsData with the SAME leaf key
    // holding "9-3" (the 25-26 season); anchoring on standingsData must
    // never pick that up.
    expect(hi.ownerRecord).toBe("0-1");
  });

  const CAMPBELL_ID = "ef8cbfe6-1d54-4aa0-82f5-4226e4218132";

  it("keeps the Aug 21 Moanalua matchup while harvesting the record", () => {
    const hi = parseSchedule(fixture("schedule-hi-campbell.json"), SEASON);
    const aug21 = hi.games.filter((g) => g.dateLocal === "2026-08-21");
    expect(aug21).toHaveLength(1);
    // Assert the OPPONENT side specifically: Campbell (the schedule owner)
    // appears in every contest, so matching either side would pass even if
    // non-owner teams were dropped from teamsSeen.
    const oppId = aug21[0].homeId === CAMPBELL_ID ? aug21[0].awayId : aug21[0].homeId;
    expect(oppId).not.toBe(CAMPBELL_ID);
    const opp = hi.teamsSeen.find((t) => t.schoolId === oppId);
    expect(opp?.name).toBe("Moanalua");
  });

  it("reads the 0-0 preseason records from the older fixtures", () => {
    expect(parseSchedule(fixture("schedule-pa1.json"), SEASON).ownerRecord).toBe("0-0");
    expect(parseSchedule(fixture("schedule-tx.json"), SEASON).ownerRecord).toBe("0-0");
    expect(parseSchedule(fixture("schedule-bayport.json"), SEASON).ownerRecord).toBe("0-0");
  });

  it("accepts ties-format records", () => {
    const payload = structuredClone(fixture("schedule-hi-campbell.json")) as {
      pageProps: {
        teamContext: { standingsData: { overallStanding: { overallWinLossTies: string } } };
      };
    };
    payload.pageProps.teamContext.standingsData.overallStanding.overallWinLossTies = "3-2-1";
    expect(parseSchedule(payload, SEASON).ownerRecord).toBe("3-2-1");
  });

  it("returns null when only lastYearStandingsData exists (key-search regression guard)", () => {
    // The prior-season block carries the identical overallWinLossTies leaf
    // ("9-3" here). An implementation that key-searches for the leaf instead
    // of anchoring on standingsData would return "9-3"; the correct one
    // returns null and lets the rankings record stand.
    const payload = structuredClone(fixture("schedule-hi-campbell.json")) as {
      pageProps: { teamContext: { standingsData?: unknown } };
    };
    delete payload.pageProps.teamContext.standingsData;
    expect(parseSchedule(payload, SEASON).ownerRecord).toBeNull();
  });

  it("returns null when the standings block is absent or malformed", () => {
    expect(parseSchedule({ pageProps: { contests: [] } }, SEASON).ownerRecord).toBeNull();
    const payload = structuredClone(fixture("schedule-hi-campbell.json")) as {
      pageProps: {
        teamContext: { standingsData: { overallStanding: { overallWinLossTies: unknown } } };
      };
    };
    payload.pageProps.teamContext.standingsData.overallStanding.overallWinLossTies = "n/a";
    expect(parseSchedule(payload, SEASON).ownerRecord).toBeNull();
    payload.pageProps.teamContext.standingsData.overallStanding.overallWinLossTies = null;
    expect(parseSchedule(payload, SEASON).ownerRecord).toBeNull();
  });
});

describe("parseSchedule on the fresh Bay Port fixture (fetched 2026-08-10)", () => {
  const bp = parseSchedule(fixture("schedule-bayport.json"), SEASON);
  const BAY_PORT_ID = "5c826126-bd7c-482b-bd3b-cf740ad1e3c0";

  it("excludes the soft-deleted Neenah contest and counts the skip", () => {
    expect(bp.games).toHaveLength(9);
    expect(bp.games.map((g) => g.contestId)).not.toContain(
      "0d11a1eb-1e90-462e-a696-1291f0947096",
    );
    expect(bp.anomalies).toEqual([]);
    expect(bp.deadSkips).toEqual([
      {
        contestId: "0d11a1eb-1e90-462e-a696-1291f0947096",
        state: "ContestState is Deleted.",
      },
    ]);
  });

  it("keeps the live Aug 20 Middleton game", () => {
    const middleton = bp.games.find(
      (g) => g.contestId === "2aa54519-c3eb-482f-adfc-6fc9e8ac5bbb",
    );
    expect(middleton).toBeDefined();
    expect(middleton!.dateLocal).toBe("2026-08-20");
    expect(middleton!.status).toBe("Pregame");
    expect([middleton!.homeId, middleton!.awayId]).toContain(BAY_PORT_ID);
    const oppId = middleton!.homeId === BAY_PORT_ID ? middleton!.awayId : middleton!.homeId;
    const opp = bp.teamsSeen.find((t) => t.schoolId === oppId);
    expect(opp?.name).toBe("Middleton");
  });
});

describe("parseSchedule on the fresh Greenwood fixture (fetched 2026-08-18)", () => {
  const gw = parseSchedule(fixture("schedule-ar-greenwood.json"), SEASON);

  it("skips both soft-deleted contests, including the production ghost, and keeps the ten live games", () => {
    expect(gw.games).toHaveLength(10);
    expect(gw.anomalies).toEqual([]);
    const ids = gw.games.map((g) => g.contestId);
    // The Aug 18 Greenwood at Fayetteville contest that ghosted the board:
    // soft-deleted upstream after the Sunday sweep adopted it.
    expect(ids).not.toContain("fff4c53f-f869-487b-9e98-02347162f406");
    expect(ids).not.toContain("77fe2f11-df4a-434b-bb59-c94ac4893601");
    expect(gw.deadSkips).toEqual([
      {
        contestId: "fff4c53f-f869-487b-9e98-02347162f406",
        state: "ContestState is Deleted.",
      },
      {
        contestId: "77fe2f11-df4a-434b-bb59-c94ac4893601",
        state: "ContestState is Deleted.",
      },
    ]);
    expect(gw.ownerRecord).toBe("0-0");
  });
});

describe("seasonWindow", () => {
  const S26 = { start: "2026-08-01", end: "2027-01-31" };
  const S27 = { start: "2027-08-01", end: "2028-01-31" };

  it("spans August 1 through January 31 of the season in progress", () => {
    for (const d of ["2026-08-01", "2026-09-25", "2026-12-31", "2027-01-01", "2027-01-31"]) {
      expect(seasonWindow(d)).toEqual(S26);
    }
  });

  it("rolls to the upcoming season on February 1", () => {
    for (const d of ["2027-02-01", "2027-06-15", "2027-07-31", "2027-08-01"]) {
      expect(seasonWindow(d)).toEqual(S27);
    }
  });
});

// Live California payloads fetched 2026-09-25 (buildId f9f02208-6222a4aa)
// during the CA sizing pass. Each holds one junk contest the parser used to
// store as a game: a 1900-01-01 date placeholder, a "Varsity Opponent"
// stand-in, and an opponent tuple whose identity fields are all null. The
// first and the last are deleted contests, so since the 2026-11-07 dead
// check (state code and isDeleted flag first) they count as dead skips.
describe("junk-date and placeholder-opponent filters on the live 2026-09-25 CA fixtures", () => {
  const vdl = parseSchedule(fixture("schedule-ca-vista-del-lago.json"), SEASON);
  const cw = parseSchedule(fixture("schedule-ca-central-west.json"), SEASON);
  const florin = parseSchedule(fixture("schedule-ca-florin.json"), SEASON);

  const TBA = "8700fc5f-8641-4bdc-a586-449d17ebe665";
  const VARSITY_OPP = "c3c1351e-ed2a-4420-aeec-642323123d31";
  const VARSITY_OPP_SCHOOL = "23bae8a4-95f3-4f43-99bb-9c0a28566b66";
  const NULL_OPP = "f2a4f47c-af4e-4166-afd8-5a38bec20949";

  it("counts Vista del Lago's 1900-01-01 'Date is TBA' leftover as dead and keeps the real Oct 2 Liberty game", () => {
    // The leftover carries state code 1 and the isDeleted flag under a c[28]
    // of "Date is TBA.". Until 2026-11-07 the dead check read only c[28], so
    // it counted as tbaSkips (and was recorded in undated_contests); the
    // state code now makes it a dead skip, since a deleted contest is not a
    // game waiting for a date. Live date-TBA contests still count as
    // tbaSkips (see the mutated TX tests below).
    expect(vdl.deadSkips).toEqual([{ contestId: TBA, state: "Date is TBA." }]);
    expect(vdl.tbaSkips).toEqual([]);
    expect(vdl.dateSkips).toEqual([]);
    expect(vdl.placeholderSkips).toEqual([]);
    expect(vdl.anomalies).toEqual([]);
    expect(vdl.games).toHaveLength(10);
    const ids = vdl.games.map((g) => g.contestId);
    expect(ids).not.toContain(TBA);
    // The dated duplicate of the same Vista del Lago at Liberty matchup.
    expect(ids).toContain("9809f633-4419-4cbb-8692-cd00ec852f1b");
    for (const g of vdl.games) {
      expect(g.dateLocal >= SEASON.start && g.dateLocal <= SEASON.end).toBe(true);
    }
  });

  it("skips Central West's 'Varsity Opponent' contest without a team row for the stand-in", () => {
    expect(cw.placeholderSkips).toEqual([VARSITY_OPP]);
    expect(cw.dateSkips).toEqual([]);
    expect(cw.anomalies).toEqual([]);
    expect(cw.games).toHaveLength(9);
    expect(cw.games.map((g) => g.contestId)).not.toContain(VARSITY_OPP);
    expect(cw.teamsSeen.map((t) => t.schoolId)).not.toContain(VARSITY_OPP_SCHOOL);
    expect(cw.teamsSeen.some((t) => /opponent/i.test(t.name))).toBe(false);
  });

  it("skips Florin's null-identity opponent as dead, with its two Deleted contests", () => {
    // The null-identity contest is deleted too (state code 1, isDeleted,
    // c[28] "Game has multi teams or invalid dual teams."). Until 2026-11-07
    // the dead check read only c[28], so it counted as placeholderSkips; the
    // state code now makes it a dead skip. Live contests with a null-identity
    // opponent still count as placeholderSkips (see the mutated TX tests
    // below).
    expect(florin.placeholderSkips).toEqual([]);
    expect(florin.dateSkips).toEqual([]);
    expect(florin.games).toHaveLength(8);
    for (const g of florin.games) {
      expect(g.homeId).not.toBe("");
      expect(g.awayId).not.toBe("");
    }
    expect(florin.deadSkips).toEqual([
      { contestId: "07c89868-ce7a-4362-9b42-b01d980e61e2", state: "ContestState is Deleted." },
      { contestId: NULL_OPP, state: "Game has multi teams or invalid dual teams." },
      { contestId: "e266bcc4-b903-4689-a44e-a6c3b167c3da", state: "ContestState is Deleted." },
    ]);
  });

  it("skips nothing on the older fixtures", () => {
    for (const name of [
      "schedule-pa1.json",
      "schedule-tx.json",
      "schedule-bayport.json",
      "schedule-hi-campbell.json",
      "schedule-ar-greenwood.json",
    ]) {
      const parsed = parseSchedule(fixture(name), SEASON);
      expect(parsed.dateSkips).toEqual([]);
      expect(parsed.placeholderSkips).toEqual([]);
      expect(parsed.tbaSkips).toEqual([]);
      expect(parsed.tbdSkips).toEqual([]);
    }
  });
});

describe("junk-date and placeholder-opponent filters on mutated TX fixture contests", () => {
  const DUNC_ID = "556cde7f-6469-4bd0-934c-fe78b5949f68";

  // The ten live (not Deleted) contests of the Duncanville fixture.
  const liveContests = () => {
    const payload = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { contests: unknown[][] };
    };
    const live = payload.pageProps.contests.filter((c) => !/deleted/i.test(String(c[28])));
    expect(live).toHaveLength(10);
    return { payload, live };
  };
  const opponent = (c: unknown[]) => (c[0] as unknown[][]).find((t) => t[1] !== DUNC_ID)!;

  it("drops kickoffs outside the season window and keeps both boundary days", () => {
    const { payload, live } = liveContests();
    live[0][11] = "2025-10-10T19:00:00"; // prior season (the live ND/VT/NH rows)
    live[1][11] = "2026-06-25T19:00:00"; // stray summer date
    live[2][11] = "2026-07-31T19:00:00"; // day before the window
    live[3][11] = "2027-02-01T19:00:00"; // day after the window
    live[4][11] = "2026-08-01T19:00:00"; // first day
    live[5][11] = "2027-01-31T19:00:00"; // last day
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.dateSkips).toEqual(live.slice(0, 4).map((c) => c[1]));
    expect(parsed.games).toHaveLength(6);
    const byId = (c: unknown[]) => parsed.games.find((g) => g.contestId === c[1]);
    expect(byId(live[4])?.dateLocal).toBe("2026-08-01");
    expect(byId(live[5])?.dateLocal).toBe("2027-01-31");
    expect(parsed.anomalies).toEqual([]);
  });

  it("matches placeholder names exactly (case and spacing aside) plus empty, all-zero, and missing teams", () => {
    const { payload, live } = liveContests();
    opponent(live[0])[14] = "Tournament Opponent";
    opponent(live[1])[14] = "  varsity   OPPONENT ";
    opponent(live[2])[14] = "Non Varsity Opponent";
    opponent(live[3])[1] = "";
    opponent(live[4])[1] = "00000000-0000-0000-0000-000000000000";
    opponent(live[5])[14] = null;
    const teams6 = live[6][0] as unknown[];
    teams6[teams6.findIndex((t) => (t as unknown[])[1] !== DUNC_ID)] = null;
    // Near misses stay: only the exact stand-in names are placeholders.
    opponent(live[7])[14] = "Varsity Opponent Prep";
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.placeholderSkips).toEqual(live.slice(0, 7).map((c) => c[1]));
    expect(parsed.games.map((g) => g.contestId)).toEqual(live.slice(7).map((c) => c[1]));
    expect(parsed.teamsSeen.some((t) => /^(tournament|varsity|non varsity) opponent$/i.test(t.name.trim()))).toBe(false);
    expect(parsed.anomalies).toEqual([]);
  });

  it("checks the date before the teams, so a contest is counted once", () => {
    const { payload, live } = liveContests();
    live[0][11] = "2025-10-10T19:00:00";
    opponent(live[0])[14] = "Tournament Opponent";
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.dateSkips).toEqual([live[0][1]]);
    expect(parsed.placeholderSkips).toEqual([]);
  });

  it("counts a 1900-01-01 date-TBA contest once, before the season window and team checks", () => {
    const { payload, live } = liveContests();
    live[0][11] = "1900-01-01T19:00:00";
    live[1][11] = "1900-01-01T00:00:00";
    opponent(live[1])[14] = "Tournament Opponent";
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.tbaSkips).toEqual([live[0][1], live[1][1]]);
    expect(parsed.dateSkips).toEqual([]);
    expect(parsed.placeholderSkips).toEqual([]);
    expect(parsed.games).toHaveLength(8);
  });

  it("leaves dead contests in deadSkips whatever their kickoff, so the ghost sweep still sees them", () => {
    const { payload, live } = liveContests();
    live[0][28] = "ContestState is Deleted.";
    live[0][11] = null;
    live[1][28] = "ContestState is Canceled.";
    live[1][11] = "1900-01-01T19:00:00";
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.deadSkips.map((d) => d.contestId)).toContain(live[0][1]);
    expect(parsed.deadSkips.map((d) => d.contestId)).toContain(live[1][1]);
    expect(parsed.tbdSkips).toEqual([]);
    expect(parsed.tbaSkips).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// California-first parsing (docs/ca-focus-report.md, Phase 1). Rankings
// fixtures fetched live 2026-09-25 with buildId a4e854e7-33dacbb4: CA
// page 1, CA page 43 (the list's last page), and NV page 4 (the NIAA
// California schools, including South Tahoe's foreign-order rank).

describe("California-first config", () => {
  it("reads California and Nevada in full", () => {
    expect([...FULL_LIST_SLUGS]).toEqual(["ca", "nv"]);
    for (const slug of FULL_LIST_SLUGS) expect(STATE_SLUGS).toContain(slug);
  });

  it("sizes whole lists from totalCount", () => {
    expect(pagesForTotal(1052)).toBe(43);
    expect(pagesForTotal(79)).toBe(4);
    expect(pagesForTotal(25)).toBe(1);
    expect(pagesForTotal(26)).toBe(2);
    expect(pagesForTotal(0)).toBe(0);
  });

  it("widens the national pool from November 1 through the end of the season", () => {
    expect(NATL_POOL_SIZE).toBe(350);
    expect(NATL_POOL_SIZE_LATE).toBe(500);
    expect(natlPoolSize("2026-08-01")).toBe(350);
    expect(natlPoolSize("2026-10-31")).toBe(350);
    expect(natlPoolSize("2026-11-01")).toBe(500);
    expect(natlPoolSize("2026-12-31")).toBe(500);
    expect(natlPoolSize("2027-01-31")).toBe(500);
    expect(natlPoolSize("2027-02-01")).toBe(350);
  });
});

describe("parseRankingsList", () => {
  it("keeps every row of California page 1 with physical state and team size", () => {
    const { rows, totalCount } = parseRankingsList(fixture("rankings-ca-1.json"), "ca");
    expect(totalCount).toBe(1052);
    expect(rows).toHaveLength(25);
    expect(rows.map((r) => r.stateRank)).toEqual([...Array(25)].map((_, i) => i + 1));
    expect(rows.every((r) => r.state === "CA" && r.homeState === "CA" && r.teamSize === 11)).toBe(true);
    expect(rows[0]).toMatchObject({
      schoolId: "229cf8e5-737c-418e-8f4e-f3ac3d566af4",
      name: "St. John Bosco",
      city: "Bellflower",
      rating: 101.98,
      record: "4-1",
    });
  });

  it("keeps the last California rows past both the old cutoff and totalCount", () => {
    const { rows, totalCount } = parseRankingsList(fixture("rankings-ca-43.json"), "ca");
    expect(totalCount).toBe(1052);
    expect(pagesForTotal(totalCount)).toBe(43);
    // Ranks skip 597 (South Tahoe, listed under Nevada), so the list's last
    // team is #1,053 of 1,052. A rank <= totalCount cut would drop it.
    expect(rows.map((r) => r.stateRank)).toEqual([1052, 1053]);
    const shandon = rows[1];
    expect(shandon.schoolId).toBe("e3016cba-1d16-4956-8136-50337b9c39c1");
    expect(shandon.name).toBe("Shandon");
    expect(shandon.homeState).toBe("CA");
    expect(shandon.rating).toBe(-22.24);
  });

  it("tags the NIAA California schools on Nevada's list and blanks South Tahoe's foreign-order rank", () => {
    const { rows, totalCount } = parseRankingsList(fixture("rankings-nv-4.json"), "nv");
    expect(totalCount).toBe(79);
    expect(rows).toHaveLength(4);
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName["North Tahoe"]).toMatchObject({
      schoolId: "15a3c4cb-ffcb-491c-b386-37341e158c66",
      state: "NV",
      homeState: "CA",
      stateRank: 76,
      rating: -10.79,
    });
    expect(byName["South Tahoe"]).toMatchObject({
      schoolId: "3e96bb5d-954a-44eb-943d-dc39000479a0",
      state: "NV",
      homeState: "CA",
      stateRank: null,
      rating: 29.36,
    });
    expect(byName["Yerington"]).toMatchObject({ state: "NV", homeState: "NV", stateRank: 77 });
    expect(rows.filter((r) => r.homeState === "CA").map((r) => r.name)).toEqual(["North Tahoe", "South Tahoe"]);
  });

  it("carries physical state and size on every row", () => {
    const { rows } = parseRankingsList(fixture("rankings-pa-1.json"), "pa");
    expect(rows.every((r) => r.homeState === "PA" && r.teamSize === 11)).toBe(true);
  });

  it("drops rows without a numeric rank, a school id, or a team link", () => {
    const payload = structuredClone(fixture("rankings-pa-1.json")) as {
      pageProps: { rankingsListData: { rankings: Record<string, unknown>[] } };
    };
    const rows = payload.pageProps.rankingsListData.rankings;
    rows[0].rank = "1";
    rows[1].schoolId = "";
    rows[2].teamLink = null;
    const parsed = parseRankingsList(payload, "pa").rows;
    expect(parsed).toHaveLength(22);
    expect(parsed[0].stateRank).toBe(4);
  });

  it("tolerates rows without stateCode or teamSize", () => {
    const payload = structuredClone(fixture("rankings-pa-1.json")) as {
      pageProps: { rankingsListData: { rankings: Record<string, unknown>[] } };
    };
    const [first, second] = payload.pageProps.rankingsListData.rankings;
    delete first.stateCode;
    delete first.teamSize;
    second.stateCode = "  ";
    const { rows } = parseRankingsList(payload, "pa");
    expect(rows[0]).toMatchObject({ homeState: null, teamSize: null, stateRank: 1 });
    expect(rows[1]).toMatchObject({ homeState: null, stateRank: 2 });
  });
});

describe("isForeignOrderRank", () => {
  it("fires only for another state's school ranked past the list's count", () => {
    expect(isForeignOrderRank(597, 79, "NV", "CA")).toBe(true); // South Tahoe
    expect(isForeignOrderRank(76, 79, "NV", "CA")).toBe(false); // North Tahoe
    expect(isForeignOrderRank(1053, 1052, "CA", "CA")).toBe(false); // Shandon
    expect(isForeignOrderRank(597, 79, "NV", null)).toBe(false);
    expect(isForeignOrderRank(80, 79, "NV", "CA")).toBe(true);
    expect(isForeignOrderRank(79, 79, "NV", "CA")).toBe(false);
  });
});

describe("schedule owner context (teamContext.data and rankingsData)", () => {
  const ctx = (name: string): TeamContext => {
    const owner = parseSchedule(fixture(name), SEASON).owner;
    if (!owner) throw new Error(`no owner context in ${name}`);
    return owner;
  };

  it("reads section, division, league, size and state rank for an 11-man CA program", () => {
    expect(ctx("schedule-ca-vista-del-lago.json")).toEqual({
      schoolId: "e384a4ce-117d-4115-bca1-c2069c5ce362",
      name: "Vista del Lago",
      homeState: "CA",
      zip: "92551",
      teamSize: 11,
      section: "Southern Section",
      sectionDivision: "Division 7",
      stateDivision: null,
      league: "Ivy",
      stateRank: 220,
      stateRankList: "CA",
    });
  });

  it("takes the rankingType 1 entry even when another type is listed first", () => {
    // St. Joseph's Prep lists rankingType 7 ("Xcellent", rank 32) first.
    expect(ctx("schedule-pa1.json")).toMatchObject({
      stateRank: 1,
      stateRankList: "PA",
      section: "Pennsylvania",
      stateDivision: "Division AAAAAA",
    });
    expect(ctx("schedule-tx.json")).toMatchObject({
      stateRank: 1,
      stateRankList: "TX",
      league: "6A Region II District 11",
    });
  });

  it("matches the owner id to the school id contests use", () => {
    for (const name of ["schedule-ca-vista-del-lago.json", "schedule-ca-sierra.json", "schedule-hi-campbell.json"]) {
      const parsed = parseSchedule(fixture(name), SEASON);
      expect(parsed.teamsSeen.map((t) => t.schoolId)).toContain(parsed.owner?.schoolId);
    }
  });

  it("classifies 8-man programs by league or division, not by the teamSize tag", () => {
    const sierra = ctx("schedule-ca-sierra.json");
    expect(sierra).toMatchObject({
      schoolId: "60dd1299-82f2-47be-a5f0-94b008ba30c9",
      teamSize: 8,
      section: "Central Section",
      sectionDivision: "Division 8 Man",
      league: "8-Man Freelance (8 Man)",
      stateRank: null,
    });
    expect(isEightManProgram(sierra)).toBe(true);

    const florin = ctx("schedule-ca-florin.json");
    // Its only type-1 entry is #83 in California's ?teamsize=8 list (and
    // the type-0 "National" #1612 is MaxPreps' 8-man national list), so no
    // 11-man state rank is reported.
    expect(florin).toMatchObject({
      teamSize: 8,
      stateRank: null,
      stateRankList: null,
      league: "Northern Pacific Athletic (8 Man)",
    });
    expect(isEightManProgram(florin)).toBe(true);

    // Tagged 8, but no league and an 11-man division: its games stay.
    const centralWest = ctx("schedule-ca-central-west.json");
    expect(centralWest).toMatchObject({ teamSize: 8, sectionDivision: "Division V", league: null, stateRank: null });
    expect(isEightManProgram(centralWest)).toBe(false);

    expect(isEightManProgram(ctx("schedule-ca-vista-del-lago.json"))).toBe(false);
  });

  it("matches 8-man spellings without false positives", () => {
    const base = ctx("schedule-ca-vista-del-lago.json");
    const withLeague = (league: string) => isEightManProgram({ ...base, league });
    for (const yes of ["8 Man", "8-Man", "8man", "Eight Man", "Valley (8-man)"]) expect(withLeague(yes)).toBe(true);
    for (const no of ["Division 8", "18 Man", "11-Man", "Human League", "Eighth Street", "8 Manor League"]) {
      expect(withLeague(no)).toBe(false);
    }
  });

  it("reads 8-man evidence from either division field alone", () => {
    const base = { ...ctx("schedule-ca-vista-del-lago.json"), league: null };
    expect(isEightManProgram({ ...base, sectionDivision: "Division 8 Man" })).toBe(true);
    expect(isEightManProgram({ ...base, sectionDivision: null, stateDivision: "8-Man Division I" })).toBe(true);
    expect(isEightManProgram({ ...base, sectionDivision: null, stateDivision: null })).toBe(false);
  });

  it("takes the state rank's list from the entry, not from the school's state", () => {
    type Entry = { rankingType: number; rank: unknown; contextId: string; canonicalUrl: string };
    const load = () =>
      structuredClone(fixture("schedule-ca-vista-del-lago.json")) as {
        pageProps: { teamContext: { data: Record<string, unknown>; rankingsData: { data: Entry[] } } };
      };
    const stateEntry = (p: ReturnType<typeof load>) =>
      p.pageProps.teamContext.rankingsData.data.find((e) => e.rankingType === 1)!;

    const nv = load();
    stateEntry(nv).contextId = "nv"; // a NIAA school ranked on Nevada's list
    expect(parseSchedule(nv, SEASON).owner).toMatchObject({ homeState: "CA", stateRank: 220, stateRankList: "NV" });

    const explicit11 = load();
    stateEntry(explicit11).canonicalUrl += "?teamsize=11";
    expect(parseSchedule(explicit11, SEASON).owner?.stateRank).toBe(220);

    const eightMan = load();
    stateEntry(eightMan).canonicalUrl += "?teamsize=8";
    expect(parseSchedule(eightMan, SEASON).owner).toMatchObject({ stateRank: null, stateRankList: null });

    const casing = load();
    stateEntry(casing).canonicalUrl += "?TeamSize=8";
    expect(parseSchedule(casing, SEASON).owner?.stateRank).toBeNull();

    const lookalike = load();
    stateEntry(lookalike).canonicalUrl += "?maxteamsize=8";
    expect(parseSchedule(lookalike, SEASON).owner?.stateRank).toBe(220);

    // No canonicalUrl means no evidence of a smaller-roster list.
    for (const url of [undefined, null]) {
      const bare = load();
      (stateEntry(bare) as { canonicalUrl?: unknown }).canonicalUrl = url;
      expect(parseSchedule(bare, SEASON).owner).toMatchObject({ stateRank: 220, stateRankList: "CA" });
    }

    const textRank = load();
    stateEntry(textRank).rank = "220";
    expect(parseSchedule(textRank, SEASON).owner?.stateRank).toBeNull();
  });

  it("trims text fields to null and ignores a non-numeric teamSize", () => {
    const p = structuredClone(fixture("schedule-ca-vista-del-lago.json")) as {
      pageProps: { teamContext: { data: Record<string, unknown> } };
    };
    const d = p.pageProps.teamContext.data;
    d.leagueName = "  Ivy  ";
    d.sectionDivisionName = "   ";
    d.stateCode = " ca ";
    d.teamSize = "11";
    expect(parseSchedule(p, SEASON).owner).toMatchObject({
      league: "Ivy",
      sectionDivision: null,
      homeState: "CA",
      teamSize: null,
    });
  });

  it("is null without a teamContext.data block and drops all-zero ids", () => {
    const bare = structuredClone(fixture("schedule-tx.json")) as { pageProps: { teamContext?: unknown } };
    delete bare.pageProps.teamContext;
    expect(parseSchedule(bare, SEASON).owner).toBeNull();

    const zeroed = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { teamContext: { data: Record<string, unknown>; rankingsData?: unknown } };
    };
    zeroed.pageProps.teamContext.data.teamId = "00000000-0000-0000-0000-000000000000";
    delete zeroed.pageProps.teamContext.rankingsData;
    expect(parseSchedule(zeroed, SEASON).owner).toMatchObject({
      schoolId: null,
      stateRank: null,
      stateRankList: null,
    });
  });

  it("parses the Sierra fixture cleanly, including its crossover with listed McFarland", () => {
    const sierra = parseSchedule(fixture("schedule-ca-sierra.json"), SEASON);
    expect(sierra.anomalies).toEqual([]);
    expect(sierra.deadSkips.map((d) => d.contestId)).toEqual(["5965cb18-936d-4f0b-abfe-97a6bfed52d5"]);
    expect(sierra.games).toHaveLength(10);
    expect(sierra.ownerRecord).toBe("2-3");
    const crossover = sierra.games.find((g) => g.contestId === "846a0f1c-a0ab-4a77-9afb-bc1e2b62fb31")!;
    expect(crossover.dateLocal).toBe("2026-09-18");
    const name = (id: string) => sierra.teamsSeen.find((t) => t.schoolId === id)?.name;
    expect([name(crossover.homeId), name(crossover.awayId)]).toEqual(["Sierra", "McFarland"]);
  });
});

describe("venue timezone fallback for unknown home locations", () => {
  type Payload = { pageProps: { contests: unknown[][]; teamContext?: unknown } };
  const VDL = "e384a4ce-117d-4115-bca1-c2069c5ce362";
  const load = () => structuredClone(fixture("schedule-ca-vista-del-lago.json")) as Payload;
  const original = parseSchedule(fixture("schedule-ca-vista-del-lago.json"), SEASON);
  const liveGames = (p: Payload) =>
    p.pageProps.contests.filter((c) => original.games.some((g) => g.contestId === c[1]));
  const sideOf = (c: unknown[], home: boolean) => (c[0] as unknown[][]).find((t) => (t[11] === 1) !== home)!;
  const blank = (t: unknown[]) => {
    t[16] = "  ";
    t[18] = null;
  };
  const kickoffEt = (p: Payload, id: unknown) =>
    parseSchedule(p, SEASON).games.find((g) => g.contestId === id)!.kickoffEt;
  const expected = (id: unknown) => original.games.find((g) => g.contestId === id)!.kickoffEt;

  it("uses the away team's zone when an opponent hosts from an unknown state", () => {
    const p = load();
    const c = liveGames(p).find((x) => sideOf(x, false)[1] === VDL)!;
    blank(sideOf(c, true));
    const got = kickoffEt(p, c[1]);
    expect(got).toBe(expected(c[1]));
    // The old Eastern default would have put it three hours off.
    expect(got).not.toBe(toEtIso(String(c[11]), "America/New_York"));
  });

  it("uses the owner's own context when the owner hosts and both tuples are blank", () => {
    const p = load();
    const c = liveGames(p).find((x) => sideOf(x, true)[1] === VDL)!;
    blank(sideOf(c, true));
    blank(sideOf(c, false));
    expect(kickoffEt(p, c[1])).toBe(expected(c[1]));
  });

  it("prefers the owner's context over a known visitor when the owner hosts from a blank tuple", () => {
    const p = load();
    const c = liveGames(p).find((x) => sideOf(x, true)[1] === VDL)!;
    blank(sideOf(c, true));
    sideOf(c, false)[16] = "TX";
    sideOf(c, false)[18] = "75116";
    expect(kickoffEt(p, c[1])).toBe(expected(c[1]));
    expect(kickoffEt(p, c[1])).not.toBe(toEtIso(String(c[11]), "America/Chicago"));
  });

  it("uses the owner's context when an unknown-state opponent hosts an unknown-state visitor", () => {
    const p = load();
    const c = liveGames(p).find((x) => sideOf(x, false)[1] === VDL)!;
    blank(sideOf(c, true));
    blank(sideOf(c, false));
    expect(kickoffEt(p, c[1])).toBe(expected(c[1]));
  });

  it("falls back to Eastern only when nothing locates the game", () => {
    const p = load();
    delete p.pageProps.teamContext;
    const c = liveGames(p)[0];
    blank(sideOf(c, true));
    blank(sideOf(c, false));
    expect(kickoffEt(p, c[1])).toBe(toEtIso(String(c[11]), "America/New_York"));
  });

  it("still lets the home tuple decide when it is known", () => {
    const p = load();
    const c = liveGames(p).find((x) => sideOf(x, false)[1] === VDL)!;
    // Texas, not Arizona: Arizona matches Pacific time until November, so
    // it could not tell the home tuple from the owner fallback.
    sideOf(c, true)[16] = "TX";
    sideOf(c, true)[18] = "75116";
    expect(kickoffEt(p, c[1])).toBe(toEtIso(String(c[11]), "America/Chicago"));
  });

  it("prefers the away tuple over the owner's context when the owner is not the host", () => {
    const p = load();
    const c = liveGames(p).find((x) => sideOf(x, false)[1] === VDL)!;
    blank(sideOf(c, true));
    // The visitor's tuple disagrees with the owner's context (CA), so the
    // result shows which one the fallback consulted first.
    sideOf(c, false)[16] = "TX";
    sideOf(c, false)[18] = "75116";
    expect(kickoffEt(p, c[1])).toBe(toEtIso(String(c[11]), "America/Chicago"));
  });
});
