import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DATE_KEY,
  STATE_NAMES,
  TEAM_FIELDS,
  TIME_KEY,
  findGame,
  gameDateOf,
  gameTimeOf,
  longDate,
  matchupName,
  pickerStartDate,
  previewValues,
  searchGames,
  stateName,
  teamKey,
} from "../web/src/gamePrefill";
import type { Game, GamesResponse, TeamInfo } from "../web/src/lib";
import {
  blankValues,
  copyPayload,
  fillPrompt,
  missingSummary,
  swapGroups,
  validatePrompt,
  type Values,
} from "../web/src/promptKit";
import gp from "../web/src/prompts/game-preview";

// The Game Preview prompt (web/src/prompts/game-preview.ts, spec
// 2026-09-30) and its prefill from the board (web/src/gamePrefill.ts).

const HERE = dirname(fileURLToPath(import.meta.url));

// The PDF's blank copy as its text layer reads (line breaks lost), and the
// three sections Aaron approved as restored (fixture is ASCII-escaped).
const PDF = JSON.parse(readFileSync(join(HERE, "..", "fixtures", "game-preview-pdf.json"), "utf8")) as {
  text: string;
  approved: { section1: string; section8: string; fillIn: string };
  layout: { lines: number; sha256: string };
};

// U+2014, built so this file holds no long dash itself.
const LONG_DASH = String.fromCharCode(0x2014);
const COLORS_LINE = "**Team Colors:** Take each team's primary and secondary colors from its supplied logo.";

// The template with every placeholder emptied: the blank copy's "[]".
const blankTemplate = gp.template.replace(/\{[^{}\n]+\}/g, "");

// The three approved edits undone: what the PDF itself says.
function undoEdits(t: string): string {
  const out = t
    .replace("Images 1-5,", "Images 1-4,")
    .replace(`${COLORS_LINE}\n\n`, "")
    .replace("# TEAM 1 - LEFT SIDE", `# TEAM 1 ${LONG_DASH} LEFT SIDE`)
    .replace("# TEAM 2 - RIGHT SIDE", `# TEAM 2 ${LONG_DASH} RIGHT SIDE`);
  return out;
}

const words = (t: string) => t.split(/\s+/).filter(Boolean);
// The PDF glues Team 1's "#[]" to "**MaxPreps National Ranking:**" with no
// space; the restoration puts that line back on its own line.
const GLUED = "#[]**MaxPreps";
const pdfWords = () => words(PDF.text).flatMap((w) => (w === GLUED ? ["#[]", "**MaxPreps"] : [w]));

const lines = blankTemplate.split("\n");
function section(from: string, to: string | null): string {
  const i = lines.indexOf(from);
  const j = to === null ? lines.length : lines.indexOf(to);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(j).toBeGreaterThan(i);
  return lines.slice(i, j).join("\n").replace(/\n+$/, "");
}

// The reference graphic's matchup (web/public/prompts/game-preview-reference.png).
const REFERENCE: Values = {
  team1Name: "Centennial",
  team1Record: "2-2",
  team1State: "California",
  team1StateRank: "5",
  team1NatlRank: "20",
  team2Name: "De La Salle",
  team2Record: "4-0",
  team2State: "California",
  team2StateRank: "6",
  team2NatlRank: "25",
  gameDate: "September 26",
  gameTime: "2:00 PM PT",
};
const full = (over: Values = {}): Values => ({ ...blankValues(gp), ...REFERENCE, ...over });

const block = (text: string, first: string, count: number) => {
  const all = text.split("\n");
  const i = all.indexOf(first);
  expect(i).toBeGreaterThanOrEqual(0);
  return all.slice(i, i + count);
};

describe("Game Preview template: the PDF's words, restored", () => {
  it("is sound, with its reference image and five image checklist", () => {
    expect(validatePrompt(gp)).toEqual([]);
    expect(gp.image.src).toBe("/prompts/game-preview-reference.png");
    expect(gp.checklist.items.map((i) => `${i.label} ${i.detail}`)).toEqual([
      "IMAGE 1: Reference photo. The reference photo for the original graphic we want to recreate.",
      "IMAGE 2: Team 1 photograph. Goes in the LEFT photo panel.",
      "IMAGE 3: Team 1 logo. The official logo beneath Team 1's name on the LEFT side.",
      "IMAGE 4: Team 2 photograph. Goes in the RIGHT photo panel.",
      "IMAGE 5: Team 2 logo. The official logo beneath Team 2's name on the RIGHT side.",
    ]);
  });

  it("keeps every character of the PDF's blank copy, only whitespace changed", () => {
    const strip = (t: string) => t.replace(/\s+/g, "");
    expect(strip(undoEdits(blankTemplate))).toBe(strip(PDF.text));
    expect(strip(PDF.text).length).toBe(23660);
  });

  it("matches the PDF word for word, in order", () => {
    // The glue split is the one place a break went where the PDF had no space.
    expect(words(PDF.text).filter((w) => w === GLUED)).toHaveLength(1);
    expect(words(undoEdits(blankTemplate))).toEqual(pdfWords());
    expect(pdfWords()).toHaveLength(4688);
  });

  it("makes exactly the approved edits: Images 1-5, the Team Colors line, and '-' for the long dashes", () => {
    expect(blankTemplate).toContain("Using the reference template image, Images 1-5, and the information entered above");
    expect(blankTemplate).not.toContain("Images 1-4");
    expect(PDF.text).toContain("Images 1-4,");
    expect(blankTemplate.split(COLORS_LINE)).toHaveLength(2);
    expect(PDF.text).not.toContain("Team Colors");
    // The PDF's only two long dashes sit in the team headings; the prompt has none.
    expect(PDF.text.split(LONG_DASH)).toHaveLength(3);
    expect(PDF.text).toContain(`# TEAM 1 ${LONG_DASH} LEFT SIDE`);
    expect(PDF.text).toContain(`# TEAM 2 ${LONG_DASH} RIGHT SIDE`);
    expect(gp.template).not.toContain(LONG_DASH);
    expect(lines).toContain("# TEAM 1 - LEFT SIDE");
    expect(lines).toContain("# TEAM 2 - RIGHT SIDE");
  });

  it("keeps sections 1, 8 and the fill-in section exactly as approved", () => {
    expect(section("# 1. CANVAS AND FORMAT", "# 2. OVERALL DESIGN LANGUAGE")).toBe(PDF.approved.section1);
    expect(section("# 8. ABSOLUTELY CRITICAL PHOTO FIDELITY RULE", "# 9. PHOTO CROPPING")).toBe(PDF.approved.section8);
    expect(section("# FILL IN THIS SECTION FOR EACH NEW MATCHUP", null)).toBe(PDF.approved.fillIn);
  });

  it("restores the structure: headings, rules and bullets on their own lines, blank lines between sections", () => {
    const t = gp.template;
    expect(t.startsWith("@Create image\n\n# MASTER PROMPT: HIGH SCHOOL FOOTBALL GAME PREVIEW TEMPLATE\n\n")).toBe(true);
    expect(t.endsWith("game date/time, and team colors were replaced.")).toBe(true);
    expect(t).not.toContain("\r");
    expect(t).not.toContain("\t");
    expect(t).not.toMatch(/\n\n\n/);
    expect(lines.filter((l) => l !== l.trim())).toEqual([]);
    // Every "---" of the PDF is a line of its own, with a blank line each side.
    const rules = PDF.text.split(" ").filter((w) => w === "---").length;
    expect(lines.filter((l) => l === "---")).toHaveLength(rules);
    lines.forEach((l, i) => {
      if (l === "---") expect([lines[i - 1], lines[i + 1]]).toEqual(["", ""]);
    });
    // Numbered sections 1-34 (the PDF writes "#3." and "#14", and 6A has no #).
    const numbered = lines.filter((l) => /^#\s?\d+\b/.test(l));
    expect(numbered).toHaveLength(34);
    expect(lines).toContain("#3. EXACT VERTICAL STRUCTURE");
    expect(lines).toContain("#14");
    expect(lines).toContain("# 17.");
    expect(lines).toContain("6A. DATE / TIME BAR");
    for (const h of [...numbered, "6A. DATE / TIME BAR", "FINAL COMMAND"]) {
      const i = lines.indexOf(h);
      expect(lines[i - 1]).toBe("");
      expect(lines[i + 1]).toBe("");
    }
    // Every PDF bullet starts a line.
    const bullets = PDF.text.split(" - ").length - 1 - 1; // "10 - 2" is not a bullet
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(bullets);
    expect(lines).toContain("10 - 2");
    // The PDF's escaped "\#N" values each start a line.
    const escaped = lines.filter((l) => l.includes("\\#"));
    expect(escaped).toEqual(["\\#2", "\\#2", "\\#13", "\\#77", "\\#1", "\\#245"]);
    // The IMAGE lines keep the PDF's own line structure.
    expect(block(t, "## ATTACHED IMAGES", 7)).toEqual([
      "## ATTACHED IMAGES",
      "",
      "**IMAGE 1:** Reference photo This is the reference photo for the original graphic we want to recreate",
      "**IMAGE 2:** Team 1 photograph This is the photograph that goes in the LEFT photo panel.",
      "**IMAGE 3:** Team 1 logo This is the official logo that goes beneath Team 1's name on the LEFT side.",
      "**IMAGE 4:** Team 2 photograph This is the photograph that goes in the RIGHT photo panel.",
      "**IMAGE 5:** Team 2 logo This is the official logo that goes beneath Team 2's name on the RIGHT side.",
    ]);
  });

  it("keeps the PDF's backslashes and symbols byte for byte", () => {
    expect(gp.template).toContain("Value:\n\\#2");
    expect(gp.template).toContain("**1080 × 1350 pixels**");
    expect(gp.template).toContain("[DATE] • [TIME]");
    expect(gp.template).toContain("TEAM LOGO → slight overlap");
    expect(gp.template.split("\\").length - 1).toBe(6);
  });

  it("never contains the old filled copy (Mater Dei vs Bishop Gorman)", () => {
    const outputs = [gp.template, fillPrompt(gp, blankValues(gp)).text, fillPrompt(gp, full()).text, PDF.text];
    for (const text of outputs) {
      expect(text).not.toMatch(/Bishop Gorman/i);
      expect(text).not.toMatch(/Mater Dei/i);
    }
  });
});

describe("filling the Game Preview prompt", () => {
  it("puts each value inside its brackets, as the original filled example did", () => {
    const f = fillPrompt(gp, full());
    expect(f.complete).toBe(true);
    expect(block(f.text, "# TEAM 1 - LEFT SIDE", 34)).toEqual([
      "# TEAM 1 - LEFT SIDE",
      "",
      "**Team Name:** [Centennial]",
      "**Record:** [2-2]",
      "**State:** [California]",
      "**MaxPreps State Ranking:** #[5]",
      "**MaxPreps National Ranking:** #[20]",
      "",
      "---",
      "",
      "# TEAM 2 - RIGHT SIDE",
      "",
      "**Team Name:** [De La Salle]",
      "**Record:** [4-0]",
      "**State:** [California]",
      "**MaxPreps State Ranking:** #[6]",
      "**MaxPreps National Ranking:** #[25]",
      "",
      COLORS_LINE,
      "",
      "Game Date: [September 26]",
      "Game Time: [2:00 PM PT]",
      "",
      "Display Format: [DATE] • [TIME]",
      "Example: AUGUST 12TH • 8PM EST",
      "",
      "---",
      "",
      "FINAL COMMAND",
      "",
      "Using the reference template image, Images 1-5, and the information entered above, create the completed GAME PREVIEW graphic.",
      "",
      "Include the centered date/time bar beneath the GAME PREVIEW header using the supplied game date and time.",
      "",
    ]);
  });

  it("changes nothing else: the whole prompt is the template with the values in place", () => {
    const f = fillPrompt(gp, full());
    const byName: Record<string, string> = {};
    for (const [name, slot] of Object.entries(gp.slots)) byName[name] = full()[slot as string];
    expect(f.text).toBe(gp.template.replace(/\{([^{}\n]+)\}/g, (_, n: string) => byName[n]));
    expect(f.text.split("\n")).toHaveLength(gp.template.split("\n").length);
  });

  it("strips any # typed into a ranking (never #[#2])", () => {
    const f = fillPrompt(gp, full({ team1StateRank: "#5", team1NatlRank: "##20", team2StateRank: " # 6", team2NatlRank: "#25 " }));
    expect(f.text).toContain("**MaxPreps State Ranking:** #[5]\n**MaxPreps National Ranking:** #[20]");
    expect(f.text).toContain("**MaxPreps State Ranking:** #[6]\n**MaxPreps National Ranking:** #[25]");
    expect(f.text).not.toContain("#[#");
    expect(f.complete).toBe(true);
    // A state rank of only "#" is still missing.
    expect(fillPrompt(gp, full({ team2StateRank: "#" })).missing.map((m) => m.key)).toEqual(["team2StateRank"]);
  });

  it("fills a blank national ranking as #[-], with no extra note", () => {
    const f = fillPrompt(gp, full({ team1NatlRank: "", team2NatlRank: "  " }));
    expect(f.complete).toBe(true);
    expect(f.text.split("\n").filter((l) => l.startsWith("**MaxPreps National Ranking:**"))).toEqual([
      "**MaxPreps National Ranking:** #[-]",
      "**MaxPreps National Ranking:** #[-]",
    ]);
    expect(f.text.split("\n")).toHaveLength(gp.template.split("\n").length);
  });

  it("keeps records exactly as typed, no spaces inserted", () => {
    const f = fillPrompt(gp, full({ team1Record: "10-2", team2Record: "3-1-1" }));
    expect(f.text).toContain("**Record:** [10-2]");
    expect(f.text).toContain("**Record:** [3-1-1]");
  });

  it("needs both names, records, states, state rankings, the date and the time", () => {
    const blank = fillPrompt(gp, blankValues(gp));
    expect(blank.complete).toBe(false);
    expect(blank.missing.map((m) => m.key)).toEqual([
      "team1Name",
      "team1Record",
      "team1State",
      "team1StateRank",
      "team2Name",
      "team2Record",
      "team2State",
      "team2StateRank",
      "gameDate",
      "gameTime",
    ]);
    expect(missingSummary(blank.missing)).toContain("Team 2 state ranking");
    // Unfilled ones stay visible in the preview; national ranks read "-".
    expect(blank.text).toContain("**Team Name:** [{TEAM 1 NAME}]");
    expect(blank.text).toContain("Game Time: [{GAME TIME}]");
    expect(blank.text).toContain("**MaxPreps National Ranking:** #[-]");
    for (const key of blank.missing.map((m) => m.key)) {
      const f = fillPrompt(gp, full({ [key]: " " }));
      expect(f.complete).toBe(false);
      expect(f.missing.map((m) => m.key)).toEqual([key]);
    }
  });

  it("gives Copy the whole prompt, first line to last, and nothing while a field is missing", () => {
    // PromptsPage's Copy writes copyPayload(filled). That the preview box's
    // scroll position plays no part is checked in a real browser by
    // scripts/ui-check.mjs (scrolls the box, copies, reads the clipboard).
    const f = fillPrompt(gp, full());
    const text = copyPayload(f);
    expect(text).toBe(f.text);
    expect(text!.split("\n")).toHaveLength(gp.template.split("\n").length);
    expect(text!.startsWith("@Create image\n\n# MASTER PROMPT")).toBe(true);
    expect(text!.endsWith("game date/time, and team colors were replaced.")).toBe(true);
    expect(copyPayload(fillPrompt(gp, full({ gameTime: "" })))).toBeNull();
    expect(copyPayload(fillPrompt(gp, blankValues(gp)))).toBeNull();
  });

  it("keeps each team's own values in its own block, the states included", () => {
    const f = fillPrompt(gp, full({ team1State: "Nevada", team2State: "California", team1Record: "4-2", team2Record: "5-0" }));
    const team1 = block(f.text, "# TEAM 1 - LEFT SIDE", 7);
    const team2 = block(f.text, "# TEAM 2 - RIGHT SIDE", 7);
    expect(team1).toContain("**State:** [Nevada]");
    expect(team1).toContain("**Record:** [4-2]");
    expect(team2).toContain("**State:** [California]");
    expect(team2).toContain("**Record:** [5-0]");
  });

  it("matches the restored layout line for line (a reflow must be a deliberate fixture edit)", () => {
    expect(lines).toHaveLength(PDF.layout.lines);
    expect(createHash("sha256").update(blankTemplate, "utf8").digest("hex")).toBe(PDF.layout.sha256);
  });
});

// Board data as the API serves it (live samples, 2026-10-02 and 2026-10-10).
const team = (over: Partial<TeamInfo> & { name: string }): TeamInfo => ({
  schoolId: over.name.toLowerCase().replace(/\W+/g, "-"),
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
  ...over,
});

const game = (id: string, away: TeamInfo, home: TeamInfo, over: Partial<Game> = {}): Game => ({
  contestId: id,
  dateLocal: "2026-10-02",
  kickoffLocal: "2026-10-02T19:00:00",
  kickoffEt: "2026-10-02T22:00:00-04:00",
  neutral: false,
  venueCity: null,
  venueState: null,
  venueTz: "America/Los_Angeles",
  boxUrl: null,
  status: "Pregame",
  matchupScore: null,
  avgScore: null,
  away,
  home,
  ...over,
});

// Truckee (a California school in Nevada's NIAA, ranked on Nevada's list) at Elko.
const truckeeAtElko = game(
  "e1e998eb-05b6-4667-b85b-8e57f863cacf",
  team({ name: "Truckee", state: "NV", homeState: "CA", stateRank: 18, record: "4-2" }),
  team({ name: "Elko", state: "NV", homeState: "NV", stateRank: 24, record: "4-1" }),
  { venueCity: "Elko", venueState: "NV" },
);
// South Tahoe's Nevada rank is not shown on the board (a dash).
const southTahoeAtSparks = game(
  "16b50b30-73da-45a4-9ef3-ca64b9ff5451",
  team({ name: "South Tahoe", state: "NV", homeState: "CA", stateRank: null, record: "5-2" }),
  team({ name: "Sparks", state: "NV", homeState: "NV", stateRank: 75, record: "0-7" }),
);
// A national game in Florida: ranks on both lists, a 6:30 PM ET kickoff.
const aquinasAtChaminade = game(
  "9084e870-84d4-45e3-9180-04f5aae33f61",
  team({ name: "St. Thomas Aquinas", state: "FL", homeState: "FL", stateRank: 2, natlRank: 1, record: "5-0" }),
  team({ name: "Chaminade-Madonna", state: "FL", homeState: "FL", stateRank: 5, natlRank: 23, record: "4-1" }),
  { kickoffLocal: "2026-10-02T18:30:00", kickoffEt: "2026-10-02T18:30:00-04:00", venueTz: "America/New_York" },
);
// A neutral site: the board lists "Woodrow Wilson vs Long Beach Poly".
const neutral = game(
  "31b0ffdd-63ab-4f0f-ba1c-5664811fd526",
  team({ name: "Woodrow Wilson", stateRank: 319, record: "1-5" }),
  team({ name: "Long Beach Poly", stateRank: 78, record: "1-5" }),
  { dateLocal: "2026-10-10", kickoffLocal: "2026-10-10T19:00:00", kickoffEt: "2026-10-10T22:00:00-04:00", neutral: true },
);

describe("prefill from a game on the board", () => {
  it("puts the away team in Team 1 (LEFT) and the home team in Team 2 (RIGHT)", () => {
    expect(previewValues(aquinasAtChaminade)).toEqual({
      team1Name: "St. Thomas Aquinas",
      team1Record: "5-0",
      team1State: "Florida",
      team1StateRank: "2",
      team1NatlRank: "1",
      team2Name: "Chaminade-Madonna",
      team2Record: "4-1",
      team2State: "Florida",
      team2StateRank: "5",
      team2NatlRank: "23",
      gameDate: "October 2",
      gameTime: "3:30 PM PT",
    });
    expect(matchupName(aquinasAtChaminade)).toBe("St. Thomas Aquinas at Chaminade-Madonna");
  });

  it("gives a Tahoe school ranked in Nevada's NIAA the state Nevada", () => {
    const v = previewValues(truckeeAtElko);
    expect([v.team1Name, v.team1State, v.team1StateRank, v.team1Record]).toEqual(["Truckee", "Nevada", "18", "4-2"]);
    expect([v.team2Name, v.team2State, v.team2StateRank]).toEqual(["Elko", "Nevada", "24"]);
    expect([v.gameDate, v.gameTime]).toEqual(["October 2", "7:00 PM PT"]);
  });

  it("leaves a rank blank where the board shows a dash", () => {
    const v = previewValues(southTahoeAtSparks);
    expect(v.team1StateRank).toBe("");
    expect(v.team1State).toBe("Nevada");
    expect(v.team1NatlRank).toBe("");
    const f = fillPrompt(gp, v);
    // The blank state rank is left to type; the blank national one prints #[-].
    expect(f.missing.map((m) => m.key)).toEqual(["team1StateRank"]);
    expect(f.text).toContain("**MaxPreps State Ranking:** #[{TEAM 1 STATE RANKING}]\n**MaxPreps National Ranking:** #[-]");
  });

  it("keeps the board's listed order on a neutral site (Team 1 is listed first)", () => {
    const v = previewValues(neutral);
    expect([v.team1Name, v.team2Name]).toEqual(["Woodrow Wilson", "Long Beach Poly"]);
    expect(matchupName(neutral)).toBe("Woodrow Wilson vs Long Beach Poly");
    expect([v.team1StateRank, v.team2StateRank, v.gameDate]).toEqual(["319", "78", "October 10"]);
  });

  it("swaps the teams, every field with its counterpart, and back", () => {
    const v = previewValues(truckeeAtElko);
    const s = swapGroups(gp, v, "Team 1", "Team 2");
    for (const f of TEAM_FIELDS) {
      expect(s[teamKey(1, f)]).toBe(v[teamKey(2, f)]);
      expect(s[teamKey(2, f)]).toBe(v[teamKey(1, f)]);
    }
    expect([s[DATE_KEY], s[TIME_KEY]]).toEqual([v[DATE_KEY], v[TIME_KEY]]);
    expect(swapGroups(gp, s, "Team 1", "Team 2")).toEqual(v);
    expect(gp.groups[0].swap).toEqual({ with: "Team 2", label: "Swap teams" });
  });

  it("leaves blank whatever the board does not have", () => {
    const v = previewValues(game("x", team({ name: "A", state: null }), team({ name: "B", state: "ZZ", stateRank: 4 })));
    expect([v.team1State, v.team1StateRank, v.team1Record, v.team1NatlRank]).toEqual(["", "", "", ""]);
    // An unknown state code is not guessed at; its rank still shows.
    expect([v.team2State, v.team2StateRank]).toEqual(["", "4"]);
    // A rank without a state is a dash on the board, so blank here.
    expect(previewValues(game("y", team({ name: "C", state: null, stateRank: 4 }), team({ name: "D" }))).team1StateRank).toBe("");
  });

  it("prints each team's own state in its own block when the states differ", () => {
    // Truckee (Nevada's list) visiting a California-ranked team.
    const g = game(
      "z",
      team({ name: "Truckee", state: "NV", homeState: "CA", stateRank: 18, record: "4-2" }),
      team({ name: "Galt", state: "CA", homeState: "CA", stateRank: 480, record: "2-4" }),
    );
    const v = previewValues(g);
    expect([v.team1State, v.team2State]).toEqual(["Nevada", "California"]);
    const f = fillPrompt(gp, v);
    expect(block(f.text, "# TEAM 1 - LEFT SIDE", 7)).toEqual([
      "# TEAM 1 - LEFT SIDE",
      "",
      "**Team Name:** [Truckee]",
      "**Record:** [4-2]",
      "**State:** [Nevada]",
      "**MaxPreps State Ranking:** #[18]",
      "**MaxPreps National Ranking:** #[-]",
    ]);
    expect(block(f.text, "# TEAM 2 - RIGHT SIDE", 7).slice(2)).toEqual([
      "**Team Name:** [Galt]",
      "**Record:** [2-4]",
      "**State:** [California]",
      "**MaxPreps State Ranking:** #[480]",
      "**MaxPreps National Ranking:** #[-]",
    ]);
  });

  it("fills a complete, copyable prompt from a fully ranked game", () => {
    const f = fillPrompt(gp, previewValues(aquinasAtChaminade));
    expect(f.complete).toBe(true);
    expect(f.text).toContain("**Team Name:** [St. Thomas Aquinas]");
    expect(f.text).toContain("Game Date: [October 2]\nGame Time: [3:30 PM PT]");
  });
});

describe("kickoff date and time, in Pacific", () => {
  it("writes the date as the month's name and the day", () => {
    expect(longDate("2026-10-02")).toBe("October 2");
    expect(longDate("2026-09-26")).toBe("September 26");
    expect(longDate("2027-01-09")).toBe("January 9");
  });

  it("uses the Pacific kickoff: a late Eastern game can fall on the day before", () => {
    const late = { dateLocal: "2026-10-03", kickoffLocal: "2026-10-03T00:30:00", kickoffEt: "2026-10-03T00:30:00-04:00" };
    expect(gameDateOf(late)).toBe("2026-10-02");
    expect(gameTimeOf(late)).toBe("9:30 PM PT");
    const v = previewValues(game("late", team({ name: "A" }), team({ name: "B" }), late));
    expect([v[DATE_KEY], v[TIME_KEY]]).toEqual(["October 2", "9:30 PM PT"]);
  });

  it("leaves the time blank when it is not set (the board shows TBA), keeping the listed date", () => {
    const tba = { dateLocal: "2026-10-02", kickoffLocal: "2026-10-02T00:00:00", kickoffEt: "2026-10-02T00:00:00-04:00" };
    expect(gameTimeOf(tba)).toBe("");
    expect(gameDateOf(tba)).toBe("2026-10-02");
    expect(previewValues(game("t", team({ name: "A" }), team({ name: "B" }), tba))[TIME_KEY]).toBe("");
  });

  it("writes plain spaces only (some ICU builds put U+202F before PM)", () => {
    for (const g of [truckeeAtElko, aquinasAtChaminade, neutral]) {
      expect(gameTimeOf(g)).toMatch(/^\d{1,2}:\d{2} [AP]M PT$/);
    }
  });
});

describe("state names", () => {
  it("covers all 50 states and DC by their codes", () => {
    expect(Object.keys(STATE_NAMES)).toHaveLength(51);
    expect(Object.keys(STATE_NAMES).every((c) => /^[A-Z]{2}$/.test(c))).toBe(true);
    expect([stateName("CA"), stateName("NV"), stateName("nc"), stateName("DC")]).toEqual([
      "California",
      "Nevada",
      "North Carolina",
      "District of Columbia",
    ]);
    expect([stateName(null), stateName(""), stateName("XX")]).toEqual(["", "", ""]);
  });
});

describe("the Select a game picker", () => {
  it("opens on today when today has games, otherwise on the next date with games", () => {
    expect(pickerStartDate("2026-10-02", { ca: { "2026-10-02": 379, "2026-10-03": 16 }, natl: {} })).toBe("2026-10-02");
    expect(pickerStartDate("2026-09-30", { ca: { "2026-10-01": 49, "2026-10-02": 379 }, natl: {} })).toBe("2026-10-01");
    // Either list counts.
    expect(pickerStartDate("2026-09-30", { ca: { "2026-10-02": 379 }, natl: { "2026-10-01": 3 } })).toBe("2026-10-01");
    // Past dates and empty counts are skipped; with nothing ahead, today.
    expect(pickerStartDate("2026-10-04", { ca: { "2026-10-03": 16, "2026-10-05": 0, "2026-10-08": 48 } })).toBe("2026-10-08");
    expect(pickerStartDate("2026-12-31", { ca: { "2026-10-03": 16 } })).toBe("2026-12-31");
    expect(pickerStartDate("2026-10-02", {})).toBe("2026-10-02");
  });

  it("finds a linked game on either list of its date", () => {
    const resp = (games: Game[]): GamesResponse => ({ date: "2026-10-02", scope: "ca", runId: 76, games });
    const data = { "ca|2026-10-02": resp([truckeeAtElko]), "natl|2026-10-02": resp([aquinasAtChaminade]) };
    expect(findGame(data, "2026-10-02", truckeeAtElko.contestId)).toBe(truckeeAtElko);
    expect(findGame(data, "2026-10-02", aquinasAtChaminade.contestId)).toBe(aquinasAtChaminade);
    expect(findGame(data, "2026-10-02", "nope")).toBeUndefined();
    expect(findGame(data, "2026-10-03", truckeeAtElko.contestId)).toBeUndefined();
  });

  it("searches both teams' names, any case", () => {
    const all = [truckeeAtElko, southTahoeAtSparks, aquinasAtChaminade];
    expect(searchGames(all, "")).toBe(all);
    expect(searchGames(all, "  ")).toBe(all);
    expect(searchGames(all, "tahoe")).toEqual([southTahoeAtSparks]);
    expect(searchGames(all, "ELKO ")).toEqual([truckeeAtElko]);
    expect(searchGames(all, "zzz")).toEqual([]);
  });

  it("never fills the shared Preview made mark into the form or the prompt", () => {
    const values = previewValues(aquinasAtChaminade);
    for (const made of [true, false]) {
      expect(previewValues({ ...aquinasAtChaminade, made })).toEqual(values);
    }
    const text = fillPrompt(gp, { ...blankValues(gp), ...values }).text;
    expect(fillPrompt(gp, { ...blankValues(gp), ...previewValues({ ...aquinasAtChaminade, made: true }) }).text).toBe(text);
    expect(text).not.toMatch(/preview made/i);
  });
});
