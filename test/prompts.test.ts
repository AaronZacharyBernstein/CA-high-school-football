import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  blankValues,
  fieldsOf,
  fillFromSaved,
  fillPrompt,
  fillText,
  missingSummary,
  parseDraft,
  parseSaved,
  savedFrom,
  storageKey,
  validatePrompt,
  type FieldDef,
  type PromptDef,
  type Values,
} from "../web/src/promptKit";
import top10 from "../web/src/prompts/top10-california";

// The Prompts tab's template filling (web/src/promptKit.ts) and the Top 10
// California prompt (web/src/prompts/top10-california.ts).

const TEAMS = [
  "Mater Dei",
  "St. John Bosco",
  "Santa Margarita",
  "Centennial",
  "Sierra Canyon",
  "Folsom",
  "Mission Viejo",
  "Orange Lutheran",
  "De La Salle",
  "JSerra Catholic",
];

const full = (over: Values = {}): Values => ({
  ...blankValues(top10),
  week: "4",
  ...Object.fromEntries(TEAMS.map((t, i) => [`team${i + 1}`, t])),
  watch1: "Central East",
  watch2: "Bishop Amat",
  watch3: "Carlsbad",
  credit: "logans.lens._",
  ...over,
});

const WATCH_LINE = "(Small text on bottom of graphic) Teams to watch: Central East, Bishop Amat, Carlsbad";

// The spec's prompt, line by line, filled with the reference graphic's week.
const expected = (watchLine: string | null, week = "4") =>
  [
    `I need a graphic of the Top 10 high school football teams in California after Week ${week}.`,
    "",
    "Create image",
    "",
    "The list is as follows:",
    "",
    ...TEAMS.map((t, i) => `${i + 1}. ${t}`),
    "",
    ...(watchLine === null ? [] : [watchLine, ""]),
    "IMAGES TO INCLUDE IN THIS ORDER:",
    "1. Reference photo",
    "2. School logos 1-10",
    "3. Photo to use in the middle",
    "",
    "The attached images are: the reference photo (image 1), all 10 schools' logos in ranking order (images 2 through 11, so image 2 is Team 1's logo and image 11 is Team 10's logo), and the photo to use in the middle of the graphic (image 12). Use image 1 only as the reference for layout and style. I want the graphic to be shaped so that the image is in the middle and then the numbers are formatted horizontally in 2 rows, where row 1 goes 1, 2, 3, 4, 5 and row 2 goes 6, 7, 8, 9, 10. The last attached image (image 12) is the middle image I want you to use. Do not change any of the images in any way. Do not change or edit the logos in any way shape or form, use them exactly as seen in the attached images.",
    "",
    'On the bottom right of the middle image in small but legible text, put "📸: logans.lens._"',
  ].join("\n");

const HERE = dirname(fileURLToPath(import.meta.url));

const keysOf = (fields: FieldDef[]) => fields.map((f) => f.key);

describe("Top 10 California template", () => {
  it("fills the spec's template exactly", () => {
    const f = fillPrompt(top10, full());
    expect(f.text).toBe(expected(WATCH_LINE));
    expect(f.complete).toBe(true);
    expect(f.missing).toEqual([]);
  });

  it("keeps the emoji, the line breaks and the capitalization byte for byte", () => {
    const { text } = fillPrompt(top10, full());
    // U+1F4F8 CAMERA WITH FLASH, as one code point (a surrogate pair in JS).
    expect(text).toContain('put "\u{1F4F8}: logans.lens._"');
    expect([...text].filter((c) => c === "\u{1F4F8}")).toHaveLength(1);
    expect(text).not.toContain("\r");
    expect(text.endsWith('"')).toBe(true);
    expect(text.split("\n")).toHaveLength(27);
    // Blank lines exactly where the spec has them.
    expect(
      text
        .split("\n")
        .map((l, i) => (l === "" ? i : -1))
        .filter((i) => i >= 0),
    ).toEqual([1, 3, 5, 16, 18, 23, 25]);
    expect(text).toContain("Create image\n\nThe list is as follows:\n\n1. Mater Dei\n");
    expect(text).toContain("IMAGES TO INCLUDE IN THIS ORDER:\n1. Reference photo\n");
  });

  it("uses values trimmed, with inner whitespace runs as one space", () => {
    const f = fillPrompt(top10, full({ team1: "  Mater   Dei ", credit: "\tlogans.lens._ ", watch1: " Central  East" }));
    expect(f.text).toBe(expected(WATCH_LINE));
  });

  it("marks placeholders in the preview parts and joins them back to the copied text", () => {
    const f = fillPrompt(top10, full({ team4: "", credit: "" }));
    expect(f.parts.map((p) => p.text).join("")).toBe(f.text);
    expect(f.parts.find((p) => p.slot === "TEAM 4")).toEqual({ text: "{TEAM 4}", slot: "TEAM 4", empty: true });
    expect(f.parts.find((p) => p.slot === "PHOTO CREDIT")).toEqual({
      text: "{PHOTO CREDIT}",
      slot: "PHOTO CREDIT",
      empty: true,
    });
    expect(f.parts.find((p) => p.slot === "TEAM 1")).toEqual({ text: "Mater Dei", slot: "TEAM 1" });
    expect(f.parts.filter((p) => p.slot === undefined).every((p) => !p.empty)).toBe(true);
  });
});

describe("required-field gating", () => {
  it("needs the week, all ten teams and the photo credit on a blank form", () => {
    const f = fillPrompt(top10, blankValues(top10));
    expect(f.complete).toBe(false);
    expect(keysOf(f.missing)).toEqual([
      "week",
      ...TEAMS.map((_, i) => `team${i + 1}`),
      "credit",
    ]);
    expect(missingSummary(f.missing)).toEqual(["Week number", "Team 1-10", "Photo credit"]);
    // Unfilled required placeholders stay visible (Copy is disabled then).
    expect(f.text).toContain("after Week {WEEK}.");
    expect(f.text).toContain("\n10. {TEAM 10}\n");
    expect(f.text).toContain('put "📸: {PHOTO CREDIT}"');
  });

  it("names exactly the missing ones on a partial form, whitespace counting as empty", () => {
    const f = fillPrompt(top10, full({ team4: "", team7: "   ", team8: "", credit: "" }));
    expect(f.complete).toBe(false);
    expect(keysOf(f.missing)).toEqual(["team4", "team7", "team8", "credit"]);
    expect(missingSummary(f.missing)).toEqual(["Team 4, 7-8", "Photo credit"]);
  });

  it("treats the teams to watch as optional", () => {
    const f = fillPrompt(top10, full({ watch1: "", watch2: "", watch3: "" }));
    expect(f.complete).toBe(true);
  });

  it("takes the week only as a whole number, without leading zeros", () => {
    expect(keysOf(fillPrompt(top10, full({ week: "4a" })).missing)).toEqual(["week"]);
    expect(keysOf(fillPrompt(top10, full({ week: "-1" })).missing)).toEqual(["week"]);
    expect(keysOf(fillPrompt(top10, full({ week: "4.5" })).missing)).toEqual(["week"]);
    expect(fillPrompt(top10, full({ week: "04" })).text).toBe(expected(WATCH_LINE));
    // California plays a Week 0.
    expect(fillPrompt(top10, full({ week: "0" })).text).toBe(expected(WATCH_LINE, "0"));
  });

  it("folds numbered runs in the missing list", () => {
    const f = (label: string): FieldDef => ({ key: label, label });
    expect(missingSummary([f("Team 1"), f("Team 2"), f("Team 3")])).toEqual(["Team 1-3"]);
    expect(missingSummary([f("Team 2"), f("Team 5"), f("Team 6"), f("Team 7"), f("Team 10")])).toEqual([
      "Team 2, 5-7, 10",
    ]);
    expect(missingSummary([f("Week number"), f("Team 9"), f("Photo credit")])).toEqual([
      "Week number",
      "Team 9",
      "Photo credit",
    ]);
    expect(missingSummary([])).toEqual([]);
  });
});

describe("teams to watch", () => {
  it("drops the whole small-text line, and one blank line with it, when all three are empty", () => {
    const f = fillPrompt(top10, full({ watch1: "", watch2: " ", watch3: "" }));
    expect(f.text).toBe(expected(null));
    expect(f.text).not.toContain("Small text");
    expect(f.text).toContain("10. JSerra Catholic\n\nIMAGES TO INCLUDE IN THIS ORDER:");
    expect(f.parts.some((p) => p.slot === "TEAMS TO WATCH, comma separated")).toBe(false);
  });

  it("joins only the filled ones with a comma and a space", () => {
    const line = (over: Values) =>
      fillPrompt(top10, full(over))
        .text.split("\n")
        .find((l) => l.startsWith("(Small text"));
    expect(line({ watch1: "", watch3: "" })).toBe("(Small text on bottom of graphic) Teams to watch: Bishop Amat");
    expect(line({ watch2: "" })).toBe("(Small text on bottom of graphic) Teams to watch: Central East, Carlsbad");
    expect(line({ watch1: "", watch2: "" })).toBe("(Small text on bottom of graphic) Teams to watch: Carlsbad");
    expect(line({})).toBe(WATCH_LINE);
  });
});

describe("Fill last week", () => {
  it("saves the week, the ten teams and the teams to watch, not the photo credit", () => {
    const saved = savedFrom(top10, full({ watch3: "" }), "2026-09-28T20:00:00.000Z");
    expect(saved).toEqual({
      values: {
        week: "4",
        ...Object.fromEntries(TEAMS.map((t, i) => [`team${i + 1}`, t])),
        watch1: "Central East",
        watch2: "Bishop Amat",
        watch3: "",
      },
      savedAt: "2026-09-28T20:00:00.000Z",
    });
  });

  it("loads the saved list with the week plus one and the photo credit blank", () => {
    const saved = savedFrom(top10, full(), "2026-09-28T20:00:00.000Z")!;
    const values = fillFromSaved(top10, saved);
    expect(values.week).toBe("5");
    expect(values.credit).toBe("");
    expect(TEAMS.map((_, i) => values[`team${i + 1}`])).toEqual(TEAMS);
    expect([values.watch1, values.watch2, values.watch3]).toEqual(["Central East", "Bishop Amat", "Carlsbad"]);
    // Every field of the form is present, so every input stays editable.
    expect(Object.keys(values).sort()).toEqual(keysOf(fieldsOf(top10)).sort());
    // Only the photo credit is left to fill.
    const f = fillPrompt(top10, values);
    expect(keysOf(f.missing)).toEqual(["credit"]);
    expect(f.text.split("\n")[0]).toBe(
      "I need a graphic of the Top 10 high school football teams in California after Week 5.",
    );
  });

  it("moves Week 0 on to Week 1 and Week 9 to Week 10", () => {
    expect(fillFromSaved(top10, savedFrom(top10, full({ week: "0" }), "t")!).week).toBe("1");
    expect(fillFromSaved(top10, savedFrom(top10, full({ week: "09" }), "t")!).week).toBe("10");
  });

  it("round-trips through browser storage", () => {
    const saved = savedFrom(top10, full(), "2026-09-28T20:00:00.000Z")!;
    const back = parseSaved(top10, JSON.stringify(saved));
    expect(back).toEqual(saved);
    expect(fillFromSaved(top10, back!).week).toBe("5");
  });

  it("ignores a missing or unreadable saved list", () => {
    const good = savedFrom(top10, full(), "2026-09-28T20:00:00.000Z")!;
    expect(parseSaved(top10, null)).toBeNull();
    expect(parseSaved(top10, "")).toBeNull();
    expect(parseSaved(top10, "{not json")).toBeNull();
    expect(parseSaved(top10, "[]")).toBeNull();
    expect(parseSaved(top10, JSON.stringify({ values: good.values }))).toBeNull();
    expect(parseSaved(top10, JSON.stringify({ ...good, savedAt: "yesterday" }))).toBeNull();
    expect(parseSaved(top10, JSON.stringify({ ...good, values: [] }))).toBeNull();
    expect(parseSaved(top10, JSON.stringify({ ...good, values: { ...good.values, week: "five" } }))).toBeNull();
    expect(parseSaved(top10, JSON.stringify({ ...good, values: { ...good.values, week: 4 } }))).toBeNull();
    // Unknown keys drop out; a non-string team reads as empty.
    const odd = parseSaved(top10, JSON.stringify({ ...good, values: { ...good.values, extra: "x", team2: 7 } }));
    expect(odd?.values.extra).toBeUndefined();
    expect(odd?.values.team2).toBe("");
  });

  it("names the saved list from its own values", () => {
    const saved = savedFrom(top10, full(), "t")!;
    expect(fillText(top10, top10.carry!.name, saved.values)).toBe("Week 4");
    expect(fillText(top10, "Week {WEEK}", blankValues(top10))).toBe("Week {WEEK}");
  });
});

describe("the autosaved draft", () => {
  it("restores known text fields only", () => {
    const draft = parseDraft(top10, JSON.stringify({ week: "6", team1: "Mater Dei", team2: 3, stray: "x" }));
    expect(draft).toEqual({ ...blankValues(top10), week: "6", team1: "Mater Dei" });
  });

  it("ignores an unreadable draft", () => {
    expect(parseDraft(top10, null)).toBeNull();
    expect(parseDraft(top10, "nope")).toBeNull();
    expect(parseDraft(top10, "[1,2]")).toBeNull();
    expect(parseDraft(top10, "null")).toBeNull();
  });

  it("keys the draft and the saved list by prompt", () => {
    expect(storageKey(top10, "draft")).toBe("hs-slate.prompt.top10-california.draft");
    expect(storageKey(top10, "saved")).toBe("hs-slate.prompt.top10-california.saved");
  });
});

describe("the dropped-line rule", () => {
  const def = (template: string): PromptDef => ({
    id: "t",
    title: "T",
    image: { src: "/x.jpg", fileName: "x.jpg", alt: "" },
    groups: [{ title: "G", fields: [{ key: "a", label: "A", required: true }, { key: "o", label: "O" }] }],
    slots: { A: "a", O: "o" },
    template,
    checklist: { title: "C", items: [] },
  });

  it("keeps a single gap wherever the dropped line sat", () => {
    const v = { a: "x", o: "" };
    expect(fillPrompt(def("{A}\n\nO: {O}\n\nend"), v).text).toBe("x\n\nend");
    expect(fillPrompt(def("{A}\nO: {O}\nend"), v).text).toBe("x\nend");
    expect(fillPrompt(def("{A}\n\nO: {O}"), v).text).toBe("x");
    expect(fillPrompt(def("O: {O}\n\n{A}"), v).text).toBe("x");
    expect(fillPrompt(def("{A}\n\nO: {O}\n\nend"), { a: "x", o: "y" }).text).toBe("x\n\nO: y\n\nend");
  });

  it("keeps a line whose empty placeholder is required, and leaves unknown braces alone", () => {
    expect(fillPrompt(def("A: {A}\nO: {O}"), { a: "", o: "y" }).text).toBe("A: {A}\nO: y");
    expect(fillPrompt(def("{A} {NOPE}"), { a: "x", o: "" }).text).toBe("x {NOPE}");
    // A value is never read as a placeholder itself.
    expect(fillPrompt(def("{A}"), { a: "{O}", o: "y" }).text).toBe("{O}");
  });
});

describe("prompt definitions", () => {
  const dir = join(HERE, "..", "web", "src", "prompts");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

  it("finds the Top 10 California prompt", () => {
    expect(files).toContain("top10-california.ts");
  });

  it.each(files)("%s is sound, named after its file, with its image in web/public", async (file) => {
    const mod = (await import(pathToFileURL(join(dir, file)).href)) as { default: PromptDef };
    const def = mod.default;
    expect(validatePrompt(def)).toEqual([]);
    expect(def.id).toBe(file.replace(/\.ts$/, ""));
    expect(existsSync(join(HERE, "..", "web", "public", ...def.image.src.split("/")))).toBe(true);
  });

  it("keeps an optional placeholder alone on its line, so a drop never takes a filled value", () => {
    const shared: PromptDef = {
      ...top10,
      template: top10.template.replace(
        "Teams to watch: {TEAMS TO WATCH, comma separated}",
        "Teams to watch: {TEAMS TO WATCH, comma separated} after Week {WEEK}",
      ),
    };
    expect(validatePrompt(shared)).toEqual([
      "optional placeholder {TEAMS TO WATCH, comma separated} shares its line with another placeholder",
    ]);
  });

  it("reports what is wrong with a broken definition", () => {
    const broken: PromptDef = {
      ...top10,
      id: "Bad Id",
      slots: { ...top10.slots, WEEK: "weeks" },
      template: top10.template.replace("{PHOTO CREDIT}", "{CREDIT}").replace("3. Photo", "3. Picture"),
      carry: { ...top10.carry!, keys: [...top10.carry!.keys, "nope"], advance: "team1" },
    };
    expect(validatePrompt(broken)).toEqual([
      'id "Bad Id" is not a lowercase slug',
      "template placeholder {CREDIT} has no slot",
      'slot {WEEK} reads unknown field "weeks"',
      'field "week" is not used by the template',
      'field "credit" is not used by the template',
      'carry names unknown field "nope"',
      'carry.advance "team1" is not numeric',
      "the template does not list the checklist under its title",
    ]);
  });
});
