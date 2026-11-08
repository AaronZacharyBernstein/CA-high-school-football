#!/usr/bin/env node
// npm run deploy:logos: put whatever is in cahsfb-logos/ live with one
// command (Logos tab spec, 2026-10-01). In order, stopping at the first
// refusal:
//
//   1. wrangler is logged into the personal account and nothing else
//   2. master is up to date with origin, unpushed commits touch only
//      cahsfb-logos/, and nothing outside it is uncommitted
//   3. not inside a cron window (this checkout's or the live commit's) or
//      the 5 minutes before one, and no run or finals check active (the
//      hourly finals check has no window; see SHORT_CRONS); a refusal
//      prints the next safe time. It comes before step 4, so a refusal
//      inside a window always says to wait, whatever else is wrong.
//   4. no code differs from what is live (the live version's --message
//      names its commit), unless --with-code
//   5. scan the folder (every changed file in it must be a logo that
//      ships), build web/, check web/dist/logos byte for byte
//   6. commit the logo changes, push, re-check step 3 (the build takes a
//      while), prove the build is exactly HEAD's logos, deploy, wait until
//      every logo is served with its exact bytes, and compare the board's
//      game counts before and after
//
// Flags: --dry-run (every check and the build; no commit, push or deploy)
// and --with-code. Exit codes: 0 deployed or nothing to do; 1 error; 2
// refused before deploying; 3 deployed (or possibly deployed) but a
// post-deploy check failed.
//
// Wrangler runs through its JS entry point and git through spawnSync, both
// without a shell, so paths with spaces and quotes pass through exactly.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOGOS_DIR, LOGOS_DIR_ENV, scanLogos, verifyLogos } from "./logos.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BASE = "https://hs-slate.aaronbernstein2005.workers.dev";
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const VITE = join(ROOT, "web", "node_modules", "vite", "bin", "vite.js");
const LOGOS_PREFIX = "cahsfb-logos/";

// The internship account must never receive a deploy (see hs-admin).
export const PERSONAL_ACCOUNT = "53707670fa34619d593a16e116692aff";
export const CRON_MARGIN_MS = 5 * 60_000;
export const LIVE_STATUSES = ["seeding", "active", "patch_seeding", "patch_active"];
// A finals check takes a minute or two at most, so a finals_log row still
// 'running' after this long belongs to one that died without finishing (an
// exception, or a deploy that cut it short), and must not refuse deploys
// from then on (migrations/0006_finals.sql).
export const FINALS_RUNNING_MS = 10 * 60_000;
// New static assets took about a minute to be served after past deploys.
export const LIVE_POLL_MS = 10_000;
export const LIVE_DEADLINE_MS = 3 * 60_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const NOTHING_DONE = "Nothing was committed or deployed.";
export const USAGE =
  "usage: npm run deploy:logos, npm run deploy:logos -- --dry-run, npm run deploy:logos -- --with-code, or npm run deploy:logos -- --dry-run --with-code";

// npm keeps a flag typed without "--" before it for itself: `npm run
// deploy:logos --dry-run` runs this script with no arguments and only
// npm_config_dry_run=true, which would be a real deploy. A swallowed
// --dry-run is put back (fail safe); a swallowed --with-code is refused
// rather than guessed, since it widens what ships. A bare "--" is dropped,
// so "-- --dry-run -- --with-code" still works. Returns { argv, notes }, or
// { error } for the caller to print as a FAIL.
export function npmArgs(argv, env = {}) {
  if (env.npm_config_with_code !== undefined) {
    return { error: "npm took --with-code for itself (it needs -- before it); type npm run deploy:logos -- --with-code" };
  }
  const args = argv.filter((a) => a !== "--");
  const notes = [];
  if (env.npm_config_dry_run === "true" && !args.includes("--dry-run")) {
    args.push("--dry-run");
    notes.push("NOTE: npm swallowed --dry-run (it needs -- before it: npm run deploy:logos -- --dry-run), so this is a dry run.");
  }
  return { argv: args, notes };
}

// The production build of web/ that deploy:logos and npm run deploy both
// ship: vite through its JS entry point, with HS_SLATE_LOGOS_DIR removed so
// the headless check's sample folder never decides what ships. Returns the
// exit status.
export function buildWeb() {
  const env = { ...process.env };
  // Windows environment names are case-insensitive; a copy's keys are not.
  for (const k of Object.keys(env)) if (k.toUpperCase() === LOGOS_DIR_ENV) delete env[k];
  const r = spawnSync(process.execPath, [VITE, "build"], { cwd: join(ROOT, "web"), env, stdio: ["ignore", "inherit", "inherit"] });
  if (r.error) throw r.error;
  return r.status;
}

// ---------------------------------------------------------------------------
// Cron windows

// wrangler.jsonc as JSON: comments dropped and trailing commas removed, both
// only outside strings ("$schema" paths and URLs keep their slashes).
function jsoncToJson(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated /* comment");
      out += " ";
      i = end + 2;
    } else {
      if (c === "}" || c === "]") out = out.replace(/,\s*$/, "");
      out += c;
      i++;
    }
  }
  return out;
}

// The crons that get no deploy-blocking window, each matched exactly: the
// hourly finals check (src/finals.ts FINALS_CRON) runs a minute or two at
// minute 30 and only for the games that are due, and a window around it
// would refuse deploys all day. timeAndRunGates refuses while one is
// running instead.
export const SHORT_CRONS = ["30 * * * *"];

// The deploy-blocking windows from wrangler.jsonc's triggers.crons. Only
// "* H * M D" and "* H1-H2 * M D" (M a month, a month range or *; D a named
// day or *) are understood, plus the SHORT_CRONS, which give no window;
// anything else throws, so a new kind of cron stops deploys instead of being
// misread. Cloudflare numbers weekdays 1=Sunday, so a numeric day is refused
// rather than guessed. end is exclusive: "* 14-15 * * *" fires every minute
// 14:00-15:59, a 14:00-16:00 window. months is [first, last] (1-12), absent
// when the cron runs every month.
export function cronWindows(wranglerText) {
  let text = String(wranglerText);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let config;
  try {
    config = JSON.parse(jsoncToJson(text));
  } catch (err) {
    throw new Error(`could not parse wrangler.jsonc: ${err.message}`);
  }
  const crons = config?.triggers?.crons;
  if (!Array.isArray(crons)) throw new Error("wrangler.jsonc has no triggers.crons array");
  return crons.filter((cron) => !SHORT_CRONS.includes(cron)).map((cron) => {
    const m = /^\*\s+(\d{1,2})(?:-(\d{1,2}))?\s+\*\s+(?:\*|(\d{1,2})(?:-(\d{1,2}))?)\s+(\*|[A-Za-z]{3})$/.exec(typeof cron === "string" ? cron.trim() : "");
    if (!m) throw new Error(`unsupported cron ${JSON.stringify(cron)}: expected "* H * M DAY" or "* H1-H2 * M DAY"`);
    const start = Number(m[1]);
    const last = m[2] === undefined ? start : Number(m[2]);
    if (start > 23 || last > 23 || last < start) throw new Error(`unsupported cron ${JSON.stringify(cron)}: bad hours`);
    const firstMonth = m[3] === undefined ? null : Number(m[3]);
    const lastMonth = m[4] === undefined ? firstMonth : Number(m[4]);
    if (firstMonth !== null && (firstMonth < 1 || lastMonth > 12 || lastMonth < firstMonth)) {
      throw new Error(`unsupported cron ${JSON.stringify(cron)}: bad months`);
    }
    const day = m[5] === "*" ? null : DAY_NAMES.indexOf(m[5].toUpperCase());
    if (day === -1) throw new Error(`unsupported cron ${JSON.stringify(cron)}: unknown day ${m[5]}`);
    return { cron, day, start, end: last + 1, ...(firstMonth === null ? {} : { months: [firstMonth, lastMonth] }) };
  });
}

// Whether window w has an occurrence starting on the UTC day at dayMs.
function firesOn(w, dayMs) {
  const d = new Date(dayMs);
  if (w.day !== null && d.getUTCDay() !== w.day) return false;
  if (!w.months) return true;
  const month = d.getUTCMonth() + 1;
  return month >= w.months[0] && month <= w.months[1];
}

// Every occurrence of a window that blocks instant t (ms): start - margin
// <= t < end. A window lasts at most a day and the margin minutes, so only
// occurrences starting the UTC day before, of, or after t can block it.
function blocksAt(t, windows, marginMs) {
  const today = Math.floor(t / DAY_MS) * DAY_MS;
  const hits = [];
  for (const w of windows) {
    for (const day of [today - DAY_MS, today, today + DAY_MS]) {
      if (!firesOn(w, day)) continue;
      const start = day + w.start * HOUR_MS;
      const end = day + w.end * HOUR_MS;
      if (t >= start - marginMs && t < end) hits.push({ window: w, start, end });
    }
  }
  // A window already running explains a refusal better than one about to.
  return hits.sort((a, b) => Number(t < a.start) - Number(t < b.start));
}

export function blockingWindow(now, windows, marginMs = CRON_MARGIN_MS) {
  return blocksAt(+now, windows, marginMs)[0]?.window ?? null;
}

// at: the first instant >= now that no window blocks, walking through
// windows that overlap or touch (FRI 12-14 runs into the daily 14-16).
// until: when the next window's margin starts after at (null: no crons).
export function nextSafeTime(now, windows, marginMs = CRON_MARGIN_MS) {
  let t = +now;
  for (let hits = blocksAt(t, windows, marginMs); hits.length > 0; hits = blocksAt(t, windows, marginMs)) {
    t = Math.max(...hits.map((h) => h.end));
    if (t - +now > 8 * DAY_MS) throw new Error("the cron windows leave no safe time within a week");
  }
  let until = null;
  const today = Math.floor(t / DAY_MS) * DAY_MS;
  for (const w of windows) {
    for (let day = today; day <= today + 8 * DAY_MS; day += DAY_MS) {
      if (!firesOn(w, day)) continue;
      const opens = day + w.start * HOUR_MS - marginMs;
      if (opens > t && (until === null || opens < until)) until = opens;
    }
  }
  return { at: new Date(t), until: until === null ? null : new Date(until) };
}

const pad2 = (n) => String(n).padStart(2, "0");
const windowHours = (w) => `${pad2(w.start)}:00-${pad2(w.end)}:00`;
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function fmtUtc(d) {
  const iso = d.toISOString();
  return `${DAY_SHORT[d.getUTCDay()]} ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
// The machine's own time zone, for reading at a glance. ICU puts a narrow
// no-break space before AM/PM; plain spaces print everywhere.
function fmtLocal(d) {
  return d
    .toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })
    .replace(/\s+/g, " ");
}

// ---------------------------------------------------------------------------
// Runs, git and wrangler output

export function liveRuns(runs) {
  if (!Array.isArray(runs)) throw new Error("/api/meta has no runs list");
  return runs.filter((r) => LIVE_STATUSES.includes(r?.status));
}

// The hourly finals checks still running at now, from /api/meta's finals
// list (its newest finals_log rows): kind 'check', status 'running' and
// started under FINALS_RUNNING_MS ago. A Fetch final press (kind 'fetch')
// never counts: anyone can press, so a press whose invocation died before
// closing its row (a dropped connection) would refuse deploys for 10
// minutes, again at every press; a deploy also leaves an in-flight press to
// finish on the old version. A worker from before the finals check has no
// finals field, so nothing is running. A start time that does not parse
// counts as recent (fail safe), as does one ahead of this clock.
export function liveFinals(finals, now) {
  if (finals === undefined) return [];
  if (!Array.isArray(finals)) throw new Error("the finals field is not a list");
  return finals.filter((r) => {
    if (r?.status !== "running" || r?.kind !== "check") return false;
    const started = Date.parse(r.started_at);
    return Number.isNaN(started) || +now - started < FINALS_RUNNING_MS;
  });
}

const noCache = (timeoutMs) => ({ headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(timeoutMs) });

// The clock and run gates, shared by deploy:logos and npm run deploy
// (hs-admin deploy) so both refuse alike: not inside one of windows or the
// CRON_MARGIN_MS before it, no run seeding or active, and no finals check
// running by /api/meta (read past any cache; unreadable means a run may be
// live, so it refuses). io: { now(), fetch(url, init), log(line) }.
// Returns the lines explaining a refusal, or null after logging a PASS line.
export async function timeAndRunGates(windows, io) {
  const now = io.now();
  const hit = blocksAt(+now, windows, CRON_MARGIN_MS)[0];
  if (hit) {
    const next = nextSafeTime(now, windows);
    const where = +now >= hit.start ? "Inside the" : `Inside the ${CRON_MARGIN_MS / 60_000} minutes before the`;
    return [
      `${where} ${hit.window.live ? "live version's " : ""}${hit.window.cron} window (${windowHours(hit.window)} UTC); it is ${fmtUtc(now)}.`,
      `Next safe time: ${fmtUtc(next.at)} (${fmtLocal(next.at)}), safe until ${next.until ? fmtUtc(next.until) : "no cron"}.`,
    ];
  }
  let meta;
  let running;
  try {
    const res = await io.fetch(`${BASE}/api/meta`, noCache(30_000));
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    meta = await res.json();
    running = liveRuns(meta?.runs);
  } catch (err) {
    return [`could not read ${BASE}/api/meta (${err?.message ?? err}), so whether a run is active is unknown.`];
  }
  if (running.length > 0) {
    return [
      `a run is active: ${running.map((r) => `run ${r.run_id} ${r.status} started ${r.started_at ?? "?"}`).join("; ")}.`,
      "Run again once /api/meta shows it finished.",
    ];
  }
  // The hourly finals check has no window (SHORT_CRONS), so this is what
  // keeps a deploy from landing in the middle of one.
  let checking;
  try {
    checking = liveFinals(meta.finals, now);
  } catch (err) {
    return [`could not read the finals checks in ${BASE}/api/meta (${err.message}), so whether one is running is unknown.`];
  }
  if (checking.length > 0) {
    return [
      `a finals check is running: ${checking.map((r) => `${r.kind} ${r.id} started ${r.started_at ?? "?"}`).join("; ")}.`,
      "Run again once it finishes; checks take a minute or two.",
    ];
  }
  const until = nextSafeTime(now, windows).until;
  io.log(`PASS: outside every cron window (safe until ${until ? fmtUtc(until) : "forever"}); no run or finals check active`);
  return null;
}

const splitZ = (s) => String(s ?? "").split("\0").map((p) => p.replace(/^\n+/, "")).filter(Boolean);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// core.ignorecase (true in every Windows clone) hides a rename that only
// changes letter case: git status shows nothing and git keeps the old name,
// while the build reads the new one from the folder. trackedZ is `git
// ls-files -z -- cahsfb-logos`, names the folder's real file names. Each
// tracked top-level logo whose name exists on disk only in another case
// comes back as { from, to } repo paths.
export function caseRenames(trackedZ, names) {
  const tracked = splitZ(trackedZ);
  const exact = new Set(tracked);
  const renames = [];
  for (const path of tracked) {
    const base = path.startsWith(LOGOS_PREFIX) ? path.slice(LOGOS_PREFIX.length) : "";
    if (!base || base.includes("/") || names.includes(base)) continue;
    const real = names.filter((n) => n.toLowerCase() === base.toLowerCase() && !exact.has(LOGOS_PREFIX + n));
    if (real.length === 1) renames.push({ from: path, to: LOGOS_PREFIX + real[0] });
  }
  return renames;
}

// `git status --porcelain=v1 -z --untracked-files=all` split into logo
// changes and everything else. A rename or copy entry carries its source
// path in the next field; a rename removes the source. renames (from
// caseRenames) are the case-only renames git status cannot see. dropped:
// logos staged as new and then deleted from the folder (AD, or the new
// name of RD). HEAD never had them, so they change nothing; they only
// need to leave the index.
export function logoChanges(porcelainZ, renames = []) {
  const fields = String(porcelainZ ?? "").split("\0");
  const logos = new Map();
  const other = new Set();
  const dropped = new Set();
  const note = (path, change) => {
    if (!path.startsWith(LOGOS_PREFIX)) other.add(path);
    // Deleted in the index but back in the folder: listed twice, one change.
    else if (logos.has(path) && logos.get(path) !== change) logos.set(path, "changed");
    else logos.set(path, change);
  };
  const drop = (path) => (path.startsWith(LOGOS_PREFIX) ? dropped.add(path) : other.add(path));
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f === "") continue;
    if (f.length < 4 || f[2] !== " ") throw new Error(`unexpected git status entry ${JSON.stringify(f)}`);
    const xy = f.slice(0, 2);
    const path = f.slice(3);
    if (xy.includes("U") || xy === "AA" || xy === "DD") throw new Error(`${path} has a merge conflict; resolve it first`);
    if (/[RC]/.test(xy)) {
      const from = fields[++i];
      if (!from) throw new Error(`git status rename of ${path} has no source path`);
      if (xy[1] === "D") drop(path);
      else note(path, "added");
      if (xy.includes("R")) note(from, "removed");
    } else if (xy === "??") {
      note(path, "added");
    } else if (xy === "AD") {
      drop(path);
    } else if (xy.includes("D")) {
      note(path, "removed");
    } else if (xy[0] === "A") {
      note(path, "added");
    } else {
      note(path, "changed");
    }
  }
  // Whatever git status said about the old name (an edit shows under it),
  // a case-only rename removes it and adds the new one.
  for (const { from, to } of renames) {
    logos.set(from, "removed");
    logos.set(to, "added");
  }
  return {
    logos: [...logos].sort((a, b) => byText(a[0], b[0])).map(([path, change]) => ({ path, change })),
    other: [...other].sort(byText),
    dropped: [...dropped].sort(byText),
  };
}

const KINDS = ["added", "changed", "removed"];
const VERBS = { added: "Add", changed: "Update", removed: "Remove" };
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
// Aaron's rule: no long dashes anywhere, commit messages included, even
// when a file name has one.
const LONG_DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`, "g");
const noLongDashes = (s) => s.replace(LONG_DASHES, "-");
function displayName(path) {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

export function commitMessage(logos) {
  if (!Array.isArray(logos) || logos.length === 0) throw new Error("no logo changes to commit");
  for (const l of logos) if (!KINDS.includes(l.change)) throw new Error(`unknown change ${l.change} for ${l.path}`);
  const sorted = [...logos].sort(
    (a, b) =>
      KINDS.indexOf(a.change) - KINDS.indexOf(b.change) ||
      collator.compare(displayName(a.path), displayName(b.path)) ||
      byText(a.path, b.path),
  );
  const kinds = KINDS.filter((k) => sorted.some((l) => l.change === k));
  let subject = null;
  if (kinds.length === 1) {
    const verb = VERBS[kinds[0]];
    const names = sorted.map((l) => noLongDashes(displayName(l.path)));
    for (let k = names.length; k >= 1 && subject === null; k--) {
      const s = `${verb} logos: ${names.slice(0, k).join(", ")}${k < names.length ? ` and ${names.length - k} more` : ""}`;
      if (s.length < 72) subject = s;
    }
    // One name too long for any subject: the body still lists it.
    subject ??= `${verb} ${names.length} logo${names.length === 1 ? "" : "s"}`;
  } else {
    subject = `Update logos (${kinds.map((k) => `${sorted.filter((l) => l.change === k).length} ${k}`).join(", ")})`;
  }
  const body = sorted.map((l) => `${l.change}: ${noLongDashes(l.path)}`).join("\n");
  return `${subject}\n\n${body}\n`;
}

// The version serving 100% of traffic, from `wrangler deployments list
// --json` (any order). A gradual rollout is not something to deploy over.
export function liveVersion(deployments) {
  if (!Array.isArray(deployments) || deployments.length === 0) throw new Error("no deployments listed");
  let newest = null;
  for (const d of deployments) {
    const at = Date.parse(d?.created_on);
    if (Number.isNaN(at)) throw new Error(`deployment ${d?.id} has no created_on`);
    if (newest === null || at > newest.at) newest = { d, at };
  }
  const v = newest.d.versions ?? [];
  if (v.length !== 1 || v[0].percentage !== 100 || typeof v[0].version_id !== "string") {
    throw new Error(`deployment ${newest.d.id} (${newest.d.created_on}) is not one version at 100%: ${JSON.stringify(v)}`);
  }
  return v[0].version_id;
}

// The commit a version was built from, from `wrangler versions view <id>
// --json`: hs-admin deploy and deploy:logos both write "commit <sha>" into
// the message. A dirty tree's deploy matches no commit, so it is unknown.
export function liveCommit(versionView) {
  const message = versionView?.annotations?.["workers/message"];
  if (typeof message !== "string" || message.includes("dirty")) return null;
  return /\bcommit ([0-9a-f]{40})\b/.exec(message)?.[1] ?? null;
}

// Paths whose change can alter what `wrangler deploy` ships.
const NOT_CODE = [/^cahsfb-logos\//, /^docs\//, /^test\//, /^fixtures\//, /\.md$/i];
export function codeFiles(paths) {
  return paths.filter((p) => !NOT_CODE.some((re) => re.test(p)));
}

// ---------------------------------------------------------------------------
// The flow

export function gitRunner(cwd) {
  return (args, { input } = {}) => {
    const r = spawnSync("git", args, {
      cwd,
      input,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (r.error) throw r.error;
    return r;
  };
}

const realIo = {
  root: ROOT,
  // Always the real folder: the headless check's HS_SLATE_LOGOS_DIR must
  // never decide what ships.
  logosDir: LOGOS_DIR,
  distDir: join(ROOT, "web", "dist"),
  now: () => new Date(),
  git: gitRunner(ROOT),
  wrangler(args, { capture = false } = {}) {
    const r = spawnSync(process.execPath, [WRANGLER, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"],
    });
    if (r.error) throw r.error;
    return r;
  },
  build: buildWeb,
  fetch: (url, init) => fetch(url, init),
  readFile: (path) => readFileSync(path),
  readdir: (path) => readdirSync(path),
  log: (line) => console.log(line),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  scanLogos,
  verifyLogos,
};

const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");
const out = (r) => String(r?.stdout ?? "").trim();
const errText = (r) => String(r?.stderr || r?.stdout || "").trim().split(/\r?\n/).slice(-3).join(" / ").slice(0, 400);
const listOf = (items, max = 10) => items.slice(0, max).join(", ") + (items.length > max ? ` and ${items.length - max} more` : "");
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

function parseJson(text, open) {
  const s = String(text ?? "");
  const start = s.indexOf(open);
  if (start < 0) throw new Error(`no JSON in: ${s.trim().slice(0, 200)}`);
  return JSON.parse(s.slice(start));
}

function readLiveVersion(io) {
  const listed = io.wrangler(["deployments", "list", "--json"], { capture: true });
  if (listed.status !== 0) throw new Error(`wrangler deployments list exited ${listed.status}: ${errText(listed)}`);
  return liveVersion(parseJson(listed.stdout, "["));
}

// What is live, shared by deploy:logos and npm run deploy: the version
// serving all traffic, the commit its message names (null when unknown)
// and whether it was a dirty deploy. Throws when wrangler cannot say. io:
// { wrangler(args, { capture }) }.
export function readLive(io) {
  const version = readLiveVersion(io);
  const viewed = io.wrangler(["versions", "view", version, "--json"], { capture: true });
  if (viewed.status !== 0) throw new Error(`wrangler versions view exited ${viewed.status}: ${errText(viewed)}`);
  const view = parseJson(viewed.stdout, "{");
  return { version, commit: liveCommit(view), dirty: String(view?.annotations?.["workers/message"] ?? "").includes("dirty") };
}

export const UNKNOWN_LIVE_CRONS = "NOTE: the live version's wrangler.jsonc is unknown, so only this checkout's cron windows are checked";

// The cron windows a deploy (deploy:logos or npm run deploy) has to stay
// out of: this checkout's wrangler.jsonc, plus each window of the live
// commit's that it lacks, marked live, since those keep firing until the
// deploy lands. The live commit's file is read even when that commit is
// HEAD: npm run deploy can ship an uncommitted wrangler.jsonc. live:
// readLive's answer, or null when it failed. io: { root, readFile(path),
// git(args) }. Returns { windows, here, note }: here, whether the live
// commit is in this clone; note, the line to print when its crons are
// unknown, else null. Throws, with the reason to refuse, when either
// wrangler.jsonc cannot be read.
export function gateWindows(io, live) {
  const here = Boolean(live?.commit) && io.git(["cat-file", "-e", `${live.commit}^{commit}`]).status === 0;
  let liveText = null;
  if (here) {
    const shown = io.git(["show", `${live.commit}:wrangler.jsonc`]);
    if (shown.status !== 0) {
      throw new Error(`could not read wrangler.jsonc at the live commit ${live.commit.slice(0, 7)} for its cron windows: ${errText(shown)}`);
    }
    liveText = shown.stdout;
  }
  let windows;
  try {
    windows = cronWindows(io.readFile(join(io.root, "wrangler.jsonc")));
    if (liveText !== null) {
      const have = new Set(windows.map((w) => `${w.day} ${w.start} ${w.end}`));
      for (const w of cronWindows(liveText)) {
        if (!have.has(`${w.day} ${w.start} ${w.end}`)) windows.push({ ...w, live: true });
      }
    }
  } catch (err) {
    throw new Error(`could not read the cron windows: ${err.message}`);
  }
  return { windows, here, note: here ? null : UNKNOWN_LIVE_CRONS };
}

function addDaysUtc(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function readBoard(io, url) {
  const res = await io.fetch(url, noCache(60_000));
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const b = await res.json();
  if (!b || typeof b.ca !== "object" || typeof b.natl !== "object" || !b.ca || !b.natl) throw new Error("no ca/natl counts");
  return { ca: b.ca, natl: b.natl };
}

function boardDiff(before, after) {
  const diffs = [];
  for (const scope of ["ca", "natl"]) {
    const dates = [...new Set([...Object.keys(before[scope]), ...Object.keys(after[scope])])].sort();
    for (const d of dates) {
      const a = before[scope][d] ?? 0;
      const b = after[scope][d] ?? 0;
      if (a !== b) diffs.push(`${d} ${scope} ${a} -> ${b}`);
    }
  }
  return diffs;
}

function boardSummary(board) {
  const dates = new Set([...Object.keys(board.ca), ...Object.keys(board.natl)]);
  const sum = (m) => Object.values(m).reduce((n, x) => n + Number(x || 0), 0);
  return `${dates.size} dates, ${sum(board.ca)} California and ${sum(board.natl)} national games`;
}

const indexScript = (html) => /\/assets\/index-[^"'\s>]+\.js/.exec(String(html))?.[0] ?? null;

// `git ls-files -s -z` as path -> blob id, merge-conflict stages left out.
function indexBlobs(lsFilesZ) {
  const blobs = new Map();
  for (const entry of String(lsFilesZ ?? "").split("\0")) {
    if (!entry) continue;
    const m = /^\d{6} ([0-9a-f]{40,64}) (\d)\t(.+)$/s.exec(entry);
    if (!m) throw new Error(`unexpected git ls-files entry ${JSON.stringify(entry)}`);
    if (m[2] === "0") blobs.set(m[3], m[1]);
  }
  return blobs;
}

// `git ls-tree -r -z` as path -> object id.
function treeBlobs(lsTreeZ) {
  const blobs = new Map();
  for (const entry of String(lsTreeZ ?? "").split("\0")) {
    if (!entry) continue;
    const m = /^\d{6} \w+ ([0-9a-f]{40,64})\t(.+)$/s.exec(entry);
    if (!m) throw new Error(`unexpected git ls-tree entry ${JSON.stringify(entry)}`);
    blobs.set(m[2], m[1]);
  }
  return blobs;
}

// hash-object --stdin-paths unquotes a line that starts with a double
// quote, so every path goes quoted and always means itself.
const cQuote = (p) => `"${p.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;

// Returns the exit code; every side effect goes through io.
export async function deployLogos(argv = [], io = realIo) {
  const log = (line) => io.log(line);
  for (const a of argv) {
    if (a !== "--dry-run" && a !== "--with-code") {
      log(`FAIL: unknown option ${a}; ${USAGE}`);
      return 1;
    }
  }
  const dryRun = argv.includes("--dry-run");
  const withCode = argv.includes("--with-code");
  const refuse = (...lines) => {
    log(`REFUSED: ${lines[0]}`);
    for (const l of lines.slice(1)) log(l);
    log(NOTHING_DONE);
    return 2;
  };
  const git = (args, opts) => io.git(args, opts);
  // What has happened so far, for messages after a later failure.
  const done = { committed: null, pushed: false, deployed: false };
  const state = (sha) => {
    const s = sha.slice(0, 7);
    if (done.committed && done.pushed) return `${s} is committed and pushed, not deployed`;
    if (done.committed) return `${s} is committed locally, not pushed or deployed`;
    if (done.pushed) return `${s} is pushed, not deployed`;
    return NOTHING_DONE;
  };

  // git's blob id for each file's raw bytes (--no-filters: the bytes that
  // ship), in order.
  const hashFiles = (paths) => {
    if (paths.length === 0) return [];
    const hashed = git(["hash-object", "--no-filters", "--stdin-paths"], { input: `${paths.map(cQuote).join("\n")}\n` });
    if (hashed.status !== 0) throw new Error(`git hash-object exited ${hashed.status}: ${errText(hashed)}`);
    const blobs = out(hashed).split(/\r?\n/).filter(Boolean);
    if (blobs.length !== paths.length) throw new Error(`git hash-object gave ${blobs.length} ids for ${paths.length} files`);
    return blobs;
  };

  // The logo changes as git sees them, plus the case-only renames it
  // cannot see. Read in step 2 and again after the build. An index state
  // that cancels out against HEAD (git rm --cached with the file kept, or
  // an edit staged and then undone: MM) still reads as changed, but a file
  // byte for byte HEAD's is no change: it is dropped too, so it only goes
  // back to HEAD's index entry and is never committed or listed.
  const readChanges = () => {
    const status = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (status.status !== 0) throw new Error(`git status exited ${status.status}: ${errText(status)}`);
    const tracked = git(["ls-files", "-z", "--", "cahsfb-logos"]);
    if (tracked.status !== 0) throw new Error(`git ls-files exited ${tracked.status}: ${errText(tracked)}`);
    let names = [];
    try {
      names = io.readdir(io.logosDir);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const changes = logoChanges(status.stdout, caseRenames(tracked.stdout, names));
    const kept = changes.logos.filter((l) => l.change !== "removed");
    if (kept.length === 0) return changes;
    const tree = git(["ls-tree", "-r", "-z", "HEAD", "--", "cahsfb-logos"]);
    if (tree.status !== 0) throw new Error(`git ls-tree exited ${tree.status}: ${errText(tree)}`);
    const inHead = treeBlobs(tree.stdout);
    const paths = kept.map((l) => l.path).filter((p) => inHead.has(p));
    const blobs = hashFiles(paths);
    const same = new Set(paths.filter((p, i) => blobs[i] === inHead.get(p)));
    if (same.size === 0) return changes;
    return {
      logos: changes.logos.filter((l) => !same.has(l.path)),
      other: changes.other,
      dropped: [...changes.dropped, ...same].sort(byText),
    };
  };

  // Whether a code refusal may offer npm run deploy as the way out besides
  // --with-code, which always records a clean commit. npm run deploy marks
  // its version dirty when git status lists anything, and deploy:logos
  // cannot tell a dirty version's code: over a pending logo it would ship
  // that logo uncommitted and earn the same refusal next time. So only
  // with nothing pending, and not over a live version that is already such
  // a dirty deploy.
  const codeDeployOk = (pending, liveDirty = false) =>
    pending.logos.length + pending.dropped.length + pending.other.length === 0 && !liveDirty;

  let head = null;
  try {
    // 1. Account.
    const who = io.wrangler(["whoami", "--json"], { capture: true });
    let accounts = null;
    try {
      accounts = parseJson(who.stdout, "{").accounts;
    } catch {
      // Reported below.
    }
    if (who.status !== 0 || !Array.isArray(accounts)) {
      return refuse(`wrangler whoami failed (exit ${who.status}): ${errText(who)}`, "Log in with: npx wrangler login");
    }
    if (accounts.length !== 1 || accounts[0]?.id !== PERSONAL_ACCOUNT) {
      const names = accounts.map((a) => `${a?.name} (${a?.id})`).join(", ") || "no account";
      return refuse(`wrangler lists ${names}; deploy:logos only deploys when the personal account ${PERSONAL_ACCOUNT} is the only one.`);
    }
    log(`PASS: wrangler account ${PERSONAL_ACCOUNT}`);

    // 2. Git.
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branch.status !== 0 || out(branch) !== "master") {
      return refuse(`on branch ${out(branch) || "(unknown)"}, not master.`);
    }
    const fetched = git(["fetch", "origin", "master"]);
    if (fetched.status !== 0) return refuse(`git fetch origin master exited ${fetched.status}: ${errText(fetched)}`);
    const behind = git(["rev-list", "--count", "HEAD..origin/master"]);
    if (behind.status !== 0) return refuse(`git rev-list exited ${behind.status}: ${errText(behind)}`);
    if (out(behind) !== "0") {
      return refuse(`master is ${out(behind)} commit(s) behind origin/master; pull first (git pull --ff-only).`);
    }
    const ahead = git(["rev-list", "--count", "origin/master..HEAD"]);
    const unpushed = Number(out(ahead));
    if (ahead.status !== 0 || !Number.isInteger(unpushed)) return refuse(`git rev-list exited ${ahead.status}: ${errText(ahead)}`);
    // Read first: what is pending decides the unpushed refusal's hint.
    let changes;
    try {
      changes = readChanges();
    } catch (err) {
      return refuse(err.message);
    }
    if (unpushed > 0) {
      const touched = git(["log", "--format=", "--name-only", "--no-renames", "-z", "origin/master..HEAD"]);
      if (touched.status !== 0) return refuse(`git log exited ${touched.status}: ${errText(touched)}`);
      const offending = [...new Set(splitZ(touched.stdout))].filter((p) => !p.startsWith(LOGOS_PREFIX)).sort(byText);
      if (offending.length > 0) {
        return refuse(
          `${unpushed} unpushed commit(s) touch files outside cahsfb-logos/: ${listOf(offending)}.`,
          codeDeployOk(changes)
            ? "Push them first (git push origin master); then npm run deploy:logos -- --with-code ships that code along with the logos, or npm run deploy (the code deploy, which checks the cron windows and runs too) deploys it first."
            : "Push them first (git push origin master); then run npm run deploy:logos -- --with-code (it commits any logo changes and ships that code with the logos).",
        );
      }
    }
    if (changes.other.length > 0) {
      return refuse(
        `the working tree has changes outside cahsfb-logos/: ${listOf(changes.other)}.`,
        "Commit, stash or remove them first; deploy:logos commits only logos.",
      );
    }
    head = out(git(["rev-parse", "HEAD"]));
    if (!/^[0-9a-f]{40}$/.test(head)) return refuse(`git rev-parse HEAD gave ${JSON.stringify(head)}`);
    log(`PASS: master is up to date with origin; ${unpushed} unpushed logo commit(s), ${changes.logos.length} logo change(s) to commit`);

    // What is live, read now for its cron windows. Neither a failure to
    // read it nor code that differs from it refuses until after step 3.
    let live = null;
    let liveError = null;
    try {
      live = readLive(io);
    } catch (err) {
      liveError = err.message;
    }
    // Until a --with-code deploy lands, the live commit's crons fire too.
    let gate;
    try {
      gate = gateWindows(io, live);
    } catch (err) {
      return refuse(err.message);
    }
    if (gate.note) log(gate.note);

    // 3. Clock and runs. Inside a window the answer is to wait, whatever
    // else step 4 would say.
    const blocked = await timeAndRunGates(gate.windows, io);
    if (blocked) return refuse(...blocked);

    // 4. Code: none differs from what is live, unless --with-code.
    if (liveError !== null) return refuse(`could not tell what is live: ${liveError}`);
    let codeDiff = null;
    if (gate.here) {
      const diff = git(["diff", "--name-only", "--no-renames", "-z", live.commit, "HEAD"]);
      if (diff.status !== 0) return refuse(`git diff exited ${diff.status}: ${errText(diff)}`);
      codeDiff = codeFiles(splitZ(diff.stdout));
    }
    if (codeDiff === null || codeDiff.length > 0) {
      let why;
      if (codeDiff !== null) {
        why = `code differs from the live version ${live.version} (commit ${live.commit.slice(0, 7)}): ${listOf(codeDiff)}`;
      } else if (live.commit) {
        why = `the live version ${live.version} runs commit ${live.commit.slice(0, 7)}, which is not in this clone`;
      } else if (live.dirty) {
        why = `the live version ${live.version} was deployed with uncommitted changes ("dirty"), so its commit is unknown`;
      } else {
        why = `the live version ${live.version} was not deployed by deploy:logos or npm run deploy, so its commit is unknown`;
      }
      if (!withCode) {
        return refuse(
          `${why}.`,
          codeDeployOk(changes, live.dirty)
            ? "To ship this checkout's code along with the logos, run npm run deploy:logos -- --with-code; or deploy the code first with npm run deploy (the code deploy, which checks the cron windows and runs too)."
            : "To ship this checkout's code, run npm run deploy:logos -- --with-code (it commits any logo changes and ships the code with the logos).",
        );
      }
      log(`NOTE: --with-code: ${why}; it ships along with the logos`);
    } else {
      log(`PASS: live version ${live.version} runs commit ${live.commit.slice(0, 7)}; no code changed since`);
    }

    // 5. Scan.
    const scan = io.scanLogos(io.logosDir);
    for (const w of scan.warnings) log(`WARNING: ${w}`);
    if (scan.errors.length > 0) {
      for (const e of scan.errors) log(`FAIL: ${e}`);
      log(NOTHING_DONE);
      return 1;
    }
    const files = [...new Map(scan.logos.map((l) => [l.url, l])).values()];
    // Only logos get committed: any other file that changed in the folder
    // (another type, a non-image, a dot file, a subfolder) would be pushed
    // under a "logos" subject without ever being served. Removing one is
    // fine.
    const shipped = new Set(scan.logos.map((l) => LOGOS_PREFIX + l.file));
    const strays = changes.logos.filter((l) => l.change !== "removed" && !shipped.has(l.path)).map((l) => l.path);
    if (strays.length > 0) {
      return refuse(
        `cahsfb-logos/ has changes that are not logos the site would serve: ${listOf(strays)}.`,
        "Move or delete them: only png, jpg, jpeg, webp and svg images directly in cahsfb-logos/ ship, and deploy:logos commits only those.",
      );
    }
    log(`PASS: ${scan.logos.length} logos in cahsfb-logos/`);

    // 6. Build and check the copies.
    log("Building web/ ...");
    const built = io.build();
    if (built !== 0) {
      log(`FAIL: vite build exited ${built}`);
      log(NOTHING_DONE);
      return 1;
    }
    const verified = io.verifyLogos(scan.logos, io.distDir);
    if (!verified.ok) {
      for (const p of verified.problems) log(`FAIL: ${p}`);
      log(NOTHING_DONE);
      return 1;
    }
    // A file dropped in, edited or renamed between the git status above
    // and the scan would ship without being committed (or be committed
    // without having been built), logo changes or not.
    let again = null;
    try {
      again = readChanges();
    } catch {
      // Reported as a change below.
    }
    if (!again || JSON.stringify(again) !== JSON.stringify(changes)) {
      log("FAIL: the working tree changed during the build; run again");
      log(NOTHING_DONE);
      return 1;
    }
    log(`PASS: web/dist/logos holds the ${files.length} files byte for byte`);
    // What / must serve once this build is live.
    const wantIndex = indexScript(io.readFile(join(io.distDir, "index.html")));
    if (!wantIndex) {
      log("FAIL: web/dist/index.html names no /assets/index-*.js script");
      log(NOTHING_DONE);
      return 1;
    }

    // 7. Nothing to do, unless the live page is not this build: a deploy
    // that shipped a stale web/dist still names HEAD in its message.
    if (changes.logos.length === 0 && unpushed === 0 && live.commit === head) {
      let liveIndex = null;
      try {
        const res = await io.fetch(`${BASE}/?v=${+io.now()}`, noCache(60_000));
        liveIndex = indexScript(await res.text());
      } catch (err) {
        log(`NOTE: could not read the live page: ${err?.message ?? err}`);
      }
      if (liveIndex === wantIndex) {
        log(`Nothing new: commit ${head.slice(0, 7)} is already live.`);
        return 0;
      }
      log(`NOTE: commit ${head.slice(0, 7)} is live, but / serves ${liveIndex ?? "no index script"} and this build has ${wantIndex}; live differs from this build, so it deploys again`);
    }

    // 8. Dry run.
    if (dryRun) {
      if (changes.logos.length > 0) {
        log("DRY RUN: would commit:");
        for (const line of commitMessage(changes.logos).trimEnd().split("\n")) log(`  ${line}`);
      }
      if (changes.logos.length > 0 || unpushed > 0) log("DRY RUN: would push to origin master");
      log(`DRY RUN: would deploy ${changes.logos.length > 0 ? "that commit" : `commit ${head.slice(0, 7)}`} with ${scan.logos.length} logos`);
      log("DRY RUN: nothing was committed, pushed or deployed.");
      return 0;
    }

    // 9. Commit and push. First, the dropped logos go back to HEAD's index
    // entry (none, for one staged as new and then deleted): they change
    // nothing, but git commit records the whole index.
    if (changes.dropped.length > 0) {
      const r = git(["--literal-pathspecs", "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: changes.dropped.join("\0") });
      if (r.status !== 0) {
        log(`FAIL: git reset of ${listOf(changes.dropped)} exited ${r.status}: ${errText(r)}`);
        log(NOTHING_DONE);
        return 1;
      }
    }
    let sha = head;
    if (changes.logos.length > 0) {
      const paths = changes.logos.map((l) => l.path);
      // Literal pathspecs: a file named with [ ] or * means itself.
      const unstage = () => git(["--literal-pathspecs", "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: paths.join("\0") });
      // Removals first: with core.ignorecase, git add of a case-renamed
      // file updates the old name's index entry in place, and removing the
      // old name after that would remove the logo.
      const order = [...changes.logos].sort((a, b) => Number(b.change === "removed") - Number(a.change === "removed"));
      for (const { path, change } of order) {
        // A removal may already be staged (git mv, git rm), and git add
        // fails on a path in neither the index nor the folder; rm --cached
        // with --ignore-unmatch stages it either way.
        const args = change === "removed" ? ["rm", "-q", "--cached", "--ignore-unmatch", "--", path] : ["add", "-A", "--", path];
        const staged = git(["--literal-pathspecs", ...args]);
        if (staged.status !== 0) {
          unstage();
          log(`FAIL: git ${args[0]} ${path} exited ${staged.status}: ${errText(staged)}`);
          log(NOTHING_DONE);
          return 1;
        }
      }
      const cached = git(["diff", "--cached", "--name-only", "--no-renames", "-z"]);
      const staged = splitZ(cached.stdout).sort(byText);
      if (cached.status !== 0 || !sameList(staged, [...paths].sort(byText))) {
        unstage();
        log(`FAIL: the staged files are not exactly the logo changes (staged: ${listOf(staged) || "none"}; expected: ${listOf(paths)}); unstaged them`);
        log(NOTHING_DONE);
        return 1;
      }
      const message = commitMessage(changes.logos);
      const committed = git(["commit", "-q", "-F", "-"], { input: message });
      if (committed.status !== 0) {
        unstage();
        log(`FAIL: git commit exited ${committed.status}: ${errText(committed)}`);
        log(NOTHING_DONE);
        return 1;
      }
      sha = out(git(["rev-parse", "HEAD"]));
      done.committed = sha;
      log(`PASS: committed ${sha.slice(0, 7)} ${message.split("\n")[0]}`);
    }
    if (changes.logos.length > 0 || unpushed > 0) {
      const pushed = git(["push", "origin", "master"]);
      if (pushed.status !== 0) {
        log(`FAIL: git push origin master exited ${pushed.status}: ${errText(pushed)}`);
        log(done.committed ? `${sha.slice(0, 7)}: committed locally, not pushed or deployed; run again.` : "Not pushed or deployed; run again.");
        return 1;
      }
      done.pushed = true;
      log(`PASS: pushed ${sha.slice(0, 7)} to origin master`);
    }

    // 10. A window may have opened, or a run started, during the build.
    const late = await timeAndRunGates(gate.windows, io);
    if (late) {
      log(`REFUSED: ${late[0]}`);
      for (const l of late.slice(1)) log(l);
      log(state(sha) === NOTHING_DONE ? NOTHING_DONE : `${state(sha)}; run npm run deploy:logos again at the next safe time.`);
      return 2;
    }

    // 11. Board before.
    const today = io.now().toISOString().slice(0, 10);
    const boardUrl = `${BASE}/api/dates?from=${addDaysUtc(today, -7)}&to=${addDaysUtc(today, 28)}`;
    let before;
    try {
      before = await readBoard(io, boardUrl);
    } catch (err) {
      log(`FAIL: could not read the board before deploying: ${err?.message ?? err}`);
      log(state(sha) === NOTHING_DONE ? NOTHING_DONE : `${state(sha)}; run again.`);
      return 1;
    }

    // What ships must be exactly what HEAD holds, so the commit the version
    // message names describes it: the build still matches the folder, and
    // every logo in it is tracked under its exact name (core.ignorecase
    // hides a case-only difference from git status) with the blob its raw
    // bytes hash to (--no-filters: the bytes that ship; .gitattributes
    // keeps the folder binary, so git stores them unchanged).
    const notHead = [...io.verifyLogos(scan.logos, io.distDir).problems];
    try {
      const listed = git(["ls-files", "-s", "-z", "--", "cahsfb-logos"]);
      if (listed.status !== 0) throw new Error(`git ls-files exited ${listed.status}: ${errText(listed)}`);
      const index = indexBlobs(listed.stdout);
      const byLower = new Map([...index.keys()].map((p) => [p.toLowerCase(), p]));
      const paths = scan.logos.map((l) => LOGOS_PREFIX + l.file);
      const blobs = hashFiles(paths);
      paths.forEach((path, i) => {
        const blob = index.get(path);
        const other = byLower.get(path.toLowerCase());
        if (blob === undefined) notHead.push(other ? `${path} is committed as ${other} (rename it with git mv)` : `${path} is not committed`);
        else if (blob !== blobs[i]) notHead.push(`${path} differs from the committed file`);
      });
    } catch (err) {
      notHead.push(err.message);
    }
    if (notHead.length > 0) {
      log(`FAIL: the build is not exactly the logos in commit ${sha.slice(0, 7)}: ${listOf(notHead)}`);
      log(state(sha) === NOTHING_DONE ? NOTHING_DONE : `${state(sha)}; run again.`);
      return 1;
    }
    log(`PASS: the ${scan.logos.length} logos in the build are exactly those in commit ${sha.slice(0, 7)}`);

    const rollbackHow = "node scripts/hs-admin.mjs rollback (it prints the version before the live one; rerun it with that id)";
    const rollbackHint = `The deploy is live. To go back: ${rollbackHow}.`;

    // 13 and 14: every logo served byte for byte and / serving this build
    // (polled: new assets can take about a minute), then the board's game
    // counts as before the deploy. Logs each failure; true when all is well.
    const checkLive = async () => {
      const pending = new Map(files.map((l) => [l.url, l]));
      let indexOk = false;
      const deadline = +io.now() + LIVE_DEADLINE_MS;
      for (;;) {
        const problems = [];
        for (const [url, logo] of pending) {
          try {
            const res = await io.fetch(`${BASE}${url}?v=${+io.now()}`, noCache(60_000));
            const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
            const bytes = Buffer.from(await res.arrayBuffer());
            if (res.status !== 200) problems.push(`${url}: HTTP ${res.status}`);
            else if (type !== logo.type) problems.push(`${url}: content-type ${type || "(none)"}, expected ${logo.type}`);
            else if (sha256Of(bytes) !== logo.sha256) problems.push(`${url}: ${bytes.length} bytes that differ from "${logo.file}"`);
            else pending.delete(url);
          } catch (err) {
            problems.push(`${url}: ${err?.message ?? err}`);
          }
        }
        if (!indexOk) {
          try {
            const res = await io.fetch(`${BASE}/?v=${+io.now()}`, noCache(60_000));
            const liveIndex = indexScript(await res.text());
            if (wantIndex && liveIndex === wantIndex) indexOk = true;
            else problems.push(`/ serves ${liveIndex ?? "no index script"}, web/dist has ${wantIndex ?? "none"}`);
          } catch (err) {
            problems.push(`/: ${err?.message ?? err}`);
          }
        }
        if (problems.length === 0) break;
        if (+io.now() >= deadline) {
          log(`FAIL: still not live after ${LIVE_DEADLINE_MS / 60_000} minutes: ${listOf(problems, 8)}`);
          return false;
        }
        log(`waiting: ${pending.size} logo file(s)${indexOk ? "" : " and the page"} not served yet; checking again in ${LIVE_POLL_MS / 1000} s`);
        await io.sleep(LIVE_POLL_MS);
      }
      log(`PASS: all ${files.length} logo files are served byte for byte, and / serves ${wantIndex}`);

      let after;
      try {
        after = await readBoard(io, boardUrl);
      } catch (err) {
        log(`FAIL: could not read the board after deploying: ${err?.message ?? err}`);
        return false;
      }
      const diffs = boardDiff(before, after);
      if (diffs.length > 0) {
        log(`FAIL: board counts changed: ${listOf(diffs, 20)}`);
        return false;
      }
      log(`Board counts identical (${boardSummary(after)}).`);
      return true;
    };

    // 12. Deploy. The output is captured, so wrangler runs non-interactive
    // and would answer yes to its own prompts (overwriting a dashboard
    // edit, say); --strict makes it abort instead.
    log(`Deploying commit ${sha.slice(0, 7)} (about a minute) ...`);
    const deployed = io.wrangler(["deploy", "--strict", "--message", `deploy:logos commit ${sha}`], { capture: true });
    const deployText = `${deployed.stdout ?? ""}\n${deployed.stderr ?? ""}`;
    if (deployed.status !== 0) {
      for (const line of deployText.trim().split(/\r?\n/).slice(-20)) log(`  ${line}`);
      // wrangler makes the new version live before it updates the triggers,
      // so a late failure can leave it serving: look before saying no.
      let now;
      try {
        now = readLiveVersion(io);
      } catch (err) {
        log(`FAIL: wrangler deploy exited ${deployed.status}, and what is live could not be read again (${err.message}); check with: npx wrangler deployments status`);
        log(`If a new version went out, go back with: ${rollbackHow}.`);
        return 3;
      }
      if (now === live.version) {
        log(`FAIL: wrangler deploy exited ${deployed.status}; ${live.version} is still the live version`);
        log(state(sha) === NOTHING_DONE ? "Nothing was committed." : `${state(sha)}.`);
        return 1;
      }
      done.deployed = true;
      log(`FAIL: wrangler deploy exited ${deployed.status}, but version ${now} is live now (it was ${live.version}); checking it`);
      await checkLive();
      log(`FAIL: version ${now} went out from a deploy that did not finish (its cron triggers may not be updated); check with: npx wrangler deployments status`);
      log(rollbackHint);
      return 3;
    }
    done.deployed = true;
    const version = /Current Version ID:\s*([0-9a-f-]{36})/i.exec(deployText)?.[1] ?? null;
    log(`PASS: deployed${version ? ` version ${version}` : ""} (message "deploy:logos commit ${sha}")`);

    if (!(await checkLive())) {
      log(rollbackHint);
      return 3;
    }

    // 15. Summary.
    log(`DONE: commit ${sha.slice(0, 7)} is live${version ? ` as version ${version}` : ""} with ${scan.logos.length} logos.`);
    for (const w of scan.warnings) log(`WARNING (again): ${w}`);
    return 0;
  } catch (err) {
    log(`FAIL: ${err?.stack ?? err}`);
    if (done.deployed) {
      log("The deploy went out; check it by hand. To go back: node scripts/hs-admin.mjs rollback");
      return 3;
    }
    log(head && state(done.committed ?? head) !== NOTHING_DONE ? `${state(done.committed ?? head)}.` : NOTHING_DONE);
    return 1;
  }
}

// Run as a command, not when a test imports the module. import.meta.main,
// not a comparison with process.argv[1]: Node real-paths the main module's
// URL but not argv, so through a junction or symlink the two differ.
if (import.meta.main) {
  const cli = npmArgs(process.argv.slice(2), process.env);
  if (cli.error) {
    console.log(`FAIL: ${cli.error}`);
    console.log(NOTHING_DONE);
    process.exit(1);
  }
  for (const note of cli.notes) console.log(note);
  // exitCode, not process.exit(): exiting while a fetch's socket is still
  // closing trips a libuv assertion on Windows (seen 2026-10-01 after
  // "Nothing new"), and the run then reports exit 127 instead of 0.
  process.exitCode = await deployLogos(cli.argv);
}
