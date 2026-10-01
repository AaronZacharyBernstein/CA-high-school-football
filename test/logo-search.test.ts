import { describe, expect, it } from "vitest";
import { compactKey, filterLogos, findLogo, matchesQuery, searchKey } from "../web/src/logoSearch.js";

// Name matching for the Logos tab (web/src/logoSearch.js): the search box,
// the ?logo= deep link and the build's duplicate warning all use it.

// Typographic apostrophes and a combining accent, built from code points so
// the test source stays plain ASCII.
const RIGHT_QUOTE = String.fromCodePoint(0x2019);
const MODIFIER_APOSTROPHE = String.fromCodePoint(0x2bc);
const ACUTE = String.fromCodePoint(0x301);
const TILDE = String.fromCodePoint(0x303);
const N_TILDE = String.fromCodePoint(0xf1);
const FULLWIDTH_SICP = String.fromCodePoint(0xff33, 0xff29, 0xff23, 0xff30);

// Letters NFKD leaves whole, so they must survive as letters rather than
// fold to a-z or vanish: o-slash, l-stroke, Cyrillic and CJK.
const O_SLASH_UPPER = String.fromCodePoint(0xd8);
const O_SLASH = String.fromCodePoint(0xf8);
const L_STROKE_UPPER = String.fromCodePoint(0x141);
const L_STROKE = String.fromCodePoint(0x142);
const O_ACUTE = String.fromCodePoint(0xf3);
const Z_ACUTE = String.fromCodePoint(0x17a);
const MOSCOW = String.fromCodePoint(0x41c, 0x43e, 0x441, 0x43a, 0x432, 0x430);
const MOSCOW_LOWER = String.fromCodePoint(0x43c, 0x43e, 0x441, 0x43a, 0x432, 0x430);
const JAPAN = String.fromCodePoint(0x65e5, 0x672c);
const TOKYO = String.fromCodePoint(0x6771, 0x4eac);

const logo = (name: string, file = `${name}.png`, link = name) => ({ name, file, link });

describe("searchKey", () => {
  it("lower cases and turns each run of punctuation or spaces into one space", () => {
    expect(searchKey("St. John Bosco")).toBe("st john bosco");
    expect(searchKey("  De La Salle!! ")).toBe("de la salle");
    expect(searchKey("Bishop  Amat---JV (2)")).toBe("bishop amat jv 2");
    expect(searchKey("SICP")).toBe("sicp");
  });

  it("drops apostrophes instead of splitting the word", () => {
    expect(searchKey("St. Mary's Prep")).toBe("st marys prep");
    expect(searchKey(`St. Mary${RIGHT_QUOTE}s Prep`)).toBe("st marys prep");
    expect(searchKey(`St. Mary${MODIFIER_APOSTROPHE}s Prep`)).toBe("st marys prep");
    expect(searchKey("St. Mary`s Prep")).toBe("st marys prep");
  });

  it("drops accents, composed or not, and folds compatibility forms", () => {
    expect(searchKey(`Ca${N_TILDE}ada College`)).toBe("canada college");
    expect(searchKey(`Can${TILDE}ada College`)).toBe("canada college");
    expect(searchKey(`Jose${ACUTE} Valley`)).toBe("jose valley");
    expect(searchKey(FULLWIDTH_SICP)).toBe("sicp");
  });

  it("keeps letters outside a-z, lower cased", () => {
    expect(searchKey(`${O_SLASH_UPPER}stby High`)).toBe(`${O_SLASH}stby high`);
    // The accents go; the stroke is part of the letter and stays.
    expect(searchKey(`${L_STROKE_UPPER}${O_ACUTE}d${Z_ACUTE} Prep`)).toBe(`${L_STROKE}odz prep`);
    expect(searchKey(`${MOSCOW} #1`)).toBe(`${MOSCOW_LOWER} 1`);
    expect(searchKey(JAPAN)).toBe(JAPAN);
    expect(searchKey(`${JAPAN} - ${TOKYO}`)).toBe(`${JAPAN} ${TOKYO}`);
  });

  it("is empty for nothing but punctuation", () => {
    expect(searchKey("")).toBe("");
    expect(searchKey(" .-'! ")).toBe("");
  });
});

describe("compactKey", () => {
  it("is the search key without spaces", () => {
    expect(compactKey("St. John Bosco")).toBe("stjohnbosco");
    expect(compactKey("St John-Bosco")).toBe("stjohnbosco");
    expect(compactKey("ST.JOHN BOSCO")).toBe("stjohnbosco");
    expect(compactKey("St. Mary's Prep")).toBe("stmarysprep");
    expect(compactKey("...")).toBe("");
  });

  it("keeps letters outside a-z, so non-Latin names stay distinct", () => {
    expect(compactKey(`${JAPAN} - ${TOKYO}`)).toBe(`${JAPAN}${TOKYO}`);
    expect(compactKey(MOSCOW)).toBe(MOSCOW_LOWER);
    expect(compactKey(`${L_STROKE_UPPER}od`)).toBe(`${L_STROKE}od`);
    expect(compactKey(JAPAN)).not.toBe(compactKey(TOKYO));
    expect(compactKey(`${L_STROKE}od`)).not.toBe(compactKey("od"));
    expect(compactKey(`${O_SLASH}rn`)).not.toBe(compactKey("rn"));
  });
});

describe("matchesQuery", () => {
  it('finds "St. John Bosco" however it is typed', () => {
    for (const q of ["st john bosco", "St. John Bosco", "ST. JOHN", "stjohn", "stjohnbosco", "bosco john", "Bosco", "st. john-bosco", "  st   john  "]) {
      expect(matchesQuery(q, "St. John Bosco"), q).toBe(true);
    }
  });

  it("finds names with apostrophes and accents", () => {
    expect(matchesQuery("st marys", "St. Mary's Prep")).toBe(true);
    expect(matchesQuery(`st mary${RIGHT_QUOTE}s`, "St. Mary's Prep")).toBe(true);
    expect(matchesQuery("marys prep", `St. Mary${RIGHT_QUOTE}s Prep`)).toBe(true);
    expect(matchesQuery("canada", `Ca${N_TILDE}ada College`)).toBe(true);
    expect(matchesQuery(`ca${N_TILDE}ada`, "Canada College")).toBe(true);
  });

  it("finds non-Latin names by their own letters and nothing else", () => {
    expect(matchesQuery(JAPAN, `${JAPAN} High`)).toBe(true);
    expect(matchesQuery(TOKYO, `${JAPAN} High`)).toBe(false);
    expect(matchesQuery(MOSCOW_LOWER, `${MOSCOW} Prep`)).toBe(true);
    expect(matchesQuery(MOSCOW, `${JAPAN} High`)).toBe(false);
    expect(matchesQuery(`${L_STROKE}odz`, `${L_STROKE_UPPER}${O_ACUTE}d${Z_ACUTE} Prep`)).toBe(true);
    expect(matchesQuery(O_SLASH_UPPER, `${O_SLASH}stby High`)).toBe(true);
    expect(matchesQuery(O_SLASH, "Grant High")).toBe(false);
  });

  it("matches everything for an empty or punctuation-only query", () => {
    expect(matchesQuery("", "Mater Dei")).toBe(true);
    expect(matchesQuery("   ", "Mater Dei")).toBe(true);
    expect(matchesQuery(" . ", "Mater Dei")).toBe(true);
  });

  it("needs every word to match", () => {
    expect(matchesQuery("st john bosco", "Mater Dei")).toBe(false);
    expect(matchesQuery("st john boscoo", "St. John Bosco")).toBe(false);
    expect(matchesQuery("mater bosco", "Mater Dei")).toBe(false);
    expect(matchesQuery("sicp", "St. John Bosco")).toBe(false);
  });
});

describe("filterLogos", () => {
  const LOGOS = [logo("De La Salle"), logo("Mater Dei"), logo("SICP"), logo("St. John Bosco"), logo("St. Mary's Prep")];

  it("keeps the matches in their original order", () => {
    expect(filterLogos(LOGOS, "a").map((l) => l.name)).toEqual(["De La Salle", "Mater Dei", "St. Mary's Prep"]);
    expect(filterLogos(LOGOS, "st").map((l) => l.name)).toEqual(["St. John Bosco", "St. Mary's Prep"]);
    expect(filterLogos(LOGOS, "st john bosco").map((l) => l.name)).toEqual(["St. John Bosco"]);
    expect(filterLogos(LOGOS, "st marys").map((l) => l.name)).toEqual(["St. Mary's Prep"]);
  });

  it("returns every logo for an empty query and none when nothing matches", () => {
    expect(filterLogos(LOGOS, "")).toEqual(LOGOS);
    expect(filterLogos(LOGOS, "  ")).toEqual(LOGOS);
    expect(filterLogos(LOGOS, "zzz")).toEqual([]);
    expect(filterLogos([], "bosco")).toEqual([]);
  });
});

describe("findLogo", () => {
  const BOSCO = logo("St. John Bosco");
  const MATER = logo("Mater Dei");
  // Two files with exactly the same name are linked by file name.
  const CLOVIS_PNG = logo("Clovis", "Clovis.png", "Clovis.png");
  const CLOVIS_SVG = logo("Clovis", "Clovis.svg", "Clovis.svg");
  const LOGOS = [CLOVIS_PNG, CLOVIS_SVG, MATER, BOSCO];

  it("is null for an empty value", () => {
    expect(findLogo(LOGOS, null)).toBeNull();
    expect(findLogo(LOGOS, undefined)).toBeNull();
    expect(findLogo(LOGOS, "")).toBeNull();
    expect(findLogo(LOGOS, "   ")).toBeNull();
  });

  it("finds a logo by its link, name or file name", () => {
    expect(findLogo(LOGOS, "St. John Bosco")).toBe(BOSCO);
    expect(findLogo(LOGOS, "St. John Bosco.png")).toBe(BOSCO);
    expect(findLogo(LOGOS, "Clovis.svg")).toBe(CLOVIS_SVG);
    expect(findLogo(LOGOS, "Clovis.png")).toBe(CLOVIS_PNG);
    // A bare name shared by two files goes to the first in manifest order.
    expect(findLogo(LOGOS, "Clovis")).toBe(CLOVIS_PNG);
  });

  it("falls back to case-insensitive names and file names, then the compact key", () => {
    expect(findLogo(LOGOS, "st. john bosco")).toBe(BOSCO);
    expect(findLogo(LOGOS, "  St. John Bosco  ")).toBe(BOSCO);
    expect(findLogo(LOGOS, "ST. JOHN BOSCO.PNG")).toBe(BOSCO);
    expect(findLogo(LOGOS, "st john bosco")).toBe(BOSCO);
    expect(findLogo(LOGOS, "stjohnbosco")).toBe(BOSCO);
    expect(findLogo(LOGOS, "st-john-bosco")).toBe(BOSCO);
    expect(findLogo(LOGOS, "CLOVIS.SVG")).toBe(CLOVIS_SVG);
  });

  it("checks each stage across every logo before the next stage", () => {
    // Artificial records, one per stage, each placed ahead of the logo the
    // earlier stage should pick.
    const linkVsName = [logo("Beta", "Beta.png", "b1"), logo("Alpha", "Alpha.png", "Beta")];
    expect(findLogo(linkVsName, "Beta")).toBe(linkVsName[1]);

    const nameVsFile = [logo("Gamma", "Delta.png", "g1"), logo("Delta.png", "Delta.png.svg", "g2")];
    expect(findLogo(nameVsFile, "Delta.png")).toBe(nameVsFile[1]);

    const fileVsLowerName = [logo("EPSILON.PNG", "Other.svg", "e2"), logo("Epsilon", "Epsilon.png", "e1")];
    expect(findLogo(fileVsLowerName, "Epsilon.png")).toBe(fileVsLowerName[1]);

    const lowerNameVsLowerFile = [logo("Other", "ZETA", "z2"), logo("Zeta", "Zeta.png", "z1")];
    expect(findLogo(lowerNameVsLowerFile, "zeta")).toBe(lowerNameVsLowerFile[1]);

    const lowerFileVsCompact = [logo("Eta-Prep", "x.png", "x"), logo("Other", "eta prep", "o")];
    expect(findLogo(lowerFileVsCompact, "ETA PREP")).toBe(lowerFileVsCompact[1]);
    expect(findLogo(lowerFileVsCompact, "Eta Prep!")).toBe(lowerFileVsCompact[0]);
  });

  it("finds a non-Latin name by its compact key", () => {
    const names = [logo(TOKYO), logo(JAPAN)];
    expect(findLogo(names, ` ${JAPAN}! `)).toBe(names[1]);
    expect(findLogo(names, MOSCOW)).toBeNull();
  });

  it("takes the first logo in order when several share a compact key", () => {
    const twins = [logo("St John Bosco"), logo("St. John Bosco")];
    expect(findLogo(twins, "stjohnbosco")).toBe(twins[0]);
    expect(findLogo(twins, "St. John Bosco")).toBe(twins[1]);
  });

  it("is null when nothing matches", () => {
    expect(findLogo(LOGOS, "Servite")).toBeNull();
    // Not a search: part of a name is not enough.
    expect(findLogo(LOGOS, "bosco")).toBeNull();
    expect(findLogo([], "St. John Bosco")).toBeNull();
    // Punctuation alone never matches a punctuation-only name.
    expect(findLogo([logo("---")], "!!!")).toBeNull();
    expect(findLogo([logo("---")], "---")).not.toBeNull();
  });
});
