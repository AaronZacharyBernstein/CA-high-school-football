#!/usr/bin/env node
// Headless Chrome check of the shared "Preview made" marks (spec
// 2026-10-01), on a 390 px touch phone and a 1280 px desktop, with TWO
// separate browser sessions (two Chrome processes, two profiles) on one
// site. It needs a real worker with a database, since it writes marks:
// `npx wrangler dev` over the local D1 (migrations applied, web/dist built).
// It checks:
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
//   - no sideways scrolling, down to a 320 px phone
// Every mark it touches is put back as it found it. Screenshots land in the
// output folder.
//
// Usage: node scripts/marks-check.mjs [outDir] [base] [--allow-prod]
// It refuses a workers.dev base (production) without --allow-prod.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch, sleep } from "./cdp.mjs";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const OUT = resolve(args[0] ?? mkdtempSync(join(tmpdir(), "hs-slate-marks-check-")));
const BASE = (args[1] ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const refused = /workers\.dev/.test(BASE) && !process.argv.includes("--allow-prod");
if (refused) console.error(`refusing to write marks on ${BASE} (production) without --allow-prod`);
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
const name = (g) => `${g.away.name} ${g.neutral ? "vs" : "at"} ${g.home.name}`;

const results = [];
const check = (n, ok, detail) => {
  results.push({ name: n, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${n}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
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

// One browser session: its own Chrome, profile and page, a log of its marks
// polls, and switches to hold or fail its writes and to hold its polls.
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
  const writes = [];
  const heldPolls = [];
  let writeMode = "pass";
  let holdPolls = false;
  const go = (requestId) => void page.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
  browser.listeners.add((msg) => {
    if (msg.method === "Network.requestWillBeSent" && msg.params.request.url.includes("/api/marks?date=")) {
      polls.push({ t: Date.now(), date: new URL(msg.params.request.url).searchParams.get("date") });
    }
    if (msg.method !== "Fetch.requestPaused") return;
    const { requestId, request } = msg.params;
    if (request.url.includes("/api/marks?date=")) {
      if (holdPolls) heldPolls.push(requestId);
      else go(requestId);
      return;
    }
    writes.push({ at: Date.now(), body: request.postData });
    // A held failure, so the flip shows before the revert.
    if (writeMode === "fail") setTimeout(() => void page.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => undefined), 1500);
    else if (writeMode === "hold") setTimeout(() => go(requestId), 1500);
    else go(requestId);
  });
  await page.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/marks", requestStage: "Request" },
      { urlPattern: "*/api/marks?date=*", requestStage: "Request" },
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
    writes,
    setWriteMode: (m) => (writeMode = m),
    holdPolls: (on) => {
      holdPolls = on;
      if (!on) for (const id of heldPolls.splice(0)) go(id);
    },
    box: (id, within = "") => `${within} input[data-mark="${id}"]`.trim(),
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
const openBoard = async (s) => {
  await s.page.goto(`${BASE}/?date=${DATE}`);
  await s.waitFor(`document.querySelectorAll(".lazy-row").length > 0`);
  await s.ev(`window.__sameDocument = 1, true`);
};

async function run(mode) {
  const T = (n) => `${mode}: ${n}`;
  const a = await session(mode);
  const b = await session(mode);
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
    const writesBefore = a.writes.length;
    await a.page.click(rowBox);
    const instant = await a.checked(rowBox);
    const storedEarly = (await madeOn(DATE)).has(ROW.contestId);
    check(T("a click flips the box at once, before the write lands"), allTrue(instant) && !storedEarly && a.writes.length === writesBefore + 1, { instant, storedEarly });
    await sleep(2000);
    a.setWriteMode("pass");
    const sent = JSON.parse(a.writes.at(-1).body);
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

    // The narrowest phones (320 px): nothing spills past a card, no
    // sideways scrolling, on both lists and Prompts.
    if (mode === "phone") {
      await a.page.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 640, deviceScaleFactor: 2, mobile: true });
      const at320 = {};
      for (const [k, path] of [["ca", `/?date=${DATE}`], ["natl", `/?tab=natl&date=${DATE}`], ["prompts", `/?page=prompts&prompt=game-preview&date=${DATE}&game=${PICK.contestId}`]]) {
        await a.page.goto(BASE + path);
        await a.waitFor(`document.querySelectorAll("article").length > 0`);
        await sleep(800);
        at320[k] = await a.ev(`(() => ({
          page: document.documentElement.scrollWidth,
          spill: [...document.querySelectorAll("main:not([hidden]) article")].filter((c) => { const r = c.getBoundingClientRect().right; return [...c.querySelectorAll("*")].some((e) => e.getBoundingClientRect().right > r + 0.5); }).length,
        }))()`);
        if (k === "ca") await a.page.shot(join(OUT, `phone-320-cards.png`), { full: false });
      }
      check(T("at 320 px nothing spills past a card and nothing scrolls sideways"), Object.values(at320).every((v) => v.page <= 320 && v.spill === 0), at320);
      await a.page.phone();
    }
  } finally {
    await a.close();
    await b.close();
  }
}

// The exit code: 0 when every check passed, 1 when one failed, 2 when no
// date has the 13 California games the checks use (ROW is the 13th).
async function main() {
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
  try {
    console.log(`site ${BASE}; date ${DATE} (${ca.length} California, ${natl.length} National), other ${OTHER}; card ${name(CARD)}; row ${name(ROW)}; picked ${name(PICK)}, then ${name(PICK2)}`);
    for (const mode of ["phone", "desktop"]) {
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
  } finally {
    await closeAll();
    for (const g of touched) await setMark(g.contestId, initial.has(g.contestId)).catch(() => undefined);
  }
  const after = await madeOn(DATE);
  check("every mark the check touched is back as it was", touched.every((g) => after.has(g.contestId) === initial.has(g.contestId)));
  const failed = results.filter((r) => !r.ok);
  writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed; screenshots in ${OUT}`);
  return failed.length ? 1 : 0;
}

// Every exit goes through process.exitCode, letting Node exit on its own:
// on Windows (Node 24.14), process.exit() moments after a fetch can fail a
// libuv assertion (UV_HANDLE_CLOSING) and exit 127, so a passing run read
// as failed. Anything thrown exits 1, as an uncaught error did.
try {
  process.exitCode = refused ? 2 : await main();
} catch (err) {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
}
