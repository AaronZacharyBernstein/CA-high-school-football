import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BUILD_ID_SOURCE_URL,
  STATE_SLUGS,
  buildIdSourceUrl,
  cityFromFormattedName,
  cutoffFor,
  extractBuildId,
  natlRankingsUrl,
  pagesFor,
  parseNatlRankings,
  parseSchedule,
  parseStateRankings,
  rankingQueueItems,
  scheduleUrl,
  seasonWindow,
  stateRankingsUrl,
} from "../src/scrape";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8"));

const BID = "54856773-f793413a";

// Every schedule fixture was captured in the 2026-27 season.
const SEASON = seasonWindow("2026-09-25");

describe("slug and cutoff config", () => {
  it("tracks 50 slugs, excluding Alaska", () => {
    expect(STATE_SLUGS).toHaveLength(50);
    expect(STATE_SLUGS).not.toContain("ak");
    expect(new Set(STATE_SLUGS).size).toBe(50);
  });

  it("applies the cutoff overrides", () => {
    expect(cutoffFor("pa")).toBe(30);
    expect(cutoffFor("dc")).toBe(10);
    for (const big of ["ca", "tx", "fl", "ga"]) expect(cutoffFor(big)).toBe(100);
  });

  it("needs 107 state ranking pages and 111 queue items total", () => {
    const statePages = STATE_SLUGS.reduce((n, s) => n + pagesFor(s), 0);
    expect(statePages).toBe(107);
    const items = rankingQueueItems(BID);
    expect(items).toHaveLength(111);
    expect(items.filter((i) => i.kind === "natl")).toHaveLength(4);
    expect(new Set(items.map((i) => i.url)).size).toBe(111);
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

describe("parseStateRankings", () => {
  it("parses PA page 1 with the sanity anchors", () => {
    const { rows, totalCount } = parseStateRankings(fixture("rankings-pa-1.json"), "pa");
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

  it("enforces the cutoff on a simulated page 2", () => {
    const payload = structuredClone(fixture("rankings-pa-1.json")) as {
      pageProps: { rankingsListData: { rankings: { rank: number }[] } };
    };
    for (const r of payload.pageProps.rankingsListData.rankings) r.rank += 25;
    const { rows } = parseStateRankings(payload, "pa"); // ranks 26..50, cutoff 30
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.stateRank)).toEqual([26, 27, 28, 29, 30]);
  });

  it("enforces the DC cutoff of 10 and stamps the ranking list's state", () => {
    const { rows } = parseStateRankings(fixture("rankings-tx-1.json"), "dc");
    expect(rows).toHaveLength(10);
    // Border schools can be ranked in a neighboring state's list; the row
    // carries the LIST's state (here the TX fixture parsed under the dc
    // slug), not the school's physical stateCode.
    expect(rows.every((r) => r.state === "DC")).toBe(true);
  });

  it("applies the one-token city fallback through the parser", () => {
    const { rows } = parseStateRankings(fixture("rankings-tx-1.json"), "tx");
    expect(rows).toHaveLength(25);
    expect(rows[0].name).toBe("Duncanville");
    expect(rows[0].city).toBe("Duncanville");
  });

  it("handles the empty DC preseason payload", () => {
    const { rows, totalCount } = parseStateRankings(fixture("rankings-dc-1.json"), "dc");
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
    // are routine and stay out of the anomaly stream.
    expect(parsed.deadSkips).toHaveLength(4);
    expect(parsed.anomalies).toEqual([]);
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

  it("skips TBD kickoffs and non-Game contest types with anomalies", () => {
    const payload = structuredClone(fixture("schedule-tx.json")) as {
      pageProps: { contests: unknown[][] };
    };
    payload.pageProps.contests[0][11] = null; // TBD kickoff
    payload.pageProps.contests[1][21] = "Scrimmage"; // non-Game
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.games).toHaveLength(8);
    expect(parsed.anomalies.some((a) => a.includes("TBD"))).toBe(true);
    expect(parsed.anomalies.some((a) => a.includes("Scrimmage"))).toBe(true);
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
// stand-in, and an opponent tuple whose identity fields are all null.
describe("junk-date and placeholder-opponent filters on the live 2026-09-25 CA fixtures", () => {
  const vdl = parseSchedule(fixture("schedule-ca-vista-del-lago.json"), SEASON);
  const cw = parseSchedule(fixture("schedule-ca-central-west.json"), SEASON);
  const florin = parseSchedule(fixture("schedule-ca-florin.json"), SEASON);

  const TBA = "8700fc5f-8641-4bdc-a586-449d17ebe665";
  const VARSITY_OPP = "c3c1351e-ed2a-4420-aeec-642323123d31";
  const VARSITY_OPP_SCHOOL = "23bae8a4-95f3-4f43-99bb-9c0a28566b66";
  const NULL_OPP = "f2a4f47c-af4e-4166-afd8-5a38bec20949";

  it("skips Vista del Lago's 1900-01-01 'Date is TBA' contest and keeps the real Oct 2 Liberty game", () => {
    expect(vdl.dateSkips).toEqual([TBA]);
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

  it("skips Florin's null-identity opponent and still counts its two Deleted contests", () => {
    expect(florin.placeholderSkips).toEqual([NULL_OPP]);
    expect(florin.dateSkips).toEqual([]);
    expect(florin.games).toHaveLength(8);
    for (const g of florin.games) {
      expect(g.homeId).not.toBe("");
      expect(g.awayId).not.toBe("");
    }
    expect(florin.deadSkips.map((d) => d.contestId)).toEqual([
      "07c89868-ce7a-4362-9b42-b01d980e61e2",
      "e266bcc4-b903-4689-a44e-a6c3b167c3da",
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
    live[0][11] = "1900-01-01T19:00:00";
    opponent(live[0])[14] = "Tournament Opponent";
    const parsed = parseSchedule(payload, SEASON);
    expect(parsed.dateSkips).toEqual([live[0][1]]);
    expect(parsed.placeholderSkips).toEqual([]);
  });
});
