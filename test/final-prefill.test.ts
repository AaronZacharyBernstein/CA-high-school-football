import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { parseSchedule, seasonWindow, type FinalScore, type ParsedSchedule } from "../src/scrape";
import {
  finalFillNote,
  finalPrefill,
  finalRefillNote,
  finalValues,
  finalsStartDate,
  matchupName,
  nextFill,
  previewValues,
  type Fill,
  type Prefill,
} from "../web/src/gamePrefill";
import { finalNote, finalText, type FinalInfo, type Game, type TeamInfo } from "../web/src/lib";
import {
  blankValues,
  copyPayload,
  fillPrompt,
  swapGroups,
  validatePrompt,
  type PromptDef,
  type Values,
} from "../web/src/promptKit";
import finalScore, { FINAL_TEAM_KEYS } from "../web/src/prompts/final-score";
import gp from "../web/src/prompts/game-preview";

// The Final Score card's prefill (spec 2026-11-07): a game on the board and
// its final fill the four fields (web/src/gamePrefill.ts, finalValues), and
// a final that comes in after the pick fills them in then (nextFill). The
// games are real ones, read off the schedule payloads captured 2026-11-07
// (fixtures/RECON.md, test/finals-parse.test.ts), so the side each score
// lands on follows the board's own away and home teams.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SEASON = seasonWindow("2026-11-07");
const AT = "2026-11-07T07:10:00.000Z";

const parsed = new Map<string, ParsedSchedule>();
function parse(file: string): ParsedSchedule {
  let p = parsed.get(file);
  if (!p) {
    p = parseSchedule(JSON.parse(readFileSync(join(ROOT, "fixtures", file), "utf8")), SEASON);
    parsed.set(file, p);
  }
  return p;
}

// A board team as /api/games serves it; only the name matters here.
const team = (schoolId: string, name: string): TeamInfo => ({
  schoolId,
  name,
  city: null,
  state: "CA",
  homeState: "CA",
  section: null,
  sectionDivision: null,
  league: null,
  stateRank: null,
  natlRank: null,
  rating: null,
  record: null,
  mascotUrl: null,
});

// The API contract's final for a board game, written here independently of
// the worker: the stored final's points matched to the game's away and home
// teams by school id, in either order; null unless its two ids are exactly
// the game's two teams. winner and forfeit name a side.
function apiFinal(awayId: string, homeId: string, f: FinalScore): FinalInfo | null {
  const points = new Map([
    [f.awayId, f.awayScore],
    [f.homeId, f.homeScore],
  ]);
  const away = points.get(awayId);
  const home = points.get(homeId);
  if (awayId === homeId || points.size !== 2 || away === undefined || home === undefined) return null;
  const side = (id: string | null) => (id === awayId ? "away" : id === homeId ? "home" : null);
  return { away, home, winner: side(f.winnerId), forfeit: side(f.forfeitId), at: AT };
}

// One real contest as the board lists it, with the final its payload holds
// (none for a game not played yet).
function boardGame(file: string, contestId: string): Game {
  const p = parse(file);
  const row = p.games.find((g) => g.contestId === contestId);
  if (!row) throw new Error(`contest ${contestId} not on ${file}'s rows`);
  const name = (id: string) => p.teamsSeen.find((t) => t.schoolId === id)?.name ?? "?";
  const result = p.results.find((r) => r.contestId === contestId);
  return {
    contestId,
    dateLocal: row.dateLocal,
    kickoffLocal: row.kickoffLocal,
    kickoffEt: row.kickoffEt,
    neutral: row.neutral,
    venueCity: row.venueCity,
    venueState: row.venueState,
    venueTz: "America/Los_Angeles",
    boxUrl: row.boxUrl,
    status: row.status,
    matchupScore: null,
    avgScore: null,
    startsAt: new Date(Date.parse(row.kickoffEt)).toISOString(),
    final: result?.final ? apiFinal(row.awayId, row.homeId, result.final) : null,
    finalMade: false,
    finalChanged: false,
    away: team(row.awayId, name(row.awayId)),
    home: team(row.homeId, name(row.homeId)),
  };
}

// St. John Bosco 35 at Mater Dei 36 (2026-10-30), a one-point final.
const boscoAtMaterDei = boardGame("schedule-ca-mater-dei.json", "465916c3-0ffe-4bd9-a3fb-fd87e32a4993");
// Westchester 18 vs Rancho Dominguez 12 (2026-11-06) at a neutral site in
// Long Beach; the payload lists Rancho Dominguez first, which makes it home.
const westchesterVsRancho = boardGame("schedule-ca-rancho-dominguez.json", "b649c3f6-3138-4204-8d59-b29414f5a3d6");
// Golden West 27 at Buchanan 63 (2026-08-21): Buchanan forfeited it, so
// Golden West has the W with fewer points.
const goldenWestAtBuchanan = boardGame("schedule-ca-buchanan.json", "12acffc3-540a-4a79-826d-7f62526a2168");
// Burroughs 2 at Pasadena 0 (2026-09-25), a flagged 2-0 forfeit.
const burroughsAtPasadena = boardGame("schedule-ca-pasadena.json", "92e945b5-4069-4cfc-8789-692974337538");
// Valley Christian 35 at Gahr 35 (2026-08-21), a tie.
const valleyChristianAtGahr = boardGame("schedule-ca-gahr.json", "dfd05fc0-bc5a-44a0-8b48-a7adab250629");
// Centennial at Mater Dei (2026-11-13), not played yet.
const centennialAtMaterDei = boardGame("schedule-ca-mater-dei.json", "c2370397-f001-4b1c-b869-1b2ff7484660");

// The fill-in section of the filled prompt: each team's name and score
// lines under its own heading.
function fillIn(text: string): string[] {
  const lines = text.split("\n");
  const i = lines.indexOf("TEAM 1: LEFT SIDE");
  expect(i).toBeGreaterThan(0);
  return lines.slice(i, i + 11);
}
const blocks = (team1: [string, string], team2: [string, string]) => [
  "TEAM 1: LEFT SIDE",
  "TEAM 1 NAME:",
  `[${team1[0]}]`,
  "TEAM 1 SCORE:",
  `[${team1[1]}]`,
  "",
  "TEAM 2: RIGHT SIDE",
  "TEAM 2 NAME:",
  `[${team2[0]}]`,
  "TEAM 2 SCORE:",
  `[${team2[1]}]`,
];

// The form as the card holds it after a fill.
const form = (v: Values): Values => ({ ...blankValues(finalScore), ...v });

describe("the board's games and finals behind these tests", () => {
  it("are the real finals, on the board's away and home teams", () => {
    expect([matchupName(boscoAtMaterDei), boscoAtMaterDei.final]).toEqual([
      "St. John Bosco at Mater Dei",
      { away: 35, home: 36, winner: "home", forfeit: null, at: AT },
    ]);
    expect([matchupName(westchesterVsRancho), westchesterVsRancho.final]).toEqual([
      "Westchester vs Rancho Dominguez",
      { away: 18, home: 12, winner: "away", forfeit: null, at: AT },
    ]);
    expect([matchupName(goldenWestAtBuchanan), goldenWestAtBuchanan.final]).toEqual([
      "Golden West at Buchanan",
      { away: 27, home: 63, winner: "away", forfeit: "home", at: AT },
    ]);
    expect([matchupName(burroughsAtPasadena), burroughsAtPasadena.final]).toEqual([
      "Burroughs at Pasadena",
      { away: 2, home: 0, winner: "away", forfeit: "home", at: AT },
    ]);
    expect([matchupName(valleyChristianAtGahr), valleyChristianAtGahr.final]).toEqual([
      "Valley Christian at Gahr",
      { away: 35, home: 35, winner: null, forfeit: null, at: AT },
    ]);
    expect([matchupName(centennialAtMaterDei), centennialAtMaterDei.final]).toEqual(["Centennial at Mater Dei", null]);
  });

  it("show as the picker's rows and the board show them", () => {
    expect(
      [boscoAtMaterDei, westchesterVsRancho, goldenWestAtBuchanan, burroughsAtPasadena, valleyChristianAtGahr].map((g) =>
        finalText(g.final!),
      ),
    ).toEqual(["35-36 F", "18-12 F", "27-63 FFT", "2-0 FFT", "35-35 F"]);
  });
});

describe("finalValues: a game and its final as the Final Score form", () => {
  it("puts the away team and its points in Team 1 (LEFT), the home team and its points in Team 2 (RIGHT)", () => {
    expect(finalValues(boscoAtMaterDei, boscoAtMaterDei.final!)).toStrictEqual({
      team1Name: "St. John Bosco",
      team1Score: "35",
      team2Name: "Mater Dei",
      team2Score: "36",
    });
    // The form's own keys, from the prompt file.
    expect(Object.keys(finalValues(boscoAtMaterDei, null))).toEqual([
      FINAL_TEAM_KEYS[1].name,
      FINAL_TEAM_KEYS[1].score,
      FINAL_TEAM_KEYS[2].name,
      FINAL_TEAM_KEYS[2].score,
    ]);
  });

  it("keeps the board's listed order on a neutral site: Team 1 is the team listed first", () => {
    expect(westchesterVsRancho.neutral).toBe(true);
    expect(finalValues(westchesterVsRancho, westchesterVsRancho.final!)).toStrictEqual({
      team1Name: "Westchester",
      team1Score: "18",
      team2Name: "Rancho Dominguez",
      team2Score: "12",
    });
  });

  it("uses the posted points of a forfeit, even when the winner has fewer", () => {
    // Golden West has the W, Buchanan the forfeit: the form still reads 27
    // and 63 on their own sides, never swapped or zeroed.
    expect(finalValues(goldenWestAtBuchanan, goldenWestAtBuchanan.final!)).toStrictEqual({
      team1Name: "Golden West",
      team1Score: "27",
      team2Name: "Buchanan",
      team2Score: "63",
    });
    expect(finalValues(burroughsAtPasadena, burroughsAtPasadena.final!)).toStrictEqual({
      team1Name: "Burroughs",
      team1Score: "2",
      team2Name: "Pasadena",
      team2Score: "0",
    });
  });

  it("fills a tie's equal scores", () => {
    expect(finalValues(valleyChristianAtGahr, valleyChristianAtGahr.final!)).toStrictEqual({
      team1Name: "Valley Christian",
      team1Score: "35",
      team2Name: "Gahr",
      team2Score: "35",
    });
  });

  it("leaves the scores blank for a game without a final, the names filled", () => {
    expect(finalValues(centennialAtMaterDei, null)).toStrictEqual({
      team1Name: "Centennial",
      team1Score: "",
      team2Name: "Mater Dei",
      team2Score: "",
    });
  });

  it("takes the names exactly as the board shows them", () => {
    const g = {
      ...boscoAtMaterDei,
      away: team("a", "St. Thomas Aquinas"),
      home: team("b", "Chaminade-Madonna"),
    };
    expect(finalValues(g, { away: 7, home: 0 })).toStrictEqual({
      team1Name: "St. Thomas Aquinas",
      team1Score: "7",
      team2Name: "Chaminade-Madonna",
      team2Score: "0",
    });
  });

  it("never fills the shared Final made mark or its score changed flag into the form", () => {
    const values = finalValues(boscoAtMaterDei, boscoAtMaterDei.final!);
    for (const finalMade of [true, false]) {
      for (const finalChanged of [true, false]) {
        const g = { ...boscoAtMaterDei, finalMade, finalChanged, made: finalMade };
        expect(finalValues(g, g.final!)).toStrictEqual(values);
      }
    }
  });
});

describe("the Final Score prompt filled from a game", () => {
  it("reads each name and score inside its brackets, in its own team's block", () => {
    const cases: [Game, [string, string], [string, string]][] = [
      [boscoAtMaterDei, ["St. John Bosco", "35"], ["Mater Dei", "36"]],
      [westchesterVsRancho, ["Westchester", "18"], ["Rancho Dominguez", "12"]],
      [goldenWestAtBuchanan, ["Golden West", "27"], ["Buchanan", "63"]],
      [burroughsAtPasadena, ["Burroughs", "2"], ["Pasadena", "0"]],
      [valleyChristianAtGahr, ["Valley Christian", "35"], ["Gahr", "35"]],
    ];
    for (const [g, team1, team2] of cases) {
      const f = fillPrompt(finalScore, form(finalValues(g, g.final!)));
      expect(f.complete).toBe(true);
      expect(fillIn(f.text)).toEqual(blocks(team1, team2));
      // Nothing else changes: the whole prompt is the template with the
      // four values in place.
      const byName: Record<string, string> = {
        "TEAM 1 NAME": team1[0],
        "TEAM 1 SCORE": team1[1],
        "TEAM 2 NAME": team2[0],
        "TEAM 2 SCORE": team2[1],
      };
      expect(f.text).toBe(finalScore.template.replace(/\{([^{}\n]+)\}/g, (_, n: string) => byName[n]));
      expect(copyPayload(f)).toBe(f.text);
    }
  });

  it("keeps Copy off for a game without a final, its two scores named missing", () => {
    const f = fillPrompt(finalScore, form(finalValues(centennialAtMaterDei, null)));
    expect(f.complete).toBe(false);
    expect(copyPayload(f)).toBeNull();
    expect(f.missing.map((m) => m.key)).toEqual(["team1Score", "team2Score"]);
    expect(fillIn(f.text)).toEqual(blocks(["Centennial", "{TEAM 1 SCORE}"], ["Mater Dei", "{TEAM 2 SCORE}"]));
  });

  it("trades sides with Swap teams, each name with its own score", () => {
    const v = form(finalValues(goldenWestAtBuchanan, goldenWestAtBuchanan.final!));
    const swapped = swapGroups(finalScore, v, "Team 1", "Team 2");
    expect(swapped).toStrictEqual({ team1Name: "Buchanan", team1Score: "63", team2Name: "Golden West", team2Score: "27" });
    expect(fillIn(fillPrompt(finalScore, swapped).text)).toEqual(blocks(["Buchanan", "63"], ["Golden West", "27"]));
  });
});

describe("the card's notes", () => {
  it("names the game a pick filled the form from, and says when it has no final yet", () => {
    expect(finalFillNote(boscoAtMaterDei, boscoAtMaterDei.final!)).toBe("Filled from St. John Bosco at Mater Dei.");
    expect(finalFillNote(westchesterVsRancho, westchesterVsRancho.final!)).toBe("Filled from Westchester vs Rancho Dominguez.");
    expect(finalFillNote(centennialAtMaterDei, null)).toBe(
      "Filled from Centennial at Mater Dei. No final yet, so the scores are blank.",
    );
    expect(finalRefillNote(boscoAtMaterDei.final!)).toBe("Filled in the final, 35-36.");
  });

  it("adds a line under the status for a forfeit or a tie, none otherwise", () => {
    expect(finalNote(goldenWestAtBuchanan, goldenWestAtBuchanan.final!)).toBe(
      "MaxPreps lists this game as a forfeit by Buchanan (posted 27-63).",
    );
    expect(finalNote(burroughsAtPasadena, burroughsAtPasadena.final!)).toBe(
      "MaxPreps lists this game as a forfeit by Pasadena (posted 2-0).",
    );
    expect(finalNote(valleyChristianAtGahr, valleyChristianAtGahr.final!)).toBe("MaxPreps lists this game as a 35-35 tie.");
    expect(finalNote(boscoAtMaterDei, boscoAtMaterDei.final!)).toBeNull();
    expect(finalNote(westchesterVsRancho, westchesterVsRancho.final!)).toBeNull();
    expect(finalNote(centennialAtMaterDei, null)).toBeNull();
  });
});

describe("nextFill: a pick fills the form, and its final fills it in later", () => {
  const blank = blankValues(finalScore);
  const final = boscoAtMaterDei.final!;
  const unplayed = { ...boscoAtMaterDei, final: null };
  // The pick before its final came in, and the form it left.
  const first = nextFill(finalPrefill(1, unplayed, null), null, blank, blank)!;
  const last: Fill = { nonce: 1, values: first.values };

  it("fills the form on a new pick, over whatever it held", () => {
    expect(first).toStrictEqual({
      values: { team1Name: "St. John Bosco", team1Score: "", team2Name: "Mater Dei", team2Score: "" },
      note: "Filled from St. John Bosco at Mater Dei. No final yet, so the scores are blank.",
    });
    const typed = form({ team1Name: "Corner Canyon", team1Score: "51" });
    expect(nextFill(finalPrefill(1, boscoAtMaterDei, final), null, typed, blank)).toStrictEqual({
      values: { team1Name: "St. John Bosco", team1Score: "35", team2Name: "Mater Dei", team2Score: "36" },
      note: "Filled from St. John Bosco at Mater Dei.",
    });
    // Picking the same game again is a new pick: it fills over an edit.
    expect(nextFill(finalPrefill(2, unplayed, null), last, typed, blank)?.values).toStrictEqual(first.values);
    // Whatever a prefill leaves out is blanked, as a fill always did.
    const partial: Prefill = { nonce: 3, values: { team1Name: "Mater Dei" }, note: "Filled." };
    expect(nextFill(partial, last, typed, blank)?.values).toStrictEqual(form({ team1Name: "Mater Dei" }));
  });

  it("does nothing more for the same pick while its values stay the same", () => {
    expect(nextFill(finalPrefill(1, unplayed, null), last, last.values, blank)).toBeNull();
    expect(nextFill(finalPrefill(1, unplayed, null), last, form({ team1Name: "x" }), blank)).toBeNull();
    // With its final in, too: the same final read again (a list fetched
    // again, a re-render) neither refills nor changes the status line.
    const filled: Fill = { nonce: 1, values: form(finalValues(boscoAtMaterDei, final)) };
    expect(nextFill(finalPrefill(1, boscoAtMaterDei, final), filled, filled.values, blank)).toBeNull();
    expect(nextFill(finalPrefill(1, boscoAtMaterDei, { ...final }), filled, filled.values, blank)).toBeNull();
  });

  it("fills the final in when it comes in, while the form is as the pick left it", () => {
    expect(nextFill(finalPrefill(1, boscoAtMaterDei, final), last, last.values, blank)).toStrictEqual({
      values: { team1Name: "St. John Bosco", team1Score: "35", team2Name: "Mater Dei", team2Score: "36" },
      note: "Filled in the final, 35-36.",
    });
  });

  it("never fills it into a form changed since the pick: a typed score, a cleared form, swapped teams", () => {
    const changed = [
      { ...last.values, team1Score: "3" },
      { ...last.values, team2Name: "Mater Dei Monarchs" },
      blank,
      swapGroups(finalScore, last.values, "Team 1", "Team 2"),
    ];
    for (const f of changed) expect(nextFill(finalPrefill(1, boscoAtMaterDei, final), last, f, blank)).toBeNull();
  });

  it("takes a corrected final the same way, but never empties the scores when the final goes away", () => {
    const filled: Fill = { nonce: 1, values: form(finalValues(boscoAtMaterDei, final)) };
    const corrected: FinalInfo = { ...final, home: 38, at: "2026-11-07T19:30:00.000Z" };
    expect(nextFill(finalPrefill(1, boscoAtMaterDei, corrected), filled, filled.values, blank)).toStrictEqual({
      values: { team1Name: "St. John Bosco", team1Score: "35", team2Name: "Mater Dei", team2Score: "38" },
      note: "Filled in the final, 35-38.",
    });
    // A final that a list no longer carries refills nothing.
    expect(finalPrefill(1, boscoAtMaterDei, null).refillNote).toBeUndefined();
    expect(nextFill(finalPrefill(1, boscoAtMaterDei, null), filled, filled.values, blank)).toBeNull();
  });

  it("leaves Game Preview as it was: one fill per pick, and a later change of the same pick refills nothing", () => {
    // As PromptsPage builds Game Preview's prefill: no refill note.
    const gpBlank = blankValues(gp);
    const pick = (g: Game): Prefill => ({ nonce: 1, values: previewValues(g), note: `Filled from ${matchupName(g)}.` });
    const s = nextFill(pick(boscoAtMaterDei), null, gpBlank, gpBlank)!;
    expect(s.values).toStrictEqual({ ...gpBlank, ...previewValues(boscoAtMaterDei) });
    expect(s.note).toBe("Filled from St. John Bosco at Mater Dei.");
    const fresher = { ...boscoAtMaterDei, away: { ...boscoAtMaterDei.away, record: "9-1" } };
    expect(previewValues(fresher)).not.toStrictEqual(previewValues(boscoAtMaterDei));
    expect(nextFill(pick(fresher), { nonce: 1, values: s.values }, s.values, gpBlank)).toBeNull();
  });
});

describe("where the Final Score picker opens", () => {
  const today = "2026-11-07";

  it("on the latest date with a final that /api/finals/latest names", () => {
    expect(finalsStartDate(today, { date: "2026-11-06" })).toBe("2026-11-06");
    expect(finalsStartDate(today, { date: "2026-10-30" })).toBe("2026-10-30");
  });

  it("on today when no date has a final, or the answer is not one", () => {
    expect(finalsStartDate(today, { date: null })).toBe(today);
    for (const bad of [null, undefined, "2026-11-06", 20261106, {}, { date: "2026-02-30" }, { date: "11/06/2026" }, { date: 20261106 }]) {
      expect(finalsStartDate(today, bad)).toBe(today);
    }
  });
});

describe("prompt definitions", () => {
  const dir = join(ROOT, "web", "src", "prompts");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

  it("give Final Score the final prefill and Game Preview the game one", () => {
    expect(finalScore.prefill).toBe("final");
    expect(gp.prefill).toBe("game");
  });

  it.each(files)("%s stays sound", async (file) => {
    const def = ((await import(pathToFileURL(join(dir, file)).href)) as { default: PromptDef }).default;
    expect(validatePrompt(def)).toEqual([]);
    expect([undefined, "game", "final"]).toContain(def.prefill);
  });
});
