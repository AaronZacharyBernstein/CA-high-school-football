#!/usr/bin/env node
// Headless Chrome check of the web app's Prompts tab and the Games tab's
// Preview action, on a 390 px touch phone and a 1280 px desktop (spec
// 2026-09-30). It serves web/dist (build it first: npm --prefix web run
// build), forwards GET /api/* to the live board (read-only; never /admin),
// finds suitable games in the live data, and checks:
//   - old Prompts storage deleted on load; forms blank; the checklist and
//     actions (Save/Share image on the phone, Copy image on the desktop)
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
// Screenshots land in the output folder.
//
// Usage: node scripts/ui-check.mjs [outDir] [apiOrigin]
// Exits non-zero when a check fails. A check needing a kind of game the
// board has none of (off season) is reported as SKIP, each on its own line.
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "web", "dist");
const OUT = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "hs-slate-ui-check-")));
const API = process.argv[3] ?? "https://hs-slate.aaronbernstein2005.workers.dev";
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
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://local");
    if (url.pathname.startsWith("/api/")) {
      if (req.method !== "GET") return res.writeHead(405).end();
      const c = await api(url.pathname + url.search);
      let body = c.body;
      if (noUrl.size && url.pathname === "/api/games" && c.status === 200) {
        const list = JSON.parse(body.toString("utf8"));
        for (const g of list.games ?? []) if (noUrl.has(g.contestId)) g.boxUrl = noUrl.get(g.contestId);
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

async function run(mode) {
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
    const val = (key) => ev(`document.querySelector('[data-field="${key}"]')?.value ?? null`);
    const vals = () =>
      ev(`Object.fromEntries([...document.querySelectorAll('#game-preview-card input[data-field]')].map((i) => [i.dataset.field, i.value]))`);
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

    // Old storage goes on load; forms start blank; the card's parts.
    await page.goto(`${BASE}/?page=prompts`);
    await ev(`(() => { localStorage.setItem(${JSON.stringify(OLD_KEYS[0])}, JSON.stringify({ week: "5", team1: "Old Team" })); localStorage.setItem(${JSON.stringify(OLD_KEYS[1])}, "{}"); localStorage.setItem("unrelated.key", "keep"); return true; })()`);
    await page.goto(`${BASE}/?page=prompts`);
    const store = await ev(`({ old: Object.keys(localStorage).filter((k) => k.startsWith("hs-slate.prompt.")), other: localStorage.getItem("unrelated.key") })`);
    check(T("old Prompts storage deleted on load, other keys kept"), store.old.length === 0 && store.other === "keep", store);
    check(T("forms start blank (the old draft is not restored)"), (await val("week")) === "" && (await val("team1")) === "" && (await val("team1Name")) === "");
    check(T("no Fill last week button, draft note or storage footer"), !/Fill last week|saved on this device|Drafts and saved lists/i.test(await ev(`document.body.innerText`)));
    const checklist = await ev(`[...document.querySelectorAll("#game-preview-card ol li")].map((li) => li.innerText.replace(/\\s+/g, " ").trim())`);
    check(T("the five-image checklist, in order"), checklist.length === 5 && checklist[0] === "IMAGE 1: Reference photo. The reference photo for the original graphic we want to recreate." && checklist[4] === "IMAGE 5: Team 2 logo. The official logo beneath Team 2's name on the RIGHT side.", checklist);
    const actions = await ev(`[...document.querySelectorAll("#game-preview-card section[aria-label=Actions] button, #game-preview-card section[aria-label=Actions] a")].map((b) => b.textContent.trim())`);
    const deviceOk = mode === "phone" ? actions.includes("Save/Share image") && !actions.includes("Copy image") : actions.includes("Copy image") && !actions.includes("Save/Share image");
    check(T(`actions: Copy prompt, Download reference image, ${mode === "phone" ? "Save/Share image" : "Copy image"}`), actions.includes("Copy prompt") && actions.includes("Download reference image") && deviceOk, actions);
    check(T("reference thumbnail loads"), await ev(`(() => { const i = document.querySelector("#game-preview-card img"); return i.complete && i.naturalWidth > 0 && i.getAttribute("src") === "/prompts/game-preview-reference.png"; })()`));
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

    // Fixed-height boxes; Copy from a scrolled box writes everything.
    const maxPx = mode === "phone" ? 416 : 640;
    for (const card of ["game-preview", "top10-california"]) {
      const b = await ev(`(() => { const b = document.getElementById("${card}-preview-box"); const cs = getComputedStyle(b); return { overflowY: cs.overflowY, maxH: parseFloat(cs.maxHeight), client: b.clientHeight }; })()`);
      check(T(`${card} preview: fixed ${maxPx} px max height, scrolls inside`), b.overflowY === "auto" && b.maxH === maxPx && b.client <= maxPx, b);
    }
    const scrolled = await ev(`(() => { const b = ${gpBox}; b.scrollTop = Math.floor(b.scrollHeight / 2); return b.scrollTop; })()`);
    await page.click(copyBtn("game-preview"));
    await sleep(300);
    const clip = await readClip();
    const full = await ev(`${gpBox}.textContent`);
    check(T("Copy from a scrolled preview writes the FULL Game Preview prompt"), scrolled > 1000 && clip === full && clip.startsWith("@Create image\n\n# MASTER PROMPT") && clip.endsWith("game date/time, and team colors were replaced.") && clip.includes(`**Team Name:** [${name1}]`), { scrolled, clip: clip.length, full: full.length });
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
    check(T("nothing written to browser storage"), (await ev(`Object.keys(localStorage).filter((k) => k.startsWith("hs-slate.prompt."))`)).length === 0);
    check(T("no sideways scrolling on Prompts"), await noOverflow());
    await page.shot(join(OUT, `${mode}-prompts-filled.png`));

    // A Games round trip keeps what was typed.
    await page.type(`[data-field="team1Record"]`, "9-9");
    await page.click(`[aria-label="Page"] button:first-child`);
    await sleep(300);
    const onGames = await pageTab();
    // Prompts is the second of the three tabs (Games | Prompts | Logos).
    await page.click(`[aria-label="Page"] button:nth-child(2)`);
    await sleep(300);
    check(T("Games and back keeps what was typed"), onGames === "Games" && (await pageTab()) === "Prompts" && (await val("team1Record")) === "9-9" && (await val("week")) === "5", { onGames });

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
    if (target) {
      await page.goto(link(target));
      await waitFor(`document.querySelector('[data-field="team1Name"]')?.value !== ""`);
      await sleep(300);
      await page.shot(join(OUT, `${mode}-prompts-deeplink.png`));
    }
    await page.goto(`${BASE}/?page=prompts`);
    await pickerReady();
    await page.shot(join(OUT, `${mode}-prompts-blank.png`), { full: false });
  } finally {
    await browser.close();
  }
}

try {
  console.log(`site ${BASE} (web/dist, /api from ${API}); today ${todayPt}; picker start ${pickerStart}; busy ${busy}`);
  console.log(`games: NIAA ${niaa ? `${niaa.away.name} at ${niaa.home.name}` : "none"}, neutral ${neutral ? `${neutral.away.name} vs ${neutral.home.name}` : "none"}, National ${national ? `${national.away.name} at ${national.home.name}` : "none"}, row ${rowGame ? `${rowGame.away.name} at ${rowGame.home.name}` : "none"}`);
  for (const mode of ["phone", "desktop"]) {
    try {
      await run(mode);
    } catch (err) {
      check(`${mode}: ran to the end`, false, String(err?.stack ?? err).slice(0, 600));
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
