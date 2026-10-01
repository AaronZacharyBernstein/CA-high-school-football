// Types for logoSearch.js (plain JS so the build plugin in scripts/logos.mjs
// shares it with the page).

export interface LogoLike {
  name: string;
  file: string;
  link: string;
}

// Lower case, accents and apostrophes dropped, every other run of
// punctuation or spaces one space: "St. John Bosco" -> "st john bosco",
// "St. Mary's" -> "st marys".
export function searchKey(s: string): string;

// searchKey without spaces: "St. John Bosco" -> "stjohnbosco".
export function compactKey(s: string): string;

// True when every word of the query appears in the name's compactKey, so
// "st john bosco", "ST. JOHN" and "bosco" all find "St. John Bosco". An
// empty query matches everything.
export function matchesQuery(query: string, name: string): boolean;

// The logos whose names match the query, in their original order.
export function filterLogos<T extends LogoLike>(logos: readonly T[], query: string): T[];

// The logo a ?logo= value names: an exact link, name or file name first,
// then a case-insensitive name or file name, then the same compactKey. Null
// for an empty value or no match.
export function findLogo<T extends LogoLike>(logos: readonly T[], param: string | null | undefined): T | null;
