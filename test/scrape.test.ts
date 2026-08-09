import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  STATE_SLUGS,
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
  stateRankingsUrl,
} from "../src/scrape";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8"));

const BID = "54856773-f793413a";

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
  const pa = parseSchedule(fixture("schedule-pa1.json"));
  const tx = parseSchedule(fixture("schedule-tx.json"));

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
    const parsed = parseSchedule(payload);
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
    const parsed = parseSchedule(payload);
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
    const parsed = parseSchedule(payload);
    expect(parsed.games).toHaveLength(8);
    expect(parsed.anomalies.some((a) => a.includes("TBD"))).toBe(true);
    expect(parsed.anomalies.some((a) => a.includes("Scrimmage"))).toBe(true);
  });

  it("reports no anomalies on the untouched fixtures", () => {
    expect(pa.anomalies).toEqual([]);
    expect(tx.anomalies).toEqual([]);
  });
});
