#!/usr/bin/env node
// Operator helper for the CA-first production deploy (docs/ca-focus-report.md,
// "Deploy runbook"). Each subcommand is one runbook step with every value
// pinned, so an unattended session can be allowed exactly these commands:
//
//   status                 GET /admin/status (key from ADMIN_KEY.txt, never printed)
//   runs-check YYYY-MM-DD  preflight: that day's 03 UTC sweep is done, nothing live
//   wait-until ISO         sleep until an instant (at most 3 hours ahead,
//                          failing if it passed over 10 minutes ago)
//   deploy                 refuse inside a cron window (this checkout's or the
//                          live commit's), the 5 minutes before one or while
//                          a run or finals check is active (deploy:logos's
//                          gates, with the next safe time; the hourly finals
//                          check has no window); else build web/ as deploy:logos
//                          does, check the logo copies, then wrangler deploy
//                          --message "commit <HEAD sha>" (plus " dirty" when
//                          git status lists anything), so deploy:logos can
//                          tell which code is live; it takes no options
//   drive                  /admin/run about once a minute until done or failed,
//                          exiting non-zero on any abort criterion
//   board YYYY-MM-DD       California and national game counts for one date
//   rollback [VERSION_ID]  roll production back to the version deployed just
//                          before the live one, read from the deployments list
//                          at run time; without VERSION_ID it only prints that
//                          version, and it rolls back only when VERSION_ID is
//                          exactly it
//   close-orphan           abort step 3: log live runs, fail the orphan by id
//   sync-master            abort step 4: branch, revert, push, restore crons
//
// Wrangler runs through its JS entry point (no shell), so SQL quoting is exact.
//
// Every command returns its exit code (or throws), and the process exits
// through process.exitCode, never process.exit(): on Windows (Node 24.14),
// process.exit() moments after fetch traffic trips a libuv assertion
// (UV_HANDLE_CLOSING in src\win\async.c), and the command then exits 127 in
// Git Bash (an abort code elsewhere) instead of its own code. Two fetches in
// a row, or one large answer, crashed every time (a drive's last tick, or
// one fetch of production's /), so no command may count on getting away
// with it.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://hs-slate.aaronbernstein2005.workers.dev";
const DB_NAME = "hs-slate";
// What sync-master returns master to: the pre-pivot code, which ran as
// worker version bf31ead3 (the CA-first deploy's abort path, 2026-09-28).
const PRE_PIVOT_VERSION = "bf31ead3-8b6a-4333-8933-564c61de9dd2";
const PRE_PIVOT_COMMIT = "5600935";
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

const DRIVE_INTERVAL_MS = 60_000;
const DRIVE_MIN_WAIT_MS = 5_000;
const DRIVE_DEADLINE_MS = 30 * 60_000;
const DRIVE_MAX_ERRORS = 5;
const LIVE = new Set(["seeding", "active", "patch_seeding", "patch_active"]);

let key = null;
function adminKey() {
  if (key === null) {
    key = readFileSync(join(ROOT, "ADMIN_KEY.txt"), "utf8").trim();
    if (!key) throw new Error("ADMIN_KEY.txt is empty");
  }
  return key;
}
const redact = (s) => (key ? String(s).split(key).join("<key>") : String(s));
const utc = (ms = Date.now()) => new Date(ms).toISOString().slice(11, 19) + "Z";

async function get(path, { admin = false, timeoutMs = 120_000 } = {}) {
  const url = new URL(path, BASE);
  if (admin) url.searchParams.set("key", adminKey());
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "cache-control": "no-cache" } });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Non-JSON bodies are reported as text.
  }
  return { status: res.status, body, text };
}

// stdin "inherit" keeps a command interactive: wrangler answers its own
// prompts with yes when stdin is not a terminal.
function run(cmd, args, { input, capture = false, stdin = "ignore" } = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    input,
    encoding: "utf8",
    stdio: [input === undefined ? stdin : "pipe", capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"],
  });
  if (r.error) throw r.error;
  return r;
}
const wrangler = (args, opts) => run(process.execPath, [WRANGLER, ...args], opts);
const git = (args, opts) => run("git", args, opts);

function d1(sql) {
  const r = wrangler(["d1", "execute", DB_NAME, "--remote", "--json", "--command", sql], { capture: true });
  const out = r.stdout ?? "";
  const start = out.indexOf("[");
  if (r.status !== 0 || start < 0) {
    throw new Error(`d1 execute failed (exit ${r.status}): ${(r.stderr || out).trim().slice(0, 800)}`);
  }
  return JSON.parse(out.slice(start))[0];
}

// A command's failure: the command line prints "FAIL: <message>" and exits
// with code.
class Fail extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
function fail(msg, code = 1) {
  throw new Fail(msg, code);
}

// The admin endpoints, the clock and the terminal for status and drive.
const adminIo = {
  get: (path, opts) => get(path, opts),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => console.log(line),
};

// Returns the exit code: 0 on HTTP 200 with a JSON body, else 1.
export async function status(io = adminIo) {
  const r = await io.get("/admin/status", { admin: true });
  io.log(`HTTP ${r.status}`);
  if (!r.body) {
    io.log(`FAIL: non-JSON body: ${redact(r.text).slice(0, 300)}`);
    return 1;
  }
  const alerts = r.body.alerts;
  io.log(`alerts field: ${Array.isArray(alerts) ? `array(${alerts.length})` : "missing"}`);
  io.log(JSON.stringify(r.body));
  return r.status === 200 ? 0 : 1;
}

async function runsCheck(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) fail("usage: runs-check YYYY-MM-DD");
  const r = await get("/api/meta");
  if (r.status !== 200 || !Array.isArray(r.body?.runs)) fail(`/api/meta HTTP ${r.status}`);
  const runs = r.body.runs;
  for (const x of runs.slice(0, 6)) {
    console.log(`run ${x.run_id} ${x.status} started ${x.started_at} finished ${x.finished_at ?? "-"} pages ${x.pages ?? "-"} notes ${x.notes ?? ""}`);
  }
  const within = (x, h0, h1) => x.started_at >= `${date}T${h0}:00:00` && x.started_at < `${date}T${h1}:00:00`;
  const problems = [];
  const sweep = runs.filter((x) => within(x, "03", "05") && !String(x.status).startsWith("patch_"));
  if (!sweep.some((x) => x.status === "done")) {
    problems.push(`no full run started ${date} 03:00-05:00 UTC finished done (found: ${sweep.map((x) => `${x.run_id} ${x.status}`).join(", ") || "none"})`);
  }
  const live = runs.filter((x) => LIVE.has(x.status));
  if (live.length > 0) problems.push(`live run(s): ${live.map((x) => `${x.run_id} ${x.status}`).join(", ")}`);
  const patch = runs.filter((x) => within(x, "14", "16") && String(x.status).startsWith("patch_"));
  console.log(`INFO: ${date} 14 UTC patch: ${patch.map((x) => `${x.run_id} ${x.status}`).join(", ") || "no row (every patch seeds at least the national pages; check the patch tick logs)"}`);
  if (problems.length > 0) fail(problems.join("; "));
  console.log(`PASS: ${date} 03 UTC sweep run ${sweep.find((x) => x.status === "done").run_id} is done; nothing seeding or active`);
}

async function waitUntil(iso) {
  const at = Date.parse(iso ?? "");
  if (Number.isNaN(at)) fail("usage: wait-until ISO-8601 instant");
  const ms = at - Date.now();
  if (ms > 3 * 60 * 60_000) fail(`${iso} is more than 3 hours away`);
  // A session that slept through the slot must not deploy at some later,
  // unplanned time: more than 10 minutes late is a failure, not a pass.
  if (ms < -10 * 60_000) fail(`${iso} passed ${Math.round(-ms / 60_000)} minutes ago; too late to proceed`);
  console.log(`${utc()} waiting ${Math.max(0, Math.round(ms / 1000))} s until ${iso}`);
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
  console.log(`${utc()} reached ${iso}`);
}

// The version's message names the commit it was built from. deploy:logos
// reads it to refuse shipping code nobody deployed on purpose, and treats a
// "dirty" deploy (anything uncommitted, untracked files included) as
// unknown code.
export function deployMessage(sha, porcelain) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error(`not a full commit sha: ${JSON.stringify(sha)}`);
  return `commit ${sha}${String(porcelain ?? "").trim() ? " dirty" : ""}`;
}

const deployIo = {
  root: ROOT,
  env: process.env,
  now: () => new Date(),
  fetch: (url, init) => fetch(url, init),
  readFile: (path) => readFileSync(path, "utf8"),
  git: (args) => git(args, { capture: true }),
  // The logo code loads only for a deploy, so the abort-path commands
  // (rollback, close-orphan, sync-master) never depend on it.
  build: async () => (await import("./deploy-logos.mjs")).buildWeb(),
  async scanLogos() {
    const { LOGOS_DIR, scanLogos } = await import("./logos.mjs");
    return scanLogos(LOGOS_DIR);
  },
  verifyLogos: async (logos) => (await import("./logos.mjs")).verifyLogos(logos, join(ROOT, "web", "dist")),
  wrangler: (args, opts) => wrangler(args, opts),
  log: (line) => console.log(line),
};

// npm run deploy. Right after the option check it runs deploy:logos's clock
// and run gates over the same cron windows: the wrangler.jsonc it ships,
// plus the live commit's, which fire until this deploy lands (when the live
// commit is unknown, only the first, and a NOTE says so). Inside a
// window or the 5 minutes before one, or with a run live or a finals check
// running (or /api/meta unreadable), it refuses with exit 2, building
// nothing; a window's refusal gives the next safe time. Then it builds
// web/ the way deploy:logos does and checks the logo copies, so the commit
// the message names is what ships (wrangler uploads whatever web/dist
// holds, stale or not). Any option is refused:
// `npm run deploy -- --dry-run` once meant `wrangler deploy --dry-run`, and
// npm turns `npm run deploy --dry-run` into npm_config_dry_run, so either
// would otherwise be a real deploy. Returns the exit code.
export async function deploy(argv = [], io = deployIo) {
  if (argv.length > 0 || io.env.npm_config_dry_run === "true") {
    io.log("FAIL: npm run deploy takes no options; for a dry run, run npx wrangler deploy --dry-run");
    return 1;
  }
  const refuse = (lines) => {
    io.log(`REFUSED: ${lines[0]}`);
    for (const l of lines.slice(1)) io.log(l);
    io.log("Not deployed.");
    return 2;
  };
  const snapshot = () => {
    const head = io.git(["rev-parse", "HEAD"]);
    if (head.status !== 0) throw new Error(`git rev-parse HEAD exited ${head.status}`);
    const status = io.git(["status", "--porcelain", "--untracked-files=all"]);
    if (status.status !== 0) throw new Error(`git status exited ${status.status}`);
    return { head: String(head.stdout ?? "").trim(), porcelain: String(status.stdout ?? "") };
  };
  try {
    const { gateWindows, readLive, timeAndRunGates } = await import("./deploy-logos.mjs");
    let live = null;
    try {
      live = readLive(io);
    } catch (err) {
      io.log(`NOTE: could not tell what is live: ${err.message}`);
    }
    let gate;
    try {
      gate = gateWindows(io, live);
    } catch (err) {
      return refuse([err.message]);
    }
    if (gate.note) io.log(gate.note);
    const blocked = await timeAndRunGates(gate.windows, io);
    if (blocked) return refuse(blocked);

    const before = snapshot();
    const scan = await io.scanLogos();
    for (const w of scan.warnings) io.log(`WARNING: ${w}`);
    if (scan.errors.length > 0) {
      for (const e of scan.errors) io.log(`FAIL: ${e}`);
      io.log("Not deployed.");
      return 1;
    }
    io.log("Building web/ ...");
    const built = await io.build();
    if (built !== 0) {
      io.log(`FAIL: vite build exited ${built}; not deployed`);
      return 1;
    }
    const verified = await io.verifyLogos(scan.logos);
    if (!verified.ok) {
      for (const p of verified.problems) io.log(`FAIL: ${p}`);
      io.log("Not deployed.");
      return 1;
    }
    // The tree as it was both before and after the build: dirty if either
    // was, and the commit must not have moved underneath it.
    const after = snapshot();
    if (after.head !== before.head) {
      io.log(`FAIL: HEAD moved during the build (${before.head.slice(0, 7)} to ${after.head.slice(0, 7)}); not deployed, run again`);
      return 1;
    }
    const message = deployMessage(after.head, before.porcelain + after.porcelain);
    io.log(`deploy message: ${message}`);
    const r = io.wrangler(["deploy", "--message", message], { stdin: "inherit" });
    if (r.status !== 0) {
      io.log(`FAIL: wrangler deploy exited ${r.status}`);
      return 1;
    }
    return 0;
  } catch (err) {
    io.log(`FAIL: ${err?.message ?? err}; not deployed`);
    return 1;
  }
}

// Returns the exit code: 0 done; 2 failed (circuit breaker or other); 3
// unexpected state; 4 repeated request errors; 5 not finalized within 30
// minutes; 6 unauthorized.
export async function drive(io = adminIo) {
  const first = io.now();
  let errors = 0;
  for (let n = 1; ; n++) {
    if (io.now() - first >= DRIVE_DEADLINE_MS) {
      io.log(`RESULT: ABORT, not finalized within 30 minutes of the first /admin/run call`);
      return 5;
    }
    const started = io.now();
    try {
      const r = await io.get("/admin/run", { admin: true });
      if (r.status === 401) {
        io.log(`${utc(io.now())} tick ${n}: HTTP 401 unauthorized`);
        io.log("RESULT: ABORT, admin key refused");
        return 6;
      }
      if (r.status !== 200 || !r.body) throw new Error(`HTTP ${r.status}: ${redact(r.text).slice(0, 200)}`);
      errors = 0;
      const b = r.body;
      io.log(`${utc(io.now())} tick ${n}: state=${b.state} run=${b.runId} processed=${b.processed ?? "-"} failed=${b.failed ?? "-"} notFound=${b.notFound ?? "-"} queue=${JSON.stringify(b.queue ?? {})}${b.note ? ` note=${b.note}` : ""}`);
      if (b.state === "done") {
        io.log(`RESULT: DONE, run ${b.runId} finalized ${Math.round((io.now() - first) / 60_000)} min after the first call`);
        return 0;
      }
      if (b.state === "failed") {
        io.log(`RESULT: ABORT, run ${b.runId} failed${b.note ? `: ${b.note}` : ""}`);
        return 2;
      }
      if (b.state !== "seeded" && b.state !== "working") {
        io.log(`RESULT: ABORT, unexpected state ${b.state}`);
        return 3;
      }
    } catch (err) {
      errors++;
      io.log(`${utc(io.now())} tick ${n}: request error ${errors}/${DRIVE_MAX_ERRORS}: ${redact(err?.message ?? err)}`);
      if (errors >= DRIVE_MAX_ERRORS) {
        io.log("RESULT: ABORT, repeated request errors");
        return 4;
      }
    }
    await io.sleep(Math.max(started + DRIVE_INTERVAL_MS - io.now(), DRIVE_MIN_WAIT_MS));
  }
}

async function board(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) fail("usage: board YYYY-MM-DD");
  for (const scope of ["ca", "natl"]) {
    const r = await get(`/api/games?scope=${scope}&date=${date}`);
    const b = r.body ?? {};
    console.log(`${scope} ${date}: HTTP ${r.status} runId=${b.runId} pivotReady=${b.pivotReady} games=${Array.isArray(b.games) ? b.games.length : "?"}${b.note ? ` note=${b.note}` : ""}`);
  }
  const m = await get("/api/meta");
  for (const x of (m.body?.runs ?? []).slice(0, 3)) {
    console.log(`run ${x.run_id} ${x.status} started ${x.started_at} finished ${x.finished_at ?? "-"} pages ${x.pages ?? "-"} notes ${x.notes ?? ""}`);
  }
}

// The version to roll back to, from `wrangler deployments list --json` (any
// order). The live version is the newest deployment's; the target is the
// version of the newest earlier deployment that runs a different one (a
// redeploy of the live version is not a step back). Throws instead of
// guessing: no deployments, a deployment split across versions (gradual
// rollout) before the target is found, or no earlier version listed.
export function rollbackTarget(deployments) {
  if (!Array.isArray(deployments) || deployments.length === 0) throw new Error("no deployments listed");
  const newestFirst = [...deployments].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  const versionOf = (d) => {
    const v = d?.versions ?? [];
    if (v.length !== 1 || v[0].percentage !== 100 || typeof v[0].version_id !== "string") {
      throw new Error(`deployment ${d?.id} (${d?.created_on}) is not one version at 100%: ${JSON.stringify(v)}`);
    }
    return v[0].version_id;
  };
  const live = versionOf(newestFirst[0]);
  for (const d of newestFirst.slice(1)) {
    const version = versionOf(d);
    if (version !== live) return { live, liveAt: newestFirst[0].created_on, target: version, targetAt: d.created_on };
  }
  throw new Error(`no version before the live ${live} among the ${deployments.length} listed deployments`);
}

const wranglerIo = {
  deployments() {
    const r = wrangler(["deployments", "list", "--json"], { capture: true });
    const out = r.stdout ?? "";
    const start = out.indexOf("[");
    if (r.status !== 0 || start < 0) {
      throw new Error(`wrangler deployments list exited ${r.status}: ${(r.stderr || out).trim().slice(0, 400)}`);
    }
    return JSON.parse(out.slice(start));
  },
  rollbackTo: (version, message) => wrangler(["rollback", version, "--message", message, "--yes"]).status,
  deploymentsStatus() {
    const s = wrangler(["deployments", "status"], { capture: true });
    return `${s.stdout ?? ""}${s.stderr ?? ""}`;
  },
  log: (line) => console.log(line),
};

export const ROLLBACK_CRON_NOTE = (target) =>
  `NOTE: a rollback keeps the cron triggers, "30 * * * *" included. If ${target} runs code from before the hourly ` +
  "finals check (commit f45f601 or earlier), that code sends minute 30 of every hour to the full sweep: right " +
  "after rolling back, run npx wrangler triggers deploy from a checkout of the commit it runs (README, Rollback and crons).";

// Abort step: production back to the version deployed just before the live
// one. It prints both versions and rolls back only when the operator names
// the target exactly (expected), so a surprise in the history (a deploy or
// rollback made since) stops it. Returns the exit code: 0 rolled back and
// confirmed active, 1 failed, 2 nothing rolled back (no or wrong expected
// version).
export async function rollback(expected, io = wranglerIo) {
  let plan;
  try {
    plan = rollbackTarget(io.deployments());
  } catch (err) {
    io.log(`FAIL: ${err?.message ?? err}`);
    return 1;
  }
  io.log(`live version:    ${plan.live} (deployed ${plan.liveAt})`);
  io.log(`rollback target: ${plan.target} (deployed ${plan.targetAt}, the version before the live one)`);
  // A rollback deploys an older version of the code and keeps the cron
  // triggers, which are not part of a version. Code from before the hourly
  // finals check sends its cron to the full sweep (README, Rollback and
  // crons), so the operator hears it before and after rolling back.
  io.log(ROLLBACK_CRON_NOTE(plan.target));
  if (!expected) {
    io.log(`NOT ROLLED BACK: to roll back to it, run: node scripts/hs-admin.mjs rollback ${plan.target}`);
    return 2;
  }
  if (expected !== plan.target) {
    io.log(`FAIL: you expected ${expected}, but the version before the live one is ${plan.target}; nothing rolled back`);
    return 2;
  }
  const code = io.rollbackTo(plan.target, `hs-admin rollback from ${plan.live}`);
  if (code !== 0) {
    io.log(`FAIL: wrangler rollback exited ${code}`);
    return 1;
  }
  const out = io.deploymentsStatus();
  io.log(out.trim());
  if (!out.includes(plan.target)) {
    io.log(`FAIL: the active deployment does not show ${plan.target}`);
    return 1;
  }
  io.log(`PASS: production is back on ${plan.target}`);
  return 0;
}

const LIVE_SQL = "SELECT run_id, status, engine, started_at, notes FROM runs WHERE status IN ('seeding','active')";

function closeOrphan() {
  const rows = d1(LIVE_SQL).results ?? [];
  console.log(`live full runs: ${JSON.stringify(rows)}`);
  if (rows.length === 0) {
    console.log("PASS: no seeding or active run; nothing to close");
    return;
  }
  if (rows.length !== 1 || rows[0].engine !== "ca-first" || !Number.isInteger(rows[0].run_id)) {
    fail("expected exactly one seeding or active ca-first run; left untouched for Aaron", 3);
  }
  const id = rows[0].run_id;
  const res = d1(
    `UPDATE runs SET status='failed', finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), ` +
      `notes=COALESCE(notes || '; ', '') || 'deploy aborted and rolled back; board kept on the previous run' ` +
      `WHERE run_id = ${id} AND status IN ('seeding','active') AND engine='ca-first'`,
  );
  console.log(`UPDATE run ${id}: changes=${res.meta?.changes}`);
  const after = d1(LIVE_SQL).results ?? [];
  if (res.meta?.changes !== 1 || after.length !== 0) fail(`orphan still live: ${JSON.stringify(after)}`);
  console.log(`PASS: run ${id} marked failed; no live full run remains`);
}

const REVERT_MESSAGE = `Revert the CA-first pivot to 5600935 after an aborted deploy

The first California-first production run hit an abort criterion (not
finalized within 30 minutes of the first /admin/run call, or a circuit
breaker trip). Production was rolled back to worker version
${PRE_PIVOT_VERSION}; this commit returns master to the code that version
runs. The pivot is preserved on branch ca-first-pivot.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
`;

function syncMaster() {
  const step = (name, r) => {
    if (r.status !== 0) fail(`${name} exited ${r.status}`);
    console.log(`ok: ${name}`);
  };
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], { capture: true }).stdout.trim();
  if (branch !== "master") fail(`on branch ${branch}, expected master`);
  if (git(["status", "--porcelain"], { capture: true }).stdout.trim() !== "") fail("working tree not clean");
  step("git push origin HEAD:refs/heads/ca-first-pivot", git(["push", "origin", "HEAD:refs/heads/ca-first-pivot"]));
  step(`git revert --no-commit ${PRE_PIVOT_COMMIT}..HEAD`, git(["revert", "--no-commit", `${PRE_PIVOT_COMMIT}..HEAD`]));
  step("git commit", git(["commit", "-F", "-"], { input: REVERT_MESSAGE }));
  step(`tree equals ${PRE_PIVOT_COMMIT}`, git(["diff", "--quiet", PRE_PIVOT_COMMIT, "HEAD"]));
  step("git push origin master", git(["push", "origin", "master"]));
  step("wrangler triggers deploy", wrangler(["triggers", "deploy"]));
  console.log("PASS: master matches production and the crons are back to FRI 3-4 UTC");
}

// Run as a command, not when a test imports the module. import.meta.main,
// not a comparison with process.argv[1]: Node real-paths the main module's
// URL but not argv, so through a junction or symlink the two differ.
if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = rest[0];
  const commands = {
    status: () => status(),
    "runs-check": () => runsCheck(arg),
    "wait-until": () => waitUntil(arg),
    deploy: () => deploy(rest),
    drive: () => drive(),
    board: () => board(arg),
    rollback: () => rollback(arg),
    "close-orphan": () => closeOrphan(),
    "sync-master": () => syncMaster(),
  };
  // The exit code: what the command returned (nothing is 0), a Fail's, or 1
  // for anything else it threw. Set, not passed to process.exit() (see the
  // top of this file).
  let code;
  try {
    if (!Object.hasOwn(commands, cmd)) fail(`unknown command ${cmd ?? "(none)"}; one of ${Object.keys(commands).join(", ")}`);
    code = (await commands[cmd]()) ?? 0;
  } catch (err) {
    console.log(`FAIL: ${redact(err instanceof Fail ? err.message : (err?.stack ?? err))}`);
    code = err instanceof Fail ? err.code : 1;
  }
  process.exitCode = code;
}
