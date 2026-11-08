// Final scores read off schedule payloads (ParsedSchedule.results), on the
// live payloads captured 2026-11-07 (see fixtures/RECON.md) and on
// mutations of their real contest tuples. The research pass that day
// compared the fields these rules read with 57 of MaxPreps' own game pages,
// among them the one-point, state-restriction, forfeit, tie and unflagged
// forfeit contests below, and the pages agreed with the payloads every time.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONTEST_STATE, parseSchedule, seasonWindow, type FinalScore, type ParsedSchedule } from "../src/scrape";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8"));

const SEASON = seasonWindow("2026-11-07");

type Payload = { pageProps: { contests: unknown[][] } };

const load = (name: string): Payload => structuredClone(fixture(name)) as Payload;
const contestIn = (p: Payload, id: string): unknown[] => {
  const c = p.pageProps.contests.find((x) => x[1] === id);
  if (!c) throw new Error(`contest ${id} not in payload`);
  return c;
};
const teamsOf = (c: unknown[]): unknown[][] => c[0] as unknown[][];
const resultOf = (p: ParsedSchedule, id: string) => p.results.find((r) => r.contestId === id);
const gameOf = (p: ParsedSchedule, id: string) => p.games.find((g) => g.contestId === id);

const ID = {
  materDei: "2b6b45d3-4465-4750-ba48-a273b674e37c",
  stJohnBosco: "229cf8e5-737c-418e-8f4e-f3ac3d566af4",
  centennial: "b700374b-e564-4aee-a01b-f5d363d642b9",
  orem: "6e96854a-3ca4-44bb-a6b0-899cf84dfa3d",
  pasadena: "d48f5cb6-2373-4265-b369-9d30cbcc6fc6",
  kennedy: "51c5d764-a987-4289-ba3a-69bbcfd2e2a2",
  burroughs: "7be7a035-34fc-4999-9655-a9e6b52553ba",
  muir: "d4fe60f7-f2dc-4500-8930-a6564a8b4789",
  southPasadena: "055183d8-80b6-464d-aeb4-c4717a3ad782",
  buchanan: "54ef2b21-237c-4544-804f-af1d8e056c2b",
  goldenWest: "e9bf89d7-9117-487d-a272-8176fb7d0bbb",
  sanger: "63d21af8-a741-43a9-aab6-075da3411957",
  clovisNorth: "6846297a-f90b-4f26-8677-446dc97366c5",
  gahr: "bfee28fb-b0e5-4eb3-86f5-d89e57191cbf",
  valleyChristian: "ed4250e7-f247-417a-b94e-3067163f2d90",
  jamesLick: "f0fce34f-ad2a-43af-9d22-3672ae34f237",
  cupertino: "97ffffbe-54ba-4c25-86bb-41332627f64e",
  jefferson: "c88b0d9e-48e6-4dc5-86b0-274410c5823a",
  sanJose: "aede8bb3-d592-4aaf-949a-dd3f8fbe3b62",
  yerbaBuena: "9c5e65a2-4b73-4672-a5da-a9c61745d19d",
  gunn: "bc239f20-79b3-42db-a2f0-0a8ec0ec0821",
  mtPleasant: "1c9b4d85-17ea-4aa4-8665-0fb4da2d465d",
  independence: "177cef60-d6fd-4dd6-ace9-59ff72a4e0e6",
  hill: "847b67d2-64a0-459a-b726-484e88392ba6",
  ranchoDominguez: "074451db-a505-411e-b9f9-6dfc394d13e4",
  westchester: "d2a5f9df-97c7-4dab-9c7d-9992951a133b",
};

// St. John Bosco 35 at Mater Dei 36 on 2026-10-30, the real final most of
// the mutations below start from.
const BOSCO_AT_MATER_DEI = "465916c3-0ffe-4bd9-a3fb-fd87e32a4993";

const final = (
  away: [string, number],
  home: [string, number],
  winnerId: string | null,
  forfeitId: string | null = null,
): FinalScore => ({ awayId: away[0], awayScore: away[1], homeId: home[0], homeScore: home[1], winnerId, forfeitId });

const FINALS: { what: string; file: string; contestId: string; final: FinalScore }[] = [
  {
    what: "a one-point final: St. John Bosco 35 at Mater Dei 36",
    file: "schedule-ca-mater-dei.json",
    contestId: BOSCO_AT_MATER_DEI,
    final: final([ID.stJohnBosco, 35], [ID.materDei, 36], ID.materDei),
  },
  {
    what: "a one-point final: Centennial 9 at Mater Dei 10",
    file: "schedule-ca-mater-dei.json",
    contestId: "603cf5d1-bc89-4ad9-83a8-572c9ec5de87",
    final: final([ID.centennial, 9], [ID.materDei, 10], ID.materDei),
  },
  {
    what: "a final under the state-restriction c[28] sentence: Mater Dei 32 at Orem (UT) 26",
    file: "schedule-ca-mater-dei.json",
    contestId: "0812d6d2-cfbd-4414-9acf-ef827a7dcce2",
    final: final([ID.materDei, 32], [ID.orem, 26], ID.materDei),
  },
  {
    what: "a shutout: Pasadena 0 at Kennedy 44",
    file: "schedule-ca-pasadena.json",
    contestId: "e1ebe527-1d29-48ea-9abf-6fdb2410a782",
    final: final([ID.pasadena, 0], [ID.kennedy, 44], ID.kennedy),
  },
  {
    what: "a shutout: Clovis North 0 at Buchanan 52",
    file: "schedule-ca-buchanan.json",
    contestId: "ab20d3e8-9e9b-44c8-b20b-182003e53bf1",
    final: final([ID.clovisNorth, 0], [ID.buchanan, 52], ID.buchanan),
  },
  {
    what: "an overtime final (c[23] 1): Buchanan 35 at Sanger 34",
    file: "schedule-ca-buchanan.json",
    contestId: "4c0ef4eb-56c6-4869-96bf-e4bf6e7895b6",
    final: final([ID.buchanan, 35], [ID.sanger, 34], ID.buchanan),
  },
  {
    what: "a neutral-site final, first-listed team at home: Westchester 18 vs Rancho Dominguez 12",
    file: "schedule-ca-rancho-dominguez.json",
    contestId: "b649c3f6-3138-4204-8d59-b29414f5a3d6",
    final: final([ID.westchester, 18], [ID.ranchoDominguez, 12], ID.westchester),
  },
  {
    what: "a flagged 2-0 forfeit: Burroughs 2 at Pasadena 0",
    file: "schedule-ca-pasadena.json",
    contestId: "92e945b5-4069-4cfc-8789-692974337538",
    final: final([ID.burroughs, 2], [ID.pasadena, 0], ID.burroughs, ID.pasadena),
  },
  {
    what: "a neutral 1-0 forfeit at the Rose Bowl: Pasadena 0 vs Muir 1",
    file: "schedule-ca-pasadena.json",
    contestId: "8bf6af58-355e-4882-bcd9-a3f884759ed1",
    final: final([ID.pasadena, 0], [ID.muir, 1], ID.muir, ID.pasadena),
  },
  {
    what: "a forfeit whose kickoff time is TBA (T00:00:00): South Pasadena 2 at Pasadena 0",
    file: "schedule-ca-pasadena.json",
    contestId: "d6b02663-7d26-40dc-8bae-e55053faff49",
    final: final([ID.southPasadena, 2], [ID.pasadena, 0], ID.southPasadena, ID.pasadena),
  },
  {
    what: "a forfeit won with fewer points: Golden West 27 at Buchanan 63, Buchanan forfeits",
    file: "schedule-ca-buchanan.json",
    contestId: "12acffc3-540a-4a79-826d-7f62526a2168",
    final: final([ID.goldenWest, 27], [ID.buchanan, 63], ID.goldenWest, ID.buchanan),
  },
  {
    what: "a tie: Valley Christian 35 at Gahr 35",
    file: "schedule-ca-gahr.json",
    contestId: "dfd05fc0-bc5a-44a0-8b48-a7adab250629",
    final: final([ID.valleyChristian, 35], [ID.gahr, 35], null),
  },
  // James Lick forfeited all eight of its games 2-0. MaxPreps flags four of
  // them; the other four carry no forfeit signal anywhere, its own game
  // pages included, so they read as plain 2-0 finals.
  {
    what: "an unflagged 2-0 forfeit: James Lick 0 at Jefferson 2",
    file: "schedule-ca-james-lick.json",
    contestId: "595e9d5f-f244-45f9-bb8e-bd97a3c693d2",
    final: final([ID.jamesLick, 0], [ID.jefferson, 2], ID.jefferson),
  },
  {
    what: "an unflagged 2-0 forfeit: Cupertino 2 at James Lick 0",
    file: "schedule-ca-james-lick.json",
    contestId: "b953492b-8073-44fb-b74a-cfaf404d7350",
    final: final([ID.cupertino, 2], [ID.jamesLick, 0], ID.cupertino),
  },
  {
    what: "an unflagged 2-0 forfeit: San Jose 2 at James Lick 0",
    file: "schedule-ca-james-lick.json",
    contestId: "8adc28f3-4921-4205-b1cb-0fa798cc02f4",
    final: final([ID.sanJose, 2], [ID.jamesLick, 0], ID.sanJose),
  },
  {
    what: "an unflagged 2-0 forfeit: Yerba Buena 2 at James Lick 0",
    file: "schedule-ca-james-lick.json",
    contestId: "4fc1d7fa-be4b-425c-8a4d-3a82ffac269e",
    final: final([ID.yerbaBuena, 2], [ID.jamesLick, 0], ID.yerbaBuena),
  },
  {
    what: "a flagged 2-0 forfeit: James Lick 0 at Gunn 2",
    file: "schedule-ca-james-lick.json",
    contestId: "ff20e1b9-a280-40f4-ae03-9182530b31f5",
    final: final([ID.jamesLick, 0], [ID.gunn, 2], ID.gunn, ID.jamesLick),
  },
  {
    what: "a flagged 2-0 forfeit: James Lick 0 at Mt. Pleasant 2",
    file: "schedule-ca-james-lick.json",
    contestId: "ad0eacc7-f243-43e6-afc4-512804afc866",
    final: final([ID.jamesLick, 0], [ID.mtPleasant, 2], ID.mtPleasant, ID.jamesLick),
  },
  {
    what: "a flagged 2-0 forfeit: Independence 2 at James Lick 0",
    file: "schedule-ca-james-lick.json",
    contestId: "0338b889-3845-4b0b-906c-d653c2aca917",
    final: final([ID.independence, 2], [ID.jamesLick, 0], ID.independence, ID.jamesLick),
  },
  {
    what: "a flagged 2-0 forfeit: James Lick 0 at Hill 2",
    file: "schedule-ca-james-lick.json",
    contestId: "ed201bce-7ca6-4fd6-a588-bbdfe424a522",
    final: final([ID.jamesLick, 0], [ID.hill, 2], ID.hill, ID.jamesLick),
  },
];

const NEW_FIXTURES = [
  "schedule-ca-buchanan.json",
  "schedule-ca-gahr.json",
  "schedule-ca-james-lick.json",
  "schedule-ca-mater-dei.json",
  "schedule-ca-pasadena.json",
  "schedule-ca-rancho-dominguez.json",
  "schedule-ca-san-lorenzo.json",
  "schedule-ca-st-john-bosco.json",
  "schedule-pa-william-penn-charter.json",
];

describe("finals read off the 2026-11-07 payloads", () => {
  const parsed = new Map(NEW_FIXTURES.map((f) => [f, parseSchedule(fixture(f), SEASON)]));
  const parse = (f: string) => parsed.get(f)!;

  it.each(FINALS)("$what", ({ file, contestId, final }) => {
    const p = parse(file);
    expect(resultOf(p, contestId)).toEqual({ contestId, state: CONTEST_STATE.final, dead: false, final });
    // The final's roles are the games row's, so the stored ids line up.
    const game = gameOf(p, contestId);
    expect(game).toBeDefined();
    expect({ homeId: game!.homeId, awayId: game!.awayId }).toEqual({ homeId: final.homeId, awayId: final.awayId });
  });

  it("flags the neutral games on their rows as before", () => {
    expect(gameOf(parse("schedule-ca-pasadena.json"), "8bf6af58-355e-4882-bcd9-a3f884759ed1")!.neutral).toBe(true);
    expect(gameOf(parse("schedule-ca-rancho-dominguez.json"), "b649c3f6-3138-4204-8d59-b29414f5a3d6")!.neutral).toBe(
      true,
    );
  });

  it("keeps the time-TBA forfeit's midnight kickoff on its row", () => {
    // The 7:00 PM assumption for a TBA time belongs to the finals schedule,
    // not to the stored kickoff.
    const game = gameOf(parse("schedule-ca-pasadena.json"), "d6b02663-7d26-40dc-8bae-e55053faff49")!;
    expect(game.kickoffLocal).toBe("2026-10-23T00:00:00");
  });

  it("reads the same final from both teams' copies of a shared contest", () => {
    const fromMaterDei = resultOf(parse("schedule-ca-mater-dei.json"), BOSCO_AT_MATER_DEI);
    const fromBosco = resultOf(parse("schedule-ca-st-john-bosco.json"), BOSCO_AT_MATER_DEI);
    expect(fromBosco).toEqual(fromMaterDei);
  });

  it("never reads a final off a dead contest, junk results included", () => {
    const dead = [
      // Ayala 60 at St. John Bosco 59: deleted, kept hasResult, W/L and
      // points, and never happened.
      ["schedule-ca-st-john-bosco.json", "51091a64-9199-44ec-9519-8f875838526b"],
      // A deleted duplicate of the South Pasadena forfeit that kept a 2-0.
      ["schedule-ca-pasadena.json", "147f5fca-0bc3-4c65-be39-193b44ec2a61"],
      // A deleted South Pasadena at Pasadena whose date was cleared.
      ["schedule-ca-pasadena.json", "818f5b7a-2563-4bc3-926d-9e1020f472ec"],
      // A deleted bye week against a null-identity opponent.
      ["schedule-ca-rancho-dominguez.json", "f22f9add-6584-4aa6-9132-613b54c19338"],
      // The deleted twin of the Cupertino at James Lick final.
      ["schedule-ca-james-lick.json", "12735039-4f60-40ab-a1ec-86be8eb67676"],
    ] as const;
    for (const [file, contestId] of dead) {
      const p = parse(file);
      expect(resultOf(p, contestId)).toEqual({ contestId, state: CONTEST_STATE.deleted, dead: true, final: null });
      expect(gameOf(p, contestId)).toBeUndefined();
      expect(p.deadSkips.map((d) => d.contestId)).toContain(contestId);
    }
    // The junk the dead check keeps out.
    const phantom = contestIn(load("schedule-ca-st-john-bosco.json"), "51091a64-9199-44ec-9519-8f875838526b");
    expect(phantom[4]).toBe(true);
    expect(teamsOf(phantom).map((t) => [t[1], t[5], t[6]])).toEqual([
      [ID.stJohnBosco, "L", 59],
      ["a043c498-a9f5-4cf1-aaf0-9dffb641ec11", "W", 60],
    ]);
    // The bye week's opponent has no identity at all, and no team row.
    const bye = contestIn(load("schedule-ca-rancho-dominguez.json"), "f22f9add-6584-4aa6-9132-613b54c19338");
    expect(teamsOf(bye)[1][1]).toBeNull();
    expect(parse("schedule-ca-rancho-dominguez.json").teamsSeen.some((t) => t.schoolId === "null")).toBe(false);
  });

  it("reports games without a final yet by state, with their rows kept", () => {
    const cases = [
      // Newark Memorial at San Lorenzo, Nov 6: played, no score reported.
      ["schedule-ca-san-lorenzo.json", "78e53868-c3f2-42ee-89b2-026acc6dc661", CONTEST_STATE.noResult],
      // Malvern Prep at William Penn Charter, live at 17:42 UTC on Nov 7.
      ["schedule-pa-william-penn-charter.json", "ac8e3b30-ccea-4dee-bb3e-8a8d4cc6e197", CONTEST_STATE.inProgress],
      // Centennial at Mater Dei, a Nov 13 playoff game.
      ["schedule-ca-mater-dei.json", "c2370397-f001-4b1c-b869-1b2ff7484660", CONTEST_STATE.pregame],
    ] as const;
    for (const [file, contestId, state] of cases) {
      const p = parse(file);
      expect(resultOf(p, contestId)).toEqual({ contestId, state, dead: false, final: null });
      expect(gameOf(p, contestId)).toBeDefined();
    }
  });

  it("lists every Game contest once, finals on exactly the state 4 contests, with no drift", () => {
    for (const file of NEW_FIXTURES) {
      const payload = fixture(file) as Payload;
      const p = parse(file);
      const games = payload.pageProps.contests.filter((c) => c[21] === "Game");
      expect(p.results.map((r) => r.contestId)).toEqual(games.map((c) => c[1]));
      for (const r of p.results) {
        expect(r.final !== null).toBe(r.state === CONTEST_STATE.final);
        if (r.dead) expect(r.final).toBeNull();
        const game = gameOf(p, r.contestId);
        if (r.final && game) expect([game.homeId, game.awayId]).toEqual([r.final.homeId, r.final.awayId]);
      }
      // Neutral rows are the only anomalies these payloads raise.
      expect(p.anomalies.filter((a) => !a.startsWith("neutral "))).toEqual([]);
    }
  });

  it("reads finals the board's filters skip: out of season, undated, against a placeholder", () => {
    const p = load("schedule-ca-mater-dei.json");
    const outOfSeason = contestIn(p, "43a68ed5-2668-41e7-85ef-ca658091a1e7");
    outOfSeason[11] = "2025-08-21T19:00:00";
    const undated = contestIn(p, "93f7f59a-3c65-495e-bcef-c907ecb04034");
    undated[11] = "1900-01-01T19:00:00";
    const placeholder = contestIn(p, "21ba4df0-1f8a-4ee6-947d-bd2c0e758d9c");
    teamsOf(placeholder).find((t) => t[1] !== ID.materDei)![14] = "Varsity Opponent";
    const parsed = parseSchedule(p, SEASON);
    expect(parsed.dateSkips).toEqual([outOfSeason[1]]);
    expect(parsed.tbaSkips).toEqual([undated[1]]);
    expect(parsed.placeholderSkips).toEqual([placeholder[1]]);
    for (const c of [outOfSeason, undated, placeholder]) {
      expect(resultOf(parsed, String(c[1]))?.final).not.toBeNull();
      expect(gameOf(parsed, String(c[1]))).toBeUndefined();
    }
    // Mater Dei 41 at JSerra Catholic 7, with JSerra renamed.
    expect(resultOf(parsed, String(placeholder[1]))!.final).toEqual(
      final([ID.materDei, 41], ["a3a4b4d3-bce3-47b1-a57b-30226feba5e1", 7], ID.materDei),
    );
  });
});

describe("finals drift checks on mutated real tuples", () => {
  // The Mater Dei payload with one contest changed, parsed.
  const mutate = (change: (c: unknown[], teams: unknown[][]) => void, contestId = BOSCO_AT_MATER_DEI) => {
    const p = load("schedule-ca-mater-dei.json");
    const c = contestIn(p, contestId);
    change(c, teamsOf(c));
    const parsed = parseSchedule(p, SEASON);
    const own = (prefix: string) => parsed.anomalies.filter((a) => a.startsWith(`${prefix} ${contestId}:`));
    return { parsed, result: resultOf(parsed, contestId), own };
  };
  // c[0] lists St. John Bosco (away) first and Mater Dei (home) second.
  const [AWAY, HOME] = [0, 1];

  it("starts from a clean final", () => {
    const { parsed, result } = mutate(() => {});
    expect(result?.final).toEqual(final([ID.stJohnBosco, 35], [ID.materDei, 36], ID.materDei));
    expect(parsed.anomalies).toEqual([]);
  });

  it.each([
    ["a blank letter", (t: unknown[][]) => (t[AWAY][5] = null)],
    ["an empty letter", (t: unknown[][]) => (t[HOME][5] = "")],
    ["W and W", (t: unknown[][]) => (t[AWAY][5] = "W")],
    ["L and L", (t: unknown[][]) => (t[HOME][5] = "L")],
    ["a T against a W", (t: unknown[][]) => (t[AWAY][5] = "T")],
    ["a lowercase letter", (t: unknown[][]) => (t[HOME][5] = "w")],
  ])("reads no final from %s, and logs it", (_what, change) => {
    const { result, own, parsed } = mutate((_c, teams) => change(teams));
    expect(result).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: 4, dead: false, final: null });
    expect(own("final")).toHaveLength(1);
    expect(own("final")[0]).toContain("result letters");
    // The game itself stays on the board.
    expect(gameOf(parsed, BOSCO_AT_MATER_DEI)).toBeDefined();
  });

  it.each([
    ["1584 points", 1584],
    ["200 points", 200],
    ["negative points", -1],
    ["fractional points", 35.5],
    ["points as text", "35"],
    ["missing points", null],
  ])("reads no final from %s, and logs it", (_what, points) => {
    const { result, own } = mutate((_c, teams) => (teams[AWAY][6] = points));
    expect(result?.final).toBeNull();
    expect(own("final")).toHaveLength(1);
    expect(own("final")[0]).toContain("points");
  });

  it("accepts the edge of the points range, 0 and 199", () => {
    const { result, parsed } = mutate((_c, teams) => {
      teams[AWAY][6] = 0;
      teams[HOME][6] = 199;
    });
    expect(result?.final).toEqual(final([ID.stJohnBosco, 0], [ID.materDei, 199], ID.materDei));
    expect(parsed.anomalies).toEqual([]);
  });

  it("reads no final from state 4 without hasResult, and logs it", () => {
    const { result, own } = mutate((c) => (c[4] = false));
    expect(result?.final).toBeNull();
    expect(own("final")).toEqual([`final ${BOSCO_AT_MATER_DEI}: state 4 with hasResult false, no final read`]);
  });

  it.each([
    ["a pregame contest", CONTEST_STATE.pregame],
    ["an in-progress contest", CONTEST_STATE.inProgress],
    ["a no-result contest", CONTEST_STATE.noResult],
  ])("ignores letters and points on %s, and logs them", (_what, state) => {
    const { result, own, parsed } = mutate((c) => (c[15] = state));
    expect(result).toEqual({ contestId: BOSCO_AT_MATER_DEI, state, dead: false, final: null });
    expect(own("result")).toEqual([`result ${BOSCO_AT_MATER_DEI}: state ${state} with result data, ignored`]);
    expect(gameOf(parsed, BOSCO_AT_MATER_DEI)).toBeDefined();
  });

  it("logs a lone hasResult or a lone score on a contest that is not final", () => {
    const flagOnly = mutate((c, teams) => {
      c[15] = CONTEST_STATE.inProgress;
      for (const t of teams) t[5] = t[6] = null;
    });
    expect(flagOnly.own("result")).toHaveLength(1);
    const scoreOnly = mutate((c, teams) => {
      c[15] = CONTEST_STATE.pregame;
      c[4] = false;
      teams[AWAY][5] = teams[HOME][5] = null;
      teams[AWAY][6] = null;
    });
    expect(scoreOnly.own("result")).toHaveLength(1);
    // A pregame contest as MaxPreps serves it raises nothing.
    const clean = mutate((c, teams) => {
      c[15] = CONTEST_STATE.pregame;
      c[4] = false;
      for (const t of teams) t[5] = t[6] = null;
    });
    expect(clean.parsed.anomalies).toEqual([]);
  });

  it("logs an unknown state code and reads no final from it", () => {
    const seven = mutate((c) => (c[15] = 7));
    expect(seven.result).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: 7, dead: false, final: null });
    expect(seven.own("state")).toEqual([`state ${BOSCO_AT_MATER_DEI}: unknown contest state 7`]);
    const text = mutate((c) => (c[15] = "4"));
    expect(text.result).toEqual({ contestId: BOSCO_AT_MATER_DEI, state: null, dead: false, final: null });
    expect(text.own("state")).toHaveLength(1);
  });

  it("never reads a final off a dead contest, by any one of the three signals, and logs only the lone signal", () => {
    for (const change of [
      (c: unknown[]) => (c[3] = true),
      (c: unknown[]) => (c[15] = CONTEST_STATE.deleted),
      (c: unknown[]) => (c[28] = "ContestState is Deleted."),
    ]) {
      const { result, parsed, own } = mutate(change);
      expect(result).toMatchObject({ contestId: BOSCO_AT_MATER_DEI, dead: true, final: null });
      // One signal without the other primary one is drift (see deadReason).
      // The final's own checks never run, so its result data logs nothing.
      expect(own("state")).toHaveLength(1);
      expect(own("state")[0]).toContain("dead signals disagree");
      expect(parsed.anomalies).toEqual(own("state"));
      expect(gameOf(parsed, BOSCO_AT_MATER_DEI)).toBeUndefined();
    }
    // Dead the way MaxPreps marks it, state code 1 with isDeleted, logs nothing.
    const { result, parsed } = mutate((c) => {
      c[3] = true;
      c[15] = CONTEST_STATE.deleted;
    });
    expect(result).toMatchObject({ contestId: BOSCO_AT_MATER_DEI, dead: true, final: null });
    expect(parsed.anomalies).toEqual([]);
  });

  it("reads no final when a team has no usable school id, or both teams share one", () => {
    for (const id of [null, "", "00000000-0000-0000-0000-000000000000"]) {
      const { result, own } = mutate((_c, teams) => (teams[AWAY][1] = id));
      expect(result?.final).toBeNull();
      expect(own("final")[0]).toContain("school ids");
    }
    const same = mutate((_c, teams) => (teams[AWAY][1] = ID.materDei));
    expect(same.result?.final).toBeNull();
    expect(same.own("final")[0]).toContain("school ids");
  });

  it("reads no final without exactly two team tuples", () => {
    const one = mutate((c, teams) => (c[0] = [teams[0]]));
    expect(one.result?.final).toBeNull();
    expect(one.own("final")).toEqual([`final ${BOSCO_AT_MATER_DEI}: expected 2 team tuples, no final read`]);
  });

  it("keeps a final whose forfeit flag is out of place, and logs the flag", () => {
    const onWinner = mutate((_c, teams) => (teams[HOME][8] = true));
    expect(onWinner.result?.final).toEqual(final([ID.stJohnBosco, 35], [ID.materDei, 36], ID.materDei, ID.materDei));
    expect(onWinner.own("forfeit")).toEqual([`forfeit ${BOSCO_AT_MATER_DEI}: isForfeit on a team without the L`]);
    const onBoth = mutate((_c, teams) => (teams[AWAY][8] = teams[HOME][8] = true));
    expect(onBoth.result?.final).toEqual(final([ID.stJohnBosco, 35], [ID.materDei, 36], ID.materDei, null));
    expect(onBoth.own("forfeit")).toEqual([`forfeit ${BOSCO_AT_MATER_DEI}: isForfeit on both teams`]);
    // On the loser, where MaxPreps puts it, the flag is routine.
    const onLoser = mutate((_c, teams) => (teams[AWAY][8] = true));
    expect(onLoser.result?.final?.forfeitId).toBe(ID.stJohnBosco);
    expect(onLoser.parsed.anomalies).toEqual([]);
  });

  it("follows the games row's roles when MaxPreps swaps home and away", () => {
    const { result, parsed } = mutate((_c, teams) => {
      teams[AWAY][11] = 0;
      teams[HOME][11] = 1;
    });
    expect(result?.final).toEqual(final([ID.materDei, 36], [ID.stJohnBosco, 35], ID.materDei));
    const game = gameOf(parsed, BOSCO_AT_MATER_DEI)!;
    expect([game.homeId, game.awayId]).toEqual([ID.stJohnBosco, ID.materDei]);
  });
});
