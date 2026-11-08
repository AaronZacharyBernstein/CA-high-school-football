import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  blankValues,
  copyPayload,
  fieldValue,
  fieldsOf,
  fillPrompt,
  missingSummary,
  numericInput,
  swapGroups,
  validatePrompt,
  type Values,
} from "../web/src/promptKit";
import finalScore, { FINAL_TEAM_KEYS } from "../web/src/prompts/final-score";

// The Final Score prompt (web/src/prompts/final-score.ts, spec 2026-11-07):
// Aaron's FinalScorePrompt.txt word for word, with four values to fill in.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The source as Aaron supplied it (fixtures/final-score-prompt.txt is a byte
// copy). .gitattributes keeps git from rewriting its line endings, but a
// checkout made some other way could still hold CRLF, so it is read as LF.
const FIXTURE = readFileSync(join(ROOT, "fixtures", "final-score-prompt.txt"), "utf8").replace(/\r\n/g, "\n");
// The template leaves out the file's closing newline.
const SOURCE = FIXTURE.endsWith("\n") ? FIXTURE.slice(0, -1) : FIXTURE;
const SOURCE_LINES = SOURCE.split("\n");

// The fill-in lines, numbered from 1 as an editor shows them, and the
// placeholder each holds in the template.
const SLOT_LINES: [number, string][] = [
  [1784, "TEAM 1 NAME"],
  [1786, "TEAM 1 SCORE"],
  [1790, "TEAM 2 NAME"],
  [1792, "TEAM 2 SCORE"],
];

// U+2014 and U+2013, built so this file holds no long dash itself.
const EM_DASH = String.fromCharCode(0x2014);
const EN_DASH = String.fromCharCode(0x2013);
// U+2022, the source's bullet.
const BULLET = String.fromCharCode(0x2022);

// The reference graphic's final (web/public/prompts/final-score-reference.png).
const REFERENCE: Values = { team1Name: "Corner Canyon", team1Score: "51", team2Name: "Davis", team2Score: "14" };
const full = (over: Values = {}): Values => ({ ...blankValues(finalScore), ...REFERENCE, ...over });

// The lines where two texts of the same length differ: [line number, before, after].
function changedLines(before: string, after: string): [number, string, string][] {
  const a = before.split("\n");
  const b = after.split("\n");
  expect(b).toHaveLength(a.length);
  return a.flatMap((l, i): [number, string, string][] => (l === b[i] ? [] : [[i + 1, l, b[i]]]));
}

// What the four fill-in lines read, in order.
const slotLines = (text: string) => {
  const lines = text.split("\n");
  return SLOT_LINES.map(([n]) => lines[n - 1]);
};

describe("Final Score template: Aaron's text, word for word", () => {
  it("has the source as supplied: 1,835 LF lines, one closing newline, four empty [] lines", () => {
    // FinalScorePrompt.txt as received 2026-11-07; a new version of the
    // prompt must be a deliberate fixture edit.
    expect(createHash("sha256").update(FIXTURE, "utf8").digest("hex")).toBe(
      "0fdeb5af72696c6a152f2fa359119419433b773602798886d0d2ffc8c2138ab3",
    );
    expect(FIXTURE.endsWith("\n")).toBe(true);
    expect(FIXTURE.endsWith("\n\n")).toBe(false);
    expect(SOURCE_LINES).toHaveLength(1835);
    expect(SOURCE_LINES.flatMap((l, i) => (l === "[]" ? [i + 1] : []))).toEqual(SLOT_LINES.map(([n]) => n));
    expect(SOURCE.split("[]")).toHaveLength(5);
  });

  it("is the source byte for byte once its four placeholders are emptied, less the closing newline", () => {
    expect(finalScore.template.replace(/\{[^{}\n]+\}/g, "")).toBe(SOURCE);
    expect(finalScore.template.match(/\{[^{}\n]+\}/g)).toEqual(SLOT_LINES.map(([, name]) => `{${name}}`));
    expect(finalScore.template.startsWith("PIXEL-LOCKED MASTER PROMPT: HIGH SCHOOL FOOTBALL FINAL SCORE GRAPHIC\n")).toBe(true);
    expect(finalScore.template.endsWith("and the file was exported without any other layer being touched.")).toBe(true);
  });

  it("changes only the four fill-in lines, and has no long or en dash", () => {
    expect(changedLines(SOURCE, finalScore.template)).toEqual(SLOT_LINES.map(([n, name]) => [n, "[]", `[{${name}}]`]));
    // The source has none either, so no edit was needed to keep them out.
    for (const dash of [EM_DASH, EN_DASH]) {
      expect(finalScore.template).not.toContain(dash);
      expect(FIXTURE).not.toContain(dash);
    }
  });

  it("keeps the source's tab-indented bullets and numbers", () => {
    expect(finalScore.template).toContain("Only the following elements are variable:\n\t1\tMain photograph\n\t2\tTeam 1 logo\n");
    expect(finalScore.template).toContain(`Replace only:\n\t${BULLET}\tphotograph\n\t${BULLET}\tTeam 1 logo\n`);
  });

  it("is sound, with its reference image and the four-image checklist", () => {
    expect(validatePrompt(finalScore)).toEqual([]);
    expect([finalScore.id, finalScore.title]).toEqual(["final-score", "Final Score"]);
    expect(finalScore.image.src).toBe("/prompts/final-score-reference.png");
    expect(finalScore.image.fileName).toBe("final-score-reference.png");
    // Exactly these labels, in this order, with no details.
    expect(finalScore.checklist).toStrictEqual({
      title: "IMAGES TO INCLUDE IN THIS ORDER",
      inTemplate: false,
      items: [
        { label: "IMAGE 1: Reference photo." },
        { label: "IMAGE 2: Photo of the winner." },
        { label: "IMAGE 3: Team 1 (left) logo." },
        { label: "IMAGE 4: Team 2 (right) logo." },
      ],
    });
  });

  it("asks for each side's name and score, Team 1 on the left", () => {
    expect(FINAL_TEAM_KEYS).toEqual({ 1: { name: "team1Name", score: "team1Score" }, 2: { name: "team2Name", score: "team2Score" } });
    expect(finalScore.groups.map((g) => [g.title, g.hint, g.labels])).toEqual([
      ["Team 1", "left side", true],
      ["Team 2", "right side", true],
    ]);
    const name = (n: number) => ({ label: `Team ${n} name`, short: "Name", required: true, caps: "words", placeholder: "School name" });
    const score = (n: number) => ({ label: `Team ${n} score`, short: "Score", required: true, numeric: true, placeholder: "e.g. 51" });
    expect(fieldsOf(finalScore)).toStrictEqual([
      { key: "team1Name", ...name(1) },
      { key: "team1Score", ...score(1) },
      { key: "team2Name", ...name(2) },
      { key: "team2Score", ...score(2) },
    ]);
    expect(finalScore.slots).toStrictEqual({
      "TEAM 1 NAME": "team1Name",
      "TEAM 1 SCORE": "team1Score",
      "TEAM 2 NAME": "team2Name",
      "TEAM 2 SCORE": "team2Score",
    });
  });
});

describe("filling the Final Score prompt", () => {
  it("puts each value inside its brackets and changes no other line", () => {
    const f = fillPrompt(finalScore, full());
    expect(f.complete).toBe(true);
    const expected = [...SOURCE_LINES];
    expected[1783] = "[Corner Canyon]";
    expected[1785] = "[51]";
    expected[1789] = "[Davis]";
    expected[1791] = "[14]";
    expect(f.text.split("\n")).toEqual(expected);
    expect(changedLines(SOURCE, f.text)).toEqual([
      [1784, "[]", "[Corner Canyon]"],
      [1786, "[]", "[51]"],
      [1790, "[]", "[Davis]"],
      [1792, "[]", "[14]"],
    ]);
    // The fill-in section as the spec shows it.
    expect(f.text.split("\n").slice(1781, 1792)).toEqual([
      "TEAM 1: LEFT SIDE",
      "TEAM 1 NAME:",
      "[Corner Canyon]",
      "TEAM 1 SCORE:",
      "[51]",
      "",
      "TEAM 2: RIGHT SIDE",
      "TEAM 2 NAME:",
      "[Davis]",
      "TEAM 2 SCORE:",
      "[14]",
    ]);
    // Copy writes the whole prompt, first line to last.
    expect(copyPayload(f)).toBe(f.text);
  });

  it("keeps Copy off until all four are filled, naming whichever is missing", () => {
    const blank = fillPrompt(finalScore, blankValues(finalScore));
    expect(copyPayload(blank)).toBeNull();
    expect(blank.missing.map((m) => m.key)).toEqual(["team1Name", "team1Score", "team2Name", "team2Score"]);
    expect(missingSummary(blank.missing)).toEqual(["Team 1 name", "Team 1 score", "Team 2 name", "Team 2 score"]);
    // Every field is required, so no line drops: the unfilled placeholders
    // stay visible in the preview.
    expect(blank.text).toBe(finalScore.template);
    expect(slotLines(blank.text)).toEqual(["[{TEAM 1 NAME}]", "[{TEAM 1 SCORE}]", "[{TEAM 2 NAME}]", "[{TEAM 2 SCORE}]"]);
    for (const field of fieldsOf(finalScore)) {
      const f = fillPrompt(finalScore, full({ [field.key]: "" }));
      expect(copyPayload(f)).toBeNull();
      expect(f.missing.map((m) => m.key)).toEqual([field.key]);
      expect(missingSummary(f.missing)).toEqual([field.label]);
    }
  });

  it("takes a score only as a whole number: 0 for a shutout, leading zeros dropped", () => {
    const shutout = fillPrompt(finalScore, full({ team2Score: "0" }));
    expect(shutout.complete).toBe(true);
    expect(slotLines(copyPayload(shutout)!)).toEqual(["[Corner Canyon]", "[51]", "[Davis]", "[0]"]);
    expect(slotLines(fillPrompt(finalScore, full({ team1Score: "07" })).text)[1]).toBe("[7]");
    for (const key of ["team1Score", "team2Score"]) {
      for (const bad of ["5.5", "51-14", "abc", "1000", " "]) {
        const f = fillPrompt(finalScore, full({ [key]: bad }));
        expect(f.missing.map((m) => m.key)).toEqual([key]);
        expect(copyPayload(f)).toBeNull();
      }
    }
    // What the score box keeps of a paste (numericInput): one number's
    // digits, or the text as it was when it holds two, which leaves the
    // score missing. A pasted result line never reads 5.
    expect(slotLines(fillPrompt(finalScore, full({ team1Score: numericInput("Final: 51") })).text)[1]).toBe("[51]");
    const pasted = fillPrompt(finalScore, full({ team1Score: numericInput("W 51-14") }));
    expect(pasted.missing.map((m) => m.key)).toEqual(["team1Score"]);
    expect(copyPayload(pasted)).toBeNull();
  });

  it("uses names trimmed, with inner whitespace runs as one space", () => {
    const [team1Name] = fieldsOf(finalScore);
    expect(fieldValue(team1Name, "  Corner   Canyon ")).toBe("Corner Canyon");
    expect(fieldValue(team1Name, "\tCorner\n Canyon")).toBe("Corner Canyon");
    const messy = fillPrompt(finalScore, full({ team1Name: "  Corner   Canyon ", team2Name: "\tDavis  " }));
    expect(messy.text).toBe(fillPrompt(finalScore, full()).text);
    // A name of only spaces is still missing.
    expect(fillPrompt(finalScore, full({ team2Name: "   " })).missing.map((m) => m.key)).toEqual(["team2Name"]);
  });

  it("swaps the teams, name and score together, and back", () => {
    const v = full();
    const s = swapGroups(finalScore, v, "Team 1", "Team 2");
    expect(s).toEqual({ team1Name: "Davis", team1Score: "14", team2Name: "Corner Canyon", team2Score: "51" });
    expect(swapGroups(finalScore, s, "Team 1", "Team 2")).toEqual(v);
    expect(slotLines(fillPrompt(finalScore, s).text)).toEqual(["[Davis]", "[14]", "[Corner Canyon]", "[51]"]);
    // A side not filled in yet moves too.
    const half = { ...blankValues(finalScore), team1Name: "Corner Canyon", team1Score: "51" };
    expect(swapGroups(finalScore, half, "Team 1", "Team 2")).toEqual({ team1Name: "", team1Score: "", team2Name: "Corner Canyon", team2Score: "51" });
    expect(finalScore.groups[0].swap).toEqual({ with: "Team 2", label: "Swap teams" });
    expect(finalScore.groups[1].swap).toBeUndefined();
  });
});

describe("the Final Score reference graphic", () => {
  it("is the PNG Aaron supplied, byte for byte: 1122 x 1402, 2,292,174 bytes", () => {
    const png = readFileSync(join(ROOT, "web", "public", "prompts", "final-score-reference.png"));
    expect(png.length).toBe(2292174);
    // The PNG signature, whose CR LF and LF bytes show any line-ending rewrite.
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // The IHDR chunk comes first: its length, its name, then width and
    // height, each a big-endian 32-bit number. (Read through a DataView: the
    // root typecheck's Buffer type has no readUInt32BE.)
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(view.getUint32(8)).toBe(13);
    expect(String.fromCharCode(...png.subarray(12, 16))).toBe("IHDR");
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1122, 1402]);
    expect(createHash("sha256").update(png).digest("hex")).toBe("3fca3886c086b4e15c6b2fb0abac3a13c48e0f609a01c940be0c38162a55d622");
  });
});
