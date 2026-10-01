// Name matching for the Logos tab. Plain JS so the build plugin
// (scripts/logos.mjs) shares it with the page: a name the build warns is a
// duplicate is exactly a name the search box cannot tell apart.

// Apostrophes vanish instead of splitting words, so "st marys" finds
// "St. Mary's Prep". The typographic ones (right single quote, modifier
// letter apostrophe) come from phones and Word; built from code points so
// the source stays plain ASCII.
const APOSTROPHES = new RegExp("['`" + String.fromCodePoint(0x2019, 0x2bc) + "]", "g");

export function searchKey(s) {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(APOSTROPHES, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function compactKey(s) {
  return searchKey(s).replace(/ /g, "");
}

// The query's words, each matched anywhere in the name with its spaces
// removed, so "stjohn" and "st john" both find "St. John Bosco".
const queryWords = (query) => searchKey(query).split(" ").filter(Boolean);

function matchesWords(words, name) {
  if (words.length === 0) return true;
  const key = compactKey(name);
  return words.every((w) => key.includes(w));
}

export function matchesQuery(query, name) {
  return matchesWords(queryWords(query), name);
}

export function filterLogos(logos, query) {
  const words = queryWords(query);
  return logos.filter((logo) => matchesWords(words, logo.name));
}

// A ?logo= value: hand-typed or old links still land on the right logo,
// but the exact link always wins, so two logos named alike stay reachable.
export function findLogo(logos, param) {
  if (param == null) return null;
  const raw = String(param);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const compact = compactKey(trimmed);
  const stages = [
    (logo) => logo.link === raw,
    (logo) => logo.name === raw,
    (logo) => logo.file === raw,
    (logo) => logo.name.toLowerCase() === lower,
    (logo) => logo.file.toLowerCase() === lower,
    (logo) => compact !== "" && compactKey(logo.name) === compact,
  ];
  for (const stage of stages) {
    const hit = logos.find(stage);
    if (hit) return hit;
  }
  return null;
}
