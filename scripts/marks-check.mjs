#!/usr/bin/env node
// Headless Chrome check of the shared "Preview made" marks (spec
// 2026-10-01) and "Final made" marks (spec 2026-11-07), on a 390 px touch
// phone and a 1280 px desktop, with TWO separate browser sessions (two
// Chrome processes, two profiles) on one site. It needs a real worker with a
// database, since it writes marks: `npx wrangler dev` over the local D1
// (migrations applied, web/dist built).
// Preview made, on the busiest California date of the next two weeks:
//   - a box on every California card and compact row, every National card,
//     every Game Preview picker row and the selected game in the Game
//     Preview card; the compact box small, its tap area (hit-tested, and a
//     real touch in the page's left padding) large; labels, and the compact
//     rows' key staying in view while the rows scroll
//   - a box checked from the /api/games list alone (polls held back)
//   - a click flips the box at once, before the write lands (the write is
//     held for 1.5 s), and the server stores it
//   - the other session shows it after a poll, without a reload; and the
//     same back the other way (uncheck)
//   - a failed write puts the box back and shows the error
//   - no marks requests while the page is hidden; one at once when it shows
//     again or regains focus; about one every 20 s while visible
//   - the picker, the card and the Games tab share one mark; the Prompts
//     tab picks up the other session's changes by polling; the picker stops
//     polling its date once Prompts is hidden under Games
//   - the Copy line and the Game Preview prompt never carry the mark
// Final made, the same checks on the latest date with finals (GET
// /api/finals/latest, where the Final Score picker opens), plus:
//   - a box only on games with a final: every California card and compact
//     row and every National card with one, none on the others (nor on any
//     game of the Preview made date, which has no finals); a compact row
//     with a final splits its box column, Preview made's tap area the top
//     half and Final made's the bottom half (hit-tested, and real touches)
//   - the error toast names Final made
//   - Preview made and Final made of one game are independent
//   - the Final Score picker: a box on every row with a final, none on the
//     others; the selected game's own box in the Final Score card
//   - score changed (needs --persist-to): with the box checked in one
//     session, the game's stored final is corrected in the local database
//     (a different score, a later fetched_at); both sessions show the badge
//     after a poll on its card or row, its picker row and beside the
//     selected game, and with it the corrected score there and in the
//     untouched Final Score form; a repeated PUT true keeps it; unchecking
//     clears it at once and checking again keeps it cleared; a later
//     correction flags it again; a reload shows the corrected score; and a
//     box checked on a page still showing the old score (the final corrected
//     after it loaded, its polls held) sends that score, so the write's
//     answer flags the game at once and the stored score follows
//   - surviving runs: the engine tests that run sweeps, patches and the
//     finals check over marked games must exist (the check names them), and
//     (needs --persist-to) rewriting a marked game's games row leaves every
//     final_marks row as it was
//   - no Fetch final press leaves the page: the check blocks them all, since
//     one would make the worker read MaxPreps
// Both: no sideways scrolling and nothing past a card's edge at 320, 360,
// 375 and 390 px.
// Every mark it touches is put back as it found it, and so is every stored
// final it corrects. Screenshots land in the output folder.
//
// Usage: node scripts/marks-check.mjs [outDir] [base] [--allow-prod] [--persist-to <dir>]
// It refuses a workers.dev base (production) without --allow-prod.
// --persist-to names the folder `npx wrangler dev --persist-to <dir>` keeps
// the local D1 in. The database steps run `wrangler d1 execute --local` on
// it (never --remote), only for a local base, and are skipped without it.
// MARKS_CHECK_ONLY=preview or =finals runs one half.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { launch, sleep } from "./cdp.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const args = [];
// undefined: no --persist-to; "" when it came without a folder.
let persistArg;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--persist-to") persistArg = argv[++i] ?? "";
  else if (a.startsWith("--persist-to=")) persistArg = a.slice("--persist-to=".length);
  else if (!a.startsWith("--")) args.push(a);
}
const OUT = resolve(args[0] ?? mkdtempSync(join(tmpdir(), "hs-slate-marks-check-")));
const BASE = (args[1] ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const PERSIST = persistArg ? resolve(persistArg) : null;
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE);
// Which halves run: "" both, "preview" or "finals" one.
const ONLY = process.env.MARKS_CHECK_ONLY ?? "";
const refusal =
  /workers\.dev/.test(BASE) && !process.argv.includes("--allow-prod")
    ? `refusing to write marks on ${BASE} (production) without --allow-prod`
    : !["", "preview", "finals"].includes(ONLY)
      ? `MARKS_CHECK_ONLY must be preview or finals, not ${ONLY}`
      : persistArg === ""
        ? "--persist-to needs the folder wrangler dev keeps the local D1 in"
        : PERSIST && !LOCAL
          ? `refusing --persist-to with ${BASE}: the database steps edit a local D1, which only a local wrangler dev serves`
          : PERSIST && !existsSync(PERSIST)
            ? `no folder ${PERSIST}`
            : null;
if (refusal) console.error(refusal);
else mkdirSync(OUT, { recursive: true });

const POLL_MS = 20000;
const getJson = async (path) => {
  const r = await fetch(BASE + path, { headers: { "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};
const setMark = async (contestId, made) => {
  const r = await fetch(`${BASE}/api/marks`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ contestId, made }) });
  if (!r.ok) throw new Error(`set ${contestId}: HTTP ${r.status}`);
};
const madeOn = async (date) => new Set((await getJson(`/api/marks?date=${date}`)).made);
// The Final made counterparts. A write answers {contestId, made, updatedAt,
// changed}; a poll {date, made, unmade, changed}.
const setFinalMark = async (contestId, made) => {
  const r = await fetch(`${BASE}/api/final-marks`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ contestId, made }) });
  if (!r.ok) throw new Error(`set final ${contestId}: HTTP ${r.status}`);
  return r.json();
};
const finalMarksOn = (date) => getJson(`/api/final-marks?date=${date}`);
const finalMadeOn = async (date) => new Set((await finalMarksOn(date)).made);

// The local D1 that wrangler dev serves from PERSIST, through wrangler's own
// CLI and always with --local: the results of each statement in command
// (several may be joined with ";"). Asynchronous, so the sessions' held
// requests and polls keep flowing while wrangler runs.
const execFileP = promisify(execFile);
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
async function sql(command) {
  if (!PERSIST) throw new Error("the database steps need --persist-to");
  try {
    const { stdout } = await execFileP(
      process.execPath,
      [WRANGLER, "d1", "execute", "hs-slate", "--local", "--persist-to", PERSIST, "--json", "--command", command],
      { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    );
    return JSON.parse(stdout).map((r) => r.results);
  } catch (err) {
    throw new Error(`wrangler d1 execute --local failed: ${String(err?.stderr || err?.stdout || err).slice(0, 600)}`);
  }
}
const lit = (v) =>
  v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`;

// The busiest California date in the next two weeks: its list has rows.
const PT = "America/Los_Angeles";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: PT }).format(Date.now());
const addDays = (d, n) => {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day + n)).toISOString().slice(0, 10);
};
// The date and the games the checks use, and the marks they started with;
// main() sets them before any check runs.
let DATE, OTHER, ca, natl, CARD, ROW, PICK, PICK2, touched, initial;
// The Final made half's: the latest date with finals and another date for
// its picker, that date's lists, its games (a card, a compact row past the
// 12th, two more cards for the picker; each with a plain final and no mark
// of either kind), the marks they started with, and the stored finals the
// score changed checks correct (FROW's and FCARD's, as game_finals rows).
let FDATE, FOTHER, fca, fnatl, FCARD, FROW, FPICK, FPICK2, fTouched, pTouchedF, initialF, initialPF;
let storedBefore = [];
const name = (g) => `${g.away.name} ${g.neutral ? "vs" : "at"} ${g.home.name}`;
// As the board writes a final: "51-14 F", a forfeit "2-0 FFT".
const finalText = (f) => `${f.away}-${f.home} ${f.forfeit ? "FFT" : "F"}`;

const results = [];
// ok null reports the check as skipped (SKIP), with why in detail.
const check = (n, ok, detail) => {
  results.push({ name: n, ok: ok === null ? null : !!ok, detail });
  console.log(`${ok === null ? "SKIP" : ok ? "PASS" : "FAIL"} ${n}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};

// Every Chrome a session started and has not closed. main() closes any left
// after each mode (a session whose setup failed, or one a failed run never
// reached): an open Chrome keeps Node from exiting.
const browsers = new Set();
const closeAll = async () => {
  for (const browser of [...browsers]) {
    browsers.delete(browser);
    await browser.close().catch(() => undefined);
  }
};

// One browser session: its own Chrome, profile and page, a log of its polls
// of each mark (polls: Preview made, fpolls: Final made), its mark writes
// (kind "preview" or "final"), switches to hold or fail its writes and to
// hold its polls, and a log of Fetch final presses, which never reach the
// worker: a press would make it read MaxPreps, so the session fails each one
// (runFinals checks there were none).
async function session(mode) {
  const browser = await launch();
  browsers.add(browser);
  await browser.send("Browser.grantPermissions", { origin: BASE, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
  const page = await browser.newPage();
  await page.init();
  if (mode === "phone") await page.phone();
  else await page.desktop();
  await page.send("Network.enable");
  const polls = [];
  const fpolls = [];
  const writes = [];
  const presses = [];
  const heldPolls = [];
  let writeMode = "pass";
  let holdPolls = false;
  const go = (requestId) => void page.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
  const isPoll = (url) => url.includes("/api/marks?date=") || url.includes("/api/final-marks?date=");
  browser.listeners.add((msg) => {
    if (msg.method === "Network.requestWillBeSent") {
      const url = msg.params.request.url;
      const at = () => ({ t: Date.now(), date: new URL(url).searchParams.get("date") });
      if (url.includes("/api/marks?date=")) polls.push(at());
      if (url.includes("/api/final-marks?date=")) fpolls.push(at());
    }
    if (msg.method !== "Fetch.requestPaused") return;
    const { requestId, request } = msg.params;
    if (request.url.includes("/api/finals/fetch")) {
      presses.push({ at: Date.now(), body: request.postData });
      void page.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
      return;
    }
    if (isPoll(request.url)) {
      if (holdPolls) heldPolls.push(requestId);
      else go(requestId);
      return;
    }
    writes.push({ at: Date.now(), kind: request.url.includes("/api/final-marks") ? "final" : "preview", body: request.postData });
    // A held failure, so the flip shows before the revert.
    if (writeMode === "fail") setTimeout(() => void page.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => undefined), 1500);
    else if (writeMode === "hold") setTimeout(() => go(requestId), 1500);
    else go(requestId);
  });
  await page.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/marks", requestStage: "Request" },
      { urlPattern: "*/api/marks?date=*", requestStage: "Request" },
      { urlPattern: "*/api/final-marks", requestStage: "Request" },
      { urlPattern: "*/api/final-marks?date=*", requestStage: "Request" },
      { urlPattern: "*/api/finals/fetch*", requestStage: "Request" },
    ],
  });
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
  return {
    browser,
    page,
    ev,
    waitFor,
    polls,
    fpolls,
    writes,
    presses,
    setWriteMode: (m) => (writeMode = m),
    holdPolls: (on) => {
      holdPolls = on;
      if (!on) for (const id of heldPolls.splice(0)) go(id);
    },
    box: (id, within = "") => `${within} input[data-mark="${id}"]`.trim(),
    fbox: (id, within = "") => `${within} input[data-final-mark="${id}"]`.trim(),
    badge: (id, within = "") => `${within} [data-score-changed="${id}"]`.trim(),
    checked: (sel) => ev(`[...document.querySelectorAll(${JSON.stringify(sel)})].map((b) => b.checked)`),
    // A real touch tap (touchStart and touchEnd) at a viewport point.
    tap: async (x, y) => {
      for (const type of ["touchStart", "touchEnd"]) {
        await page.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
      }
      await sleep(250);
    },
    close: () => {
      browsers.delete(browser);
      return browser.close();
    },
  };
}

// Waits for a test run here in the script (not in the page).
const until = async (fn, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(100);
  }
  return false;
};
const noOverflow = (s) => s.ev(`document.documentElement.scrollWidth <= window.innerWidth`);
const allTrue = (xs) => xs.length > 0 && xs.every(Boolean);
const allFalse = (xs) => xs.length > 0 && xs.every((x) => !x);
const openBoard = async (s, date = DATE) => {
  await s.page.goto(`${BASE}/?date=${date}`);
  await s.waitFor(`document.querySelectorAll(".lazy-row").length > 0`);
  await s.ev(`window.__sameDocument = 1, true`);
};
// Marks the element an expression finds, so page.click can find it again.
const tagged = async (s, expr, tag) => {
  const ok = await s.ev(`(() => { const el = ${expr}; if (!el) return false; el.setAttribute("data-mc", ${JSON.stringify(tag)}); return true; })()`);
  if (!ok) throw new Error(`no element for ${tag}`);
  return `[data-mc="${tag}"]`;
};

// The cards (articles) of the page on screen that show something past their
// right edge. Content cut off inside a clipping box within the card (a
// truncated name's ellipsis, a scroll box) does not show past it.
const SPILL_JS = `[...document.querySelectorAll("main:not([hidden]) article")].filter((c) => {
  const right = c.getBoundingClientRect().right + 0.5;
  return [...c.querySelectorAll("*")].some((e) => {
    if (e.getBoundingClientRect().right <= right) return false;
    for (let p = e.parentElement; p && p !== c; p = p.parentElement) {
      if (getComputedStyle(p).overflowX !== "visible" && p.getBoundingClientRect().right <= right) return false;
    }
    return true;
  });
}).length`;

// The compact rows whose team lines (rank, logo, name, tags, record) run
// into the right-hand column (kickoff or final, badges, actions): squeezed
// below what they need, they paint over it. The rows with a score changed
// badge and the first 40 are measured, each found as {at: its index, by: px
// over, names: the names' shown widths}.
const ROW_OVERLAP_JS = `(() => {
  const rows = [...document.querySelectorAll("main:not([hidden]) .lazy-row")];
  const out = [];
  rows.forEach((r, at) => {
    if (at >= 40 && !r.querySelector("[data-score-changed]")) return;
    const col = [...r.children].find((c) => c.querySelector('button[aria-label="Copy game line"]'));
    if (!col) return;
    const left = col.getBoundingClientRect().left;
    const lines = [...r.children].filter((c) => c.tagName === "DIV" && c !== col);
    const right = Math.max(...lines.flatMap((l) => [...l.querySelectorAll("*")].map((e) => e.getBoundingClientRect().right)));
    if (right > left + 0.5) out.push({ at, by: Math.round(right - left), names: lines.map((l) => Math.round(l.querySelector(".truncate")?.getBoundingClientRect().width ?? -1)) });
  });
  return out;
})()`;

// The narrowest phones (390 px is checked along the way): nothing spills
// past a card and nothing scrolls sideways, on each page (key, path). each
// runs after a page settles, for its screenshots and extra details.
const NARROW = [320, 360, 375];
async function narrowCheck(s, label, pages, each = async () => undefined) {
  const seen = {};
  try {
    for (const width of NARROW) {
      await s.page.send("Emulation.setDeviceMetricsOverride", { width, height: width === 320 ? 640 : 800, deviceScaleFactor: 2, mobile: true });
      for (const [k, path] of pages) {
        await s.page.goto(BASE + path);
        await s.waitFor(`document.querySelectorAll("main:not([hidden]) article").length > 0`);
        await sleep(800);
        const v = await s.ev(`(() => ({ page: document.documentElement.scrollWidth, spill: ${SPILL_JS} }))()`);
        seen[`${k}@${width}`] = { ...v, ok: v.page <= width && v.spill === 0, ...((await each(width, k)) ?? {}) };
      }
    }
  } finally {
    await s.page.phone();
  }
  check(label, Object.keys(seen).length === NARROW.length * pages.length && Object.values(seen).every((v) => v.ok), seen);
}

async function run(mode) {
  const T = (n) => `${mode}: ${n}`;
  const a = await session(mode);
  const b = await session(mode);
  const pw = (s) => s.writes.filter((w) => w.kind === "preview");
  try {
    for (const g of touched) await setMark(g.contestId, false);

    // A mark shows from the /api/games list alone: every poll held back.
    await setMark(CARD.contestId, true);
    a.holdPolls(true);
    await a.page.goto(`${BASE}/?date=${DATE}`);
    await a.waitFor(`document.querySelectorAll(".lazy-row").length > 0`);
    const fromList = await a.checked(a.box(CARD.contestId));
    check(T("a box checks from the /api/games list alone, before any poll answers"), allTrue(fromList) && a.polls.length >= 1, { fromList, pollsHeld: a.polls.length });
    a.holdPolls(false);
    await setMark(CARD.contestId, false);
    for (const s of [a, b]) await openBoard(s);

    // Boxes everywhere, labeled.
    const layout = await a.ev(`(() => {
      const m = document.querySelector("main.max-w-3xl");
      const cards = [...m.querySelectorAll("article")];
      const rows = [...m.querySelectorAll(".lazy-row")];
      const cardBoxes = cards.filter((c) => c.querySelector("input[data-mark]")?.closest("label")?.textContent.trim() === "Preview made").length;
      const rowBoxes = rows.filter((r) => /^Preview made, /.test(r.querySelector("input[data-mark]")?.getAttribute("aria-label") ?? "")).length;
      const input = rows[0].querySelector("input[data-mark]");
      const ir = input.getBoundingClientRect();
      const cardLabel = cards[0].querySelector("label").getBoundingClientRect();
      const heading = [...m.querySelectorAll("h2")].find((h) => h.textContent.startsWith("Everything else"))?.textContent ?? "";
      return { cards: cards.length, cardBoxes, rows: rows.length, rowBoxes, box: [ir.width, ir.height], cardTapHeight: Math.round(cardLabel.height), heading };
    })()`);
    check(T("a labeled Preview made box on every California card"), layout.cards > 0 && layout.cardBoxes === layout.cards, layout);
    check(T("a box on every compact row, named for its game"), layout.rows > 0 && layout.rowBoxes === layout.rows);
    check(T("the compact box is 14 px"), layout.box[0] === 14 && layout.box[1] === 14, layout.box);
    check(T("card label tap area 32 px tall"), layout.cardTapHeight >= 32, layout.cardTapHeight);
    check(T("the compact rows' heading carries the key"), layout.heading.endsWith("Preview made"), layout.heading);
    check(T("no sideways scrolling on Games"), await noOverflow(a));
    const overlap = await a.ev(ROW_OVERLAP_JS);
    check(T("the compact rows' team lines never run into the right-hand column"), overlap.length === 0, overlap.slice(0, 5));

    // The compact tap area, hit-tested: from the row's left edge (the page's
    // left padding; the screen's edge on a phone) to past the box, over the
    // row's full height.
    const rowBox = a.box(ROW.contestId);
    await a.ev(`document.querySelector(${JSON.stringify(rowBox)}).scrollIntoView({ block: "center" }), true`);
    await sleep(400);
    const hits = await a.ev(`(() => {
      const input = document.querySelector(${JSON.stringify(rowBox)});
      const label = input.closest("label");
      const row = input.closest(".lazy-row");
      const r = row.getBoundingClientRect();
      const ir = input.getBoundingClientRect();
      const xs = [r.left + 1, r.left + 6, r.left + 12, ir.left + 2, ir.right + 2];
      const ys = [r.top + 3, r.top + r.height / 2, r.bottom - 3];
      const miss = [];
      for (const x of xs) for (const y of ys) if (!label.contains(document.elementFromPoint(x, y))) miss.push([Math.round(x), Math.round(y)]);
      return { miss, height: Math.round(r.height), rowLeft: Math.round(r.left), boxLeft: Math.round(ir.left) };
    })()`);
    check(T("the compact tap area runs from the page's left padding past the box, over the row's height (hit-tested)"), hits.miss.length === 0 && hits.height >= 44 && hits.boxLeft - hits.rowLeft === 16, hits);
    // The key stays in view as the rows scroll under the header, far down.
    await a.ev(`(() => { const rows = document.querySelectorAll(".lazy-row"); rows[rows.length - 3].scrollIntoView({ block: "center" }); return true; })()`);
    await sleep(400);
    const key = await a.ev(`(() => {
      const h = [...document.querySelectorAll("main h2")].find((x) => x.textContent.startsWith("Everything else"));
      const header = document.querySelector("header").getBoundingClientRect();
      const r = h.getBoundingClientRect();
      return { keyTop: Math.round(r.top), headerBottom: Math.round(header.bottom), visible: r.bottom > header.bottom && r.top < innerHeight };
    })()`);
    check(T("the rows' key stays in view under the header while the rows scroll"), key.visible && Math.abs(key.keyTop - key.headerBottom) <= 1, key);
    await a.page.shot(join(OUT, `${mode}-A-rows-key-sticky.png`), { full: false });
    await a.ev(`document.querySelector(${JSON.stringify(rowBox)}).scrollIntoView({ block: "center" }), true`);
    await sleep(400);
    if (mode === "phone") {
      // A real touch in the page's left padding, 6 px from the screen edge.
      const gutterY = await a.ev(`Math.round(document.querySelector(${JSON.stringify(rowBox)}).closest(".lazy-row").getBoundingClientRect().top + 8)`);
      await a.tap(6, gutterY);
      const byTouch = await a.checked(rowBox);
      await sleep(1200);
      await a.tap(6, gutterY);
      const back = await a.checked(rowBox);
      await sleep(1200);
      check(T("a touch in the left padding beside a row checks its box, and again clears it"), allTrue(byTouch) && allFalse(back), { byTouch, back });
    }

    // A checks a compact row: flips at once, before the held write lands.
    a.setWriteMode("hold");
    const writesBefore = pw(a).length;
    await a.page.click(rowBox);
    const instant = await a.checked(rowBox);
    const storedEarly = (await madeOn(DATE)).has(ROW.contestId);
    check(T("a click flips the box at once, before the write lands"), allTrue(instant) && !storedEarly && pw(a).length === writesBefore + 1, { instant, storedEarly });
    await sleep(2000);
    a.setWriteMode("pass");
    const sent = JSON.parse(pw(a).at(-1).body);
    check(T("the write lands as an explicit state"), (await madeOn(DATE)).has(ROW.contestId) && sent.made === true && sent.contestId === ROW.contestId, sent);
    await a.page.shot(join(OUT, `${mode}-A-row-checked.png`), { full: false });

    // B sees it after a poll, with no reload.
    const t0 = Date.now();
    await b.ev(`document.querySelector(${JSON.stringify(b.box(ROW.contestId))}).scrollIntoView({ block: "center" }), true`);
    const seen = await b.waitFor(`document.querySelector(${JSON.stringify(b.box(ROW.contestId))}).checked`, POLL_MS + 8000);
    const waited = Date.now() - t0;
    check(T("the other session shows the check after a poll, without a reload"), seen && waited <= POLL_MS + 5000 && (await b.ev(`window.__sameDocument === 1`)), { waitedMs: waited });
    await sleep(300);
    await b.page.shot(join(OUT, `${mode}-B-row-after-poll.png`), { full: false });

    // B unchecks; A follows.
    await b.page.click(b.box(ROW.contestId));
    check(T("the other session can uncheck it"), allFalse(await b.checked(b.box(ROW.contestId))));
    await sleep(800);
    const t1 = Date.now();
    const cleared = await a.waitFor(`!document.querySelector(${JSON.stringify(rowBox)}).checked`, POLL_MS + 8000);
    check(T("and the first session follows after a poll"), cleared && (await a.ev(`window.__sameDocument === 1`)) && !(await madeOn(DATE)).has(ROW.contestId), { waitedMs: Date.now() - t1 });

    // A failed write (held 1.5 s, then failed) puts the box back and says so.
    a.setWriteMode("fail");
    const cardBox = a.box(CARD.contestId);
    await a.page.click(cardBox);
    const flipped = await a.checked(cardBox);
    await sleep(300);
    await a.page.shot(join(OUT, `${mode}-A-write-pending.png`), { full: false });
    const reverted = await a.waitFor(`!document.querySelector(${JSON.stringify(cardBox)}).checked`, 5000);
    const toast = await a.ev(`document.querySelector("[data-mark-error]")?.textContent ?? ""`);
    check(T("a failed write puts the box back and shows the error"), allTrue(flipped) && reverted && /Could not save/.test(toast) && !(await madeOn(DATE)).has(CARD.contestId), { flipped, toast });
    await a.page.shot(join(OUT, `${mode}-A-write-failed.png`), { full: false });
    a.setWriteMode("pass");
    const gone = await a.waitFor(`!document.querySelector("[data-mark-error]")`, 6000);
    check(T("the error clears by itself"), gone);

    // Copy carries no mark: the same line marked or not.
    await a.ev(`window.scrollTo(0, 0), true`);
    const copyBtn = `main.max-w-3xl article button[aria-label="Copy game line"]`;
    await a.page.click(copyBtn);
    await sleep(300);
    const lineOff = (await a.ev(`navigator.clipboard.readText()`)).replace(/\r\n/g, "\n");
    await a.page.click(cardBox);
    await a.waitFor(`document.querySelector(${JSON.stringify(cardBox)}).checked`, 3000);
    await sleep(1200);
    await a.page.click(copyBtn);
    await sleep(300);
    const lineOn = (await a.ev(`navigator.clipboard.readText()`)).replace(/\r\n/g, "\n");
    check(T("Copy writes the same line, marked or not, with no mark in it"), lineOn === lineOff && lineOn.startsWith(CARD.away.name) && !/made|preview/i.test(lineOn), lineOn);
    await a.page.shot(join(OUT, `${mode}-A-card-checked.png`), { full: false });

    // Polling stops while hidden, and comes back at once.
    const since = (t) => a.polls.filter((p) => p.t >= t).length;
    const hiddenAt = Date.now();
    await a.ev(`(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }); document.dispatchEvent(new Event("visibilitychange")); return true; })()`);
    await sleep(POLL_MS + 5000);
    const whileHidden = since(hiddenAt + 200);
    const shownAt = Date.now();
    await a.ev(`(() => { delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange")); return true; })()`);
    await sleep(1500);
    const onShow = since(shownAt);
    check(T("no marks requests while hidden, one at once when shown again"), whileHidden === 0 && onShow >= 1, { whileHidden, onShow });
    await sleep(1000);
    const focusAt = Date.now();
    await a.ev(`window.dispatchEvent(new Event("focus")), true`);
    await sleep(1500);
    check(T("one at once when the window regains focus"), since(focusAt) >= 1);
    const visibleFrom = Date.now();
    await sleep(POLL_MS + 2000);
    check(T("about every 20 s while visible"), since(visibleFrom) === 1, { inWindow: since(visibleFrom) });

    // Prompts: the picker rows, the selected game's box, one shared mark.
    await b.page.goto(`${BASE}/?page=prompts&prompt=game-preview&date=${DATE}&game=${PICK.contestId}`);
    await b.waitFor(`document.querySelector('[data-field="team1Name"]')?.value === ${JSON.stringify(PICK.away.name)}`);
    await b.ev(`window.__sameDocument = 1, true`);
    await sleep(500);
    const picker = await b.ev(`(() => {
      const card = document.getElementById("game-preview-card");
      const rows = [...card.querySelectorAll("fieldset button[data-row]")];
      const boxes = rows.filter((r) => r.parentElement.querySelector("input[data-mark]")).length;
      const heads = [...card.querySelectorAll("fieldset h4")].map((h) => h.textContent);
      const selected = [...card.querySelectorAll("input[data-mark='${PICK.contestId}']")].map((i) => ({ label: i.getAttribute("aria-label"), inPicker: !!i.closest("fieldset") }));
      return { rows: rows.length, boxes, heads, selected };
    })()`);
    check(T("a box on every picker game, with the heading key"), picker.rows === ca.length + natl.length && picker.boxes === picker.rows && picker.heads.every((h) => h.endsWith("Preview made")), { rows: picker.rows, boxes: picker.boxes, want: ca.length + natl.length });
    check(T("the selected game has its own named box in the card, and its picker row one"), picker.selected.length === 2 && picker.selected.some((s) => !s.inPicker) && picker.selected.every((s) => s.label === `Preview made, ${name(PICK)}`), picker.selected);
    const selectedBox = `#game-preview-card input[data-mark="${PICK.contestId}"]:not(fieldset input)`;
    await b.page.click(selectedBox);
    const both = await b.checked(b.box(PICK.contestId, "#game-preview-card"));
    check(T("checking the selected game checks its picker row too"), both.length === 2 && allTrue(both), both);
    await sleep(1200);
    const prompt = await b.ev(`document.getElementById("game-preview-preview-box").textContent`);
    check(T("the Game Preview prompt never carries the mark"), !/preview made/i.test(prompt) && prompt.includes(PICK.away.name));
    check(T("no sideways scrolling on Prompts"), await noOverflow(b));
    await b.ev(`window.scrollTo(0, 0), true`);
    await b.page.shot(join(OUT, `${mode}-B-prompts-selected-checked.png`), { full: false });
    await b.ev(`document.querySelector("#game-preview-card fieldset .scroll-box").scrollIntoView({ block: "center" }), true`);
    await sleep(300);
    await b.page.shot(join(OUT, `${mode}-B-picker.png`), { full: false });
    // A, another session on Games, sees the Prompts mark after a poll.
    const pickSeen = await a.waitFor(`document.querySelector(${JSON.stringify(a.box(PICK.contestId))}).checked`, POLL_MS + 8000);
    check(T("the first session shows the mark set on Prompts after a poll"), pickSeen);

    // B on Prompts picks up changes made elsewhere, by polling, no reload.
    const promptsFrom = Date.now();
    await setMark(PICK2.contestId, true);
    await setMark(PICK.contestId, false);
    const pick2Row = b.box(PICK2.contestId, "#game-preview-card fieldset");
    const pickedUp = await b.waitFor(
      `document.querySelector(${JSON.stringify(pick2Row)}).checked && !document.querySelector(${JSON.stringify(selectedBox)}).checked`,
      POLL_MS + 8000,
    );
    check(T("Prompts picks up the other session's changes by polling (picker row and selected game), no reload"), pickedUp && (await b.ev(`window.__sameDocument === 1`)) && b.polls.some((p) => p.t >= promptsFrom && p.date === DATE), { waitedMs: Date.now() - promptsFrom });

    // The picker on another date polls it while Prompts shows, never once
    // Prompts is hidden under Games.
    await b.ev(`(() => { const el = document.querySelector("#game-preview-card fieldset input[type=date]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(OTHER)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    const pickerPolled = await until(() => b.polls.some((p) => p.date === OTHER), 3000);
    await b.page.click(`[aria-label="Page"] button:first-child`);
    const gamesFrom = Date.now();
    await sleep(300);
    check(T("the Games tab shows the marks set on Prompts, at once"), allFalse(await b.checked(b.box(PICK.contestId, "main.max-w-3xl"))) && allTrue(await b.checked(b.box(PICK2.contestId, "main.max-w-3xl"))));
    await sleep(POLL_MS + 2000);
    const later = b.polls.filter((p) => p.t >= gamesFrom + 500);
    check(T("the picker's date is polled while Prompts shows, and not once it is hidden under Games"), pickerPolled && later.length >= 1 && later.every((p) => p.date === DATE), { pickerPolled, laterDates: later.map((p) => p.date) });

    // The National tab's cards.
    if (natl.length) {
      await a.page.goto(`${BASE}/?tab=natl&date=${DATE}`);
      await a.waitFor(`document.querySelectorAll("main.max-w-3xl article").length > 0`);
      const n = await a.ev(`(() => { const cards = [...document.querySelectorAll("main.max-w-3xl article")]; return { cards: cards.length, boxes: cards.filter((c) => c.querySelector("input[data-mark]")?.closest("label")?.textContent.trim() === "Preview made").length }; })()`);
      check(T("a labeled box on every National card"), n.cards === natl.length && n.boxes === n.cards, n);
    } else check(T("a labeled box on every National card"), true, "no National games that date");

    // The narrowest phones, on both lists and Prompts.
    if (mode === "phone") {
      const overlaps = {};
      await narrowCheck(
        a,
        T(`at ${NARROW.join(", ")} px nothing spills past a card and nothing scrolls sideways`),
        [
          ["ca", `/?date=${DATE}`],
          ["natl", `/?tab=natl&date=${DATE}`],
          ["prompts", `/?page=prompts&prompt=game-preview&date=${DATE}&game=${PICK.contestId}`],
        ],
        async (width, k) => {
          if (k === "ca") overlaps[width] = await a.ev(ROW_OVERLAP_JS);
          if (width === 320 && k === "ca") await a.page.shot(join(OUT, `phone-320-cards.png`), { full: false });
        },
      );
      check(T(`at ${NARROW.join(", ")} px the compact rows' team lines never run into the right-hand column`), Object.keys(overlaps).length === NARROW.length && Object.values(overlaps).every((o) => o.length === 0), overlaps);
    }
  } finally {
    await a.close();
    await b.close();
  }
}

// A correction from MaxPreps, as the harvest would store it: the winner's
// points go up by points (the score differs, the winner stays) and
// fetched_at moves to at, past the games' Final made marks.
const correct = (games, points, at) =>
  sql(
    `UPDATE game_finals SET away_score = away_score + CASE WHEN winner_id = away_id THEN ${points} ELSE 0 END,
       home_score = home_score + CASE WHEN winner_id = home_id THEN ${points} ELSE 0 END, fetched_at = ${lit(at)}
     WHERE final = 1 AND contest_id IN (${games.map((g) => lit(g.contestId)).join(", ")})`,
  );
const storedFinals = async () =>
  (await sql(`SELECT * FROM game_finals WHERE contest_id IN (${[FCARD, FROW].map((g) => lit(g.contestId)).join(", ")}) ORDER BY contest_id`))[0];
// Every stored final the score changed checks corrected, back as it was.
async function restoreFinals() {
  if (!PERSIST || storedBefore.length === 0) return;
  const cols = Object.keys(storedBefore[0]).filter((c) => c !== "contest_id");
  await sql(storedBefore.map((r) => `UPDATE game_finals SET ${cols.map((c) => `${c} = ${lit(r[c])}`).join(", ")} WHERE contest_id = ${lit(r.contest_id)}`).join("; "));
}

async function runFinals(mode) {
  const T = (n) => `${mode}: Final made: ${n}`;
  const S = (n) => `${mode}: score changed: ${n}`;
  const a = await session(mode);
  const b = await session(mode);
  const fw = (s) => s.writes.filter((w) => w.kind === "final");
  const picker = "#final-score-card fieldset";
  // The selected game's own box and badge in the Final Score card (not its
  // picker row's).
  const selectedBox = (id) => `#final-score-card input[data-final-mark="${id}"]:not(fieldset input)`;
  const selectedBadge = (id) => `#final-score-card [data-score-changed="${id}"]:not(fieldset *)`;
  const badgesOf = (s, id) => s.ev(`document.querySelectorAll('[data-score-changed="${id}"]').length`);
  const sameDoc = async (...ss) => (await Promise.all(ss.map((s) => s.ev(`window.__sameDocument === 1`)))).every(Boolean);
  // Final Score filled from a game, by its deep link.
  const openFinalScore = async (s, g) => {
    await s.page.goto(`${BASE}/?page=prompts&prompt=final-score&date=${FDATE}&game=${g.contestId}`);
    const ready = await s.waitFor(`document.querySelector('#final-score-card [data-field="team1Name"]')?.value === ${JSON.stringify(g.away.name)}`);
    await s.ev(`window.__sameDocument = 1, true`);
    await sleep(500);
    return ready;
  };
  // A list's boxes as the page has them (each card or row in order: its
  // Final made box, or null), against the games the API listed.
  const boxesJs = (sel) => `[...document.querySelectorAll(${JSON.stringify(sel)})].map((el) => {
    const i = el.querySelector("input[data-final-mark]");
    return i ? { id: i.dataset.finalMark, label: i.closest("label").textContent.trim(), aria: i.getAttribute("aria-label") } : null;
  })`;
  const sameBoxes = (got, want) =>
    got.length === want.length && want.every((g, i) => (g.final ? got[i]?.id === g.contestId && got[i].aria === `Final made, ${name(g)}` : got[i] === null));
  try {
    for (const g of fTouched) await setFinalMark(g.contestId, false);
    for (const g of pTouchedF) await setMark(g.contestId, false);

    // A Final made box shows from the /api/games list alone: polls held back.
    await setFinalMark(FCARD.contestId, true);
    a.holdPolls(true);
    await a.page.goto(`${BASE}/?date=${FDATE}`);
    await a.waitFor(`document.querySelectorAll(".lazy-row").length > 0`);
    const fromList = await a.checked(a.fbox(FCARD.contestId));
    check(T("a box checks from the /api/games list alone, before any poll answers"), allTrue(fromList) && a.fpolls.length >= 1, { fromList, pollsHeld: a.fpolls.length });
    a.holdPolls(false);
    await setFinalMark(FCARD.contestId, false);
    for (const s of [a, b]) await openBoard(s, FDATE);

    // A box on every card and row with a final, and only there.
    const cardsWant = fca.slice(0, 10);
    const rowsWant = fca.slice(10);
    const layout = await a.ev(`(() => {
      const m = document.querySelector("main.max-w-3xl");
      const cards = [...m.querySelectorAll("article")];
      const rows = [...m.querySelectorAll(".lazy-row")];
      const fin = m.querySelector(".lazy-row input[data-final-mark]")?.getBoundingClientRect();
      const cardLabel = m.querySelector("article input[data-final-mark]")?.closest("label").getBoundingClientRect();
      const heading = [...m.querySelectorAll("h2")].find((h) => h.textContent.startsWith("Everything else"));
      return {
        cards: ${boxesJs("main.max-w-3xl article")},
        rows: ${boxesJs("main.max-w-3xl .lazy-row")},
        cardPreview: cards.filter((c) => c.querySelector("input[data-mark]")?.closest("label")?.textContent.trim() === "Preview made").length,
        rowPreview: rows.filter((r) => /^Preview made, /.test(r.querySelector("input[data-mark]")?.getAttribute("aria-label") ?? "")).length,
        box: fin ? [fin.width, fin.height] : null,
        cardTapHeight: cardLabel ? Math.round(cardLabel.height) : 0,
        // The keys as shown (innerText, so a label hidden at this width is
        // left out); the heading's own words are uppercased by CSS.
        keys: heading?.lastElementChild ? heading.lastElementChild.innerText.split(/\\s+/).join(" ").trim() : "",
      };
    })()`);
    check(T("a labeled box on every California card with a final, none on the others"), sameBoxes(layout.cards, cardsWant) && layout.cards.every((c) => c === null || c.label === "Final made"), { cards: layout.cards.length, withFinal: cardsWant.filter((g) => g.final).length });
    check(T("a box on every compact row with a final, named for its game, none on the others"), sameBoxes(layout.rows, rowsWant), { rows: layout.rows.length, withFinal: rowsWant.filter((g) => g.final).length, without: rowsWant.filter((g) => !g.final).map(name) });
    check(T("every card and row keeps its Preview made box"), layout.cardPreview === cardsWant.length && layout.rowPreview === rowsWant.length, { cardPreview: layout.cardPreview, rowPreview: layout.rowPreview });
    check(T("the compact box is 14 px"), layout.box?.[0] === 14 && layout.box?.[1] === 14, layout.box);
    check(T("card label tap area 32 px tall"), layout.cardTapHeight >= 32, layout.cardTapHeight);
    check(T("the compact rows' heading keys both marks"), layout.keys === "Preview made Final made", layout.keys);
    check(T("no sideways scrolling on Games"), await noOverflow(a));
    const overlap = await a.ev(ROW_OVERLAP_JS);
    check(T("the compact rows' team lines never run into the right-hand column"), overlap.length === 0, overlap.slice(0, 5));

    // A row with a final splits its box column: Preview made's tap area the
    // row's top half, Final made's the bottom half, each from the row's left
    // edge (the page's left padding) to past its box.
    const prow = a.box(FROW.contestId);
    const frow = a.fbox(FROW.contestId);
    await a.ev(`document.querySelector(${JSON.stringify(frow)}).scrollIntoView({ block: "center" }), true`);
    await sleep(400);
    const split = await a.ev(`(() => {
      const pin = document.querySelector(${JSON.stringify(prow)});
      const fin = document.querySelector(${JSON.stringify(frow)});
      const pl = pin.closest("label");
      const fl = fin.closest("label");
      const r = pin.closest(".lazy-row").getBoundingClientRect();
      const ir = pin.getBoundingClientRect();
      const fr = fin.getBoundingClientRect();
      const xs = [r.left + 1, r.left + 6, r.left + 12, ir.left + 2, ir.right + 2];
      const miss = [];
      for (const x of xs) {
        for (const y of [r.top + 3, r.top + r.height * 0.3]) if (!pl.contains(document.elementFromPoint(x, y))) miss.push(["preview", Math.round(x - r.left), Math.round(y - r.top)]);
        for (const y of [r.top + r.height * 0.7, r.bottom - 3]) if (!fl.contains(document.elementFromPoint(x, y))) miss.push(["final", Math.round(x - r.left), Math.round(y - r.top)]);
      }
      return { miss, height: Math.round(r.height), boxLeft: [Math.round(ir.left - r.left), Math.round(fr.left - r.left)], boxTop: [Math.round(ir.top - r.top), Math.round(fr.top - r.top)] };
    })()`);
    check(T("a row with a final splits the box column: Preview made's tap area the top half, Final made's the bottom half, each from the page's left padding past its box (hit-tested)"), split.miss.length === 0 && split.height >= 44 && split.boxLeft.every((x) => x === 16) && split.boxTop[1] > split.boxTop[0] + 10, split);
    if (mode === "phone") {
      // Real touches in the page's left padding, 6 px from the screen edge:
      // a quarter of the way down the row, then three quarters.
      const rr = await a.ev(`(() => { const r = document.querySelector(${JSON.stringify(frow)}).closest(".lazy-row").getBoundingClientRect(); return { top: r.top, height: r.height }; })()`);
      const upper = Math.round(rr.top + rr.height * 0.25);
      const lower = Math.round(rr.top + rr.height * 0.75);
      const seq = [];
      for (const y of [upper, lower, upper, lower]) {
        await a.tap(6, y);
        seq.push([...(await a.checked(prow)), ...(await a.checked(frow))].map(Number).join(""));
        await sleep(1200);
      }
      const stored = { preview: (await madeOn(FDATE)).has(FROW.contestId), final: (await finalMadeOn(FDATE)).has(FROW.contestId) };
      check(T("touches in the left padding beside a row with a final: the top half sets Preview made alone, the bottom half Final made alone, and again clears each"), seq.join(" ") === "10 11 01 00" && !stored.preview && !stored.final, { seq, stored });
    }

    // A checks the row's Final made: flips at once, before the held write
    // lands; its Preview made stays as it was.
    a.setWriteMode("hold");
    const writesBefore = fw(a).length;
    await a.page.click(frow);
    const instant = await a.checked(frow);
    const storedEarly = (await finalMadeOn(FDATE)).has(FROW.contestId);
    check(T("a click flips the box at once, before the write lands"), allTrue(instant) && !storedEarly && fw(a).length === writesBefore + 1, { instant, storedEarly });
    await sleep(2000);
    a.setWriteMode("pass");
    const sent = JSON.parse(fw(a).at(-1).body);
    const previewKept = allFalse(await a.checked(prow)) && !(await madeOn(FDATE)).has(FROW.contestId);
    check(T("the write lands as an explicit state, and the game's Preview made stays as it was"), (await finalMadeOn(FDATE)).has(FROW.contestId) && sent.made === true && sent.contestId === FROW.contestId && previewKept, sent);
    await a.page.shot(join(OUT, `${mode}-A-final-row-checked.png`), { full: false });

    // B sees it after a poll, with no reload.
    const t0 = Date.now();
    await b.ev(`document.querySelector(${JSON.stringify(b.fbox(FROW.contestId))}).scrollIntoView({ block: "center" }), true`);
    const seen = await b.waitFor(`document.querySelector(${JSON.stringify(b.fbox(FROW.contestId))}).checked`, POLL_MS + 8000);
    const waited = Date.now() - t0;
    check(T("the other session shows the check after a poll, without a reload"), seen && waited <= POLL_MS + 5000 && (await sameDoc(b)), { waitedMs: waited });
    await sleep(300);
    await b.page.shot(join(OUT, `${mode}-B-final-row-after-poll.png`), { full: false });

    // B unchecks; A follows.
    await b.page.click(b.fbox(FROW.contestId));
    check(T("the other session can uncheck it"), allFalse(await b.checked(b.fbox(FROW.contestId))));
    await sleep(800);
    const t1 = Date.now();
    const cleared = await a.waitFor(`!document.querySelector(${JSON.stringify(frow)}).checked`, POLL_MS + 8000);
    check(T("and the first session follows after a poll"), cleared && (await sameDoc(a)) && !(await finalMadeOn(FDATE)).has(FROW.contestId), { waitedMs: Date.now() - t1 });

    // A failed write (held 1.5 s, then failed) puts the box back, and the
    // error names Final made.
    a.setWriteMode("fail");
    const fcard = a.fbox(FCARD.contestId);
    await a.page.click(fcard);
    const flipped = await a.checked(fcard);
    await sleep(300);
    await a.page.shot(join(OUT, `${mode}-A-final-write-pending.png`), { full: false });
    const reverted = await a.waitFor(`!document.querySelector(${JSON.stringify(fcard)}).checked`, 5000);
    const toast = await a.ev(`document.querySelector("[data-mark-error]")?.textContent ?? ""`);
    check(T("a failed write puts the box back, and the error names Final made"), allTrue(flipped) && reverted && toast.includes('Could not save "Final made"') && !toast.includes("Preview made") && !(await finalMadeOn(FDATE)).has(FCARD.contestId), { flipped, toast });
    await a.page.shot(join(OUT, `${mode}-A-final-write-failed.png`), { full: false });
    a.setWriteMode("pass");
    const gone = await a.waitFor(`!document.querySelector("[data-mark-error]")`, 6000);
    check(T("the error clears by itself"), gone);

    // One game's two marks are independent: Final made on, Preview made on,
    // Final made off, Preview made off, each click changing only its own
    // box, on the page and on the server. Copy carries neither.
    await a.ev(`window.scrollTo(0, 0), true`);
    const pcard = a.box(FCARD.contestId);
    const copyBtn = await tagged(a, `document.querySelector(${JSON.stringify(fcard)}).closest("article").querySelector('button[aria-label="Copy game line"]')`, "final-card-copy");
    const copyLine = async () => {
      await a.page.click(copyBtn);
      await sleep(300);
      return (await a.ev(`navigator.clipboard.readText()`)).replace(/\r\n/g, "\n");
    };
    const lineOff = await copyLine();
    const steps = [];
    let lineOn = "";
    for (const sel of [fcard, pcard, fcard, pcard]) {
      await a.page.click(sel);
      await sleep(1200);
      steps.push({
        page: [...(await a.checked(pcard)), ...(await a.checked(fcard))].map(Number).join(""),
        preview: (await madeOn(FDATE)).has(FCARD.contestId),
        final: (await finalMadeOn(FDATE)).has(FCARD.contestId),
      });
      if (steps.length === 2) {
        lineOn = await copyLine();
        await a.page.shot(join(OUT, `${mode}-A-final-card-both-marks.png`), { full: false });
      }
    }
    const wantSteps = [
      { page: "01", preview: false, final: true },
      { page: "11", preview: true, final: true },
      { page: "10", preview: true, final: false },
      { page: "00", preview: false, final: false },
    ];
    check(T("Preview made and Final made of one game are independent: each click changes only its own box, on the page and on the server"), JSON.stringify(steps) === JSON.stringify(wantSteps), steps);
    check(T("Copy writes the same line, marked or not, with no mark in it"), lineOn === lineOff && lineOn.startsWith(FCARD.away.name) && !/made|final/i.test(lineOn), lineOn);

    // Polling stops while hidden (both marks), and comes back at once.
    const since = (t, list = a.fpolls) => list.filter((p) => p.t >= t).length;
    const hiddenAt = Date.now();
    await a.ev(`(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }); document.dispatchEvent(new Event("visibilitychange")); return true; })()`);
    await sleep(POLL_MS + 5000);
    const whileHidden = { final: since(hiddenAt + 200), preview: since(hiddenAt + 200, a.polls) };
    const shownAt = Date.now();
    await a.ev(`(() => { delete document.visibilityState; document.dispatchEvent(new Event("visibilitychange")); return true; })()`);
    await sleep(1500);
    const onShow = since(shownAt);
    check(T("no marks requests while hidden, one at once when shown again"), whileHidden.final === 0 && whileHidden.preview === 0 && onShow >= 1, { whileHidden, onShow });
    await sleep(1000);
    const focusAt = Date.now();
    await a.ev(`window.dispatchEvent(new Event("focus")), true`);
    await sleep(1500);
    check(T("one at once when the window regains focus"), since(focusAt) >= 1);
    const visibleFrom = Date.now();
    await sleep(POLL_MS + 2000);
    check(T("about every 20 s while visible"), since(visibleFrom) === 1, { inWindow: since(visibleFrom) });

    // Final Score: the picker's rows, the selected game's box, one shared
    // mark.
    const ready = await openFinalScore(b, FPICK);
    const listed = await b.ev(`(() => {
      const card = document.getElementById("final-score-card");
      const rows = [...card.querySelectorAll("fieldset button[data-row]")].map((btn) => btn.closest("[data-pick]").parentElement);
      return {
        rows: rows.map((r) => r.querySelector("input[data-final-mark]")?.dataset.finalMark ?? null),
        heads: [...card.querySelectorAll("fieldset h4")].map((h) => h.textContent),
        selected: [...card.querySelectorAll("input[data-final-mark='${FPICK.contestId}']")].map((i) => ({ label: i.getAttribute("aria-label"), inPicker: !!i.closest("fieldset") })),
        previewBoxes: card.querySelectorAll("input[data-mark]").length,
      };
    })()`);
    const wantRows = [...fca, ...fnatl].map((g) => (g.final ? g.contestId : null));
    check(T("the Final Score picker: a box on every game with a final, none on the others, under the heading key"), ready && JSON.stringify(listed.rows) === JSON.stringify(wantRows) && listed.heads.length > 0 && listed.heads.every((h) => h.endsWith("Final made")) && listed.previewBoxes === 0, { rows: listed.rows.length, boxes: listed.rows.filter(Boolean).length, want: wantRows.filter(Boolean).length, heads: listed.heads });
    check(T("the selected game has its own named box in the Final Score card, and its picker row one"), listed.selected.length === 2 && listed.selected.some((s) => !s.inPicker) && listed.selected.every((s) => s.label === `Final made, ${name(FPICK)}`), listed.selected);
    await b.page.click(selectedBox(FPICK.contestId));
    const both = await b.checked(b.fbox(FPICK.contestId, "#final-score-card"));
    check(T("checking the selected game checks its picker row too"), both.length === 2 && allTrue(both), both);
    await sleep(1200);
    const prompt = await b.ev(`document.getElementById("final-score-preview-box").textContent`);
    check(T("the Final Score prompt never carries the mark"), !/final made|score changed/i.test(prompt) && prompt.includes(FPICK.away.name));
    check(T("no sideways scrolling on Prompts"), await noOverflow(b));
    await b.ev(`window.scrollTo(0, 0), true`);
    await b.page.shot(join(OUT, `${mode}-B-final-score-selected-checked.png`), { full: false });
    await b.ev(`document.querySelector("${picker} .scroll-box").scrollIntoView({ block: "center" }), true`);
    await sleep(300);
    await b.page.shot(join(OUT, `${mode}-B-final-picker.png`), { full: false });
    // A, another session on Games, sees the Prompts mark after a poll.
    const pickSeen = await a.waitFor(`document.querySelector(${JSON.stringify(a.fbox(FPICK.contestId))}).checked`, POLL_MS + 8000);
    check(T("the first session shows the mark set on Final Score after a poll"), pickSeen);

    // B on Prompts picks up changes made elsewhere, by polling, no reload.
    const promptsFrom = Date.now();
    await setFinalMark(FPICK2.contestId, true);
    await setFinalMark(FPICK.contestId, false);
    const pick2Row = b.fbox(FPICK2.contestId, picker);
    const pickedUp = await b.waitFor(
      `document.querySelector(${JSON.stringify(pick2Row)}).checked && !document.querySelector(${JSON.stringify(selectedBox(FPICK.contestId))}).checked`,
      POLL_MS + 8000,
    );
    check(T("Final Score picks up the other session's changes by polling (picker row and selected game), no reload"), pickedUp && (await sameDoc(b)) && b.fpolls.some((p) => p.t >= promptsFrom && p.date === FDATE), { waitedMs: Date.now() - promptsFrom });

    // The picker on another date polls it while Prompts shows, never once
    // Prompts is hidden under Games.
    await b.ev(`(() => { const el = document.querySelector("${picker} input[type=date]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(FOTHER)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    const pickerPolled = await until(() => b.fpolls.some((p) => p.date === FOTHER), 3000);
    await b.page.click(`[aria-label="Page"] button:first-child`);
    const gamesFrom = Date.now();
    await sleep(300);
    check(T("the Games tab shows the marks set on Final Score, at once"), allFalse(await b.checked(b.fbox(FPICK.contestId, "main.max-w-3xl"))) && allTrue(await b.checked(b.fbox(FPICK2.contestId, "main.max-w-3xl"))));
    await sleep(POLL_MS + 2000);
    const later = b.fpolls.filter((p) => p.t >= gamesFrom + 500);
    check(T("the picker's date is polled while Prompts shows, and not once it is hidden under Games"), pickerPolled && later.length >= 1 && later.every((p) => p.date === FDATE), { pickerPolled, laterDates: later.map((p) => p.date) });
    await setFinalMark(FPICK2.contestId, false);

    // The National tab's cards, and a date without finals.
    if (fnatl.length) {
      await a.page.goto(`${BASE}/?tab=natl&date=${FDATE}`);
      await a.waitFor(`document.querySelectorAll("main.max-w-3xl article").length > 0`);
      const n = await a.ev(boxesJs("main.max-w-3xl article"));
      check(T("a labeled box on every National card with a final, none on the others"), sameBoxes(n, fnatl) && n.every((c) => c === null || c.label === "Final made"), { cards: n.length, withFinal: fnatl.filter((g) => g.final).length });
      await a.page.shot(join(OUT, `${mode}-A-final-national.png`), { full: false });
    } else check(T("a labeled box on every National card with a final, none on the others"), null, `no National games on ${FDATE}`);
    const none = {};
    for (const [k, path, list] of [["ca", `/?date=${DATE}`, ca], ["natl", `/?tab=natl&date=${DATE}`, natl]]) {
      await a.page.goto(BASE + path);
      await a.waitFor(`document.querySelectorAll("main.max-w-3xl article").length > 0`);
      none[k] = {
        boxes: await a.ev(`[...document.querySelectorAll("main.max-w-3xl input[data-final-mark]")].map((i) => i.dataset.finalMark).sort()`),
        finals: list.filter((g) => g.final).map((g) => g.contestId).sort(),
      };
    }
    check(T(`no box on games without a final: ${DATE}'s lists`), Object.values(none).every((v) => JSON.stringify(v.boxes) === JSON.stringify(v.finals)), { ca: none.ca, natl: none.natl });

    if (!PERSIST) {
      check(S("the badge after a correction to a stored final"), null, "needs --persist-to (the folder wrangler dev keeps the local D1 in)");
    } else {
      // A checks a row's and a card's Final made; B opens Final Score on the
      // row's game. Then MaxPreps "corrects" both finals.
      const TGT = FROW;
      const TGT2 = FCARD;
      await openBoard(a, FDATE);
      for (const g of [TGT, TGT2]) {
        await a.page.click(a.fbox(g.contestId));
        await sleep(300);
      }
      await sleep(1500);
      const marked = await finalMarksOn(FDATE);
      await openFinalScore(b, TGT);
      await correct([TGT, TGT2], 7, new Date().toISOString());
      const server = await finalMarksOn(FDATE);
      check(S("a correction to two checked games' stored finals (a different score, a later fetched_at) flags both on the server"), [TGT, TGT2].every((g) => marked.made.includes(g.contestId) && !marked.changed.includes(g.contestId) && server.changed.includes(g.contestId)), { before: marked.changed, after: server.changed });

      // Both sessions show it after a poll, with no reload.
      const aWant = `!!document.querySelector(${JSON.stringify(a.badge(TGT.contestId, "main.max-w-3xl .lazy-row"))}) && !!document.querySelector(${JSON.stringify(a.badge(TGT2.contestId, "main.max-w-3xl article"))})`;
      const bWant = `!!document.querySelector(${JSON.stringify(b.badge(TGT.contestId, picker))}) && !!document.querySelector(${JSON.stringify(selectedBadge(TGT.contestId))}) && !!document.querySelector(${JSON.stringify(b.badge(TGT2.contestId, picker))})`;
      const from = Date.now();
      const [aMs, bMs] = await Promise.all(
        [[a, aWant], [b, bWant]].map(async ([s, js]) => ((await s.waitFor(js, POLL_MS + 8000)) ? Date.now() - from : null)),
      );
      check(S("both sessions show the badge after a poll, without a reload: A on the row and the card, B on both picker rows and beside the selected game"), aMs !== null && bMs !== null && aMs <= POLL_MS + 5000 && bMs <= POLL_MS + 5000 && (await sameDoc(a, b)), { aMs, bMs });
      // The badge comes with the corrected score: the poll carries only the
      // flag, so the poll that turns it on loads the game's lists again. A's
      // row and card, B's picker rows and B's untouched Final Score form
      // (filled from the row's game) then show the new final, no reload.
      const stored = (await getJson(`/api/games?date=${FDATE}&scope=ca`)).games;
      const [f1, f2] = [TGT, TGT2].map((g) => stored.find((x) => x.contestId === g.contestId)?.final ?? null);
      const textBefore = (s, id, within) => `document.querySelector(${JSON.stringify(s.badge(id, within))})?.previousElementSibling?.textContent ?? null`;
      const aScoreJs = `[${textBefore(a, TGT.contestId, "main.max-w-3xl .lazy-row")}, document.querySelector(${JSON.stringify(a.badge(TGT2.contestId, "main.max-w-3xl article"))})?.closest("article")?.querySelector("span.font-bold.text-white")?.textContent ?? null]`;
      const bScoreJs = `[${textBefore(b, TGT.contestId, picker)}, ${textBefore(b, TGT2.contestId, picker)}, ["team1Score", "team2Score"].map((k) => document.querySelector('#final-score-card [data-field="' + k + '"]').value).join("-")]`;
      const aWantScore = f1 && f2 ? [finalText(f1), finalText(f2)] : null;
      const bWantScore = f1 && f2 ? [finalText(f1), finalText(f2), `${f1.away}-${f1.home}`] : null;
      const [aScore, bScore] = await Promise.all([
        a.waitFor(`JSON.stringify(${aScoreJs}) === ${JSON.stringify(JSON.stringify(aWantScore))}`, 10000),
        b.waitFor(`JSON.stringify(${bScoreJs}) === ${JSON.stringify(JSON.stringify(bWantScore))}`, 10000),
      ]);
      const onPage = { a: await a.ev(aScoreJs), b: await b.ev(bScoreJs), stored: aWantScore, form: await b.ev(`document.querySelector("#final-score-card [role=status]")?.textContent ?? null`) };
      check(S("the badge comes with the corrected score: A's row and card, B's picker rows and its untouched Final Score form show the new final, no reload"), !!aWantScore && aScore && bScore && (await sameDoc(a, b)), onPage);
      const crowded = await a.ev(ROW_OVERLAP_JS);
      check(S("the badge's row keeps its team lines clear of the right-hand column"), crowded.length === 0, crowded.slice(0, 5));
      await a.ev(`document.querySelector(${JSON.stringify(a.badge(TGT.contestId, ".lazy-row"))}).closest(".lazy-row").scrollIntoView({ block: "center" }), true`);
      await sleep(300);
      await a.page.shot(join(OUT, `${mode}-A-score-changed-row.png`), { full: false });
      await a.ev(`document.querySelector(${JSON.stringify(a.badge(TGT2.contestId, "article"))}).closest("article").scrollIntoView({ block: "center" }), true`);
      await sleep(300);
      await a.page.shot(join(OUT, `${mode}-A-score-changed-card.png`), { full: false });
      await b.ev(`window.scrollTo(0, 0), true`);
      await sleep(300);
      await b.page.shot(join(OUT, `${mode}-B-score-changed-selected.png`), { full: false });
      await b.ev(`(() => {
        const row = document.querySelector(${JSON.stringify(b.badge(TGT.contestId, picker))}).closest("[data-pick]");
        const list = row.closest(".scroll-box");
        list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 60;
        list.scrollIntoView({ block: "center" });
        return true;
      })()`);
      await sleep(300);
      await b.page.shot(join(OUT, `${mode}-B-score-changed-picker.png`), { full: false });

      // A PUT that repeats the state keeps updated_at, so the game stays
      // changed, through the next poll too.
      const markRow = async () => (await sql(`SELECT made, updated_at FROM final_marks WHERE contest_id = ${lit(TGT.contestId)}`))[0][0];
      const held = await markRow();
      const again = await setFinalMark(TGT.contestId, true);
      const kept = await markRow();
      const still = await finalMarksOn(FDATE);
      check(S("a repeated PUT true keeps updated_at, and answers and lists the game as changed"), held.made === 1 && again.made === true && again.changed === true && again.updatedAt === held.updated_at && kept.updated_at === held.updated_at && still.changed.includes(TGT.contestId), { held, again, kept });
      const pollFrom = Date.now();
      const polled = await until(() => a.fpolls.some((p) => p.t > pollFrom) && b.fpolls.some((p) => p.t > pollFrom), POLL_MS + 8000);
      await sleep(1500);
      const stays = (await a.ev(aWant)) && (await b.ev(bWant));
      check(S("and the badge stays in both sessions through the next poll"), polled && stays, { polled, stays });

      // Swapped over: A opens Final Score from the row's Final link, B shows
      // its Games tab; each has the badges at once, still the same page.
      const finalLink = await tagged(a, `[...document.querySelectorAll("main.max-w-3xl .lazy-row a[aria-label]")].find((x) => x.getAttribute("aria-label") === ${JSON.stringify(`Final Score, ${name(TGT)}`)})`, "final-link");
      await a.page.click(finalLink);
      const aReady = await a.waitFor(`document.querySelector('#final-score-card [data-field="team1Name"]')?.value === ${JSON.stringify(TGT.away.name)}`);
      await sleep(500);
      const aPrompts = await a.ev(`({
        picker: !!document.querySelector(${JSON.stringify(a.badge(TGT.contestId, picker))}),
        selected: !!document.querySelector(${JSON.stringify(selectedBadge(TGT.contestId))}),
        other: !!document.querySelector(${JSON.stringify(a.badge(TGT2.contestId, picker))}),
      })`);
      await b.page.click(`[aria-label="Page"] button:first-child`);
      await sleep(500);
      const bGames = await b.ev(`({
        row: !!document.querySelector(${JSON.stringify(b.badge(TGT.contestId, "main.max-w-3xl .lazy-row"))}),
        card: !!document.querySelector(${JSON.stringify(b.badge(TGT2.contestId, "main.max-w-3xl article"))}),
      })`);
      check(S("swapped over (A to Final Score by the row's Final link, B to its Games tab), each shows the badges there at once, no reload"), aReady && Object.values(aPrompts).every(Boolean) && Object.values(bGames).every(Boolean) && (await sameDoc(a, b)), { aPrompts, bGames });
      await a.ev(`window.scrollTo(0, 0), true`);
      await sleep(300);
      await a.page.shot(join(OUT, `${mode}-A-score-changed-final-score.png`), { full: false });
      await b.ev(`document.querySelector(${JSON.stringify(b.badge(TGT.contestId, "main.max-w-3xl .lazy-row"))}).closest(".lazy-row").scrollIntoView({ block: "center" }), true`);
      await sleep(300);
      await b.page.shot(join(OUT, `${mode}-B-score-changed-games.png`), { full: false });

      // Unchecking clears the badge at once (the write held 1.5 s), on the
      // page and then on the server; the other session follows.
      const boxesNow = (s) => s.ev(`[...document.querySelectorAll(${JSON.stringify(s.fbox(TGT.contestId, "#final-score-card"))})].map((i) => i.checked)`);
      a.setWriteMode("hold");
      await a.page.click(selectedBox(TGT.contestId));
      const off = { boxes: await boxesNow(a), badges: await badgesOf(a, TGT.contestId) };
      const offEarly = await finalMarksOn(FDATE);
      await sleep(2000);
      a.setWriteMode("pass");
      const offLate = await finalMarksOn(FDATE);
      const offAfter = await badgesOf(a, TGT.contestId);
      check(S("unchecking clears the badge at once, before the write lands, and the server then holds it unchecked"), off.boxes.length === 2 && allFalse(off.boxes) && off.badges === 0 && offEarly.changed.includes(TGT.contestId) && !offLate.made.includes(TGT.contestId) && !offLate.changed.includes(TGT.contestId) && offAfter === 0, { off, earlyChanged: offEarly.changed.includes(TGT.contestId), offAfter });
      await a.page.shot(join(OUT, `${mode}-A-score-changed-unchecked.png`), { full: false });
      const offAt = Date.now();
      const bOff = await b.waitFor(`!document.querySelector(${JSON.stringify(b.fbox(TGT.contestId, "main.max-w-3xl"))}).checked && !document.querySelector('[data-score-changed="${TGT.contestId}"]')`, POLL_MS + 8000);
      check(S("the other session's box and badge clear after a poll"), bOff && (await sameDoc(b)), { waitedMs: Date.now() - offAt });

      // Checking it again keeps the badge cleared: the mark is now newer
      // than the final.
      a.setWriteMode("hold");
      await a.page.click(selectedBox(TGT.contestId));
      const on = { boxes: await boxesNow(a), badges: await badgesOf(a, TGT.contestId) };
      await sleep(2000);
      a.setWriteMode("pass");
      const onLate = await finalMarksOn(FDATE);
      const onAfter = await badgesOf(a, TGT.contestId);
      check(S("checking it again keeps the badge cleared, before and after the write lands, and on the server"), on.boxes.length === 2 && allTrue(on.boxes) && on.badges === 0 && onAfter === 0 && onLate.made.includes(TGT.contestId) && !onLate.changed.includes(TGT.contestId), { on, onAfter, changed: onLate.changed });
      await a.page.shot(join(OUT, `${mode}-A-score-changed-rechecked.png`), { full: false });
      const onAt = Date.now();
      const bOn = await b.waitFor(`document.querySelector(${JSON.stringify(b.fbox(TGT.contestId, "main.max-w-3xl"))}).checked && !document.querySelector('[data-score-changed="${TGT.contestId}"]')`, POLL_MS + 8000);
      const otherKept = {
        a: await a.ev(`!!document.querySelector(${JSON.stringify(a.badge(TGT2.contestId, picker))})`),
        b: await b.ev(`!!document.querySelector(${JSON.stringify(b.badge(TGT2.contestId, "main.max-w-3xl article"))})`),
      };
      check(S("the other session shows it checked again without the badge after a poll, and the other game keeps its badge in both"), bOn && otherKept.a && otherKept.b && (await sameDoc(a, b)), { waitedMs: Date.now() - onAt, otherKept });
      await b.ev(`document.querySelector(${JSON.stringify(b.fbox(TGT.contestId, "main.max-w-3xl"))}).scrollIntoView({ block: "center" }), true`);
      await sleep(300);
      await b.page.shot(join(OUT, `${mode}-B-score-changed-cleared.png`), { full: false });

      // A later correction flags the rechecked game again.
      await correct([TGT], 3, new Date().toISOString());
      const againAt = Date.now();
      const flagged = await Promise.all([
        a.waitFor(`!!document.querySelector(${JSON.stringify(selectedBadge(TGT.contestId))})`, POLL_MS + 8000),
        b.waitFor(`!!document.querySelector(${JSON.stringify(b.badge(TGT.contestId, "main.max-w-3xl .lazy-row"))})`, POLL_MS + 8000),
      ]);
      check(S("a later correction flags the rechecked game again, in both sessions after a poll"), flagged.every(Boolean) && (await finalMarksOn(FDATE)).changed.includes(TGT.contestId), { flagged, waitedMs: Date.now() - againAt });

      // A reload shows the corrected score, with the box and the badge from
      // the /api/games list alone (polls held back).
      const fresh = (await getJson(`/api/games?date=${FDATE}&scope=ca`)).games.find((g) => g.contestId === TGT.contestId);
      b.holdPolls(true);
      await openBoard(b, FDATE);
      const shown = await b.ev(`(() => {
        const row = document.querySelector(${JSON.stringify(b.fbox(TGT.contestId, ".lazy-row"))})?.closest(".lazy-row");
        return row ? { text: row.textContent, badge: !!row.querySelector("[data-score-changed]"), made: row.querySelector("input[data-final-mark]").checked } : null;
      })()`);
      b.holdPolls(false);
      const was = finalText(TGT.final);
      const now = fresh?.final ? finalText(fresh.final) : null;
      check(S("a reload shows the corrected score, with the box and the badge from the /api/games list alone"), !!now && now !== was && fresh.finalChanged === true && !!shown && shown.text.includes(now) && !shown.text.includes(was) && shown.badge && shown.made, { was, now, badge: shown?.badge, made: shown?.made });
      await b.ev(`document.querySelector(${JSON.stringify(b.fbox(TGT.contestId, ".lazy-row"))}).scrollIntoView({ block: "center" }), true`);
      await sleep(300);
      await b.page.shot(join(OUT, `${mode}-B-corrected-score-after-reload.png`), { full: false });

      // An out-of-date page (spec 2026-11-08): the card's game unchecked, B
      // loads the board, then MaxPreps corrects that final. B still shows
      // the old score (its polls held, so only its own write can tell it),
      // the graphic is made from it and the box checked: the write names
      // the score B showed, the server sees it is not the stored final, and
      // the answer flags the game at once; B then loads the lists again and
      // shows the stored score beside the badge.
      await setFinalMark(TGT2.contestId, false);
      await openBoard(b, FDATE);
      const cardBox = b.fbox(TGT2.contestId, "main.max-w-3xl article");
      const cardScoreJs = `document.querySelector(${JSON.stringify(cardBox)})?.closest("article")?.querySelector("span.font-bold.text-white")?.textContent ?? null`;
      const loaded = (await getJson(`/api/games?date=${FDATE}&scope=ca`)).games.find((g) => g.contestId === TGT2.contestId)?.final ?? null;
      const before = { score: await b.ev(cardScoreJs), unchecked: await b.ev(`document.querySelector(${JSON.stringify(cardBox)})?.checked === false && !document.querySelector('[data-score-changed="${TGT2.contestId}"]')`) };
      b.holdPolls(true);
      await correct([TGT2], 2, new Date().toISOString());
      const corrected = (await getJson(`/api/games?date=${FDATE}&scope=ca`)).games.find((g) => g.contestId === TGT2.contestId)?.final ?? null;
      const writesFrom = b.writes.length;
      const clickedAt = Date.now();
      await b.page.click(cardBox);
      const flaggedMs = (await b.waitFor(`!!document.querySelector(${JSON.stringify(b.badge(TGT2.contestId, "main.max-w-3xl article"))})`, 8000)) ? Date.now() - clickedAt : null;
      const scoreIn = !!corrected && (await b.waitFor(`(${cardScoreJs}) === ${JSON.stringify(finalText(corrected))}`, 8000));
      const sentShown = JSON.parse(b.writes.slice(writesFrom).find((w) => w.kind === "final")?.body ?? "{}").shown ?? null;
      const heldPolls = b.fpolls.filter((p) => p.t >= clickedAt).length;
      b.holdPolls(false);
      const staleMarks = await finalMarksOn(FDATE);
      const stale = {
        loaded: loaded && finalText(loaded), before, sentShown, corrected: corrected && finalText(corrected),
        flaggedMs, scoreIn, server: { made: staleMarks.made.includes(TGT2.contestId), changed: staleMarks.changed.includes(TGT2.contestId) },
      };
      check(
        S("a check from an out-of-date page (the final corrected after it loaded, its polls held) sends the score it showed, and the write's answer brings the badge at once, then the stored score"),
        !!loaded && !!corrected && before.unchecked && before.score === finalText(loaded) && sentShown?.away === loaded.away && sentShown?.home === loaded.home &&
          flaggedMs !== null && flaggedMs < POLL_MS && scoreIn && stale.server.made && stale.server.changed && (await sameDoc(b)),
        { ...stale, pollsWhileHeld: heldPolls },
      );
      await b.ev(`document.querySelector(${JSON.stringify(cardBox)}).closest("article").scrollIntoView({ block: "center" }), true`);
      await sleep(300);
      await b.page.shot(join(OUT, `${mode}-B-stale-check-flagged.png`), { full: false });
    }

    // The narrowest phones, on both lists and Final Score, with the badges
    // up (the row's game is changed again, the card's still is).
    if (mode === "phone") {
      const overlaps = {};
      await narrowCheck(
        a,
        T(`at ${NARROW.join(", ")} px nothing spills past a card, nothing scrolls sideways and the rows' heading stays one line${PERSIST ? ", score changed badges showing" : ""}`),
        [
          ["ca", `/?date=${FDATE}`],
          ["natl", `/?tab=natl&date=${FDATE}`],
          ["final-score", `/?page=prompts&prompt=final-score&date=${FDATE}&game=${FROW.contestId}`],
        ],
        async (width, k) => {
          const badges = await a.ev(`document.querySelectorAll("main:not([hidden]) [data-score-changed]").length`);
          const extra = { badges };
          if (PERSIST && k !== "natl" && badges < 1) extra.ok = false;
          if (k === "ca") {
            overlaps[width] = await a.ev(ROW_OVERLAP_JS);
            // Below 390 px the keys drop "made", and below 360 px the
            // heading's "Everything else,": it stays one line, about 30 px
            // (two lines measured 46).
            const heading = await a.ev(`(() => { const h = [...document.querySelectorAll("main h2")].find((x) => x.textContent.startsWith("Everything else")); return { keys: h.lastElementChild.innerText.split(/\\s+/).join(" ").trim(), height: Math.round(h.getBoundingClientRect().height) }; })()`);
            extra.heading = heading;
            if (heading.keys !== "Preview Final" || heading.height > 36) extra.ok = false;
          }
          if (width === 320 && k === "ca") {
            await a.ev(`(document.querySelector(".lazy-row [data-score-changed]") ?? document.querySelector(".lazy-row input[data-final-mark]")).closest(".lazy-row").scrollIntoView({ block: "center" }), true`);
            await sleep(300);
            await a.page.shot(join(OUT, `phone-320-final-rows.png`), { full: false });
          }
          if (width === 320 && k === "final-score") await a.page.shot(join(OUT, `phone-320-final-score.png`), { full: false });
          return extra;
        },
      );
      check(T(`at ${NARROW.join(", ")} px the compact rows' team lines never run into the right-hand column${PERSIST ? ", score changed badges showing" : ""}`), Object.keys(overlaps).length === NARROW.length && Object.values(overlaps).every((o) => o.length === 0), overlaps);
    }
    check(T("no Fetch final press ever left the page"), a.presses.length === 0 && b.presses.length === 0, { a: a.presses.length, b: b.presses.length });
  } finally {
    await a.close();
    await b.close();
  }
}

// The engine tests that run sweeps, patches, finalize and the finals check
// over games with a Final made mark and check the marks stay as they were.
// A real run needs MaxPreps, so this check names them (they must exist) and
// rewrites a marked game's games row in the local database instead.
const RUN_TESTS = [
  ["test/engine.test.ts", "a full sweep stores a final; a patch that hides the game and another sweep never delete or rewrite it, or a Final made mark"],
  ["test/engine.test.ts", "the engine never reads final_marks, and runs ahead of migration 0006 store no finals but finish"],
  ["test/engine.test.ts", "no engine module names final_marks (only the read API does), and nothing deletes from game_finals"],
  ["test/finals.test.ts", "a patch whose ghost sweep hides a game with a final leaves the final, and neither runs nor the check delete a final or a Final made mark"],
];

async function survivesRuns() {
  const where = RUN_TESTS.map(([file, title]) => {
    let lines = [];
    try {
      lines = readFileSync(join(ROOT, file), "utf8").split("\n");
    } catch {
      // No such file: reported as missing below.
    }
    const at = lines.findIndex((l) => l.includes(`it(${JSON.stringify(title)}`));
    return at < 0 ? `MISSING ${file}: ${title}` : `${file}:${at + 1}`;
  });
  check("Final made survives every run: the engine tests that run sweeps, patches and the finals check over marked games", where.every((w) => !w.startsWith("MISSING")), where);
  if (!PERSIST) {
    check("Final made survives every run: rewriting a marked game's games row leaves final_marks as it was", null, "needs --persist-to");
    return;
  }
  const id = FROW.contestId;
  await setFinalMark(id, true);
  // A cleared mark's row as well (made 0).
  await setFinalMark(FCARD.contestId, false);
  const read = async () => {
    const [marks, finals, game] = await sql(
      `SELECT * FROM final_marks ORDER BY contest_id; SELECT * FROM game_finals WHERE contest_id = ${lit(id)}; SELECT * FROM games WHERE contest_id = ${lit(id)}`,
    );
    return { marks, finals, game };
  };
  const before = await read();
  // The engine's games upsert (src/engine.ts), as a sweep that sees the game
  // again writes it, from the row's own values.
  await sql(
    `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral, venue_city, venue_state, box_url, status, last_seen_run)
     SELECT contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral, venue_city, venue_state, box_url, status, last_seen_run
     FROM games WHERE contest_id = ${lit(id)}
     ON CONFLICT(contest_id) DO UPDATE SET
       date_local=excluded.date_local, kickoff_local=excluded.kickoff_local,
       kickoff_est=excluded.kickoff_est, home_id=excluded.home_id,
       away_id=excluded.away_id, neutral=excluded.neutral,
       venue_city=excluded.venue_city, venue_state=excluded.venue_state,
       box_url=excluded.box_url, status=excluded.status,
       last_seen_run=excluded.last_seen_run`,
  );
  const upserted = await read();
  // Harsher than any run: the row deleted and inserted again (REPLACE), as
  // loading the seed again would.
  const cols = Object.keys(before.game[0]);
  await sql(`INSERT OR REPLACE INTO games (${cols.join(", ")}) VALUES (${cols.map((c) => lit(before.game[0][c])).join(", ")})`);
  const replaced = await read();
  const api = (await getJson(`/api/games?date=${FDATE}&scope=ca`)).games.find((g) => g.contestId === id);
  const same = (x) => JSON.stringify(x) === JSON.stringify(before);
  check(
    "Final made survives every run: rewriting a marked game's games row (the engine's upsert, then a delete-and-insert) leaves every final_marks row, its stored final and its games row as they were",
    before.marks.some((m) => m.contest_id === id && m.made === 1) && same(upserted) && same(replaced) && api?.finalMade === true,
    { marks: before.marks.length, upsert: same(upserted), replace: same(replaced), finalMade: api?.finalMade },
  );
  await setFinalMark(id, initialF.has(id));
}

// The Final made half's date, lists and games, and the stored finals it may
// correct. An error message when the board has too little for it.
async function setUpFinals() {
  FDATE = (await getJson("/api/finals/latest")).date;
  if (!FDATE) return "GET /api/finals/latest names no date with finals";
  FOTHER = addDays(FDATE, -1);
  fca = (await getJson(`/api/games?date=${FDATE}&scope=ca`)).games;
  fnatl = (await getJson(`/api/games?date=${FDATE}&scope=natl`)).games;
  initialPF = await madeOn(FDATE);
  initialF = await finalMadeOn(FDATE);
  const taken = new Set((touched ?? []).map((g) => g.contestId));
  // A plain final (a winner, no forfeit: a correction adds to the winner's
  // points) and no mark of either kind yet.
  const fresh = (g) => g.final && g.final.winner && !g.final.forfeit && !taken.has(g.contestId) && !initialPF.has(g.contestId) && !initialF.has(g.contestId);
  [FCARD, FPICK, FPICK2] = fca.slice(0, 10).filter(fresh);
  FROW = fca.slice(12).find(fresh);
  if (!FCARD || !FPICK || !FPICK2 || !FROW) return `${FDATE} lacks unmarked California games with a plain final: three among the cards and a compact row past the 12th`;
  fTouched = [FCARD, FROW, FPICK, FPICK2];
  pTouchedF = [FCARD, FROW];
  if (PERSIST) {
    storedBefore = await storedFinals();
    // The folder must hold the database the site serves: its stored finals
    // read the same both ways, to the millisecond.
    if (![FCARD, FROW].every((g) => storedBefore.find((r) => r.contest_id === g.contestId)?.fetched_at === g.final.at)) {
      return `${PERSIST} does not hold the database ${BASE} serves (the stored finals differ)`;
    }
  }
  return null;
}

// Puts back the Final made half's marks and corrected finals.
async function restoreFinalsHalf() {
  await restoreFinals();
  for (const g of fTouched) await setFinalMark(g.contestId, initialF.has(g.contestId));
  for (const g of pTouchedF) await setMark(g.contestId, initialPF.has(g.contestId));
}

// The exit code: 0 when no check failed, 1 when one did, 2 when no date has
// the 13 California games the checks use (ROW is the 13th), or the Final
// made half finds no date with enough finals.
async function main() {
  const previewHalf = ONLY !== "finals";
  const finalsHalf = ONLY !== "preview";
  const counts = await getJson(`/api/dates?from=${today}&to=${addDays(today, 14)}`);
  DATE = Object.entries(counts.ca ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  if (!DATE || counts.ca[DATE] < 13) {
    console.error(`no date with 13+ California games between ${today} and ${addDays(today, 14)}`);
    return 2;
  }
  // Another date for the picker, with games if any.
  OTHER = Object.keys(counts.ca ?? {}).filter((d) => d !== DATE && counts.ca[d] > 0).sort()[0] ?? addDays(DATE, 1);
  ca = (await getJson(`/api/games?date=${DATE}&scope=ca`)).games;
  natl = (await getJson(`/api/games?date=${DATE}&scope=natl`)).games;
  // The count and the list come from separate reads.
  if (ca.length < 13) {
    console.error(`${DATE} listed ${ca.length} California games, fewer than the 13 its count promised`);
    return 2;
  }
  CARD = ca[0];
  ROW = ca[12];
  PICK = ca[3];
  PICK2 = ca[5];
  touched = [CARD, ROW, PICK, PICK2];
  initial = await madeOn(DATE);
  if (finalsHalf) {
    const why = await setUpFinals();
    if (why) {
      console.error(why);
      return 2;
    }
  }
  try {
    if (previewHalf) console.log(`site ${BASE}; date ${DATE} (${ca.length} California, ${natl.length} National), other ${OTHER}; card ${name(CARD)}; row ${name(ROW)}; picked ${name(PICK)}, then ${name(PICK2)}`);
    if (finalsHalf) console.log(`Final made: date ${FDATE} (${fca.length} California, ${fca.filter((g) => g.final).length} with a final; ${fnatl.length} National), other ${FOTHER}; card ${name(FCARD)}; row ${name(FROW)}; picked ${name(FPICK)}, then ${name(FPICK2)}; database ${PERSIST ?? "none (score changed checks skipped)"}`);
    for (const mode of ["phone", "desktop"]) {
      if (previewHalf) {
        try {
          await run(mode);
        } catch (err) {
          check(`${mode}: ran to the end`, false, String(err?.stack ?? err).slice(0, 600));
        } finally {
          await closeAll();
        }
        // Back to how the date was before the next mode.
        for (const g of touched) await setMark(g.contestId, initial.has(g.contestId));
      }
      if (finalsHalf) {
        try {
          await runFinals(mode);
        } catch (err) {
          check(`${mode}: Final made: ran to the end`, false, String(err?.stack ?? err).slice(0, 600));
        } finally {
          await closeAll();
        }
        await restoreFinalsHalf();
      }
    }
    if (finalsHalf) {
      try {
        await survivesRuns();
      } catch (err) {
        check("Final made survives every run: ran to the end", false, String(err?.stack ?? err).slice(0, 600));
      }
    }
  } finally {
    await closeAll();
    if (previewHalf) for (const g of touched) await setMark(g.contestId, initial.has(g.contestId)).catch(() => undefined);
    if (finalsHalf) await restoreFinalsHalf().catch((err) => console.error(`could not put back the Final made half: ${err}`));
  }
  const back = [];
  if (previewHalf) {
    const after = await madeOn(DATE);
    back.push(touched.every((g) => after.has(g.contestId) === initial.has(g.contestId)));
  }
  if (finalsHalf) {
    const afterF = await finalMadeOn(FDATE);
    const afterPF = await madeOn(FDATE);
    back.push(fTouched.every((g) => afterF.has(g.contestId) === initialF.has(g.contestId)) && pTouchedF.every((g) => afterPF.has(g.contestId) === initialPF.has(g.contestId)));
    if (PERSIST) check("every stored final the check corrected is back as it was", JSON.stringify(await storedFinals()) === JSON.stringify(storedBefore));
  }
  check("every mark the check touched is back as it was", back.every(Boolean));
  const failed = results.filter((r) => r.ok === false);
  const skipped = results.filter((r) => r.ok === null);
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length - skipped.length} passed, ${failed.length} failed${skipped.length ? `, ${skipped.length} skipped` : ""}; screenshots in ${OUT}`);
  return failed.length ? 1 : 0;
}

// Every exit goes through process.exitCode, letting Node exit on its own:
// on Windows (Node 24.14), process.exit() moments after a fetch can fail a
// libuv assertion (UV_HANDLE_CLOSING) and exit 127, so a passing run read
// as failed. Anything thrown exits 1, as an uncaught error did.
try {
  process.exitCode = refusal ? 2 : await main();
} catch (err) {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
}
