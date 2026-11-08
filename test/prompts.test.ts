import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import * as kit from "../web/src/promptKit";
import {
  OLD_STORAGE_PREFIX,
  blankValues,
  fieldValue,
  fillPrompt,
  forgetOldStorage,
  missingSummary,
  numericInput,
  swapGroups,
  validatePrompt,
  type FieldDef,
  type KeyStore,
  type PromptDef,
  type Values,
} from "../web/src/promptKit";
import top10 from "../web/src/prompts/top10-california";

// The Prompts tab's template filling (web/src/promptKit.ts) and the Top 10
// California prompt (web/src/prompts/top10-california.ts). The Game Preview
// prompt has its own file (test/game-preview.test.ts).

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

describe("nothing is saved (decided 2026-09-30)", () => {
  // A Storage stand-in: key(i) reindexes after a removal, like the real one.
  const store = (entries: Record<string, string>): KeyStore & { keys: () => string[] } => {
    const m = new Map(Object.entries(entries));
    return {
      get length() {
        return m.size;
      },
      key: (i) => [...m.keys()][i] ?? null,
      removeItem: (k) => void m.delete(k),
      keys: () => [...m.keys()].sort(),
    };
  };
  const DRAFT = "hs-slate.prompt.top10-california.draft";
  const SAVED = "hs-slate.prompt.top10-california.saved";

  it("clears the old drafts and saved lists on load, and nothing else", () => {
    const s = store({ [DRAFT]: '{"week":"5"}', "other.key": "x", [SAVED]: "{}", "hs-slate.board": "y" });
    expect(forgetOldStorage(s).sort()).toEqual([DRAFT, SAVED]);
    expect(s.keys()).toEqual(["hs-slate.board", "other.key"]);
    // A second load finds nothing left to clear.
    expect(forgetOldStorage(s)).toEqual([]);
    expect(forgetOldStorage(store({}))).toEqual([]);
    expect(DRAFT.startsWith(OLD_STORAGE_PREFIX) && SAVED.startsWith(OLD_STORAGE_PREFIX)).toBe(true);
  });

  it("clears the keys any prompt used, whatever its id", () => {
    const s = store({ "hs-slate.prompt.game-preview.draft": "{}", "hs-slate.prompt.x.saved": "{}", "hs-slate.promptx": "keep" });
    expect(forgetOldStorage(s).sort()).toEqual(["hs-slate.prompt.game-preview.draft", "hs-slate.prompt.x.saved"]);
    expect(s.keys()).toEqual(["hs-slate.promptx"]);
  });

  it("keeps no storage helpers or carry-over list in the prompt kit", () => {
    for (const gone of ["storageKey", "savedFrom", "fillFromSaved", "parseSaved", "parseDraft", "fillText"]) {
      expect(kit).not.toHaveProperty(gone);
    }
    expect(top10).not.toHaveProperty("carry");
  });

  it("reads and writes no browser storage anywhere in the web app except that cleanup", () => {
    const src = join(HERE, "..", "web", "src");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f));
    const users = files.filter((f) => /localStorage|sessionStorage|indexedDB/.test(readFileSync(join(src, f), "utf8")));
    expect(users).toEqual(["main.tsx"]);
    const main = readFileSync(join(src, "main.tsx"), "utf8");
    expect(main.match(/localStorage/g)).toHaveLength(1);
    expect(main).toContain("forgetOldStorage(window.localStorage)");
  });

  it("shows no Fill last week button, Undo of it, draft note or storage footer", () => {
    const src = join(HERE, "..", "web", "src");
    const all = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => readFileSync(join(src, f), "utf8"))
      .join("\n");
    for (const gone of ["Fill last week", "Filled from your", "saved on this device", "Saved on this device", "Drafts and saved lists", "Copy a finished prompt to save"]) {
      expect(all).not.toContain(gone);
    }
  });
});

describe("field values", () => {
  const rank: FieldDef = { key: "r", label: "Rank", rank: true };
  const natl: FieldDef = { key: "n", label: "National", rank: true, fallback: "-" };

  it("drops every # from a ranking, since the template prints its own", () => {
    expect(fieldValue(rank, "#2")).toBe("2");
    expect(fieldValue(rank, "##2")).toBe("2");
    expect(fieldValue(rank, " # 13 ")).toBe("13");
    expect(fieldValue(rank, "2")).toBe("2");
    expect(fieldValue(rank, "#")).toBe("");
    // Only rankings: other fields keep a # as typed.
    expect(fieldValue({ key: "t", label: "T" }, "#2")).toBe("#2");
  });

  it("reads a blank field's fallback, but never over a typed value", () => {
    expect(fieldValue(natl, "")).toBe("-");
    expect(fieldValue(natl, "   ")).toBe("-");
    expect(fieldValue(natl, "#")).toBe("-");
    expect(fieldValue(natl, undefined)).toBe("-");
    expect(fieldValue(natl, "#20")).toBe("20");
  });

  it("keeps a record exactly as typed, spaces never inserted", () => {
    const rec: FieldDef = { key: "rec", label: "Record" };
    expect(fieldValue(rec, "10-2")).toBe("10-2");
    expect(fieldValue(rec, "3-1-1")).toBe("3-1-1");
    expect(fieldValue(rec, " 4-0 ")).toBe("4-0");
  });

  it("keeps a numeric field's digits, but never just part of two numbers (a pasted score)", () => {
    const score: FieldDef = { key: "s", label: "Score", required: true, numeric: true };
    // One number: whatever surrounds it drops, keystroke by keystroke or
    // pasted whole.
    for (const [raw, kept] of [
      ["51", "51"],
      [" 51 ", "51"],
      ["  51", "51"],
      ["Final: 51", "51"],
      ["-7", "7"],
      ["5.", "5"],
      ["abc", ""],
      ["", ""],
      ["0", "0"],
      ["007", "007"],
    ]) {
      expect(numericInput(raw)).toBe(kept);
    }
    // Typing 5.5 drops the point as it comes, so the field reads 55 (one
    // number at every step).
    expect(numericInput(numericInput("5.") + "5")).toBe("55");
    // Two numbers or more stay as they are, and the field reads as empty, so
    // Copy stays off and the field is named missing: never 5 from W 51-14.
    for (const raw of ["W 51-14", "51-14", "5.5", "5 1", "1,000", "51 to 14"]) {
      expect(numericInput(raw)).toBe(raw);
      expect(fieldValue(score, numericInput(raw))).toBe("");
    }
    // Nothing cuts a long number short: four digits stay, and read as empty.
    expect(numericInput("1234")).toBe("1234");
    expect(fieldValue(score, "1234")).toBe("");
    expect(fieldValue(score, numericInput("Final: 51"))).toBe("51");
  });

  it("swaps two groups' values field by field", () => {
    const def: PromptDef = {
      id: "s",
      title: "S",
      image: { src: "/x.jpg", fileName: "x.jpg", alt: "" },
      groups: [
        { title: "A", swap: { with: "B", label: "Swap" }, fields: [{ key: "a1", label: "A1" }, { key: "a2", label: "A2" }] },
        { title: "B", fields: [{ key: "b1", label: "B1" }, { key: "b2", label: "B2" }] },
        { title: "C", fields: [{ key: "c", label: "C" }] },
      ],
      slots: { A1: "a1", A2: "a2", B1: "b1", B2: "b2", C: "c" },
      template: "{A1}{A2}{B1}{B2}{C}",
      checklist: { title: "T", items: [], inTemplate: false },
    };
    const v = { a1: "1", a2: "2", b1: "3", b2: "", c: "keep" };
    expect(swapGroups(def, v, "A", "B")).toEqual({ a1: "3", a2: "", b1: "1", b2: "2", c: "keep" });
    expect(swapGroups(def, swapGroups(def, v, "A", "B"), "A", "B")).toEqual(v);
    // Groups of different sizes, or unknown ones, leave the form alone.
    expect(swapGroups(def, v, "A", "C")).toBe(v);
    expect(swapGroups(def, v, "A", "Z")).toBe(v);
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
    checklist: { title: "C", items: [], inTemplate: true },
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

  it("finds the Top 10 California and Game Preview prompts", () => {
    expect(files).toContain("top10-california.ts");
    expect(files).toContain("game-preview.ts");
  });

  it.each(files)("%s is sound, named after its file, with its image in web/public", async (file) => {
    const mod = (await import(pathToFileURL(join(dir, file)).href)) as { default: PromptDef };
    const def = mod.default;
    expect(validatePrompt(def)).toEqual([]);
    expect(def.id).toBe(file.replace(/\.ts$/, ""));
    expect(existsSync(join(HERE, "..", "web", "public", ...def.image.src.split("/")))).toBe(true);
  });

  // The README's Prompts section gives every prompt a bullet naming its
  // file and its reference image, as "Top 10 California
  // (`top10-california.ts`, reference `/prompts/top10-reference.jpg`)".
  it.each(files)("%s is described in the README's Prompts section", async (file) => {
    const def = ((await import(pathToFileURL(join(dir, file)).href)) as { default: PromptDef }).default;
    const readme = readFileSync(join(HERE, "..", "README.md"), "utf8").replace(/\r\n/g, "\n");
    const start = readme.indexOf("\n## Prompts\n");
    expect(start).toBeGreaterThan(0);
    const end = readme.indexOf("\n## ", start + 1);
    const section = readme.slice(start, end < 0 ? undefined : end).replace(/\s+/g, " ");
    expect(section).toContain(`${def.title} (\`${file}\`, reference \`${def.image.src}\`)`);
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
    };
    expect(validatePrompt(broken)).toEqual([
      'id "Bad Id" is not a lowercase slug',
      "template placeholder {CREDIT} has no slot",
      'slot {WEEK} reads unknown field "weeks"',
      'field "week" is not used by the template',
      'field "credit" is not used by the template',
      "the template does not list the checklist under its title",
    ]);
  });

  it("reports a bad fallback, swap or checklist", () => {
    const [week, top, watch, credit] = top10.groups;
    const broken: PromptDef = {
      ...top10,
      groups: [
        { ...week, fields: [{ ...week.fields[0], fallback: "-" }] },
        { ...top, swap: { with: "Nope", label: "Swap" } },
        { ...watch, swap: { with: "Top 10", label: "Swap" } },
        credit,
      ],
      checklist: { ...top10.checklist, items: [...top10.checklist.items, top10.checklist.items[0]] },
    };
    expect(validatePrompt(broken)).toEqual([
      'field "week" is required and has a fallback',
      'group "Top 10" swaps with unknown group "Nope"',
      'group "Teams to watch" swaps with "Top 10", which has a different number of fields',
      'checklist item "1. Reference photo" is listed twice',
      "the template does not list the checklist under its title",
    ]);
    // A list the template words its own way is not looked for in it.
    expect(validatePrompt({ ...top10, checklist: { ...top10.checklist, items: [{ label: "x" }], inTemplate: false } })).toEqual([]);
  });

  it("never drops the line of a blank field that has a fallback", () => {
    const def: PromptDef = {
      id: "f",
      title: "F",
      image: { src: "/x.jpg", fileName: "x.jpg", alt: "" },
      groups: [{ title: "G", fields: [{ key: "a", label: "A", required: true }, { key: "n", label: "N", fallback: "-" }] }],
      slots: { A: "a", N: "n" },
      template: "A: {A}\n\nN: #[{N}]\n\nend",
      checklist: { title: "C", items: [], inTemplate: false },
    };
    expect(validatePrompt(def)).toEqual([]);
    expect(fillPrompt(def, { a: "x", n: "" }).text).toBe("A: x\n\nN: #[-]\n\nend");
    expect(fillPrompt(def, { a: "x", n: "7" }).text).toBe("A: x\n\nN: #[7]\n\nend");
    expect(fillPrompt(def, { a: "x", n: "" }).parts.find((p) => p.slot === "N")).toEqual({ text: "-", slot: "N" });
  });
});
