import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { PromptDef } from "../web/src/promptKit";
import {
  DEFAULT_PROMPT,
  addPromptParams,
  boardQuery,
  promptHref,
  readPrompt,
  readSelection,
  type Selections,
} from "../web/src/promptRoute";

// The Prompts page's selector in the URL (web/src/promptRoute.ts, spec
// 2026-11-07) and the order it lists the prompts in
// (web/src/promptRegistry.ts).

const HERE = dirname(fileURLToPath(import.meta.url));

// The selector's prompts in its order. The route reads whatever ids the
// registry gives it, so these hold whether or not a prompt's file exists.
const IDS = ["game-preview", "final-score", "top10-california"];

// Contest ids as the board serves them (live samples, 2026-10-02).
const GAME = "9084e870-84d4-45e3-9180-04f5aae33f61";
const OTHER = "e1e998eb-05b6-4667-b85b-8e57f863cacf";
const PICK = { date: "2026-10-02", game: GAME };
const LATER = { date: "2026-11-06", game: OTHER };

// The Game Preview deep link as the Games tab's Preview has written it
// since 2026-09-30.
const OLD_LINK = `?page=prompts&prompt=game-preview&date=2026-10-02&game=${GAME}`;

describe("which prompt the URL shows", () => {
  it("is Game Preview for a bare Prompts link and for an empty or unknown prompt", () => {
    expect(DEFAULT_PROMPT).toBe("game-preview");
    for (const q of [
      "?page=prompts",
      "?page=prompts&prompt=",
      "?page=prompts&prompt=nope",
      "?page=prompts&prompt=top10",
      "?page=prompts&prompt=Top10-California",
      "?page=prompts&prompt=final-score%20",
      `?page=prompts&date=2026-10-02&game=${GAME}`,
    ]) {
      expect(readPrompt(q, IDS)).toBe("game-preview");
    }
  });

  it("is the prompt named, for every prompt", () => {
    for (const id of IDS) expect(readPrompt(`?page=prompts&prompt=${id}`, IDS)).toBe(id);
    // With or without the "?", wherever the params sit.
    expect(readPrompt("tab=natl&prompt=final-score&date=2026-10-02&page=prompts", IDS)).toBe("final-score");
    expect(readPrompt(OLD_LINK, IDS)).toBe("game-preview");
  });

  it("knows only the ids it is given: a prompt whose file is gone shows the default", () => {
    expect(readPrompt("?page=prompts&prompt=final-score", ["game-preview", "top10-california"])).toBe("game-preview");
  });

  it("is none off the Prompts page, so App keeps the prompt last shown", () => {
    for (const q of [
      "",
      "?",
      "?date=2026-10-02",
      "?tab=natl&prompt=top10-california",
      "?page=games&prompt=final-score",
      "?page=logos&prompt=top10-california",
      "?page=Prompts&prompt=final-score",
    ]) {
      expect(readPrompt(q, IDS)).toBeNull();
    }
  });
});

describe("a prompt's selection in the URL", () => {
  it("reads the Game Preview deep link as it always has", () => {
    expect(readSelection(OLD_LINK, "game-preview")).toEqual(PICK);
    // The param order does not matter.
    expect(readSelection(`?game=${GAME}&date=2026-10-02&prompt=game-preview&page=prompts`, "game-preview")).toEqual(PICK);
  });

  it("belongs only to the prompt it rides with", () => {
    expect(readSelection(OLD_LINK, "final-score")).toBeNull();
    expect(readSelection(OLD_LINK, "top10-california")).toBeNull();
    expect(readSelection(`?page=prompts&prompt=top10-california&date=2026-10-02&game=${GAME}`, "game-preview")).toBeNull();
    // A Final Score selection (a later phase) uses the same two params.
    const later = `?page=prompts&prompt=final-score&date=2026-11-06&game=${OTHER}`;
    expect(readSelection(later, "final-score")).toEqual(LATER);
    expect(readSelection(later, "game-preview")).toBeNull();
    // A link without prompt= shows the default but carries nothing for it.
    expect(readSelection(`?page=prompts&date=2026-10-02&game=${GAME}`, "game-preview")).toBeNull();
    // Nor does any other page.
    expect(readSelection(`?prompt=game-preview&date=2026-10-02&game=${GAME}`, "game-preview")).toBeNull();
    expect(readSelection(`?page=logos&prompt=game-preview&date=2026-10-02&game=${GAME}`, "game-preview")).toBeNull();
  });

  it("needs a real date and a contest id", () => {
    const read = (date: string, game: string) =>
      readSelection(`?page=prompts&prompt=game-preview&date=${date}&game=${game}`, "game-preview");
    expect(read("2026-02-30", GAME)).toBeNull();
    expect(read("2026-10-2", GAME)).toBeNull();
    expect(read("", GAME)).toBeNull();
    expect(read("2026-10-02", "")).toBeNull();
    expect(read("2026-10-02", "abc")).toBeNull();
    expect(read("2026-10-02", "not-a-contest")).toBeNull();
    expect(readSelection("?page=prompts&prompt=game-preview&date=2026-10-02", "game-preview")).toBeNull();
  });
});

describe("the prompts' deep links", () => {
  it("writes the Game Preview deep link exactly as before the selector", () => {
    expect(promptHref("game-preview", { "game-preview": PICK })).toBe(OLD_LINK);
  });

  it("gives every prompt its own link, which reads back as that prompt", () => {
    expect(promptHref("game-preview")).toBe("?page=prompts&prompt=game-preview");
    expect(promptHref("final-score")).toBe("?page=prompts&prompt=final-score");
    expect(promptHref("top10-california")).toBe("?page=prompts&prompt=top10-california");
    for (const id of IDS) expect(readPrompt(promptHref(id), IDS)).toBe(id);
  });

  it("puts a selection only on its own prompt's link", () => {
    const preview: Selections = { "game-preview": PICK };
    expect(promptHref("top10-california", preview)).toBe("?page=prompts&prompt=top10-california");
    expect(promptHref("final-score", preview)).toBe("?page=prompts&prompt=final-score");
    expect(promptHref("game-preview", { "game-preview": null })).toBe("?page=prompts&prompt=game-preview");
    // With a Final Score selection too (a later phase), each rides with its own.
    const both: Selections = { "game-preview": PICK, "final-score": LATER };
    expect(promptHref("final-score", both)).toBe(`?page=prompts&prompt=final-score&date=2026-11-06&game=${OTHER}`);
    expect(promptHref("game-preview", both)).toBe(OLD_LINK);
    expect(promptHref("top10-california", both)).toBe("?page=prompts&prompt=top10-california");
    for (const id of ["game-preview", "final-score"]) expect(readSelection(promptHref(id, both), id)).toEqual(both[id]);
  });
});

describe("the board's params beside the prompt's", () => {
  // The board's part as App writes it: the tab, the date, then the
  // California filters.
  const BOARD = "date=2026-10-03&section=southern&division=Division+1&league=Trinity&q=mater";

  it("keeps the board's params, its date included, beside a prompt without a selection", () => {
    const p = new URLSearchParams(`page=prompts&${BOARD}`);
    addPromptParams(p, "top10-california", { "game-preview": PICK });
    expect(p.toString()).toBe(`page=prompts&${BOARD}&prompt=top10-california`);
    const natl = new URLSearchParams("page=prompts&tab=natl&date=2026-10-03");
    addPromptParams(natl, "game-preview", { "game-preview": null });
    expect(natl.toString()).toBe("page=prompts&tab=natl&date=2026-10-03&prompt=game-preview");
  });

  it("puts the selection's date in the board's date's place: the URL holds one date", () => {
    const p = new URLSearchParams("page=prompts&tab=natl&date=2026-10-03");
    addPromptParams(p, "game-preview", { "game-preview": PICK });
    expect(p.toString()).toBe(`page=prompts&tab=natl&date=2026-10-02&prompt=game-preview&game=${GAME}`);
    expect(p.getAll("date")).toEqual(["2026-10-02"]);
    expect(readSelection(`?${p.toString()}`, "game-preview")).toEqual(PICK);
    // An undated board (a bare link) gets the selection's date.
    const bare = new URLSearchParams("page=prompts");
    addPromptParams(bare, "game-preview", { "game-preview": PICK });
    expect(`?${bare.toString()}`).toBe(OLD_LINK);
  });

  it("leaves the board's part when the pages' own params are stripped, the shared date kept", () => {
    expect(boardQuery(OLD_LINK)).toBe("date=2026-10-02");
    expect(boardQuery(`?page=prompts&${BOARD}&prompt=top10-california`)).toBe(BOARD);
    expect(boardQuery(`?page=prompts&tab=natl&date=2026-11-06&prompt=final-score&game=${OTHER}`)).toBe(
      "tab=natl&date=2026-11-06",
    );
    expect(boardQuery("?page=logos&logo=St.+John+Bosco&q=bosco")).toBe("q=bosco");
    expect(boardQuery(`?tab=natl&${BOARD}`)).toBe(`tab=natl&${BOARD}`);
    expect(boardQuery("")).toBe("");
    expect(boardQuery("?page=prompts")).toBe("");
  });
});

describe("the selector's prompts (web/src/promptRegistry.ts)", () => {
  interface Registry {
    PROMPTS: PromptDef[];
    PROMPT_IDS: string[];
    DEFAULT_PROMPT: string;
    orderPrompts: <T extends { id: string }>(byPath: Record<string, T>) => T[];
  }
  // Imported by its URL, so tsc does not follow it: the root tsconfig has
  // no Vite client types for its import.meta.glob, which Vitest compiles as
  // Vite does.
  const registry = async () =>
    (await import(pathToFileURL(join(HERE, "..", "web", "src", "promptRegistry.ts")).href)) as Registry;
  // The prompt files there now, sorted by file name (Final Score's may not
  // be written yet).
  const files = readdirSync(join(HERE, "..", "web", "src", "prompts"))
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => f.replace(/\.ts$/, ""));

  it("lists Game Preview, Final Score, Top 10, then any other prompt by file name", async () => {
    const { PROMPTS, PROMPT_IDS } = await registry();
    const known = IDS.filter((id) => files.includes(id));
    const others = files.filter((id) => !IDS.includes(id));
    expect(known.filter((id) => id !== "final-score")).toEqual(["game-preview", "top10-california"]);
    expect(PROMPTS.map((def) => def.id)).toEqual([...known, ...others]);
    expect(PROMPT_IDS).toEqual([...known, ...others]);
  });

  it("labels them Game Preview | Final Score | Top 10", async () => {
    const { PROMPTS } = await registry();
    const label = Object.fromEntries(PROMPTS.map((def) => [def.id, def.tab ?? def.title]));
    const want: Record<string, string> = {
      "game-preview": "Game Preview",
      "final-score": "Final Score",
      "top10-california": "Top 10",
    };
    for (const id of IDS.filter((i) => files.includes(i))) expect(label[id]).toBe(want[id]);
    // The long title is the card's and the page title's.
    expect(PROMPTS.find((def) => def.id === "top10-california")?.title).toBe("Top 10 California");
  });

  it("opens on Game Preview, the first", async () => {
    const r = await registry();
    expect(r.DEFAULT_PROMPT).toBe(DEFAULT_PROMPT);
    expect(r.PROMPT_IDS[0]).toBe(DEFAULT_PROMPT);
  });

  it("puts any prompt file outside the three after them, by file name", async () => {
    const { orderPrompts } = await registry();
    const byPath = (ids: string[]) => Object.fromEntries(ids.map((id) => [`./prompts/${id}.ts`, { id }]));
    const ids = (ids: string[]) => orderPrompts(byPath(ids)).map((def) => def.id);
    expect(ids(["zebra", "top10-california", "alpha", "final-score", "game-preview"])).toEqual([
      "game-preview",
      "final-score",
      "top10-california",
      "alpha",
      "zebra",
    ]);
    expect(ids(["top10-california", "game-preview"])).toEqual(["game-preview", "top10-california"]);
    expect(ids(["b", "a"])).toEqual(["a", "b"]);
    expect(ids([])).toEqual([]);
  });
});
