#!/usr/bin/env node
// Headless Chrome check of the web app's Prompts tab and the Games tab's
// Preview action, on a 390 px touch phone and a 1280 px desktop (spec
// 2026-09-30; the prompt selector and Final Score 2026-11-07). It serves
// web/dist (build it first: npm --prefix web run build), forwards GET
// /api/* to the live board (read-only; never /admin), finds suitable games
// in the live data, and checks:
//   - old Prompts storage deleted on load; forms blank; the checklist and
//     actions (Save/Share image on the phone, Copy image on the desktop)
//   - the selector: Game Preview | Final Score | Top 10, each its own deep
//     link, Game Preview selected on a bare ?page=prompts; one card shown
//     at a time; an option as a new history entry, Back (to the same
//     scroll spot) and Forward, the shown card's title taking focus when
//     the hidden one held it (focus on the selector staying); the deep
//     links to Final Score and Top 10 opening them directly, an unknown
//     prompt id showing Game Preview; a card not shown yet loading nothing
//     (its reference image, the share file, the picker's dates and lists),
//     Game Preview's picker starting on its first showing; each prompt's
//     form kept while another shows, and across a Games round trip, which
//     also keeps the prompt shown; a Preview from the board moving it to
//     Game Preview; Back to a Game Preview entry (its URL holding the
//     game's date) leaving the board on its own date; labels centered in
//     their boxes when larger text wraps one (phone); the current option
//     standing out in forced colors (high contrast)
//   - the Final Score card: its four fields; Copy disabled while any is
//     blank, the missing list naming it; a score keeping one number's
//     digits, typed or pasted, and text with two numbers left as pasted
//     and named missing; Copy from a scrolled box writing the FULL prompt,
//     checked against fixtures/final-score-prompt.txt with the values in
//     its fill-in brackets; Swap teams; the four-image checklist; the
//     reference image (thumbnail, the served file byte for byte,
//     Download); its actions; Shift+Tab to a control under the pinned
//     header scrolling it out from under it
//   - nothing written to localStorage or sessionStorage
//   - the picker opening on the first date with games; search narrowing
//     the list; a pick filling the form exactly as the board shows the game
//     (away = Team 1, the state it is ranked in, blanks for dashes, the
//     Pacific date and time); the URL carrying the pick; the preview box
//     following the filled values
//   - Swap teams; "#" dropped from rankings; required-field gating
//   - both preview boxes at a fixed max height, scrolling inside; Copy from
//     a scrolled box writing the FULL prompt (read back from the clipboard)
//   - Clear and Undo; nothing written to storage; no sideways scrolling;
//     typed values surviving a Games round trip
//   - Preview on every California card and row and every National card;
//     a row's Preview as a new history entry with focus on the card; Back
//     to the same scroll spot; Forward; a refresh refilling from the link
//   - the MaxPreps link on every California card and row and every
//     National card: the game's own URL, a new tab; the rows' arrow after
//     Copy and Preview, its 32 x 32 px tap area hit-tested (inside its row,
//     clear of the score and Preview), its keyboard focus ring drawn
//     inside it (Tab from Preview), and a real click in its outer half
//     opening a new tab at that URL (the page itself is never fetched);
//     games served without a usable URL (null, empty, relative,
//     javascript:) showing nothing there, rows keeping the slot so Copy
//     and Preview stay aligned
//   - deep links to a National game, a neutral site and a missing game
//   - final scores (spec 2026-11-07) with real finals: the worker's part for
//     them is played by scripts/ui-finals.mjs (finals read with the repo's
//     parser from a folder of saved schedule payloads, --payloads, or the
//     live lists' own; in-memory Final made marks; /api/finals/latest; a
//     scripted answer for each Fetch final press), so nothing is written to
//     the live board. On the latest date with finals: every card's and
//     row's score in the kickoff's place and its actions (Final after
//     Preview), a Final made box exactly where a final is, score changed on
//     exactly the games whose final changed after the box was checked;
//     Fetch final only on games that started without a final (none on a
//     future date; today only from kickoff), Fetching... with a second
//     press sending nothing, then every answer's label and tooltip (No
//     final yet, Deleted, "Try at <Pacific time>" for both limits and the
//     breaker, "Starts <Pacific time>" for a 409, Fetch failed for a
//     refusal, an unreachable MaxPreps and a dropped connection), and a
//     fetched final
//     replacing the button with its box and Final link, focus handed to
//     Final, announced, and back with the list after a reload; a row's
//     Final (its deep link, a new history entry, the form filled away
//     first, focus on the card's title, Back to the same scroll spot); the
//     National tab; a real forfeit's card ("Forfeit by") and a real tie
//     (planted and reported when the board has none); the Final Score
//     picker opening on the latest date with finals, every row's final,
//     Fetch final or kickoff, box and badge, a pick filling names and
//     scores as the board shows them, the selected game's box and badge,
//     Swap teams, unchecking and checking clearing score changed
//     everywhere, the forfeit's and the tie's notes, a pick without a final
//     and Fetch final there filling the scores in; a failed Final made
//     write put back with its message; two sessions (phone run) seeing each
//     other's Final made by the next poll; no sideways scrolling
// Screenshots land in the output folder.
//
// Usage: node scripts/ui-check.mjs [outDir] [apiOrigin] [--payloads <dir>]
// Exits non-zero when a check fails. A check needing a kind of game the
// board has none of (off season) is reported as SKIP, each on its own line.
// UI_CHECK_ONLY=prompts or =finals runs only that half.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { FinalsStub, readPayloads } from "./ui-finals.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "web", "dist");
// --payloads <dir> takes the finals from a folder of schedule payloads (see
// scripts/ui-finals.mjs); the other arguments are positional.
const argv = process.argv.slice(2);
const flagAt = argv.indexOf("--payloads");
const PAYLOADS = flagAt >= 0 ? resolve(argv[flagAt + 1]) : null;
const args = flagAt >= 0 ? argv.filter((_, i) => i !== flagAt && i !== flagAt + 1) : argv;
const OUT = resolve(args[0] ?? mkdtempSync(join(tmpdir(), "hs-slate-ui-check-")));
const API = args[1] ?? "https://hs-slate.aaronbernstein2005.workers.dev";
mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------------------
// The site under test: web/dist with the Worker's SPA fallback, /api proxied.

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg" };
const apiCache = new Map();
async function api(pathAndQuery) {
  if (!apiCache.has(pathAndQuery)) {
    const r = await fetch(API + pathAndQuery);
    apiCache.set(pathAndQuery, { status: r.status, type: r.headers.get("content-type") ?? "application/json", body: Buffer.from(await r.arrayBuffer()) });
  }
  return apiCache.get(pathAndQuery);
}
// Games served without a usable MaxPreps URL, for the no-URL checks:
// contest id -> the boxUrl sent instead. Empty otherwise.
const noUrl = new Map();
// The worker's part for final scores (spec 2026-11-07, scripts/ui-finals.mjs):
// each list's finals, kickoffs and Final made marks, and the finals
// endpoints, answered here so nothing is ever written to the live board.
const ET = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(Date.now());
const stub = new FinalsStub(PAYLOADS ? readPayloads(PAYLOADS, ET) : null);
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://local");
    if (url.pathname.startsWith("/api/")) {
      if (await stub.handle(req, res, url)) return;
      if (req.method !== "GET") return res.writeHead(405).end();
      const c = await api(url.pathname + url.search);
      let body = c.body;
      if (url.pathname === "/api/games" && c.status === 200) {
        const list = JSON.parse(body.toString("utf8"));
        for (const g of list.games ?? []) if (noUrl.has(g.contestId)) g.boxUrl = noUrl.get(g.contestId);
        stub.inject(list.games ?? []);
        body = Buffer.from(JSON.stringify(list));
      }
      res.writeHead(c.status, { "content-type": c.type, "cache-control": "no-store" });
      return res.end(body);
    }
    let file = join(DIST, normalize(decodeURIComponent(url.pathname)));
    const rel = relative(DIST, file);
    // Only files inside web/dist; anything else (and every route) is the SPA.
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) file = join(DIST, "index.html");
    try {
      if (statSync(file).isDirectory()) file = join(DIST, "index.html");
    } catch {
      file = join(DIST, "index.html");
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(file));
  } catch (err) {
    res.writeHead(500).end(String(err));
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const json = async (p) => JSON.parse((await api(p)).body.toString("utf8"));

// ---------------------------------------------------------------------------
// Games to test with, found in the live data.

const PT = "America/Los_Angeles";
const ptDate = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: PT }).format(ms);
const todayPt = ptDate(Date.now());
const addDays = (d, n) => {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day + n)).toISOString().slice(0, 10);
};
const counts = await json(`/api/dates?from=${todayPt}&to=${addDays(todayPt, 120)}`);
const has = (d) => (counts.ca?.[d] ?? 0) + (counts.natl?.[d] ?? 0) > 0;
const gameDays = [...new Set([...Object.keys(counts.ca ?? {}), ...Object.keys(counts.natl ?? {})])].filter((d) => d >= todayPt && has(d)).sort();
const pickerStart = gameDays[0] ?? todayPt;
const loadedDays = gameDays.slice(0, 12);
// The busiest of those dates (most California games): its list has rows.
const busy = [...loadedDays].sort((a, b) => (counts.ca?.[b] ?? 0) - (counts.ca?.[a] ?? 0) || a.localeCompare(b))[0] ?? null;
const lists = {};
for (const d of loadedDays) {
  for (const s of ["ca", "natl"]) lists[`${s}|${d}`] = (await json(`/api/games?date=${d}&scope=${s}`)).games ?? [];
}
const all = (scope) => Object.entries(lists).filter(([k]) => k.startsWith(`${scope}|`)).flatMap(([, g]) => g);
const caIds = new Set(all("ca").map((g) => g.contestId));
const niaaSide = (t) => t.homeState === "CA" && t.state && t.state !== "CA";
const niaa = all("ca").find((g) => niaaSide(g.away) || niaaSide(g.home));
const neutral = [...all("ca"), ...all("natl")].find((g) => g.neutral);
const ranked = (g) => g.away.natlRank != null || g.home.natlRank != null;
const national = all("natl").find((g) => !caIds.has(g.contestId) && ranked(g)) ?? all("natl").find(ranked);
const busyCa = busy ? lists[`ca|${busy}`] ?? [] : [];
const rowGame = busyCa.length > 11 ? busyCa[Math.min(40, busyCa.length - 1)] : null;
const natlDay = loadedDays.find((d) => (lists[`natl|${d}`] ?? []).length > 0) ?? null;

// Finals to test with (spec 2026-11-07): the lists as the site gets them,
// with the stub's finals and kickoffs. Reading a list also tells the stub
// its games, which /api/finals/latest, the marks and the presses need, so
// the last two weeks' lists are read before anything else.
const served = async (date, scope) => {
  const r = await api(`/api/games?date=${date}&scope=${scope}`);
  const games = r.status === 200 ? (JSON.parse(r.body.toString("utf8")).games ?? []) : [];
  stub.inject(games);
  return games;
};
for (const games of Object.values(lists)) stub.inject(games);
const pastCounts = await json(`/api/dates?from=${addDays(todayPt, -14)}&to=${todayPt}`);
const pastDays = [...new Set([...Object.keys(pastCounts.ca ?? {}), ...Object.keys(pastCounts.natl ?? {})])].filter((d) => d <= todayPt).sort();
const past = {};
for (const d of pastDays) for (const s of ["ca", "natl"]) past[`${s}|${d}`] = await served(d, s);
// The latest date with a final: the board's finals checks run on it, and
// the Final Score picker must open on it.
const finalDay = stub.latest(todayPt);
const finalCa = finalDay ? past[`ca|${finalDay}`] : [];
const finalNatl = finalDay ? past[`natl|${finalDay}`] : [];
const startedMs = (g) => Date.parse(g.startsAt);
// A real forfeit and a real tie on the board: the latest of each, from the
// recent lists, or (a tie is rare) from any date the payloads have one on.
// Either kind missing is planted on a game with a final and reported.
const kindOf = (pred, lists) => {
  for (const [k, games] of Object.entries(lists).sort(([a], [b]) => b.slice(-10).localeCompare(a.slice(-10)) || a.localeCompare(b))) {
    const g = games.find((x) => x.final && pred(x.final));
    if (g) return { g, scope: k.slice(0, k.indexOf("|")) };
  }
  return null;
};
const isForfeit = (f) => f.forfeit !== null;
const isTie = (f) => f.winner === null;
let forfeitPick = kindOf(isForfeit, { [`ca|${finalDay}`]: finalCa }) ?? kindOf(isForfeit, past);
let tiePick = kindOf(isTie, past);
if (!tiePick && stub.payloads) {
  const tieDays = [...new Set([...stub.payloads.finals].filter(([, f]) => f.winnerId === null).map(([id]) => stub.payloads.dates.get(id)).filter(Boolean))].sort().reverse();
  for (const d of tieDays.slice(0, 12)) {
    const found = {};
    for (const s of ["ca", "natl"]) found[`${s}|${d}`] = await served(d, s);
    tiePick = kindOf(isTie, found);
    if (tiePick) break;
  }
}
// Planted finals stay through every stub reset (a check's own state does not).
const planted = [];
const plant = (games, final, why) => {
  const g = games.find((x) => x.final && !x.final.forfeit && x.final.winner !== null) ?? games.find((x) => x.final);
  if (!g) return null;
  stub.plant(g, final);
  stub.inject([g]);
  planted.push(`${why}: ${g.away.name} at ${g.home.name} (${g.contestId})`);
  return { g, scope: "ca" };
};
if (!forfeitPick && finalCa.length > 12) forfeitPick = plant(finalCa.slice(12), { away: 0, home: 2, winner: "home", forfeit: "away" }, "no forfeit on the board, planted one");
if (!tiePick && finalCa.length > 13) tiePick = plant(finalCa.slice(13), { away: 21, home: 21, winner: null, forfeit: null }, "no tie on the board, planted one");

// What the form must hold for a game: exactly what the board shows. This
// oracle is written independently of web/src/gamePrefill.ts.
const STATES = "AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|DC District of Columbia|FL Florida|GA Georgia|HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming";
const STATE = Object.fromEntries(STATES.split("|").map((s) => [s.slice(0, 2), s.slice(3)]));
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const tba = (g) => /T00:00(:00)?$/.test(g.kickoffLocal);
function expected(g) {
  const side = (t) => ({
    Name: t.name,
    Record: t.record ?? "",
    State: t.state ? (STATE[t.state] ?? "") : "",
    StateRank: t.stateRank != null && t.state ? String(t.stateRank) : "",
    NatlRank: t.natlRank != null ? String(t.natlRank) : "",
  });
  const day = tba(g) ? g.dateLocal : ptDate(Date.parse(g.kickoffEt));
  const [, m, d] = day.split("-").map(Number);
  const time = tba(g)
    ? ""
    : `${new Intl.DateTimeFormat("en-US", { timeZone: PT, hour: "numeric", minute: "2-digit" }).format(Date.parse(g.kickoffEt)).replace(/\s/g, " ")} PT`;
  const out = { gameDate: `${MONTHS[m - 1]} ${d}`, gameTime: time };
  for (const [n, t] of [[1, g.away], [2, g.home]]) for (const [f, v] of Object.entries(side(t))) out[`team${n}${f}`] = v;
  return out;
}
const mismatches = (v, g) => Object.entries(expected(g)).filter(([k, want]) => v[k] !== want).map(([k, want]) => `${k}: ${JSON.stringify(v[k])} != ${JSON.stringify(want)}`);

// ---------------------------------------------------------------------------

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: ok === null ? null : !!ok, detail });
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  console.log(`${tag} ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};
const OLD_KEYS = ["hs-slate.prompt.top10-california.draft", "hs-slate.prompt.top10-california.saved"];
const FIELDS = ["Name", "Record", "State", "StateRank", "NatlRank"];

// The Prompts selector's options in order (spec 2026-11-07), each with its
// card's id and the card's title, which also names the page.
const PROMPT_TABS = [
  ["game-preview", "Game Preview", "Game Preview"],
  ["final-score", "Final Score", "Final Score"],
  ["top10-california", "Top 10", "Top 10 California"],
];
const CARDS = PROMPT_TABS.map(([id]) => id);
const LABEL = Object.fromEntries(PROMPT_TABS.map(([id, label]) => [id, label]));
const TITLE = Object.fromEntries(PROMPT_TABS.map(([id, , title]) => [id, title]));
const DOT = ` ${String.fromCharCode(0xb7)} `;
// Each card's reference image, and Game Preview's picker's first lookup
// (the dates with games from today, 120 days on).
const IMAGE = {
  "game-preview": "/prompts/game-preview-reference.png",
  "final-score": "/prompts/final-score-reference.png",
  "top10-california": "/prompts/top10-reference.jpg",
};
const PICKER_LOOKUP = `/api/dates?from=${todayPt}&to=${addDays(todayPt, 120)}`;

// The Final Score prompt as Aaron supplied it (fixtures/final-score-prompt.txt
// is a byte copy), less its closing newline, and its reference image.
const FINAL_SOURCE = readFileSync(join(ROOT, "fixtures", "final-score-prompt.txt"), "utf8").replace(/\r\n/g, "\n").replace(/\n$/, "");
const FINAL_PNG = readFileSync(join(ROOT, "web", "public", "prompts", "final-score-reference.png"));
const FINAL_PNG_SHA = createHash("sha256").update(FINAL_PNG).digest("hex");
const FINAL_SRC = "/prompts/final-score-reference.png";
const FINAL_FIELDS = [["team1Name", "Team 1 name"], ["team1Score", "Team 1 score"], ["team2Name", "Team 2 name"], ["team2Score", "Team 2 score"]];
const FINAL_CHECKLIST = ["IMAGE 1: Reference photo.", "IMAGE 2: Photo of the winner.", "IMAGE 3: Team 1 (left) logo.", "IMAGE 4: Team 2 (right) logo."];
// What Copy must write for the Final Score values v, written apart from
// web/src/promptKit.ts: the source with the empty "[]" under each label
// holding its value. Null unless all four were found.
function finalPrompt(v) {
  let n = 0;
  const text = FINAL_SOURCE.replace(/^TEAM ([12]) (NAME|SCORE):\n\[\]$/gm, (_, t, what) => {
    n++;
    return `TEAM ${t} ${what}:\n[${v[`team${t}${what === "NAME" ? "Name" : "Score"}`]}]`;
  });
  return n === 4 ? text : null;
}
// The fill-in section of a Final Score prompt (its 11 lines), and what it
// must read for the values v.
const fillIn = (text) => {
  const lines = text.split("\n");
  const i = lines.indexOf("TEAM 1: LEFT SIDE");
  return i < 0 ? null : lines.slice(i, i + 11);
};
const fillInWant = (v) => ["TEAM 1: LEFT SIDE", "TEAM 1 NAME:", `[${v.team1Name}]`, "TEAM 1 SCORE:", `[${v.team1Score}]`, "", "TEAM 2: RIGHT SIDE", "TEAM 2 NAME:", `[${v.team2Name}]`, "TEAM 2 SCORE:", `[${v.team2Score}]`];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function run(mode) {
  // No Final made marks or fetched finals left from the mode before.
  stub.reset();
  const browser = await launch();
  try {
    await browser.send("Browser.grantPermissions", { origin: BASE, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    const page = await browser.newPage();
    await page.init();
    if (mode === "phone") await page.phone();
    else await page.desktop();
    const T = (n) => `${mode}: ${n}`;
    const ev = (js) => page.eval(js);
    const waitFor = async (js, ms = 20000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try {
          if (await ev(js)) return true;
        } catch {}
        await sleep(100);
      }
      return false;
    };
    // Without a card, a field's first match: Game Preview's for the keys it
    // shares with Final Score (team1Name, team2Name), its card coming first.
    const val = (key, card) => ev(`document.querySelector('${card ? `#${card}-card ` : ""}[data-field="${key}"]')?.value ?? null`);
    const vals = (card = "game-preview") =>
      ev(`Object.fromEntries([...document.querySelectorAll('#${card}-card input[data-field]')].map((i) => [i.dataset.field, i.value]))`);
    const pageTab = () => ev(`[...document.querySelectorAll('[aria-label="Page"] button')].find((b) => b.getAttribute("aria-pressed") === "true").textContent`);
    const gpBox = `document.getElementById("game-preview-preview-box")`;
    const noOverflow = () => ev(`document.documentElement.scrollWidth <= window.innerWidth`);
    const readClip = async () => (await ev(`navigator.clipboard.readText()`)).replace(/\r\n/g, "\n");
    const picker = `document.querySelector("#game-preview-card fieldset")`;
    const pickerReady = () => waitFor(`!${picker}.innerText.includes("Loading games")`);
    const rowSel = `#game-preview-card fieldset button[data-row]`;
    const copyBtn = (card) => `#${card}-card section[aria-label=Actions] button`;
    const setPickerDate = (d) =>
      ev(`(() => { const el = ${picker}.querySelector("input[type=date]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(d)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    const maxPx = mode === "phone" ? 416 : 640;
    const boxCheck = async (card) => {
      const b = await ev(`(() => { const b = document.getElementById("${card}-preview-box"); const cs = getComputedStyle(b); return { overflowY: cs.overflowY, maxH: parseFloat(cs.maxHeight), client: b.clientHeight, scroll: b.scrollHeight }; })()`);
      check(T(`${card} preview: fixed ${maxPx} px max height, scrolls inside`), b.overflowY === "auto" && b.maxH === maxPx && b.client > 0 && b.client <= maxPx && b.scroll > b.client, b);
    };

    // The Prompts selector and what it shows: the URL's prompt (and game
    // and date), the current option, the cards in view (all stay mounted,
    // the others hidden), the scroll spot, the history length and where
    // keyboard focus is (an id, or a selector option's label).
    const NAV = `nav[aria-label="Prompt"]`;
    const shownJs = (id) => `document.getElementById(${JSON.stringify(`${id}-card`)})?.getClientRects().length > 0`;
    const promptState = () =>
      ev(`(() => {
        const p = new URLSearchParams(location.search);
        const nav = document.querySelector(${JSON.stringify(NAV)});
        const a = document.activeElement;
        return {
          prompt: p.get("prompt"),
          game: p.get("game"),
          date: p.get("date"),
          focus: a && nav?.contains(a) ? "option " + a.textContent.trim() : (a?.id || a?.tagName || null),
          nav: !!nav && nav.getClientRects().length > 0,
          options: nav ? [...nav.querySelectorAll("a")].map((a) => ({ text: a.textContent.trim(), href: a.getAttribute("href"), current: a.getAttribute("aria-current") })) : [],
          mounted: [...document.querySelectorAll('article[id$="-card"]')].map((a) => a.id),
          cards: ${JSON.stringify(CARDS)}.filter((id) => document.getElementById(id + "-card")?.getClientRects().length > 0),
          y: Math.round(scrollY),
          len: history.length,
          title: document.title,
        };
      })()`);
    // Only card id in view, its option the one current, the selector shown.
    const showing = (s, id) =>
      s.nav && s.cards.length === 1 && s.cards[0] === id && same(s.options.filter((o) => o.current === "page").map((o) => o.text), [LABEL[id]]);
    // A real tap (phone) or click (desktop) on a selector option where it
    // is: the header is pinned, so nothing scrolls first (page.click would
    // scroll the page to center the option).
    const choose = async (id) => {
      const pt = await ev(`(() => { const a = [...document.querySelectorAll(${JSON.stringify(`${NAV} a`)})].find((x) => x.textContent.trim() === ${JSON.stringify(LABEL[id])}); if (!a) return null; const r = a.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (!pt) throw new Error(`no selector option ${LABEL[id]}`);
      if (mode === "phone") {
        for (const type of ["touchStart", "touchEnd"]) await page.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [pt] });
      } else {
        for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      }
      await waitFor(shownJs(id), 5000);
      // Past the URL's debounced write.
      await sleep(400);
    };
    // A shot of one element (the pinned header) at the top of the page.
    const shotOf = async (sel, path) => {
      await ev(`window.scrollTo(0, 0), true`);
      await sleep(150);
      const r = await ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
      const { data } = await page.send("Page.captureScreenshot", { format: "png", clip: { ...r, scale: 1 } });
      writeFileSync(path, Buffer.from(data, "base64"));
    };
    // What this page load has fetched from the site (its resource timing:
    // images and fetch calls), as paths with their queries.
    const requested = () =>
      ev(`performance.getEntriesByType("resource").map((e) => new URL(e.name)).filter((u) => u.origin === location.origin).map((u) => u.pathname + u.search)`);
    const storage = () => ev(`({ local: Object.keys(localStorage).sort(), session: Object.keys(sessionStorage) })`);
    // This run sets "unrelated.key" itself (the cleanup check); the app
    // writes nothing.
    const storageOk = (s) => same(s.local, ["unrelated.key"]) && s.session.length === 0;

    // The Final Score card's fields, Copy and missing list.
    const fs = (key) => `#final-score-card [data-field="${key}"]`;
    const fsGate = () =>
      ev(`(() => ({ disabled: document.querySelector(${JSON.stringify(copyBtn("final-score"))}).disabled, label: document.querySelector(${JSON.stringify(copyBtn("final-score"))}).textContent.trim(), missing: document.getElementById("final-score-missing").textContent, invalid: [...document.querySelectorAll("#final-score-card input[aria-invalid=true]")].map((i) => i.dataset.field) }))()`);
    const fsBox = `document.getElementById("final-score-preview-box")`;

    // Old storage goes on load; forms start blank; the card's parts.
    await page.goto(`${BASE}/?page=prompts`);
    await ev(`(() => { localStorage.setItem(${JSON.stringify(OLD_KEYS[0])}, JSON.stringify({ week: "5", team1: "Old Team" })); localStorage.setItem(${JSON.stringify(OLD_KEYS[1])}, "{}"); localStorage.setItem("unrelated.key", "keep"); return true; })()`);
    await page.goto(`${BASE}/?page=prompts`);
    const store = await ev(`({ old: Object.keys(localStorage).filter((k) => k.startsWith("hs-slate.prompt.")), other: localStorage.getItem("unrelated.key") })`);
    check(T("old Prompts storage deleted on load, other keys kept"), store.old.length === 0 && store.other === "keep", store);
    check(T("forms start blank (the old draft is not restored)"), (await val("week")) === "" && (await val("team1")) === "" && (await val("team1Name", "game-preview")) === "" && (await val("team1Name", "final-score")) === "");
    check(T("no Fill last week button, draft note or storage footer"), !/Fill last week|saved on this device|Drafts and saved lists/i.test(await ev(`document.body.innerText`)));

    // The selector (spec 2026-11-07): one prompt at a time, Game Preview
    // first and shown on a bare ?page=prompts.
    const s0 = await promptState();
    check(T("the selector shows Game Preview, Final Score, Top 10, in order, each option its prompt's deep link"), s0.options.map((o) => o.text).join("|") === "Game Preview|Final Score|Top 10" && s0.options.every((o, i) => o.href === `?page=prompts&prompt=${CARDS[i]}`), s0.options);
    check(T("?page=prompts shows Game Preview, selected, and only its card (all three mounted)"), showing(s0, "game-preview") && same(s0.mounted, CARDS.map((id) => `${id}-card`)), s0);
    if (mode === "phone") await shotOf("header", join(OUT, "phone-prompts-selector.png"));

    // The options' labels: one line each at the normal text size; larger
    // text (125%, phone) wraps "Game Preview", and every label stays
    // centered in boxes that all grow alike.
    const labels = () =>
      ev(`[...document.querySelectorAll(${JSON.stringify(`${NAV} a`)})].map((a) => { const b = a.getBoundingClientRect(); const r = document.createRange(); r.selectNodeContents(a); const t = r.getBoundingClientRect(); return { text: a.textContent.trim(), lines: r.getClientRects().length, h: Math.round(b.height), off: Math.round(t.top - b.top - (b.bottom - t.bottom)) }; })`);
    const centered = (ls) => new Set(ls.map((l) => l.h)).size === 1 && ls.every((l) => Math.abs(l.off) <= 1);
    const normal = await labels();
    if (mode === "phone") {
      await ev(`document.documentElement.style.fontSize = "20px", true`);
      await sleep(200);
      const large = await labels();
      await shotOf(NAV, join(OUT, "phone-prompts-selector-text-125.png"));
      await ev(`document.documentElement.style.fontSize = "", true`);
      await sleep(200);
      check(T("the selector's labels: one line each, centered; at 125% text \"Game Preview\" wraps and every label stays centered in boxes of one height"), normal.every((l) => l.lines === 1) && centered(normal) && large.some((l) => l.lines === 2) && centered(large), { normal, large });
    } else check(T("the selector's labels: one line each, centered"), normal.every((l) => l.lines === 1) && centered(normal), normal);

    // Forced colors (Windows high contrast) drop the amber fill: the current
    // option takes the system highlight, so it still stands out.
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
    await sleep(200);
    const hc = await ev(`[...document.querySelectorAll(${JSON.stringify(`${NAV} a`)})].map((a) => { const cs = getComputedStyle(a); return { text: a.textContent.trim(), current: a.getAttribute("aria-current") === "page", bg: cs.backgroundColor, color: cs.color, border: cs.borderTopColor }; })`);
    await shotOf("header", join(OUT, `${mode}-prompts-selector-forced-colors.png`));
    await page.send("Emulation.setEmulatedMedia", { media: "", features: [] });
    await sleep(200);
    const hcCur = hc.filter((o) => o.current);
    check(T("forced colors (high contrast): the current option stands out in the system highlight, its label legible"), hcCur.length === 1 && hc.every((o) => o.current || o.bg !== hcCur[0].bg) && hcCur[0].bg !== hcCur[0].color && hcCur[0].border === hcCur[0].bg, hc);
    const checklist = await ev(`[...document.querySelectorAll("#game-preview-card ol li")].map((li) => li.innerText.replace(/\\s+/g, " ").trim())`);
    check(T("the five-image checklist, in order"), checklist.length === 5 && checklist[0] === "IMAGE 1: Reference photo. The reference photo for the original graphic we want to recreate." && checklist[4] === "IMAGE 5: Team 2 logo. The official logo beneath Team 2's name on the RIGHT side.", checklist);
    const actions = await ev(`[...document.querySelectorAll("#game-preview-card section[aria-label=Actions] button, #game-preview-card section[aria-label=Actions] a")].map((b) => b.textContent.trim())`);
    const deviceOk = mode === "phone" ? actions.includes("Save/Share image") && !actions.includes("Copy image") : actions.includes("Copy image") && !actions.includes("Save/Share image");
    check(T(`actions: Copy prompt, Download reference image, ${mode === "phone" ? "Save/Share image" : "Copy image"}`), actions.includes("Copy prompt") && actions.includes("Download reference image") && deviceOk, actions);
    check(T("reference thumbnail loads"), await waitFor(`(() => { const i = document.querySelector("#game-preview-card img"); return i.complete && i.naturalWidth > 0 && i.getAttribute("src") === "/prompts/game-preview-reference.png"; })()`, 10000));
    // The cards not shown fetch nothing yet: no thumbnail, no share file.
    const r0 = await requested();
    check(T("the hidden cards (Final Score, Top 10) fetch no reference image"), r0.includes(IMAGE["game-preview"]) && !r0.includes(IMAGE["final-score"]) && !r0.includes(IMAGE["top10-california"]), r0.filter((p) => p.startsWith("/prompts/")));
    check(T("Copy disabled on a blank form, the missing fields listed"), await ev(`(() => { const b = document.querySelector(${JSON.stringify(copyBtn("game-preview"))}); const m = document.getElementById("game-preview-missing").textContent; return b.disabled && m.includes("Team 1 name") && m.includes("Game time") && !m.includes("national"); })()`));

    // The picker opens on today, or the next date with games.
    await pickerReady();
    const opened = await ev(`${picker}.querySelector("input[type=date]").value`);
    check(T(`the picker opens on the first date with games (${pickerStart})`), opened === pickerStart, { opened, today: todayPt });

    // Search and pick a game (an NIAA school's when the board has one).
    const target = niaa ?? rowGame;
    if (!target) {
      for (const n of ["search narrows the list", "pick fills the form as the board shows it", "the URL carries the pick", "the preview box follows the filled values"]) check(T(n), null, "no games on the board");
    } else {
      await setPickerDate(target.dateLocal);
      await pickerReady();
      const heads = await ev(`[...${picker}.querySelectorAll("h4")].map((h) => h.textContent)`);
      check(T("the date lists its California and National games"), heads.some((h) => h.startsWith("California")), heads);
      const before = await ev(`document.querySelectorAll(${JSON.stringify(rowSel)}).length`);
      await page.type(`#game-preview-card input[type=search]`, target.away.name);
      await sleep(200);
      const found = await ev(`[...document.querySelectorAll(${JSON.stringify(rowSel)})].map((b) => b.textContent)`);
      const q = target.away.name.toLowerCase();
      check(T("search narrows the list to games of that team"), found.length >= 1 && found.length < before && found.every((t) => t.toLowerCase().includes(q)), { before, after: found.length });
      await ev(`[...document.querySelectorAll(${JSON.stringify(rowSel)})].find((b) => b.textContent.startsWith(${JSON.stringify(`${target.away.name} `)}) && b.textContent.includes(${JSON.stringify(target.home.name)})).setAttribute("data-target", "1"), true`);
      await page.click(`${rowSel}[data-target]`);
      await waitFor(`document.querySelector('[data-field="team1Name"]').value !== ""`);
      const v = await vals();
      const bad = mismatches(v, target);
      check(T(`pick fills the form as the board shows ${target.away.name} at ${target.home.name}`), bad.length === 0, bad.length ? bad : v);
      if (niaa) {
        const side = niaaSide(target.away) ? 1 : 2;
        check(T("an NIAA school gets the state it is ranked in"), v[`team${side}State`] === STATE[(side === 1 ? target.away : target.home).state], v[`team${side}State`]);
      } else check(T("an NIAA school gets the state it is ranked in"), null, "no NIAA game on the board");
      await sleep(300);
      const url = await ev(`location.search`);
      check(T("the URL carries the pick"), url.includes("page=prompts") && url.includes("prompt=game-preview") && url.includes(`game=${target.contestId}`) && url.includes(`date=${target.dateLocal}`), url);
      const pv = await ev(`${gpBox}.textContent`);
      check(T("preview: values in brackets, Images 1-5, Team Colors, #[-] for a blank national"), pv.includes(`**Team Name:** [${target.away.name}]`) && pv.includes("Images 1-5,") && pv.includes("**Team Colors:** Take each team's primary and secondary colors from its supplied logo.") && (v.team1NatlRank !== "" || pv.includes("**MaxPreps National Ranking:** #[-]")));
      const box = await ev(`(() => { const b = ${gpBox}; const r = b.getBoundingClientRect(); const m = b.querySelector("mark"); const mr = m.getBoundingClientRect(); return { scrollTop: b.scrollTop, markVisible: mr.top >= r.top && mr.bottom <= r.bottom }; })()`);
      check(T("the preview box follows the filled values"), box.scrollTop > 1000 && box.markVisible, box);
    }

    // Complete the form by hand where the board left blanks (or no game).
    const typed = { team1Name: "Left High", team1Record: "4-0", team1State: "California", team1StateRank: "5", team2Name: "Right High", team2Record: "3-1", team2State: "Nevada", team2StateRank: "2", gameDate: "October 2", gameTime: "7:00 PM PT" };
    for (const [k, x] of Object.entries(typed)) if (!(await val(k))) await page.type(`[data-field="${k}"]`, x);
    await page.type(`[data-field="team1NatlRank"]`, "20");
    const v0 = await vals();
    await page.click(`#game-preview-card button[aria-label="Swap teams"]`);
    const s = await vals();
    const swapped = FIELDS.every((f) => s[`team1${f}`] === v0[`team2${f}`] && s[`team2${f}`] === v0[`team1${f}`]) && s.gameDate === v0.gameDate && s.gameTime === v0.gameTime;
    await page.click(`#game-preview-card button[aria-label="Swap teams"]`);
    const back = await vals();
    check(T("Swap teams trades all five team fields, and back"), swapped && JSON.stringify(back) === JSON.stringify(v0), { v0, s });
    await page.type(`[data-field="team1StateRank"]`, "#12");
    await page.type(`[data-field="team2NatlRank"]`, "##7");
    const pv2 = await ev(`${gpBox}.textContent`);
    check(T("a typed # is dropped (#[12], #[7], never #[#)"), pv2.includes("#[12]") && pv2.includes("#[7]") && !pv2.includes("#[#"));
    const name1 = await val("team1Name");
    await page.type(`[data-field="team1Name"]`, "");
    const gate = await ev(`(() => ({ disabled: document.querySelector(${JSON.stringify(copyBtn("game-preview"))}).disabled, missing: document.getElementById("game-preview-missing").textContent, invalid: [...document.querySelectorAll("#game-preview-card input[aria-invalid=true]")].map((i) => i.dataset.field) }))()`);
    check(T("a cleared required field disables Copy and is marked"), gate.disabled && gate.missing === "Missing: Team 1 name" && gate.invalid.join() === "team1Name", gate);
    await page.type(`[data-field="team1Name"]`, name1);

    // Fixed-height boxes (each checked while its card shows); Copy from a
    // scrolled box writes everything.
    await boxCheck("game-preview");
    const scrolled = await ev(`(() => { const b = ${gpBox}; b.scrollTop = Math.floor(b.scrollHeight / 2); return b.scrollTop; })()`);
    await page.click(copyBtn("game-preview"));
    await sleep(300);
    const clip = await readClip();
    const full = await ev(`${gpBox}.textContent`);
    check(T("Copy from a scrolled preview writes the FULL Game Preview prompt"), scrolled > 1000 && clip === full && clip.startsWith("@Create image\n\n# MASTER PROMPT") && clip.endsWith("game date/time, and team colors were replaced.") && clip.includes(`**Team Name:** [${name1}]`), { scrolled, clip: clip.length, full: full.length });
    await page.shot(join(OUT, `${mode}-prompts-filled.png`));

    // The selector: Final Score as a new history entry, only its card, at
    // the top of the page; Back to Game Preview where it was, and Forward.
    const gpTyped = await vals();
    await ev(`window.scrollTo(0, 500), true`);
    await sleep(200);
    const s1 = await promptState();
    await choose("final-score");
    const s2 = await promptState();
    check(T("choosing Final Score shows only its card, as a new history entry with prompt=final-score, at the top"), showing(s2, "final-score") && s2.prompt === "final-score" && s2.game === null && s2.len === s1.len + 1 && s2.y === 0, { before: s1, after: s2 });
    // Back with focus in Final Score's form, which Back hides: the title of
    // the card shown takes focus (the scroll spot unchanged by it).
    await ev(`document.querySelector('#final-score-card [data-field="team1Name"]').focus({ preventScroll: true }), true`);
    await ev(`history.back(), true`);
    await waitFor(shownJs("game-preview"), 5000);
    await sleep(500);
    const s3 = await promptState();
    check(T("Back returns to Game Preview at the same scroll spot, its form and pick kept"), showing(s3, "game-preview") && s3.prompt === "game-preview" && s3.game === (target?.contestId ?? null) && s1.y > 0 && Math.abs(s3.y - s1.y) <= 2 && same(await vals(), gpTyped), { after: s3, y: s1.y });
    await ev(`history.forward(), true`);
    await waitFor(shownJs("final-score"), 5000);
    await sleep(500);
    const s4 = await promptState();
    check(T("Forward returns to Final Score"), showing(s4, "final-score") && s4.prompt === "final-score" && s4.game === null && s4.len === s2.len, s4);
    // Focus on a selector option stays there across Back (and Forward).
    await ev(`[...document.querySelectorAll(${JSON.stringify(`${NAV} a`)})].find((a) => a.textContent.trim() === "Top 10").focus(), true`);
    await ev(`history.back(), true`);
    await waitFor(shownJs("game-preview"), 5000);
    await sleep(400);
    const s3b = await promptState();
    await ev(`history.forward(), true`);
    await waitFor(shownJs("final-score"), 5000);
    await sleep(400);
    const s4b = await promptState();
    check(T("Back and Forward hiding the card that holds focus move it to the shown card's title; focus on the selector stays"), s3.focus === "game-preview-title" && s4.focus === "final-score-title" && showing(s3b, "game-preview") && s3b.focus === "option Top 10" && showing(s4b, "final-score") && s4b.focus === "option Top 10", { back: s3.focus, forward: s4.focus, onOption: [s3b.focus, s4b.focus] });

    // The Final Score card (spec 2026-11-07): each side's name and score,
    // all four required.
    const fsFields = await ev(`[...document.querySelectorAll("#final-score-card input[data-field]")].map((i) => ({ key: i.dataset.field, label: i.getAttribute("aria-label"), required: i.getAttribute("aria-required"), mode: i.inputMode, value: i.value }))`);
    const fsLegends = await ev(`[...document.querySelectorAll("#final-score-card legend")].map((l) => l.textContent.replace(/\\s+/g, " ").trim())`);
    // Its picker's "Select a game" comes first (spec 2026-11-07), then the
    // two teams.
    check(T("Final Score: its picker, then four required fields, Team 1 (left side) then Team 2 (right side), the scores on the numeric keypad"), same(fsFields.map((f) => [f.key, f.label]), FINAL_FIELDS) && fsFields.every((f) => f.required === "true" && f.value === "") && fsFields.map((f) => f.mode).join() === ",numeric,,numeric" && same(fsLegends.slice(0, 3), ["Select a game fills the form", "Team 1 left side", "Team 2 right side"]), { fsFields, fsLegends });
    const g0 = await fsGate();
    check(T("Final Score: Copy disabled on a blank form, all four listed missing"), g0.disabled && g0.missing === `Missing: ${FINAL_FIELDS.map(([, l]) => l).join(DOT)}` && g0.invalid.length === 0, g0);
    const fsList = await ev(`[...document.querySelectorAll("#final-score-card ol li")].map((li) => li.innerText.replace(/\\s+/g, " ").trim())`);
    check(T("Final Score: the four-image checklist, in order"), same(fsList, FINAL_CHECKLIST), fsList);
    if (mode === "phone") await waitFor(`[...document.querySelectorAll("#final-score-card section[aria-label=Actions] button")].some((b) => b.textContent.trim() === "Save/Share image")`, 10000);
    const fsActions = await ev(`[...document.querySelectorAll("#final-score-card section[aria-label=Actions] button, #final-score-card section[aria-label=Actions] a")].map((b) => b.textContent.trim())`);
    const fsDevice = mode === "phone" ? fsActions.includes("Save/Share image") && !fsActions.includes("Copy image") : fsActions.includes("Copy image") && !fsActions.includes("Save/Share image");
    check(T(`Final Score actions: Copy prompt, Download reference image, ${mode === "phone" ? "Save/Share image" : "Copy image"}`), fsActions.includes("Copy prompt") && fsActions.includes("Download reference image") && fsDevice, fsActions);
    await waitFor(`(() => { const i = document.querySelector("#final-score-card img"); return i.complete && i.naturalWidth > 0; })()`, 10000);
    const thumb = await ev(`(() => { const i = document.querySelector("#final-score-card img"); const a = i.closest("a"); return { src: i.getAttribute("src"), w: i.naturalWidth, h: i.naturalHeight, shown: i.getClientRects().length > 0, href: a?.getAttribute("href"), target: a?.getAttribute("target") }; })()`);
    check(T(`Final Score: the reference thumbnail loads from ${FINAL_SRC} (1122 x 1402)`), thumb.src === FINAL_SRC && thumb.w === 1122 && thumb.h === 1402 && thumb.shown && thumb.href === FINAL_SRC && thumb.target === "_blank", thumb);
    const served = await ev(`(async () => { const r = await fetch(${JSON.stringify(FINAL_SRC)}, { cache: "no-store" }); const b = await r.arrayBuffer(); const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join(""); return { status: r.status, type: r.headers.get("content-type"), bytes: b.byteLength, sha256: h }; })()`);
    check(T("Final Score: the served reference image is 2,292,174 bytes, web/public's file byte for byte"), served.status === 200 && served.type === "image/png" && served.bytes === 2292174 && served.bytes === FINAL_PNG.length && served.sha256 === FINAL_PNG_SHA, served);
    const dl = await ev(`(() => { const a = [...document.querySelectorAll("#final-score-card section[aria-label=Actions] a")].find((x) => x.textContent.trim() === "Download reference image"); return a ? { href: a.getAttribute("href"), download: a.getAttribute("download") } : null; })()`);
    check(T("Final Score: Download reference image points at it"), dl?.href === FINAL_SRC && dl?.download === "final-score-reference.png", dl);
    await boxCheck("final-score");
    check(T("no sideways scrolling on Final Score (blank)"), await noOverflow());
    await page.shot(join(OUT, `${mode}-final-score-blank.png`));

    // A score keeps the digits of one number. Typed key by key, anything
    // else drops as it comes. Pasted whole (page.type inserts the text in
    // one go, as a paste does), text holding two numbers or more stays as
    // it is and is named missing, never cut to part of its digits: "W
    // 51-14" read 5 while the box took three characters. Over three
    // digits stays too, named missing.
    const typeKeys = async (sel, text) => {
      await page.type(sel, "");
      for (const ch of text) await page.send("Input.insertText", { text: ch });
    };
    const scoreCases = async (enter, cases) => {
      const out = [];
      for (const [text, want, named] of cases) {
        await enter(fs("team1Score"), text);
        const listed = (await fsGate()).missing.includes("Team 1 score");
        out.push({ text, want, named, got: await val("team1Score", "final-score"), listed });
      }
      return { ok: out.every((d) => d.got === d.want && d.listed === d.named), out };
    };
    const keyed = await scoreCases(typeKeys, [["5.5", "55", false], ["1a2", "12", false], ["-7", "7", false], ["abc", "", true], ["1234", "1234", true]]);
    check(T("Final Score: a score typed key by key keeps its digits (5.5 -> 55, 1a2 -> 12, -7 -> 7, abc -> blank); a fourth digit stays, named missing"), keyed.ok, keyed.out);
    const pasted = await scoreCases(page.type, [["W 51-14", "W 51-14", true], ["51-14", "51-14", true], ["5.5", "5.5", true], ["  51", "51", false], ["Final: 51", "51", false], ["1234", "1234", true]]);
    check(T("Final Score: a pasted score keeps one number's digits ('  51', 'Final: 51' -> 51); text with two numbers or more ('W 51-14', '5.5') or four digits stays as pasted, named missing"), pasted.ok, pasted.out);

    // Filled, with a shutout's 0; then each field blank in turn.
    const FS = { team1Name: "Corner Canyon", team1Score: "51", team2Name: "Davis", team2Score: "0" };
    for (const [k, x] of Object.entries(FS)) await page.type(fs(k), x);
    const g1 = await fsGate();
    check(T("Final Score: Copy enabled once all four are filled (a shutout's 0 counts)"), !g1.disabled && g1.missing === "Ready to copy." && g1.invalid.length === 0 && same(await vals("final-score"), FS), g1);
    const gaps = [];
    for (const [k, label] of FINAL_FIELDS) {
      await page.type(fs(k), "");
      const g = await fsGate();
      if (!(g.disabled && g.missing === `Missing: ${label}` && same(g.invalid, [k]))) gaps.push({ k, ...g });
      await page.type(fs(k), FS[k]);
    }
    check(T("Final Score: any one field blank disables Copy, the missing list naming it"), gaps.length === 0, gaps);
    check(T("no sideways scrolling on Final Score (filled)"), await noOverflow());
    await page.shot(join(OUT, `${mode}-final-score-filled.png`));

    // Keyboard focus never stops under the pinned header: with Team 2's name
    // just under it, Swap teams and Team 1's score sit out of sight there,
    // and Shift+Tab to each scrolls it into view. (The desktop's viewport
    // is cut to 600 px for this, and the page gets room below its end: on
    // the desktop's two columns the picker above the form (2026-11-07)
    // left the page too short to scroll Team 2's name that far.)
    if (mode === "desktop") await page.desktop(1280, 600);
    const under = await ev(`(() => {
      document.body.style.paddingBottom = "100vh";
      const hb = document.querySelector("header").getBoundingClientRect().bottom;
      const t = document.querySelector(${JSON.stringify(fs("team2Name"))});
      window.scrollBy(0, t.getBoundingClientRect().top - hb);
      t.focus({ preventScroll: true });
      const bottom = (sel) => Math.round(document.querySelector(sel).getBoundingClientRect().bottom);
      return { header: Math.round(hb), name: Math.round(t.getBoundingClientRect().top), swap: bottom('#final-score-card button[aria-label="Swap teams"]'), score: bottom(${JSON.stringify(fs("team1Score"))}) };
    })()`);
    const focusUp = [];
    for (let i = 0; i < 2; i++) {
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
      await sleep(300);
      focusUp.push(await ev(`(() => { const a = document.activeElement; const r = a.getBoundingClientRect(); const hb = document.querySelector("header").getBoundingClientRect().bottom; return { el: a.getAttribute("aria-label"), top: Math.round(r.top), bottom: Math.round(r.bottom), clear: r.top >= hb - 0.5 && r.bottom <= innerHeight + 0.5 }; })()`));
    }
    if (mode === "desktop") await page.desktop();
    check(T("Shift+Tab to a control under the pinned header scrolls it out from under it (Swap teams, then Team 1 score)"), Math.abs(under.name - under.header) <= 1 && under.swap <= under.header && under.score <= under.header && same(focusUp.map((f) => f.el), ["Swap teams", "Team 1 score"]) && focusUp.every((f) => f.clear), { under, focusUp });
    await ev(`document.activeElement?.blur(), document.body.style.paddingBottom = "", window.scrollTo(0, 0), true`);

    // Copy from a scrolled box writes the FULL prompt: Aaron's text with the
    // four values in its fill-in brackets.
    const fsWant = finalPrompt(FS);
    await ev(`navigator.clipboard.writeText("not copied").then(() => true)`);
    const fsScrolled = await ev(`(() => { const b = ${fsBox}; b.scrollTop = Math.floor(b.scrollHeight / 3); return b.scrollTop; })()`);
    await page.click(copyBtn("final-score"));
    await sleep(300);
    const fsClip = await readClip();
    const fsLabel = (await fsGate()).label;
    check(T("Final Score: Copy from a scrolled preview writes the FULL prompt, word for word, the values in its fill-in brackets"), fsScrolled > 1000 && fsWant !== null && fsClip === fsWant && fsClip === (await ev(`${fsBox}.textContent`)) && same(fillIn(fsClip), fillInWant(FS)) && fsLabel === "Copied", { fsScrolled, clip: fsClip.length, want: fsWant?.length, fillIn: fillIn(fsClip), label: fsLabel });
    const SWAPPED = { team1Name: FS.team2Name, team1Score: FS.team2Score, team2Name: FS.team1Name, team2Score: FS.team1Score };
    await page.click(`#final-score-card button[aria-label="Swap teams"]`);
    const sw = await vals("final-score");
    const swPrompt = fillIn(await ev(`${fsBox}.textContent`));
    await page.click(`#final-score-card button[aria-label="Swap teams"]`);
    const swBack = await vals("final-score");
    check(T("Final Score: Swap teams trades both names and both scores (the prompt too), and back"), same(sw, SWAPPED) && same(swPrompt, fillInWant(SWAPPED)) && same(swBack, FS), { sw, swPrompt, swBack });

    // Each prompt keeps its own form while another shows: Game Preview's
    // after Final Score, then Top 10's checks, then Final Score's again.
    await choose("game-preview");
    const gpAgain = await vals();
    await choose("top10-california");
    const s5 = await promptState();
    check(T("choosing Top 10 shows only its card, with prompt=top10-california"), showing(s5, "top10-california") && s5.prompt === "top10-california" && s5.game === null, s5);
    await boxCheck("top10-california");
    const t10 = { week: "5", team1: "A1", team2: "A2", team3: "A3", team4: "A4", team5: "A5", team6: "A6", team7: "A7", team8: "A8", team9: "A9", team10: "A10", credit: "someone" };
    for (const [k, x] of Object.entries(t10)) await page.type(`[data-field="${k}"]`, x);
    const scrolled10 = await ev(`(() => { const b = document.getElementById("top10-california-preview-box"); b.scrollTop = b.scrollHeight; return b.scrollTop; })()`);
    await page.click(copyBtn("top10-california"));
    await sleep(300);
    const clip10 = await readClip();
    check(T("Copy from a scrolled preview writes the FULL Top 10 prompt"), scrolled10 > 0 && clip10 === (await ev(`document.getElementById("top10-california-preview-box").textContent`)) && clip10.startsWith("I need a graphic of the Top 10") && clip10.includes("after Week 5.") && clip10.includes("10. A10"), { scrolled10, len: clip10.length });

    // Clear and Undo (in memory).
    await page.click(`#top10-california-card button:not([disabled])`);
    const cleared = await val("week");
    const undoBtn = await ev(`[...document.querySelectorAll("#top10-california-card [role=status] button")].map((b) => b.textContent)`);
    if (undoBtn.includes("Undo")) await page.click(`#top10-california-card [role=status] button`);
    check(T("Clear empties the form and Undo brings it back"), cleared === "" && undoBtn.includes("Undo") && (await val("week")) === "5" && (await val("team10")) === "A10", { cleared, undoBtn });
    await page.shot(join(OUT, `${mode}-prompts-top10-filled.png`));
    await choose("final-score");
    const fsKept = await vals("final-score");
    await choose("game-preview");
    const gpKept = await vals();
    const t10Kept = await vals("top10-california");
    check(T("each prompt keeps its form while another shows: Final Score's after Game Preview and Top 10, Game Preview's and Top 10's after the others"), same(fsKept, FS) && same(gpAgain, gpTyped) && same(gpKept, gpTyped) && Object.entries(t10).every(([k, x]) => t10Kept[k] === x), { fsKept, gpAgain, gpKept, t10Kept });
    const stored = await storage();
    check(T("nothing written to browser storage (localStorage or sessionStorage)"), storageOk(stored), stored);
    check(T("no sideways scrolling on Prompts"), await noOverflow());

    // A Games round trip keeps what was typed, and the prompt shown (Final
    // Score, not the default).
    await page.type(`[data-field="team1Record"]`, "9-9");
    await choose("final-score");
    await page.click(`[aria-label="Page"] button:first-child`);
    await sleep(300);
    const onGames = await pageTab();
    const offPrompts = await promptState();
    // Prompts is the second of the three tabs (Games | Prompts | Logos).
    await page.click(`[aria-label="Page"] button:nth-child(2)`);
    await sleep(300);
    const sBack = await promptState();
    check(T("Games and back keeps what was typed, and the prompt shown (Final Score)"), onGames === "Games" && !offPrompts.nav && offPrompts.prompt === null && (await pageTab()) === "Prompts" && showing(sBack, "final-score") && sBack.prompt === "final-score" && (await val("team1Record")) === "9-9" && (await val("week")) === "5" && same(await vals("final-score"), FS), { onGames, offPrompts, sBack });

    // The Games tab's Preview action.
    if (!busy || !rowGame) {
      for (const n of ["Preview on every card and row", "a row's Preview opens the prompt as a new history entry", "Back returns to the same scroll spot", "Forward returns to the preview", "refresh refills from the link"]) check(T(n), null, "no busy date on the board");
    } else {
      await page.goto(`${BASE}/?date=${busy}`);
      await waitFor(`document.querySelectorAll("main.max-w-3xl article").length >= 10`);
      const c = await ev(`(() => { const m = document.querySelector("main.max-w-3xl"); const txt = (el) => [...el.querySelectorAll("button, a")].map((x) => x.textContent.trim()).filter((t) => /^(Copy|Preview|MaxPreps)/.test(t)); return { cards: m.querySelectorAll("article").length, rows: m.querySelectorAll(".lazy-row").length, previews: [...m.querySelectorAll("a")].filter((a) => a.textContent === "Preview").length, card: txt(m.querySelector("article")), row: txt(m.querySelector(".lazy-row")) }; })()`);
      check(T("Preview on every California card and row, next to Copy (and MaxPreps on cards)"), c.previews === c.cards + c.rows && c.card[0] === "Copy" && c.card[1] === "Preview" && c.card[2]?.startsWith("MaxPreps") && c.row.join() === "Copy,Preview", c);
      check(T("no sideways scrolling on Games"), await noOverflow());
      await page.shot(join(OUT, `${mode}-games-cards.png`), { full: false });
      const link = `main.max-w-3xl .lazy-row a[href*="game=${rowGame.contestId}"]`;
      await ev(`document.querySelector(${JSON.stringify(link)}).scrollIntoView({ block: "center" }), true`);
      await sleep(500);
      await ev(`document.querySelector(${JSON.stringify(link)}).scrollIntoView({ block: "center" }), true`);
      await sleep(400);
      await page.shot(join(OUT, `${mode}-games-rows.png`), { full: false });
      const before = await ev(`({ y: Math.round(scrollY), len: history.length })`);
      await page.click(link);
      await waitFor(`document.querySelector('[data-field="team1Name"]')?.value === ${JSON.stringify(rowGame.away.name)}`);
      const after = await ev(`({ len: history.length, url: location.search, y: scrollY, focus: document.activeElement?.id })`);
      const bad = mismatches(await vals(), rowGame);
      check(T("a row's Preview opens the prompt filled from it, as a new history entry"), (await pageTab()) === "Prompts" && after.len === before.len + 1 && after.url.includes(`game=${rowGame.contestId}`) && bad.length === 0 && after.y === 0, { bad, after });
      check(T("keyboard focus lands on the Game Preview card"), after.focus === "game-preview-title", after.focus);
      await page.shot(join(OUT, `${mode}-prompts-from-preview.png`), { full: false });
      await page.type(`[data-field="team2Record"]`, "7-7");
      await ev(`history.back(), true`);
      await sleep(700);
      const b2 = await ev(`({ url: location.search, y: Math.round(scrollY) })`);
      check(T("Back returns to Games at the same scroll spot"), (await pageTab()) === "Games" && !b2.url.includes("game=") && Math.abs(b2.y - before.y) <= 2, { back: b2, before });
      await ev(`history.forward(), true`);
      await sleep(700);
      check(T("Forward returns to the preview, keeping what was typed"), (await pageTab()) === "Prompts" && (await val("team2Record")) === "7-7");
      await page.goto(`${BASE}/${await ev(`location.search`)}`);
      await waitFor(`document.querySelector('[data-field="team1Name"]')?.value === ${JSON.stringify(rowGame.away.name)}`);
      await sleep(300);
      const sel = await ev(`(() => { const box = ${picker}.querySelector(".scroll-box"); const rows = [...${picker}.querySelectorAll("button[aria-pressed=true]")]; const b = box.getBoundingClientRect(); const r = rows[0]?.getBoundingClientRect(); return { n: rows.length, text: rows[0]?.textContent ?? "", inView: !!r && r.top >= b.top && r.bottom <= b.bottom + 1, pageY: scrollY }; })()`);
      check(T("refresh refills from the link and shows the game selected in the list"), mismatches(await vals(), rowGame).length === 0 && sel.n === 1 && sel.text.startsWith(`${rowGame.away.name} `) && sel.inView && sel.pageY === 0, sel);
    }
    // A Preview from the board while Final Score is the prompt last shown:
    // Game Preview opens, filled, the selector moved to it.
    const afterFinal = "a Preview from the board after Final Score opens Game Preview, filled, with the selector on it";
    const keepsBoard = "Back to a Game Preview entry, whose URL holds the game's date, leaves the board on its own date (from Final Score, and from the Logos page that entry became)";
    if (!busy || busyCa.length === 0) {
      check(T(afterFinal), null, "no busy date on the board");
      check(T(keepsBoard), null, "no busy date on the board");
    } else {
      await page.goto(`${BASE}/?page=prompts&prompt=final-score&date=${busy}`);
      await page.click(`[aria-label="Page"] button:first-child`);
      await waitFor(`!!document.querySelector("main.max-w-3xl article")`);
      const href = await ev(`[...document.querySelector("main.max-w-3xl article").querySelectorAll("a")].find((a) => a.textContent === "Preview")?.getAttribute("href") ?? null`);
      const g = busyCa.find((x) => x.contestId === new URLSearchParams(href ?? "").get("game"));
      if (!g) {
        check(T(afterFinal), false, { href });
        check(T(keepsBoard), false, { href });
      } else {
        await page.click(`main.max-w-3xl article a[href*="game=${g.contestId}"]`);
        await waitFor(`document.querySelector('#game-preview-card [data-field="team1Name"]')?.value === ${JSON.stringify(g.away.name)}`);
        await sleep(300);
        const sp = await promptState();
        const bad = mismatches(await vals(), g);
        check(T(afterFinal), showing(sp, "game-preview") && sp.prompt === "game-preview" && sp.game === g.contestId && bad.length === 0, { bad, sp });

        // Then the board moves a day on, under the Games tab, and the
        // selector adds a Final Score entry. The URL holds one date, so the
        // Game Preview entry's is the game's: Back to it must leave the
        // board on its own day, and so must Back from the Logos page the
        // Final Score entry turns into.
        const PAGE_TAB = (n) => `[aria-label="Page"] button:nth-child(${n})`;
        const boardDate = async () => {
          await page.click(PAGE_TAB(1));
          await sleep(400);
          return ev(`({ date: new URLSearchParams(location.search).get("date"), chip: document.querySelector("header .no-scrollbar button[aria-pressed=true]")?.getAttribute("aria-label") ?? null })`);
        };
        const dayOn = addDays(busy, 1);
        await page.click(PAGE_TAB(1));
        await sleep(300);
        // The date strip runs from 3 days before the board's date: after
        // the week button, the fifth chip is the board's, the sixth a day on.
        await page.click(`header .no-scrollbar > button:nth-child(6)`);
        await sleep(400);
        const moved = await ev(`new URLSearchParams(location.search).get("date")`);
        await page.click(PAGE_TAB(2));
        await sleep(400);
        const onGp = await promptState();
        await choose("final-score");
        const onFs = await promptState();
        await ev(`history.back(), true`);
        await waitFor(shownJs("game-preview"), 5000);
        await sleep(400);
        const fromFs = await boardDate();
        await page.click(PAGE_TAB(2));
        await sleep(400);
        await ev(`history.forward(), true`);
        await waitFor(shownJs("final-score"), 5000);
        await sleep(400);
        await page.click(PAGE_TAB(3));
        await sleep(400);
        const onLogos = await ev(`location.search`);
        await ev(`history.back(), true`);
        await waitFor(shownJs("game-preview"), 5000);
        await sleep(400);
        const fromLogos = await boardDate();
        check(T(keepsBoard), moved === dayOn && showing(onGp, "game-preview") && onGp.game === g.contestId && onGp.date === busy && onFs.date === dayOn && /page=logos/.test(onLogos) && fromFs.date === dayOn && fromLogos.date === dayOn, { dayOn, moved, gp: onGp.date, fs: onFs.date, onLogos, fromFs, fromLogos });
      }
    }
    // Every card's and row's game id and links that open a new tab, and the
    // actions on each row's second line.
    const LINKS = `(() => {
      const m = document.querySelector("main.max-w-3xl");
      const gameOf = (el) => new URLSearchParams(el.querySelector('a[href*="game="]').getAttribute("href")).get("game");
      const read = (el) => [...el.querySelectorAll("a[target]")].map((a) => ({ href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel"), label: a.getAttribute("aria-label"), text: a.textContent.trim() }));
      const actions = (r) => [...r.querySelector(".row-span-2.flex-col > span:last-child").children].map((x) => (x.matches("a[target]") ? "MaxPreps" : x.matches("[data-maxpreps-slot][aria-hidden=true]") ? "slot" : x.textContent.trim()));
      return {
        cards: [...m.querySelectorAll("article")].map((c) => ({ id: gameOf(c), links: read(c) })),
        rows: [...m.querySelectorAll(".lazy-row")].map((r) => ({ id: gameOf(r), links: read(r), actions: actions(r) })),
      };
    })()`;
    // The link a game must show, written apart from web/src/lib.ts: its
    // boxUrl trimmed when that is a full http(s) URL, else none (null).
    const mpUrl = (u) => {
      const t = typeof u === "string" ? u.trim() : "";
      if (!/^https?:\/\//i.test(t)) return null;
      try {
        return new URL(t) && t;
      } catch {
        return null;
      }
    };
    const CARD_TEXT = `MaxPreps ${String.fromCharCode(0x2197)}`;
    const cardLinkOk = (c, url) =>
      url === null ? c.links.length === 0 : c.links.length === 1 && c.links[0].href === url && c.links[0].target === "_blank" && c.links[0].rel === "noreferrer" && c.links[0].text === CARD_TEXT;
    const rowLinkOk = (r, url, name) =>
      url === null
        ? r.links.length === 0 && r.actions.join() === "Copy,Preview,slot"
        : r.links.length === 1 &&
          r.links[0].href === url &&
          r.links[0].target === "_blank" &&
          r.links[0].rel === "noreferrer" &&
          r.links[0].label === `MaxPreps, ${name}` &&
          r.links[0].text === "" &&
          r.actions.join() === "Copy,Preview,MaxPreps";

    if (!natlDay) {
      check(T("Preview on every National card"), null, "no National games on the board");
      check(T("MaxPreps on every National card: the game's own URL, in a new tab"), null, "no National games on the board");
    } else {
      await page.goto(`${BASE}/?tab=natl&date=${natlDay}`);
      await waitFor(`document.querySelectorAll("main.max-w-3xl article").length > 0`);
      const n = await ev(`(() => { const m = document.querySelector("main.max-w-3xl"); return { cards: m.querySelectorAll("article").length, previews: [...m.querySelectorAll("a")].filter((a) => a.textContent === "Preview").length }; })()`);
      check(T("Preview on every National card"), n.cards > 0 && n.previews === n.cards, n);
      const natlUrl = Object.fromEntries((lists[`natl|${natlDay}`] ?? []).map((g) => [g.contestId, mpUrl(g.boxUrl)]));
      const nl = await ev(LINKS);
      const bad = nl.cards.filter((c) => !(c.id in natlUrl) || !cardLinkOk(c, natlUrl[c.id]));
      check(T("MaxPreps on every National card: the game's own URL, in a new tab"), nl.cards.length === Object.keys(natlUrl).length && nl.rows.length === 0 && bad.length === 0, { cards: nl.cards.length, bad: bad.slice(0, 3) });
    }

    // The MaxPreps link: the word on cards, an arrow on rows. Each group of
    // checks needs only its own kind of game on the busy date.
    const mpNames = [
      "MaxPreps on every California card: the game's own URL, in a new tab",
      "a MaxPreps arrow on every California row, after Copy and Preview: the game's own URL, in a new tab, named for its game",
      "the arrow: a visible 14 px glyph in the line's slot; its tap area 32 x 32 px, all of it the link (hit-tested), inside its row, half of it in the page's right padding, the line no taller",
      "the arrow's tap area leaves the score and Preview their own",
      "a real click in the arrow's outer half opens the game's MaxPreps page in a new tab; the board stays",
      "games served without a usable URL (null, empty, relative, javascript:) show no MaxPreps link; every other game keeps its own",
      "a row without a URL keeps the arrow's slot, empty, so Copy and Preview line up with the rows around it",
      "Tab from Preview reaches the arrow, its focus ring drawn inside it (the row clips anything outside)",
    ];
    if (!busy || busyCa.length === 0) {
      for (const n of mpNames) check(T(n), null, "no California games on the board");
    } else {
      const urlOf = Object.fromEntries(busyCa.map((g) => [g.contestId, mpUrl(g.boxUrl)]));
      const nameOf = Object.fromEntries(busyCa.map((g) => [g.contestId, `${g.away.name} ${g.neutral ? "vs" : "at"} ${g.home.name}`]));
      const rowCount = Math.max(0, busyCa.length - 10);
      const loaded = rowCount
        ? `document.querySelectorAll("main.max-w-3xl .lazy-row").length === ${rowCount}`
        : `document.querySelectorAll("main.max-w-3xl article").length === ${busyCa.length}`;
      await page.goto(`${BASE}/?date=${busy}`);
      await waitFor(loaded);
      const all = await ev(LINKS);
      const cardBad = all.cards.filter((c) => !cardLinkOk(c, urlOf[c.id]));
      check(T(mpNames[0]), all.cards.length === Math.min(10, busyCa.length) && cardBad.length === 0, { cards: all.cards.length, bad: cardBad.slice(0, 3) });
      if (!rowCount) check(T(mpNames[1]), null, "no compact rows on the busy date");
      else {
        const rowBad = all.rows.filter((r) => !rowLinkOk(r, urlOf[r.id], nameOf[r.id]));
        check(T(mpNames[1]), all.rows.length === rowCount && rowBad.length === 0, { rows: all.rows.length, bad: rowBad.slice(0, 3) });
      }

      // One row's arrow (a row whose game has a URL, about 30 rows down),
      // hit-tested over its whole tap area. The area fills the line's
      // height plus the gap above it and the row's bottom padding, so it
      // meets the score's box edge to edge. The boxes must not overlap; the
      // probes stay 2 px inside each edge, since Chrome snaps a fractional
      // edge to the device pixels (seen 1 px either way, with the scroll
      // position).
      const linked = busyCa.slice(10).filter((g) => urlOf[g.contestId]);
      const tapGame = linked[Math.min(30, linked.length - 1)];
      if (!tapGame) {
        for (const i of [2, 3, 7, 4]) check(T(mpNames[i]), null, "no compact row with a MaxPreps URL");
      } else {
        const tapId = tapGame.contestId;
        const arrowJs = `document.querySelector('main.max-w-3xl .lazy-row a[href*="game=${tapId}"]').closest(".lazy-row").querySelector("a[target]")`;
        await ev(`${arrowJs}.scrollIntoView({ block: "center" }), true`);
        await sleep(400);
        const tap = await ev(`(() => {
          const a = ${arrowJs};
          const row = a.closest(".lazy-row");
          const line = a.parentElement;
          const r = a.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          const lr = line.getBoundingClientRect();
          const col = line.parentElement.getBoundingClientRect();
          const main = document.querySelector("main.max-w-3xl").getBoundingClientRect();
          const at = (x, y) => document.elementFromPoint(x, y);
          const miss = [];
          const xs = [r.left + 2, r.left + r.width / 4, r.left + r.width / 2, r.right - r.width / 4, r.right - 2];
          const ys = [r.top + 2, r.top + r.height / 4, r.top + r.height / 2, r.bottom - r.height / 4, r.bottom - 2];
          for (const x of xs) for (const y of ys) if (at(x, y)?.closest("a") !== a) miss.push([Math.round(x), Math.round(y)]);
          const badge = row.querySelector("button[aria-expanded]").getBoundingClientRect();
          const preview = [...row.querySelectorAll("a")].find((x) => x.textContent === "Preview").getBoundingClientRect();
          const copy = [...row.querySelectorAll("button")].find((x) => x.textContent === "Copy").getBoundingClientRect();
          // The glyph: drawn, opaque, in a color that shows, inside the
          // line's slot (right of Preview, within the column).
          const svg = a.querySelector("svg");
          const sr = svg?.getBoundingClientRect();
          const scs = svg ? getComputedStyle(svg) : null;
          const alpha = (c) => { const m = /\\/\\s*([\\d.]+)(%?)\\s*\\)$/.exec(c) ?? /^rgba\\([^,]+,[^,]+,[^,]+,\\s*([\\d.]+)\\)$/.exec(c); return m ? Number(m[1]) / (m[2] === "%" ? 100 : 1) : 1; };
          return {
            w: r.width,
            h: r.height,
            miss,
            inRow: r.top >= rr.top - 0.5 && r.bottom <= rr.bottom + 0.5 && r.right <= rr.right + 0.5,
            outer: Math.round(r.right - col.right),
            rowRight: Math.round(rr.right - main.right),
            lineH: lr.height,
            copyH: copy.height,
            glyph: sr ? { w: sr.width, h: sr.height, inSlot: sr.left >= preview.right - 0.01 && sr.right <= col.right + 0.01 && sr.top >= lr.top - 0.5 && sr.bottom <= lr.bottom + 0.5, stroke: scs.stroke, alpha: alpha(scs.color), opacity: getComputedStyle(a).opacity + "/" + scs.opacity, visibility: scs.visibility } : null,
            // Edge to edge at most: no overlap with the score or Preview.
            clear: r.top >= badge.bottom - 0.01 && r.left >= preview.right - 0.01,
            badgeHit: !!at(badge.left + badge.width / 2, badge.top + badge.height / 2)?.closest("button[aria-expanded]"),
            badgeEdgeHit: !!at(badge.right - 2, badge.bottom - 2)?.closest("button[aria-expanded]"),
            previewHit: at(preview.left + preview.width / 2, preview.top + preview.height / 2)?.closest("a")?.textContent === "Preview",
            previewEdgeHit: at(preview.right - 2, preview.bottom - 2)?.closest("a")?.textContent === "Preview",
          };
        })()`);
        const g = tap.glyph;
        const glyphOk = !!g && g.w === 14 && g.h === 14 && g.inSlot && g.stroke !== "none" && g.alpha >= 0.5 && g.opacity === "1/1" && g.visibility === "visible";
        check(T(mpNames[2]), glyphOk && tap.w >= 32 && tap.h >= 32 && tap.miss.length === 0 && tap.inRow && tap.outer === 16 && tap.rowRight === 0 && tap.lineH === tap.copyH, tap);
        check(T(mpNames[3]), tap.clear && tap.badgeHit && tap.badgeEdgeHit && tap.previewHit && tap.previewEdgeHit, tap);

        // Tab from the row's Preview to its arrow (a real key press): the
        // ring is drawn inside the link, since the row clips anything
        // outside it.
        await ev(`[...${arrowJs}.closest(".lazy-row").querySelectorAll("a")].find((x) => x.textContent === "Preview").focus(), true`);
        for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await sleep(150);
        const ring = await ev(`(() => {
          const a = ${arrowJs};
          const cs = getComputedStyle(a);
          return { focused: document.activeElement === a, visible: a.matches(":focus-visible"), style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), offset: parseFloat(cs.outlineOffset) };
        })()`);
        check(T(mpNames[7]), ring.focused && ring.visible && ring.style !== "none" && ring.width >= 2 && ring.offset <= -ring.width, ring);
        await ev(`document.activeElement?.blur(), true`);

        // A real tap (phone) or click (desktop) 6 px from the arrow's outer
        // edge, in the page's right padding. The new tab's request for the
        // MaxPreps page is answered here, so MaxPreps is never fetched.
        const opened = [];
        const fetched = [];
        const onBrowser = (msg) => {
          if (msg.sessionId) return;
          if ((msg.method === "Target.targetCreated" || msg.method === "Target.targetInfoChanged") && msg.params.targetInfo.type === "page") {
            opened.push({ id: msg.params.targetInfo.targetId, url: msg.params.targetInfo.url });
          }
          if (msg.method === "Fetch.requestPaused") {
            fetched.push(msg.params.request.url);
            const body = Buffer.from("<!doctype html><title>ui-check</title>").toString("base64");
            void browser.send("Fetch.fulfillRequest", { requestId: msg.params.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body }).catch(() => undefined);
          }
        };
        const { targetInfos } = await browser.send("Target.getTargets");
        const existing = new Set(targetInfos.map((t) => t.targetId));
        browser.listeners.add(onBrowser);
        try {
          await browser.send("Fetch.enable", { patterns: [{ urlPattern: "https://www.maxpreps.com/*", requestStage: "Request" }] });
          await browser.send("Target.setDiscoverTargets", { discover: true });
          const before = await ev(`location.href`);
          const pt = await ev(`(() => { const r = ${arrowJs}.getBoundingClientRect(); return { x: r.right - 6, y: r.top + r.height / 2 }; })()`);
          if (mode === "phone") {
            for (const type of ["touchStart", "touchEnd"]) await page.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [pt] });
          } else {
            for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
          }
          const want = urlOf[tapId];
          const isNew = (t) => !existing.has(t.id);
          const end = Date.now() + 10000;
          while (Date.now() < end && !(opened.some((t) => isNew(t) && t.url === want) && fetched.includes(want))) await sleep(100);
          await sleep(300);
          const after = await ev(`location.href`);
          const tabs = [...new Set(opened.filter(isNew).map((t) => t.id))];
          // The new tab also asks for MaxPreps' favicon, answered here too.
          const pages = fetched.filter((u) => u !== "https://www.maxpreps.com/favicon.ico");
          check(T(mpNames[4]), opened.some((t) => isNew(t) && t.url === want) && tabs.length === 1 && pages.length >= 1 && pages.every((u) => u === want) && after === before && (await pageTab()) === "Games", { want, opened: opened.filter(isNew).map((t) => t.url), fetched, tabs: tabs.length, stayed: after === before });
        } finally {
          browser.listeners.delete(onBrowser);
          await browser.send("Target.setDiscoverTargets", { discover: false }).catch(() => undefined);
          await browser.send("Fetch.disable").catch(() => undefined);
          for (const id of new Set(opened.map((t) => t.id))) if (!existing.has(id)) await browser.send("Target.closeTarget", { targetId: id }).catch(() => undefined);
        }
      }

      // Games served without a usable URL: the second card and four rows in
      // a row (the 2nd to 5th), between rows that keep their URLs.
      if (busyCa.length < 16) {
        for (const i of [5, 6]) check(T(mpNames[i]), null, "no date with 16+ California games on the board");
      } else {
        const cardNo = busyCa[1];
        const rowsNo = busyCa.slice(11, 15);
        noUrl.set(cardNo.contestId, null);
        [null, "", "/ca/football/game/relative/", "javascript:void(0)"].forEach((v, i) => noUrl.set(rowsNo[i].contestId, v));
        const want = (id) => (noUrl.has(id) ? null : urlOf[id]);
        try {
          await page.goto(`${BASE}/?date=${busy}`);
          await waitFor(loaded);
          const none = await ev(LINKS);
          const cardsBad = none.cards.filter((c) => !cardLinkOk(c, want(c.id)));
          const rowsBad = none.rows.filter((r) => !rowLinkOk(r, want(r.id), nameOf[r.id]));
          const shown = none.cards.filter((c) => noUrl.has(c.id)).length + none.rows.filter((r) => noUrl.has(r.id)).length;
          check(T(mpNames[5]), shown === 5 && cardsBad.length === 0 && rowsBad.length === 0 && none.rows.length === rowCount, { shown, cardsBad, rowsBad: rowsBad.slice(0, 5) });
          // The rows around the four must keep their arrows to compare with.
          if (!urlOf[busyCa[10].contestId] || !urlOf[busyCa[15].contestId]) check(T(mpNames[6]), null, "the rows around the injected ones have no URL either");
          else {
            await ev(`document.querySelector('main.max-w-3xl .lazy-row a[href*="game=${busyCa[12].contestId}"]').scrollIntoView({ block: "center" }), true`);
            await sleep(400);
            const lines = await ev(`(() => [...document.querySelectorAll("main.max-w-3xl .lazy-row")].slice(0, 6).map((r) => {
              const line = r.querySelector(".row-span-2.flex-col > span:last-child");
              const last = line.lastElementChild;
              return {
                slot: last.matches("[data-maxpreps-slot]"),
                slotW: last.getBoundingClientRect().width,
                copy: Math.round([...line.children].find((x) => x.textContent === "Copy").getBoundingClientRect().left * 10) / 10,
                preview: Math.round([...line.children].find((x) => x.textContent === "Preview").getBoundingClientRect().right * 10) / 10,
              };
            }))()`);
            const slots = lines.filter((l) => l.slot);
            const aligned = new Set(lines.map((l) => l.copy)).size === 1 && new Set(lines.map((l) => l.preview)).size === 1;
            check(T(mpNames[6]), lines.length === 6 && slots.length === 4 && slots.every((l) => l.slotW === 16) && !lines[0].slot && !lines[5].slot && aligned, lines);
            await page.shot(join(OUT, `${mode}-games-rows-no-url.png`), { full: false });
          }
        } finally {
          noUrl.clear();
        }
      }
    }

    // Deep links: a National game, a neutral site, a missing game.
    const link = (g) => `${BASE}/?page=prompts&prompt=game-preview&date=${g.dateLocal}&game=${g.contestId}`;
    for (const [name, g] of [["a National game", national], ["a neutral site (listed order)", neutral]]) {
      if (!g) {
        check(T(`deep link to ${name}`), null, "none on the board");
        continue;
      }
      await page.goto(link(g));
      await waitFor(`document.querySelector('[data-field="team1Name"]')?.value !== ""`);
      const bad = mismatches(await vals(), g);
      check(T(`deep link to ${name} fills it as the board shows it`), bad.length === 0, bad);
    }
    await page.goto(`${BASE}/?page=prompts&prompt=game-preview&date=${pickerStart}&game=00000000-0000-0000-0000-000000000000`);
    const said = await waitFor(`document.querySelector("#game-preview-card").innerText.includes("no longer on the board")`);
    check(T("a link to a missing game says so and leaves the form blank"), said && (await val("team1Name")) === "");
    // Each prompt's own deep link opens it directly; an unknown id shows
    // Game Preview. The cards not shown load nothing: neither of the
    // others' reference images (thumbnail or share file), nor Game
    // Preview's picker's dates and lists (the board, on California, never
    // asks for a National list itself). Final Score's own picker loads
    // when it shows (spec 2026-11-07): the latest date with finals, then
    // that date's two lists. Game Preview's picker starts on its first
    // showing.
    for (const id of ["final-score", "top10-california"]) {
      await page.goto(`${BASE}/?page=prompts&prompt=${id}`);
      const sd = await promptState();
      const blank = Object.values(await vals(id)).every((x) => x === "");
      check(T(`the deep link ?page=prompts&prompt=${id} opens ${LABEL[id]} directly, its form blank, the page named for it`), showing(sd, id) && sd.prompt === id && sd.title === `${TITLE[id]}${DOT}Prompts${DOT}hs-slate` && blank, sd);
      await waitFor(`(() => { const i = document.querySelector(${JSON.stringify(`#${id}-card img`)}); return i.complete && i.naturalWidth > 0; })()`, 10000);
      await sleep(1000);
      const got = await requested();
      const others = CARDS.filter((c) => c !== id).map((c) => IMAGE[c]);
      const own = id === "final-score" ? ["/api/finals/latest", ...["ca", "natl"].map((s) => `/api/games?date=${finalDay ?? todayPt}&scope=${s}`)] : [];
      const stray = got.filter((p) => others.includes(p) || p === PICKER_LOOKUP || (/^\/api\/games\?.*scope=natl/.test(p) && !own.includes(p)));
      check(T(`opened on ${LABEL[id]}, the hidden cards load nothing (the others' reference images, Game Preview's picker's dates and lists)${id === "final-score" ? "; its own picker loads the latest finals date and that date's lists" : ""}`), got.includes(IMAGE[id]) && stray.length === 0 && own.every((p) => got.includes(p)), { stray, own, got });
      if (id === "final-score") {
        await choose("game-preview");
        await pickerReady();
        const first = { opened: await ev(`${picker}.querySelector("input[type=date]").value`), got: await requested() };
        check(T("Game Preview shown after Final Score loads then: its reference image, and the picker opening on the first date with games"), first.opened === pickerStart && first.got.includes(IMAGE["game-preview"]) && first.got.includes(PICKER_LOOKUP), { opened: first.opened, got: first.got });
      }
    }
    await page.goto(`${BASE}/?page=prompts&prompt=nope`);
    const sNope = await promptState();
    check(T("an unknown prompt id (prompt=nope) shows Game Preview"), showing(sNope, "game-preview") && sNope.title === `Game Preview${DOT}Prompts${DOT}hs-slate`, sNope);
    if (target) {
      await page.goto(link(target));
      await waitFor(`document.querySelector('[data-field="team1Name"]')?.value !== ""`);
      await sleep(300);
      await page.shot(join(OUT, `${mode}-prompts-deeplink.png`));
    }
    await page.goto(`${BASE}/?page=prompts`);
    await pickerReady();
    await page.shot(join(OUT, `${mode}-prompts-blank.png`), { full: false });
    const storedEnd = await storage();
    check(T("still nothing in browser storage after every check"), storageOk(storedEnd), storedEnd);
  } finally {
    await browser.close();
  }
}

// ---------------------------------------------------------------------------
// Final scores (spec 2026-11-07) with real finals, on the board and in Final
// Score. What the site must show, written apart from web/src/lib.ts and
// web/src/finals.ts.

// "51-14 F", away first as the board lists the teams; "2-0 FFT" on a forfeit.
const scoreText = (f) => `${f.away}-${f.home} ${f.forfeit ? "FFT" : "F"}`;
const forfeitBy = (g) => (g.final?.forfeit === "away" ? g.away.name : g.final?.forfeit === "home" ? g.home.name : null);
// A card's first line with a final: the score, and on a forfeit who forfeited.
const cardTop = (g) => scoreText(g.final) + (forfeitBy(g) ? `${DOT}Forfeit by ${forfeitBy(g)}` : "");
const matchup = (g) => `${g.away.name} ${g.neutral ? "vs" : "at"} ${g.home.name}`;
// The Final Score card's note: on a forfeit (the points are nominal) and on
// a tie, else none.
const noteFor = (g) =>
  forfeitBy(g)
    ? `MaxPreps lists this game as a forfeit by ${forfeitBy(g)} (posted ${g.final.away}-${g.final.home}).`
    : g.final && g.final.winner === null && g.final.away === g.final.home
      ? `MaxPreps lists this game as a ${g.final.away}-${g.final.home} tie.`
      : null;
// What a pick or a Final tap must fill: Team 1 the away team, Team 2 home,
// the names as the board shows them, the points posted (blank without a final).
const finalWant = (g) => ({ team1Name: g.away.name, team1Score: g.final ? String(g.final.away) : "", team2Name: g.home.name, team2Score: g.final ? String(g.final.home) : "" });
// A retry time as the button must show it: Pacific, rounded up to the minute.
const clockPt = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: PT, hour: "numeric", minute: "2-digit" }).format(Math.ceil(Date.parse(iso) / 60000) * 60000).replace(/\s/g, " ");
const linkOf = (u) => {
  const t = typeof u === "string" ? u.trim() : "";
  if (!/^https?:\/\//i.test(t)) return null;
  try {
    return new URL(t) && t;
  } catch {
    return null;
  }
};

// Every card and compact row on the board: its game, the card's first line
// or the row's two lines (each part's text; a box as "box:<label>", the
// MaxPreps arrow as "MaxPreps", its empty slot as "slot", the rating badge as
// "score"), its Final made box ("on", "off" or null) and its score changed
// badge.
const BOARD_JS = `(() => {
  const m = document.querySelector("main.max-w-3xl");
  const gameOf = (el) => new URLSearchParams(el.querySelector('a[href*="game="]').getAttribute("href")).get("game");
  const part = (n) =>
    n.nodeType === 3 ? n.textContent.trim()
    : n.matches("label") ? "box:" + n.textContent.trim()
    : n.matches("a[target]") ? "MaxPreps"
    : n.matches("[data-maxpreps-slot]") ? "slot"
    : n.querySelector("button[aria-expanded]") ? "score"
    : n.textContent.trim();
  const parts = (el) => [...el.childNodes].map(part).filter(Boolean);
  const box = (el, sel) => { const i = el.querySelector(sel); return i ? (i.checked ? "on" : "off") : null; };
  return {
    cards: [...m.querySelectorAll("article")].map((a) => ({ id: gameOf(a), top: a.querySelector(".truncate").textContent, acts: parts(a.querySelector(".ml-auto.flex-wrap")), finalBox: box(a, "input[data-final-mark]"), badge: !!a.querySelector("[data-score-changed]") })),
    rows: [...m.querySelectorAll(".lazy-row")].map((r) => ({ id: gameOf(r), a: parts(r.querySelector(".row-span-2.flex-col > span:first-child")), b: parts(r.querySelector(".row-span-2.flex-col > span:last-child")), finalBox: box(r, "input[data-final-mark]"), badge: !!r.querySelector("[data-score-changed]") })),
  };
})()`;

// The Final Score picker's rows, per list section: the matchup, the final
// shown on its second line, whether Fetch final is there, its Final made
// box and its score changed badge.
const PICKER_JS = `(() => [...document.querySelectorAll("#final-score-card fieldset section")].map((s) => ({
  label: s.getAttribute("aria-label"),
  rows: [...s.querySelectorAll("[data-pick]")].map((p) => {
    const line = p.querySelector(":scope > span");
    const i = p.parentElement.querySelector("input[data-final-mark]");
    return {
      matchup: p.querySelector("button[data-row]").textContent.replace(/\\s+/g, " ").trim(),
      score: line.querySelector(".tabular-nums")?.textContent ?? null,
      fetch: !!line.querySelector("button[data-fetch-final]"),
      box: i ? { id: i.dataset.finalMark, on: i.checked } : null,
      badge: !!line.querySelector("[data-score-changed]"),
    };
  }),
})))()`;

async function runFinals(mode) {
  stub.reset();
  const T = (n) => `${mode}: finals: ${n}`;
  if (!finalDay || finalCa.length < 12) {
    check(T("final scores on the board and in Final Score"), null, "no date with finals and compact rows on the board");
    return;
  }
  // The games each check uses, on the latest date with finals: two marked
  // before their final was read (score changed), on a card and a row; one
  // marked after it; the started games without a final (Fetch final).
  const cardsF = finalCa.slice(0, 10).filter((g) => g.final);
  const rowsF = finalCa.slice(10).filter((g) => g.final);
  const pickRow = (i) => rowsF[Math.min(i, rowsF.length - 1)];
  const CARD_CHANGED = cardsF[1] ?? cardsF[0];
  const ROW_CHANGED = pickRow(5);
  const ROW_MADE = pickRow(6);
  const ROW_TWO = pickRow(8);
  const ROW_FAIL = pickRow(9);
  const ROW_LINK = pickRow(30);
  const unfinished = finalCa.filter((g) => !g.final && startedMs(g) <= Date.now());
  const before = (g) => new Date(Date.parse(g.final.at) - 3600_000).toISOString();
  stub.setMark(CARD_CHANGED.contestId, true, before(CARD_CHANGED));
  stub.setMark(ROW_CHANGED.contestId, true, before(ROW_CHANGED));
  stub.setMark(ROW_MADE.contestId, true);
  const changedIds = new Set([CARD_CHANGED.contestId, ROW_CHANGED.contestId]);

  const browser = await launch();
  let other = null;
  try {
    const page = await browser.newPage();
    await page.init();
    if (mode === "phone") await page.phone();
    else await page.desktop();
    const ev = (js) => page.eval(js);
    const waitFor = async (js, ms = 20000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try {
          if (await ev(js)) return true;
        } catch {}
        await sleep(100);
      }
      return false;
    };
    const until = async (fn, ms = 20000) => {
      const end = Date.now() + ms;
      while (Date.now() < end && !fn()) await sleep(50);
      return fn();
    };
    const noOverflow = () => ev(`document.documentElement.scrollWidth <= window.innerWidth`);
    const center = (sel) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.scrollIntoView({ block: "center" }); return true; })()`);
    const shot = async (name, full = false) => {
      await sleep(300);
      await page.shot(join(OUT, `${mode}-${name}.png`), { full });
    };
    const pageTab = () => ev(`[...document.querySelectorAll('[aria-label="Page"] button')].find((b) => b.getAttribute("aria-pressed") === "true").textContent`);
    const rowsOn = (games) => Math.max(0, games.length - 10);
    const openBoard = async (query, games) => {
      await page.goto(`${BASE}/?${query}`);
      const n = rowsOn(games);
      await waitFor(n ? `document.querySelectorAll("main.max-w-3xl .lazy-row").length === ${n}` : `document.querySelectorAll("main.max-w-3xl article").length === ${games.length}`);
      await sleep(300);
    };
    const fsVals = () => ev(`Object.fromEntries([...document.querySelectorAll("#final-score-card input[data-field]")].map((i) => [i.dataset.field, i.value]))`);
    const fsPicker = `document.querySelector("#final-score-card fieldset")`;
    const fsReady = () => waitFor(`!!${fsPicker} && !${fsPicker}.innerText.includes("Loading games")`);
    const fsDate = (d) =>
      ev(`(() => { const el = ${fsPicker}.querySelector("input[type=date]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(d)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    // A pick in the Final Score picker: the row whose matchup is the game's.
    const fsPick = async (g) => {
      await ev(`(() => { document.querySelectorAll("[data-target]").forEach((x) => x.removeAttribute("data-target")); const b = [...document.querySelectorAll("#final-score-card fieldset button[data-row]")].find((x) => x.textContent.replace(/\\s+/g, " ").trim() === ${JSON.stringify(matchup(g))}); b?.setAttribute("data-target", "1"); return !!b; })()`);
      await page.click(`#final-score-card fieldset button[data-target]`);
      await sleep(300);
    };
    // The card's head: its status line (without its Undo button), the note
    // under it, the selected game's Final made box and its badge.
    const fsHead = () =>
      ev(`(() => { const t = document.getElementById("final-score-title"); const box = t.parentElement.querySelector("input[data-final-mark]"); const ps = [...t.parentElement.querySelectorAll(":scope > p")]; const status = ps.find((p) => p.getAttribute("role") === "status"); return { status: status ? [...status.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim() : null, undo: !!status?.querySelector("button"), note: ps.find((p) => p.getAttribute("role") !== "status")?.textContent ?? null, box: box ? { id: box.dataset.finalMark, on: box.checked } : null, badge: !!t.parentElement.querySelector("[data-score-changed]") }; })()`);

    // --- The board on the latest date with finals ---------------------------
    await openBoard(`date=${finalDay}`, finalCa);
    const b0 = await ev(BOARD_JS);
    const nowMs = Date.now();
    const made = (id) => !!stub.marks.get(id)?.made;
    const wantCard = (g) => {
      const started = nowMs >= startedMs(g);
      return ["box:Preview made", ...(g.final ? ["box:Final made"] : []), ...(g.final && changedIds.has(g.contestId) ? ["score changed"] : []), "Copy", "Preview", ...(g.final ? ["Final"] : started ? ["Fetch final"] : []), ...(linkOf(g.boxUrl) ? ["MaxPreps"] : [])];
    };
    const byId = Object.fromEntries(finalCa.map((g) => [g.contestId, g]));
    const cardBad = b0.cards.filter((c) => {
      const g = byId[c.id];
      return !g || (g.final ? c.top !== cardTop(g) : /^\d+-\d+ F/.test(c.top)) || !same(c.acts, wantCard(g)) || c.finalBox !== (g.final ? (made(g.contestId) ? "on" : "off") : null) || c.badge !== changedIds.has(g.contestId);
    });
    check(T(`every California card on ${finalDay} with a final shows it in the kickoff's place ("51-14 F"), then Preview made, Final made, Copy, Preview, Final, MaxPreps; Fetch final on a started one without`), b0.cards.length === 10 && cardBad.length === 0, { cards: b0.cards.length, bad: cardBad.slice(0, 3).map((c) => ({ ...c, want: byId[c.id] && { top: byId[c.id].final && cardTop(byId[c.id]), acts: wantCard(byId[c.id]) } })) });
    const rowBad = b0.rows.filter((r) => {
      const g = byId[r.id];
      if (!g) return true;
      const started = nowMs >= startedMs(g);
      const a = g.final ? [scoreText(g.final), ...(changedIds.has(g.contestId) ? ["score changed"] : []), "score"] : started ? ["Fetch final", "score"] : null;
      // Spec 2026-11-08 (option B): on a row with a final, Final takes
      // Preview's place; cards keep both.
      const b = ["Copy", g.final ? "Final" : "Preview", linkOf(g.boxUrl) ? "MaxPreps" : "slot"];
      return (a ? !same(r.a, a) : r.a.length !== 2 || /^\d+-\d+ F/.test(r.a[0])) || !same(r.b, b) || r.finalBox !== (g.final ? (made(g.contestId) ? "on" : "off") : null) || r.badge !== changedIds.has(g.contestId);
    });
    const shownFinals = b0.cards.filter((c) => byId[c.id]?.final).length + b0.rows.filter((r) => byId[r.id]?.final).length;
    check(T(`every compact row on ${finalDay} with a final shows it ("51-14 F", "2-0 FFT") in the kickoff's place, Copy, Final (in Preview's place) and MaxPreps under it; a started one without a final shows Fetch final and Preview`), b0.rows.length === rowsOn(finalCa) && rowBad.length === 0, { rows: b0.rows.length, finals: shownFinals, of: finalCa.length, bad: rowBad.slice(0, 3) });
    const fetchIds = [...b0.cards, ...b0.rows].filter((x) => x.acts?.includes("Fetch final") || x.a?.[0] === "Fetch final").map((x) => x.id).sort();
    check(T(`Fetch final only on the games that started without a final (${unfinished.length} on ${finalDay}: ${unfinished.map(matchup).join("; ")})`), same(fetchIds, unfinished.map((g) => g.contestId).sort()), { fetchIds });
    check(T("a Final made box on every card and row with a final, none without; score changed on exactly the two games marked before their final was read"), cardBad.length === 0 && rowBad.length === 0 && [...b0.cards, ...b0.rows].filter((x) => x.badge).map((x) => x.id).sort().join() === [...changedIds].sort().join(), { changed: [...changedIds] });
    const keys = await ev(`[...document.querySelectorAll("main h2")].find((h) => /Everything else/.test(h.textContent))?.textContent ?? ""`);
    check(T("the rows' heading keys both boxes once rows have finals"), /Preview/.test(keys) && /Final/.test(keys), keys);
    check(T(`no sideways scrolling on ${finalDay}'s board`), await noOverflow());
    await shot("finals-cards");
    await center(`main.max-w-3xl article [data-score-changed="${CARD_CHANGED.contestId}"]`);
    await shot("score-changed-card");
    await center(`main.max-w-3xl .lazy-row [data-score-changed="${ROW_CHANGED.contestId}"]`);
    await shot("finals-rows");
    await shot("score-changed-row");
    if (unfinished[0]) {
      await center(`main.max-w-3xl button[data-fetch-final="${unfinished[0].contestId}"]`);
      await shot("finals-rows-fetch");
    }

    // --- Fetch final: every answer, then a final ----------------------------
    const F = unfinished.find((g) => finalCa.indexOf(g) >= 10) ?? unfinished[0];
    if (!F) {
      check(T("Fetch final's answers"), null, `no started game without a final on ${finalDay}`);
    } else {
      const id = F.contestId;
      const btn = `main.max-w-3xl button[data-fetch-final="${id}"]`;
      const read = () => ev(`(() => { const b = document.querySelector(${JSON.stringify(btn)}); return b ? { text: b.textContent, title: b.getAttribute("title"), aria: b.getAttribute("aria-label") } : null; })()`);
      const at = (min) => new Date(Date.now() + min * 60000).toISOString();
      const rGame = at(4.5);
      const rAll = at(7.25);
      const rCool = at(118);
      const answers = [
        ["pending: MaxPreps has no final yet", { state: "pending", gameState: "in progress", delayMs: 1500 }, "No final yet", "MaxPreps has not posted this game's final yet."],
        // A compact row's button says only "Deleted" (its tooltip names
        // MaxPreps), and it stays until the next press.
        ["deleted on MaxPreps", { state: "deleted", delayMs: 300 }, "Deleted", "MaxPreps deleted this game."],
        ["429, this game's 5 minute limit", { status: 429, body: { error: "this game was fetched in the last 5 minutes", retryAt: rGame, limit: "game" }, delayMs: 300 }, `Try at ${clockPt(rGame)}`, "This game was fetched in the last 5 minutes."],
        ["429, the 30 per 10 minutes limit", { status: 429, body: { error: "the fetch limit (30 every 10 minutes) is used up", retryAt: rAll, limit: "all" }, delayMs: 300 }, `Try at ${clockPt(rAll)}`, "The site's fetch limit (30 every 10 minutes) is used up."],
        ["503 with retryAt, the breaker's cooldown", { status: 503, body: { error: "MaxPreps refused recent requests, so fetching is paused", retryAt: rCool }, delayMs: 300 }, `Try at ${clockPt(rCool)}`, "MaxPreps refused recent requests, so fetching pauses for a while."],
        ["503 without retryAt, MaxPreps refused this read", { status: 503, body: { error: "MaxPreps refused this fetch (HTTP 403)" }, delayMs: 300 }, "Fetch failed", "MaxPreps refused this read. Try again in a few minutes."],
        ["502, MaxPreps unreachable", { status: 502, body: { error: "MaxPreps could not be reached: timed out" }, delayMs: 300 }, "Fetch failed", null],
        ["409, not started by the worker's clock", { status: 409, body: { error: "the game has not started yet", startsAt: at(5) }, delayMs: 300 }, `Starts ${clockPt(at(5))}`, "This game has not started yet; Fetch final works from its kickoff on."],
        ["no answer (the connection dropped)", { drop: true, delayMs: 300 }, "Fetch failed", null],
      ];
      // Chrome sends a POST again once when a kept-alive connection dies
      // unanswered, so the dropped answer is queued for that retry too.
      const DROPS = 2;
      await center(btn);
      await sleep(300);
      const got = [];
      for (const [i, [name, answer, text, title]] of answers.entries()) {
        stub.queued.delete(id);
        stub.queue(id, ...Array(answer.drop ? DROPS : 1).fill(answer));
        const n0 = stub.presses.length;
        await page.click(btn);
        if (i === 0) {
          const mid = await read();
          // A second press while the first is out sends nothing.
          await page.click(btn);
          check(T("a press shows Fetching... at once, and a second press while it is out sends nothing"), mid?.text === "Fetching..." && mid.aria === `Fetching..., ${matchup(F)}`, mid);
        }
        await until(() => stub.presses.length > n0, 10000);
        await waitFor(`document.querySelector(${JSON.stringify(btn)})?.textContent !== "Fetching..."`, 10000);
        const r = await read();
        got.push({ name, ...r, ok: r?.text === text && r.title === title && r.aria === `${text}, ${matchup(F)}` });
        if (i === 0) {
          check(T("only one press reached the worker"), stub.presses.length === n0 + 1, stub.presses.length - n0);
          await shot("fetch-outcome-pending");
        }
        if (i === 2) await shot("fetch-outcome-try-at");
        if (answer.state === "deleted") {
          // It stays (no 4 s flash), and on the narrowest phone its row's
          // label leaves the team names room: "Deleted on MaxPreps" widened
          // the right-hand column to 175 px there, over both names.
          await sleep(4500);
          const kept = (await read())?.text;
          let narrow = null;
          if (mode === "phone") {
            await page.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 640, deviceScaleFactor: 2, mobile: true });
            await sleep(400);
            narrow = await ev(`(() => {
              const r = document.querySelector(${JSON.stringify(btn)}).closest(".lazy-row");
              const col = [...r.children].find((c) => c.querySelector('button[aria-label="Copy game line"]'));
              const left = col.getBoundingClientRect().left;
              const lines = [...r.children].filter((c) => c.tagName === "DIV" && c !== col);
              const right = Math.max(...lines.flatMap((l) => [...l.querySelectorAll("*")].map((e) => e.getBoundingClientRect().right)));
              return { col: Math.round(col.getBoundingClientRect().width), overlap: Math.max(0, Math.round(right - left)), names: lines.map((l) => Math.round(l.querySelector(".truncate")?.getBoundingClientRect().width ?? -1)) };
            })()`);
            await shot("fetch-outcome-deleted-320", false);
            await page.phone();
            await sleep(400);
          }
          check(T(`"Deleted" stays past the other outcomes' 4 s${mode === "phone" ? ", and at 320 px its row's team lines stay clear of the right-hand column with room for the names" : ""}`), kept === text && (narrow === null || (narrow.overlap === 0 && narrow.names.every((w) => w >= 20))), { kept, narrow });
        }
      }
      stub.queued.delete(id);
      check(T(`Fetch final shows every answer on its button (No final yet, Deleted, "Try at <Pacific time>" for both limits and the breaker, "Starts <Pacific time>" for a 409, Fetch failed otherwise), with why in its tooltip`), got.every((x) => x.ok), got);
      // Back to Fetch final once the last answer's few seconds are up.
      const reset = await waitFor(`document.querySelector(${JSON.stringify(btn)})?.textContent === "Fetch final"`, 6000);
      check(T("then the button is back to Fetch final"), reset);

      // A final, pressed from the keyboard: the score takes the button's
      // place, the row gains its box and Final link, and focus moves there.
      const F_FINAL = { away: 21, home: 14, winner: "away", forfeit: null };
      stub.queue(id, { final: F_FINAL, delayMs: 600 });
      await ev(`document.querySelector(${JSON.stringify(btn)}).focus(), true`);
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: String.fromCharCode(13) });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitFor(`!document.querySelector(${JSON.stringify(btn)})`, 10000);
      await sleep(300);
      const landed = (await ev(BOARD_JS)).rows.find((r) => r.id === id);
      const focus = await ev(`(() => { const a = document.activeElement; return { tag: a?.tagName, text: a?.textContent, href: a?.getAttribute("href") }; })()`);
      const said = await ev(`document.querySelector('[aria-live="polite"].sr-only')?.textContent ?? null`);
      const g2 = { ...F, final: { ...F_FINAL, at: "" } };
      check(T("a fetched final replaces the button with the score in its row, adds its Final made box and Final link, and takes the button's focus to Final"), !!landed && same(landed.a, [scoreText(F_FINAL), "score"]) && landed.b.includes("Final") && landed.finalBox === "off" && focus.tag === "A" && focus.text === "Final" && focus.href === `?page=prompts&prompt=final-score&date=${finalDay}&game=${id}`, { landed, focus });
      check(T("a screen reader hears the outcome"), said === `${matchup(g2)}: final, 21 to 14.`, said);
      await center(`main.max-w-3xl .lazy-row input[data-final-mark="${id}"]`);
      await shot("fetch-final-landed");
      await openBoard(`date=${finalDay}`, finalCa);
      const reread = (await ev(BOARD_JS)).rows.find((r) => r.id === id);
      check(T("the stored final comes back with the list after a reload"), !!reread && reread.a[0] === scoreText(F_FINAL) && !(await ev(`!!document.querySelector(${JSON.stringify(btn)})`)), reread);
    }

    // No Fetch final before kickoff: a future date has none, today only
    // on the games that have started.
    const future = gameDays.find((d) => d > todayPt && (lists[`ca|${d}`] ?? []).length > 0);
    if (future) {
      await openBoard(`date=${future}`, lists[`ca|${future}`]);
      const n = await ev(`document.querySelectorAll("button[data-fetch-final]").length`);
      check(T(`no Fetch final on a future date (${future}, ${lists[`ca|${future}`].length} games)`), n === 0, n);
    } else check(T("no Fetch final on a future date"), null, "no future date with games");
    const todayCa = past[`ca|${todayPt}`] ?? lists[`ca|${todayPt}`] ?? [];
    if (todayCa.length) {
      await openBoard(`date=${todayPt}`, todayCa);
      const ids = await ev(`[...document.querySelectorAll("main.max-w-3xl button[data-fetch-final]")].map((b) => b.dataset.fetchFinal)`);
      const t = Date.now();
      // The page reads its clock once a minute: a kickoff within the last
      // minute may show either way.
      const must = todayCa.filter((g) => !g.final && startedMs(g) <= t - 61000).map((g) => g.contestId);
      const may = new Set(todayCa.filter((g) => !g.final && startedMs(g) <= t).map((g) => g.contestId));
      check(T(`today (${todayPt}): Fetch final on the games that have started (${must.length}), none before kickoff`), must.every((x) => ids.includes(x)) && ids.every((x) => may.has(x)), { ids: ids.length, must: must.length });
    }

    // --- The Final link ------------------------------------------------------
    await openBoard(`date=${finalDay}`, finalCa);
    const finalLink = `main.max-w-3xl .lazy-row a[href*="prompt=final-score"][href*="game=${ROW_LINK.contestId}"]`;
    await center(finalLink);
    await sleep(500);
    await center(finalLink);
    await sleep(400);
    const at0 = await ev(`({ y: Math.round(scrollY), len: history.length, href: document.querySelector(${JSON.stringify(finalLink)}).getAttribute("href") })`);
    await page.click(finalLink);
    await waitFor(`document.querySelector('#final-score-card [data-field="team1Name"]')?.value === ${JSON.stringify(ROW_LINK.away.name)}`);
    await sleep(400);
    const at1 = await ev(`(() => { const p = new URLSearchParams(location.search); return { page: p.get("page"), prompt: p.get("prompt"), date: p.get("date"), game: p.get("game"), len: history.length, focus: document.activeElement?.id, shown: document.getElementById("final-score-card")?.getClientRects().length > 0 }; })()`);
    const linked = await fsVals();
    check(T("a row's Final opens Final Score filled from its game (Team 1 the away team's name and points, Team 2 the home team's) as a new history entry, focus on the card's title"), at0.href === `?page=prompts&prompt=final-score&date=${finalDay}&game=${ROW_LINK.contestId}` && at1.page === "prompts" && at1.prompt === "final-score" && at1.game === ROW_LINK.contestId && at1.date === finalDay && at1.len === at0.len + 1 && at1.shown && at1.focus === "final-score-title" && same(linked, finalWant(ROW_LINK)), { at0, at1, linked, want: finalWant(ROW_LINK) });
    await ev(`history.back(), true`);
    await sleep(800);
    const at2 = await ev(`({ page: new URLSearchParams(location.search).get("page"), y: Math.round(scrollY) })`);
    check(T("Back returns to the board at the same scroll spot"), (await pageTab()) === "Games" && at2.page === null && Math.abs(at2.y - at0.y) <= 2, { at0, at2 });

    // --- National cards ------------------------------------------------------
    if (finalNatl.length) {
      await openBoard(`tab=natl&date=${finalDay}`, finalNatl);
      const n = await ev(BOARD_JS);
      const natlBy = Object.fromEntries(finalNatl.map((g) => [g.contestId, g]));
      const bad = n.cards.filter((c) => !natlBy[c.id] || (natlBy[c.id].final ? c.top !== cardTop(natlBy[c.id]) || !c.acts.includes("Final") || c.finalBox === null : c.finalBox !== null));
      check(T(`every National card on ${finalDay} shows its final, its Final made box and Final`), n.cards.length === finalNatl.length && n.rows.length === 0 && bad.length === 0, { cards: n.cards.length, finals: finalNatl.filter((g) => g.final).length, bad: bad.slice(0, 3) });
      check(T("no sideways scrolling on the National tab"), await noOverflow());
      await shot("finals-national");
    } else check(T("National cards with finals"), null, `no National games on ${finalDay}`);

    // --- A forfeit and a tie ---------------------------------------------------
    const search = async (pick, name) => {
      const g = pick.g;
      const list = (pick.scope === "ca" ? past[`ca|${g.dateLocal}`] : null) ?? [];
      if (pick.scope === "natl") await openBoard(`tab=natl&date=${g.dateLocal}`, past[`natl|${g.dateLocal}`] ?? [g]);
      else {
        await page.goto(`${BASE}/?date=${g.dateLocal}&q=${encodeURIComponent(name)}`);
        await waitFor(`!!document.querySelector('main.max-w-3xl a[href*="game=${g.contestId}"]')`);
        await sleep(400);
      }
      return { b: await ev(BOARD_JS), list };
    };
    if (forfeitPick) {
      const g = forfeitPick.g;
      const { b } = await search(forfeitPick, g.away.name);
      const card = b.cards.find((c) => c.id === g.contestId);
      check(T(`a forfeit's card: "${cardTop(g)}" (${matchup(g)}, ${g.dateLocal}${planted.some((p) => p.includes(g.contestId)) ? ", planted" : ", a real forfeit"})`), !!card && card.top === cardTop(g) && / FFT$/.test(scoreText(g.final)), card);
      await center(`main.max-w-3xl article a[href*="game=${g.contestId}"]`);
      await shot("finals-forfeit-card");
    } else check(T("a forfeit's card"), null, "no forfeit, and nothing to plant one on");
    if (tiePick) {
      const g = tiePick.g;
      const { b } = await search(tiePick, g.home.name);
      const where = b.cards.find((c) => c.id === g.contestId) ?? b.rows.find((r) => r.id === g.contestId);
      const text = where?.top ?? where?.a?.[0];
      check(T(`a tie shows "${scoreText(g.final)}" (${matchup(g)}, ${g.dateLocal}${planted.some((p) => p.includes(g.contestId)) ? ", planted" : ", a real tie"})`), text === scoreText(g.final) && g.final.away === g.final.home, where);
      await center(`main.max-w-3xl a[href*="game=${g.contestId}"]`);
      await shot("finals-tie");
    } else check(T("a tie"), null, "no tie, and nothing to plant one on");

    // --- Final Score's picker ---------------------------------------------------
    await page.goto(`${BASE}/?page=prompts&prompt=final-score`);
    await fsReady();
    const opened = await ev(`${fsPicker}.querySelector("input[type=date]").value`);
    check(T(`the Final Score picker opens on the latest date with finals (${finalDay})`), opened === finalDay, opened);
    await waitFor(`document.querySelectorAll("#final-score-card fieldset [data-pick]").length === ${finalCa.length + finalNatl.length}`);
    const p0 = await ev(PICKER_JS);
    const listed = [["California games", finalCa], ["National games", finalNatl]].filter(([, l]) => l.length);
    const pt = Date.now();
    const pickerBad = [];
    for (const [label, games] of listed) {
      const sec = p0.find((s) => s.label === label);
      games.forEach((g, i) => {
        const r = sec?.rows[i];
        const started = pt >= startedMs(g);
        const final = stub.finalFor(g);
        const ok = !!r && r.matchup === matchup(g) && (final ? r.score === scoreText(final) && !r.fetch && r.box?.id === g.contestId && r.box.on === made(g.contestId) : r.score === null && r.fetch === started && r.box === null) && r.badge === changedIds.has(g.contestId);
        if (!ok) pickerBad.push({ label, i, want: { matchup: matchup(g), final, started }, got: r });
      });
    }
    check(T("the picker lists the date's California and National games, each with its final (and Final made box) or, started without one, Fetch final; score changed on the two changed games"), p0.length === listed.length && pickerBad.length === 0, pickerBad.slice(0, 3));
    check(T("no sideways scrolling on Final Score with its picker"), await noOverflow());
    // One Tab stop per kind in the list: the active row's box, pick button
    // and Fetch final; every other row's Fetch final is out of the Tab
    // order (on a Friday night every game shows one). An arrow key on a
    // Fetch final moves to the next row, as on the row itself.
    const pickerFetch = await ev(`[...document.querySelectorAll("#final-score-card fieldset button[data-fetch-final]")].map((b) => b.dataset.fetchFinal)`);
    if (pickerFetch.length === 0) check(T("the picker's Tab stops and arrow keys with Fetch final"), null, `no started game without a final on ${finalDay}`);
    else {
      const stops = await ev(`(() => {
        const list = document.querySelector("#final-score-card fieldset .scroll-box");
        const active = [...list.querySelectorAll("button[data-row]")].find((b) => b.tabIndex === 0)?.closest("[data-pick]");
        return {
          kinds: [...list.querySelectorAll("button, input")].filter((el) => el.tabIndex >= 0).map((el) => (el.dataset.fetchFinal ? "fetch" : el.dataset.row !== undefined ? "row" : "box")),
          strayFetch: [...list.querySelectorAll("button[data-fetch-final]")].filter((b) => b.tabIndex >= 0 && b.closest("[data-pick]") !== active).length,
        };
      })()`);
      const id = pickerFetch[0];
      await ev(`document.querySelector('#final-score-card fieldset button[data-fetch-final="${id}"]').focus(), true`);
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
      const moved = await ev(`(() => {
        const rows = [...document.querySelectorAll("#final-score-card fieldset button[data-row]")];
        const from = document.querySelector('#final-score-card fieldset button[data-fetch-final="${id}"]').closest("[data-pick]").querySelector("button[data-row]");
        return { at: rows.indexOf(document.activeElement), want: Math.min(rows.length - 1, rows.indexOf(from) + 1) };
      })()`);
      check(T("the picker keeps one Tab stop per kind (the active row's box, row and Fetch final), and ArrowDown on a Fetch final moves to the next row"), stops.strayFetch === 0 && stops.kinds.length <= 3 && moved.at === moved.want && moved.at >= 0, { fetchButtons: pickerFetch.length, stops, moved });
    }
    await center(`#final-score-card fieldset [data-score-changed="${ROW_CHANGED.contestId}"]`);
    await shot("score-changed-picker");

    // A pick fills names and points as the board shows them; the selected
    // game's Final made box and its score changed badge sit under Clear.
    await fsPick(CARD_CHANGED);
    const v1 = await fsVals();
    const h1 = await fsHead();
    const url1 = await ev(`location.search`);
    check(T(`a pick fills Final Score as the board shows ${matchup(CARD_CHANGED)} (${scoreText(CARD_CHANGED.final)}): Team 1 away, Team 2 home`), same(v1, finalWant(CARD_CHANGED)) && h1.status === `Filled from ${matchup(CARD_CHANGED)}.` && url1.includes(`game=${CARD_CHANGED.contestId}`) && url1.includes("prompt=final-score"), { v1, h1, url1 });
    check(T("the selected game shows its Final made box (checked) and score changed beside it"), h1.box?.id === CARD_CHANGED.contestId && h1.box.on && h1.badge, h1);
    await shot("final-score-picked", true);
    await page.click(`#final-score-card button[aria-label="Swap teams"]`);
    const sw = await fsVals();
    await page.click(`#final-score-card button[aria-label="Swap teams"]`);
    const swBack = await fsVals();
    const w1 = finalWant(CARD_CHANGED);
    check(T("Swap teams trades both names and both scores, and back"), same(sw, { team1Name: w1.team2Name, team1Score: w1.team2Score, team2Name: w1.team1Name, team2Score: w1.team1Score }) && same(swBack, w1), { sw, swBack });

    // score changed clears only by unchecking and checking again: then the
    // box's time is after the final's, everywhere the game shows.
    const chip = `#final-score-title ~ div input[data-final-mark="${CARD_CHANGED.contestId}"]`;
    await page.click(chip);
    await until(() => stub.marks.get(CARD_CHANGED.contestId)?.made === false, 5000);
    await sleep(300);
    const h2 = await fsHead();
    await page.click(chip);
    await until(() => stub.marks.get(CARD_CHANGED.contestId)?.made === true, 5000);
    await sleep(400);
    const h3 = await fsHead();
    const pickerBadge = await ev(`!!document.querySelector('#final-score-card fieldset [data-score-changed="${CARD_CHANGED.contestId}"]')`);
    check(T("unchecking then checking the box clears score changed (chip and picker), the mark checked again"), !h2.box.on && !h2.badge && h3.box.on && !h3.badge && !pickerBadge && !stub.changed(CARD_CHANGED.contestId), { h2, h3, pickerBadge });
    await page.click(`[aria-label="Page"] button:first-child`);
    await sleep(500);
    const onBoard = await ev(`({ card: !!document.querySelector('main.max-w-3xl [data-score-changed="${CARD_CHANGED.contestId}"]'), row: !!document.querySelector('main.max-w-3xl [data-score-changed="${ROW_CHANGED.contestId}"]'), box: document.querySelector('main.max-w-3xl input[data-final-mark="${CARD_CHANGED.contestId}"]')?.checked })`);
    check(T("on the board too: that card's badge gone, its box checked; the other changed game keeps its badge"), !onBoard.card && onBoard.row && onBoard.box === true, onBoard);
    await page.click(`[aria-label="Page"] button:nth-child(2)`);
    await sleep(400);

    // The forfeit's and the tie's one-line notes.
    for (const [kind, pick, name] of [["forfeit", forfeitPick, (g) => g.away.name], ["tie", tiePick, (g) => g.home.name]]) {
      if (!pick) {
        check(T(`the ${kind}'s note`), null, `no ${kind}`);
        continue;
      }
      const g = pick.g;
      await fsDate(g.dateLocal);
      await fsReady();
      await page.type(`#final-score-card fieldset input[type=search]`, name(g));
      await sleep(300);
      await fsPick(g);
      const v = await fsVals();
      const h = await fsHead();
      check(T(`the ${kind}'s note: "${noteFor(g)}", the posted points filled`), h.note === noteFor(g) && same(v, finalWant(g)), { h, v });
      if (kind === "forfeit") await shot("final-score-forfeit-note", true);
      await page.type(`#final-score-card fieldset input[type=search]`, "");
    }

    // Fetch final in the picker: the pick fills the names with the scores
    // blank; a fetched final fills them in.
    const F2 = unfinished.find((g) => g.contestId !== F?.contestId);
    if (!F2) check(T("Fetch final in the picker"), null, `no second started game without a final on ${finalDay}`);
    else {
      await fsDate(finalDay);
      await fsReady();
      await page.type(`#final-score-card fieldset input[type=search]`, F2.away.name);
      await sleep(300);
      await fsPick(F2);
      const v = await fsVals();
      const h = await fsHead();
      check(T("a pick without a final fills the names, the scores left blank, and says so"), same(v, finalWant(F2)) && h.status === `Filled from ${matchup(F2)}. No final yet, so the scores are blank.` && h.box === null, { v, h });
      const F2_FINAL = { away: 28, home: 27, winner: "away", forfeit: null };
      stub.queue(F2.contestId, { final: F2_FINAL, delayMs: 300 });
      await page.click(`#final-score-card fieldset button[data-fetch-final="${F2.contestId}"]`);
      await waitFor(`document.querySelector('#final-score-card [data-field="team1Score"]').value === "28"`, 10000);
      await sleep(300);
      const v2 = await fsVals();
      const h2b = await fsHead();
      const row = (await ev(PICKER_JS)).flatMap((s) => s.rows).find((r) => r.matchup === matchup(F2));
      check(T("Fetch final in the picker: the row shows the final, the form fills in 28 and 27, the selected game gains its box"), row?.score === "28-27 F" && !row.fetch && same(v2, { ...finalWant(F2), team1Score: "28", team2Score: "27" }) && h2b.status === "Filled in the final, 28-27." && h2b.box?.id === F2.contestId, { row, v2, h2b });
      await page.type(`#final-score-card fieldset input[type=search]`, "");
    }

    // --- Final made, shared and written through --------------------------------
    // A failed write puts the box back and names it.
    stub.failPut.add(ROW_FAIL.contestId);
    await openBoard(`date=${finalDay}`, finalCa);
    await center(`main.max-w-3xl input[data-final-mark="${ROW_FAIL.contestId}"]`);
    await page.click(`main.max-w-3xl input[data-final-mark="${ROW_FAIL.contestId}"]`);
    await waitFor(`!!document.querySelector("[data-mark-error]")`, 5000);
    const toast = await ev(`document.querySelector("[data-mark-error]")?.textContent ?? ""`);
    const reverted = await ev(`document.querySelector('input[data-final-mark="${ROW_FAIL.contestId}"]').checked === false`);
    check(T('a failed Final made write puts the box back and says "Could not save "Final made""'), toast.includes('Could not save "Final made"') && reverted, { toast, reverted });
    stub.failPut.clear();
    if (mode === "phone") {
      // Two sessions: a check in one shows in the other by its next poll
      // (every 20 s while visible), without a reload, and back.
      other = await launch();
      const pageB = await other.newPage();
      await pageB.init();
      await pageB.desktop();
      await pageB.goto(`${BASE}/?date=${finalDay}`);
      await sleep(1500);
      const box = `main.max-w-3xl input[data-final-mark="${ROW_TWO.contestId}"]`;
      await center(box);
      await page.click(box);
      const flipped = await ev(`document.querySelector(${JSON.stringify(box)}).checked`);
      await until(() => stub.marks.get(ROW_TWO.contestId)?.made === true, 5000);
      const t0 = Date.now();
      let seen = false;
      while (!seen && Date.now() - t0 < 30000) {
        await sleep(250);
        seen = (await pageB.eval(`document.querySelector(${JSON.stringify(box)})?.checked ?? null`)) === true;
      }
      const tookB = Date.now() - t0;
      check(T("Final made in two sessions: checked in one at once, written, and shown in the other by its next poll without a reload"), flipped && stub.marks.get(ROW_TWO.contestId)?.made === true && seen && tookB <= 22000, { flipped, seen, tookMs: tookB });
      await pageB.eval(`document.querySelector(${JSON.stringify(box)}).scrollIntoView({ block: "center" }), true`);
      await sleep(300);
      await pageB.shot(join(OUT, `${mode}-final-made-session-b.png`), { full: false });
      await pageB.click(box);
      await until(() => stub.marks.get(ROW_TWO.contestId)?.made === false, 5000);
      const t1 = Date.now();
      let back = false;
      while (!back && Date.now() - t1 < 30000) {
        await sleep(250);
        back = (await ev(`document.querySelector(${JSON.stringify(box)}).checked`)) === false;
      }
      check(T("and back: unchecked in the second session, the first follows by its poll"), back && Date.now() - t1 <= 22000, { back, tookMs: Date.now() - t1 });
    }
  } finally {
    await browser.close();
    if (other) await other.close();
  }
}

try {
  console.log(`site ${BASE} (web/dist, /api from ${API}); today ${todayPt}; picker start ${pickerStart}; busy ${busy}`);
  console.log(`games: NIAA ${niaa ? `${niaa.away.name} at ${niaa.home.name}` : "none"}, neutral ${neutral ? `${neutral.away.name} vs ${neutral.home.name}` : "none"}, National ${national ? `${national.away.name} at ${national.home.name}` : "none"}, row ${rowGame ? `${rowGame.away.name} at ${rowGame.home.name}` : "none"}`);
  const finalsFrom = PAYLOADS ? `${stub.payloads.files} payloads in ${PAYLOADS} (${stub.payloads.finals.size} finals)` : "the live lists";
  console.log(`finals from ${finalsFrom}; latest date with finals ${finalDay ?? "none"}; forfeit ${forfeitPick ? `${matchup(forfeitPick.g)} ${forfeitPick.g.dateLocal}` : "none"}; tie ${tiePick ? `${matchup(tiePick.g)} ${tiePick.g.dateLocal}` : "none"}`);
  for (const p of planted) console.log(`planted: ${p}`);
  // UI_CHECK_ONLY=prompts or =finals runs one half.
  const only = process.env.UI_CHECK_ONLY ?? "";
  for (const mode of ["phone", "desktop"]) {
    if (only !== "finals") {
      try {
        await run(mode);
      } catch (err) {
        check(`${mode}: ran to the end`, false, String(err?.stack ?? err).slice(0, 600));
      }
    }
    if (only !== "prompts") {
      try {
        await runFinals(mode);
      } catch (err) {
        check(`${mode}: finals: ran to the end`, false, String(err?.stack ?? err).slice(0, 600));
      }
    }
  }
} finally {
  server.close();
}
const failed = results.filter((r) => r.ok === false);
const skipped = results.filter((r) => r.ok === null);
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
console.log(`\n${results.length - failed.length - skipped.length} passed, ${failed.length} failed, ${skipped.length} skipped; screenshots in ${OUT}`);
process.exit(failed.length ? 1 : 0);
