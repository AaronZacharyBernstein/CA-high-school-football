import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALL,
  featuredHeading,
  filterGames,
  filtersActive,
  finalInfo,
  finalNote,
  finalText,
  forfeitTeam,
  gameFinal,
  gameLine,
  hasStarted,
  kickoffPt,
  localHint,
  maxprepsUrl,
  nameHit,
  rankTag,
  scopedOptions,
  sectionCounts,
  sectionKey,
  sectionSlug,
  slugLabel,
  startsAtMs,
  todayPt,
  weakerRating,
  type FinalInfo,
  type Game,
  type TeamInfo,
} from "../web/src/lib";

// Pure helpers behind the Phase 5 board (web/src/lib.ts).

const team = (over: Partial<TeamInfo> & { name: string }): TeamInfo => ({
  schoolId: over.name.toLowerCase().replace(/\W+/g, "-"),
  city: null,
  state: "CA",
  homeState: "CA",
  section: "Southern Section",
  sectionDivision: null,
  league: null,
  stateRank: null,
  natlRank: null,
  rating: null,
  record: null,
  mascotUrl: null,
  ...over,
});

const game = (id: string, away: TeamInfo, home: TeamInfo, over: Partial<Game> = {}): Game => ({
  contestId: id,
  dateLocal: "2026-10-30",
  kickoffLocal: "2026-10-30T19:00:00",
  kickoffEt: "2026-10-30T22:00:00-04:00",
  neutral: false,
  venueCity: null,
  venueState: "CA",
  venueTz: "America/Los_Angeles",
  boxUrl: null,
  status: "Pregame",
  matchupScore: null,
  avgScore: null,
  away,
  home,
  ...over,
});

const bosco = team({ name: "St. John Bosco", stateRank: 1, record: "4-1" });
const materDei = team({ name: "Mater Dei", stateRank: 4, record: "4-1" });
const gorman = team({ name: "Bishop Gorman", state: "NV", homeState: "NV", stateRank: 1, record: "4-1" });
const truckee = team({ name: "Truckee", state: "NV", homeState: "CA", stateRank: 18, section: "Nevada North" });

describe("kickoff formatting", () => {
  it("shows the stored ET instant in Pacific time on both sides of DST", () => {
    expect(kickoffPt({ kickoffEt: "2026-10-30T22:00:00-04:00" })).toBe("Fri 7:00 PM PT");
    expect(kickoffPt({ kickoffEt: "2026-11-06T22:00:00-05:00" })).toBe("Fri 7:00 PM PT");
    // A Hawaii night game still reads on its Pacific evening.
    expect(kickoffPt({ kickoffEt: "2026-09-05T01:30:00-04:00" })).toBe("Fri 10:30 PM PT");
  });

  it("adds the venue's local time only when the venue is not on Pacific time", () => {
    expect(localHint({ kickoffEt: "2026-10-30T20:00:00-04:00", venueTz: "America/Chicago" })).toBe("7:00 PM CDT");
    expect(localHint({ kickoffEt: "2026-10-30T19:30:00-04:00", venueTz: "America/New_York" })).toBe("7:30 PM EDT");
    expect(localHint({ kickoffEt: "2026-11-06T20:00:00-05:00", venueTz: "America/Chicago" })).toBe("7:00 PM CST");
    expect(localHint({ kickoffEt: "2026-10-30T22:00:00-04:00", venueTz: "America/Los_Angeles" })).toBeNull();
    expect(localHint({ kickoffEt: "2026-10-30T22:00:00-04:00", venueTz: null })).toBeNull();
  });

  it("reads a midnight kickoff as a time not set, on the game's own date", () => {
    const tba = { kickoffLocal: "2026-10-09T00:00:00", dateLocal: "2026-10-09" };
    // A Pacific venue, and an Eastern one whose midnight is 9 PM Thursday PT.
    expect(kickoffPt({ ...tba, kickoffEt: "2026-10-09T03:00:00-04:00" })).toBe("Fri TBA");
    expect(kickoffPt({ ...tba, kickoffEt: "2026-10-09T00:00:00-04:00" })).toBe("Fri TBA");
    expect(localHint({ ...tba, kickoffEt: "2026-10-09T00:00:00-04:00", venueTz: "America/New_York" })).toBeNull();
    expect(
      kickoffPt({ kickoffEt: "2026-10-30T22:00:00-04:00", kickoffLocal: "2026-10-30T19:00:00", dateLocal: "2026-10-30" }),
    ).toBe("Fri 7:00 PM PT");
  });

  it("takes today's date in Pacific time", () => {
    // 10 PM PDT on Thursday Aug 20 is already Friday in the East.
    expect(todayPt(Date.parse("2026-08-21T05:00:00.000Z"))).toBe("2026-08-20");
  });
});

describe("team tags and ranks", () => {
  it("files California sides under their CIF section, NIAA schools under NIAA, and others nowhere", () => {
    expect(sectionKey(bosco)).toBe("Southern Section");
    expect(sectionKey(truckee)).toBe("NIAA");
    expect(sectionKey(gorman)).toBeNull();
    expect(sectionKey(team({ name: "No Section", section: null }))).toBe("Unassigned");
  });

  it("writes a California rank bare on the California list and keeps any other list's state", () => {
    expect(rankTag(bosco, "ca")).toBe("#1");
    expect(rankTag(bosco, "natl")).toBe("#1 CA");
    expect(rankTag(truckee, "ca")).toBe("#18 NV");
    expect(rankTag(gorman, "ca")).toBe("#1 NV");
    expect(rankTag(team({ name: "Unranked" }), "ca")).toBe("-");
    expect(rankTag(team({ name: "No list", stateRank: 3, state: null }), "ca")).toBe("-");
  });

  it("slugs sections for the URL, from a full name or a slug alike", () => {
    expect(sectionSlug("Southern Section")).toBe("southern");
    expect(sectionSlug("Central Coast Section")).toBe("central-coast");
    expect(sectionSlug("Sac-Joaquin Section")).toBe("sac-joaquin");
    expect(sectionSlug("NIAA")).toBe("niaa");
    expect(sectionSlug("central-coast")).toBe("central-coast");
    expect(slugLabel("central-coast")).toBe("Central Coast");
    expect(slugLabel("niaa")).toBe("NIAA");
  });

  it("takes the weaker side's rating only when both sides have one", () => {
    expect(weakerRating(game("w", team({ name: "A", rating: 40.5 }), team({ name: "B", rating: 38.25 })))).toBe(38.25);
    expect(weakerRating(game("w", team({ name: "A", rating: 40.5 }), team({ name: "B" })))).toBeNull();
  });
});

describe("the Instagram copy line", () => {
  it("reads away at home with records, ranks with their state and the Pacific kickoff", () => {
    // Ranks keep their state: once pasted, no tab gives the context.
    expect(gameLine(game("g1", bosco, materDei))).toBe(
      "St. John Bosco (4-1, #1 CA) at Mater Dei (4-1, #4 CA), Fri 7:00 PM PT",
    );
    expect(gameLine(game("g2", bosco, gorman))).toBe(
      "St. John Bosco (4-1, #1 CA) at Bishop Gorman (4-1, #1 NV), Fri 7:00 PM PT",
    );
    expect(gameLine(game("g4", truckee, { ...bosco, natlRank: 3 }))).toBe(
      "Truckee (-, #18 NV) at St. John Bosco (4-1, #1 CA, #3 natl), Fri 7:00 PM PT",
    );
  });

  it("adds national ranks, dashes a missing record, says vs at a neutral site, and TBA without a time", () => {
    const central = team({ name: "Central", state: "FL", homeState: "FL", stateRank: 8, natlRank: 22, record: "3-1" });
    const carol = team({ name: "Carol City", state: "FL", homeState: "FL", stateRank: 9, natlRank: null, record: null });
    expect(gameLine(game("g3", central, carol, { kickoffEt: "2026-10-30T19:30:00-04:00", neutral: true }))).toBe(
      "Central (3-1, #8 FL, #22 natl) vs Carol City (-, #9 FL), Fri 4:30 PM PT",
    );
    expect(
      gameLine(game("g5", central, carol, { kickoffLocal: "2026-10-30T00:00:00", kickoffEt: "2026-10-30T00:00:00-04:00" })),
    ).toBe("Central (3-1, #8 FL, #22 natl) at Carol City (-, #9 FL), Fri TBA");
  });

  it("never carries the shared Preview made mark", () => {
    const plain = game("g6", bosco, materDei);
    const line = gameLine(plain);
    expect(gameLine({ ...plain, made: true })).toBe(line);
    expect(gameLine({ ...plain, made: false })).toBe(line);
    expect(line).not.toMatch(/made|preview/i);
  });

  it("never carries the Final made mark, its score changed flag or the final", () => {
    const plain = game("g7", bosco, materDei);
    const line = gameLine(plain);
    const f: FinalInfo = { away: 51, home: 14, winner: "away", forfeit: null, at: "2026-10-31T06:00:00.000Z" };
    expect(gameLine({ ...plain, final: f, finalMade: true, finalChanged: true, startsAt: "2026-10-31T02:00:00.000Z" })).toBe(line);
    expect(line).not.toMatch(/made|final|changed|51/i);
  });
});

describe("finals", () => {
  const f = (away: number, home: number, over: Partial<FinalInfo> = {}): FinalInfo => ({
    away,
    home,
    winner: away > home ? "away" : away < home ? "home" : null,
    forfeit: null,
    at: "2026-10-31T06:12:00.000Z",
    ...over,
  });

  it("writes the final away first, as the board lists the teams, with F, or FFT for a forfeit", () => {
    expect(finalText(f(51, 14))).toBe("51-14 F");
    expect(finalText(f(7, 28))).toBe("7-28 F");
    expect(finalText(f(0, 0))).toBe("0-0 F");
    expect(finalText(f(35, 35))).toBe("35-35 F");
    expect(finalText(f(2, 0, { winner: "away", forfeit: "home" }))).toBe("2-0 FFT");
    expect(finalText(f(0, 1, { winner: "home", forfeit: "away" }))).toBe("0-1 FFT");
  });

  it("names the team MaxPreps marks as the forfeit", () => {
    const g = game("ff", bosco, materDei);
    expect(forfeitTeam(g, f(2, 0, { winner: "away", forfeit: "home" }))).toBe(materDei);
    expect(forfeitTeam(g, f(0, 2, { winner: "home", forfeit: "away" }))).toBe(bosco);
    expect(forfeitTeam(g, f(51, 14))).toBeNull();
    expect(forfeitTeam(g, null)).toBeNull();
  });

  it("notes a forfeit with its posted points, and a tie, and nothing else", () => {
    const g = game("n", bosco, materDei);
    // The winner never comes from the points: an overturned on-field score
    // can leave the winner with fewer.
    expect(finalNote(g, f(14, 21, { winner: "away", forfeit: "home" }))).toBe(
      "MaxPreps lists this game as a forfeit by Mater Dei (posted 14-21).",
    );
    expect(finalNote(g, f(0, 1, { winner: "home", forfeit: "away" }))).toBe(
      "MaxPreps lists this game as a forfeit by St. John Bosco (posted 0-1).",
    );
    // A 0-0 forfeit is a forfeit, not a tie.
    expect(finalNote(g, f(0, 0, { winner: "away", forfeit: "home" }))).toBe(
      "MaxPreps lists this game as a forfeit by Mater Dei (posted 0-0).",
    );
    expect(finalNote(g, f(35, 35))).toBe("MaxPreps lists this game as a 35-35 tie.");
    expect(finalNote(g, f(51, 14))).toBeNull();
    // Even points with a W given are not a tie.
    expect(finalNote(g, f(21, 21, { winner: "home" }))).toBeNull();
    expect(finalNote(g, null)).toBeNull();
    // By default, the game's own final.
    expect(finalNote({ ...g, final: f(17, 17) })).toBe("MaxPreps lists this game as a 17-17 tie.");
    expect(finalNote({ ...g, final: null })).toBeNull();
    expect(finalNote(g)).toBeNull();
  });

  it("reads a game's final only when it is well formed, keeping the same object", () => {
    const ok = f(51, 14);
    expect(gameFinal({ final: ok })).toBe(ok);
    expect(finalInfo(ok)).toBe(ok);
    expect(gameFinal({ final: null })).toBeNull();
    expect(gameFinal({})).toBeNull();
    // winner and forfeit left out of the JSON read as none.
    const bare = { away: 3, home: 3, at: ok.at };
    expect(finalInfo(bare)).toBe(bare);
    expect(finalNote(game("b", bosco, materDei), finalInfo(bare))).toBe("MaxPreps lists this game as a 3-3 tie.");
    for (const bad of [
      "51-14",
      [51, 14],
      { ...ok, away: "51" },
      { ...ok, home: -3 },
      { ...ok, away: 1.5 },
      { ...ok, away: Number.NaN },
      { ...ok, winner: "visitor" },
      { ...ok, forfeit: true },
      { away: 51, home: 14, winner: "away", forfeit: null },
    ]) {
      expect(finalInfo(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("starts a game at startsAt, the worker's effective kickoff", () => {
    const g = game("s", bosco, materDei, { startsAt: "2026-10-31T02:00:00.000Z" });
    const at = Date.parse("2026-10-31T02:00:00.000Z");
    expect(startsAtMs(g)).toBe(at);
    expect(hasStarted(g, at - 1)).toBe(false);
    expect(hasStarted(g, at)).toBe(true);
    expect(hasStarted(g, at + 60_000)).toBe(true);
  });

  it("falls back to the stored ET kickoff from a worker that sends no startsAt", () => {
    // 7:00 PM PDT is 10:00 PM EDT.
    const g = game("e", bosco, materDei);
    const at = Date.parse("2026-10-30T22:00:00-04:00");
    expect(startsAtMs(g)).toBe(at);
    expect(hasStarted(g, at - 1)).toBe(false);
    expect(hasStarted(g, at)).toBe(true);
  });

  it("starts a game whose time is not set at the startsAt the worker gives (7:00 PM at the venue), not at its placeholder midnight", () => {
    // Pacific venue, Friday October 30 TBA: midnight is 3:00 AM ET; the
    // worker's startsAt is 7:00 PM PDT.
    const tba = game("t", bosco, materDei, {
      kickoffLocal: "2026-10-30T00:00:00",
      kickoffEt: "2026-10-30T03:00:00-04:00",
      startsAt: "2026-10-31T02:00:00.000Z",
    });
    const noon = Date.parse("2026-10-30T19:00:00.000Z");
    expect(kickoffPt(tba)).toBe("Fri TBA");
    expect(hasStarted(tba, noon)).toBe(false);
    expect(hasStarted(tba, Date.parse("2026-10-31T01:59:59.999Z"))).toBe(false);
    expect(hasStarted(tba, Date.parse("2026-10-31T02:00:00.000Z"))).toBe(true);
    // An Eastern venue's 7:00 PM EDT.
    const east = game("te", bosco, materDei, {
      kickoffLocal: "2026-10-30T00:00:00",
      kickoffEt: "2026-10-30T00:00:00-04:00",
      venueTz: "America/New_York",
      startsAt: "2026-10-30T23:00:00.000Z",
    });
    expect(hasStarted(east, Date.parse("2026-10-30T22:59:00.000Z"))).toBe(false);
    expect(hasStarted(east, Date.parse("2026-10-30T23:00:00.000Z"))).toBe(true);
    // Without startsAt (a worker from before the finals) the placeholder
    // midnight is all there is.
    const { startsAt: _drop, ...old } = tba;
    expect(hasStarted(old, noon)).toBe(true);
  });

  it("never starts a game whose kickoff does not parse", () => {
    expect(hasStarted(game("x", bosco, materDei, { kickoffEt: "", startsAt: undefined }), Date.now())).toBe(false);
    expect(hasStarted(game("y", bosco, materDei, { startsAt: "soon" }), Date.now())).toBe(false);
  });
});

describe("California filters", () => {
  const a1 = team({ name: "Alpha", section: "Central Coast Section", sectionDivision: "Division 2", league: "WCAL" });
  const a2 = team({ name: "Bravo", section: "Central Coast Section", sectionDivision: "Division 10", league: null });
  const s1 = team({ name: "Sierra Canyon", section: "Southern Section", sectionDivision: "Division 1", league: "Mission" });
  const games = [
    game("cc", a1, a2),
    game("cross", a1, s1), // a cross-section game
    game("oos", s1, gorman), // against an out-of-state opponent
    game("niaa", truckee, a2),
  ];

  it("counts a game under every section of its California sides, busiest first", () => {
    expect(sectionCounts(games)).toEqual([
      ["Central Coast Section", 3],
      ["Southern Section", 2],
      ["NIAA", 1],
    ]);
  });

  it("offers divisions and leagues from the chosen section only, numerically sorted", () => {
    expect(scopedOptions(games, ALL)).toEqual({ divisions: [], leagues: [] });
    expect(scopedOptions(games, "central-coast")).toEqual({
      divisions: ["Division 2", "Division 10"],
      leagues: ["Unassigned", "WCAL"],
    });
  });

  it("filters by section, then division and league on the in-section side, then a name search", () => {
    const f = { section: ALL, division: ALL, league: ALL, q: "" };
    expect(filterGames(games, f).map((g) => g.contestId)).toEqual(["cc", "cross", "oos", "niaa"]);
    const cc = { ...f, section: "central-coast" };
    expect(filterGames(games, cc).map((g) => g.contestId)).toEqual(["cc", "cross", "niaa"]);
    // Division 1 is Sierra Canyon's, which is not in the Central Coast.
    expect(filterGames(games, { ...cc, division: "Division 1" })).toEqual([]);
    expect(filterGames(games, { ...cc, division: "Division 10" }).map((g) => g.contestId)).toEqual(["cc", "niaa"]);
    expect(filterGames(games, { ...cc, league: "Unassigned" }).map((g) => g.contestId)).toEqual(["cc", "niaa"]);
    expect(filterGames(games, { ...f, section: "niaa" }).map((g) => g.contestId)).toEqual(["niaa"]);
    expect(filterGames(games, { ...f, q: "  GORMAN " }).map((g) => g.contestId)).toEqual(["oos"]);
    // Without a section, a division or league (say from a hand-edited URL)
    // does not apply: its select is not even shown.
    expect(filterGames(games, { ...f, division: "Division 1" })).toHaveLength(4);
    expect(filtersActive(f)).toBe(false);
    expect(filtersActive({ ...f, division: "Division 1" })).toBe(false);
    expect(filtersActive({ ...f, q: " x" })).toBe(true);
    expect(filtersActive(cc)).toBe(true);
  });

  it("needs one side to match both the division and the league", () => {
    const d1bay = team({ name: "D1 Bay", sectionDivision: "Division 1", league: "Bay" });
    const d3trinity = team({ name: "D3 Trinity", sectionDivision: "Division 3", league: "Trinity" });
    const cross = [game("x", d1bay, d3trinity)];
    const f = { section: "southern", division: "Division 1", league: ALL, q: "" };
    expect(filterGames(cross, { ...f, league: "Trinity" })).toEqual([]);
    expect(filterGames(cross, { ...f, league: "Bay" })).toHaveLength(1);
  });

  it("matches the search on either name, in any case", () => {
    expect(nameHit(bosco, "bosco")).toBe(true);
    expect(nameHit(bosco, "")).toBe(false);
    expect(nameHit(bosco, "mater")).toBe(false);
  });

  it("says Top 10 only when rows follow the cards", () => {
    expect(featuredHeading(383, false)).toBe("Top 10 by average rating");
    expect(featuredHeading(61, true)).toBe("Top 10 of 61 matching");
    expect(featuredHeading(2, true)).toBe("2 matching games");
    expect(featuredHeading(1, true)).toBe("1 matching game");
    expect(featuredHeading(3, false)).toBe("3 games, by average rating");
  });
});

describe("the MaxPreps link", () => {
  const url =
    "https://www.maxpreps.com/ca/football/game/mater-dei-santa-ana-vs-santa-margarita-rancho-santa-margarita/10-2-2026/?c=fd805c03-43b6-4239-bbbd-438d47cf2b7b";

  it("is the game's own URL, unchanged", () => {
    expect(maxprepsUrl({ boxUrl: url })).toBe(url);
    expect(maxprepsUrl(game("g", bosco, materDei, { boxUrl: url }))).toBe(url);
    expect(maxprepsUrl({ boxUrl: "http://www.maxpreps.com/game/?c=1" })).toBe("http://www.maxpreps.com/game/?c=1");
    expect(maxprepsUrl({ boxUrl: "HTTPS://www.maxpreps.com/game/?c=1" })).toBe("HTTPS://www.maxpreps.com/game/?c=1");
    expect(maxprepsUrl({ boxUrl: ` ${url}\n` })).toBe(url);
  });

  it("is nothing, not a dead link, when the game has no full http(s) URL", () => {
    for (const boxUrl of [null, "", "   ", "/ca/football/game/x/?c=1", "www.maxpreps.com/game", "javascript:alert(1)", "data:text/html,x", "mailto:a@b.c", "https://", "about:blank"]) {
      expect(maxprepsUrl({ boxUrl }), String(boxUrl)).toBeNull();
    }
    // new URL() reads these as absolute, but an href on the board's https
    // page resolves them to a path on the board's own site.
    for (const boxUrl of ["https:www.maxpreps.com/game/?c=1", "https:/www.maxpreps.com/game/?c=1"]) {
      expect(new URL(boxUrl, "https://hs-slate.aaronbernstein2005.workers.dev/?date=2026-10-02").host).toBe("hs-slate.aaronbernstein2005.workers.dev");
      expect(maxprepsUrl({ boxUrl }), boxUrl).toBeNull();
    }
  });

  it("is the one source of every card's and row's link on the Games tab", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "web", "src");
    const read = (f: string) => readFileSync(join(src, f), "utf8");
    // The card's link (App.tsx) and the row's arrow (MaxPrepsIcon.tsx) both
    // read it; nothing but lib.ts reads the raw field.
    expect(read("App.tsx").match(/maxprepsUrl\(g\)/g)).toHaveLength(1);
    expect(read("MaxPrepsIcon.tsx").match(/maxprepsUrl\(g\)/g)).toHaveLength(1);
    const raw = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && read(f).includes("boxUrl"));
    expect(raw).toEqual(["lib.ts"]);
  });
});
