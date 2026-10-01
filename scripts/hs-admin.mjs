#!/usr/bin/env node
// Operator helper for the CA-first production deploy (docs/ca-focus-report.md,
// "Deploy runbook"). Each subcommand is one runbook step with every value
// pinned, so an unattended session can be allowed exactly these commands:
//
//   status                 GET /admin/status (key from ADMIN_KEY.txt, never printed)
//   runs-check YYYY-MM-DD  preflight: that day's 03 UTC sweep is done, nothing live
//   wait-until ISO         sleep until an instant (at most 3 hours ahead,
//                          failing if it passed over 10 minutes ago)
//   deploy                 wrangler deploy
//   drive                  /admin/run about once a minute until done or failed,
//                          exiting non-zero on any abort criterion
//   board YYYY-MM-DD       California and national game counts for one date
//   rollback               abort step 2: wrangler rollback to the recorded version
//   close-orphan           abort step 3: log live runs, fail the orphan by id
//   sync-master            abort step 4: branch, revert, push, restore crons
//
// Wrangler runs through its JS entry point (no shell), so SQL quoting is exact.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://hs-slate.aaronbernstein2005.workers.dev";
const DB_NAME = "hs-slate";
// The version production ran before the deploy (preflight must see it active).
const ROLLBACK_VERSION = "bf31ead3-8b6a-4333-8933-564c61de9dd2";
const PRE_PIVOT_COMMIT = "5600935";
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

const DRIVE_INTERVAL_MS = 60_000;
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
const utc = () => new Date().toISOString().slice(11, 19) + "Z";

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

function run(cmd, args, { input, capture = false } = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    input,
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"],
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

function fail(msg, code = 1) {
  console.log(`FAIL: ${msg}`);
  process.exit(code);
}

async function status() {
  const r = await get("/admin/status", { admin: true });
  console.log(`HTTP ${r.status}`);
  if (!r.body) fail(`non-JSON body: ${redact(r.text).slice(0, 300)}`);
  const alerts = r.body.alerts;
  console.log(`alerts field: ${Array.isArray(alerts) ? `array(${alerts.length})` : "missing"}`);
  console.log(JSON.stringify(r.body));
  if (r.status !== 200) process.exit(1);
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

function deploy() {
  const r = wrangler(["deploy"]);
  if (r.status !== 0) fail(`wrangler deploy exited ${r.status}`);
}

// Exit codes: 0 done; 2 failed (circuit breaker or other); 3 unexpected state;
// 4 repeated request errors; 5 not finalized within 30 minutes; 6 unauthorized.
async function drive() {
  const first = Date.now();
  let errors = 0;
  for (let n = 1; ; n++) {
    if (Date.now() - first >= DRIVE_DEADLINE_MS) {
      console.log(`RESULT: ABORT, not finalized within 30 minutes of the first /admin/run call`);
      process.exit(5);
    }
    const started = Date.now();
    let line;
    try {
      const r = await get("/admin/run", { admin: true });
      if (r.status === 401) {
        console.log(`${utc()} tick ${n}: HTTP 401 unauthorized`);
        console.log("RESULT: ABORT, admin key refused");
        process.exit(6);
      }
      if (r.status !== 200 || !r.body) throw new Error(`HTTP ${r.status}: ${redact(r.text).slice(0, 200)}`);
      errors = 0;
      const b = r.body;
      line = `${utc()} tick ${n}: state=${b.state} run=${b.runId} processed=${b.processed ?? "-"} failed=${b.failed ?? "-"} notFound=${b.notFound ?? "-"} queue=${JSON.stringify(b.queue ?? {})}${b.note ? ` note=${b.note}` : ""}`;
      console.log(line);
      if (b.state === "done") {
        console.log(`RESULT: DONE, run ${b.runId} finalized ${Math.round((Date.now() - first) / 60_000)} min after the first call`);
        process.exit(0);
      }
      if (b.state === "failed") {
        console.log(`RESULT: ABORT, run ${b.runId} failed${b.note ? `: ${b.note}` : ""}`);
        process.exit(2);
      }
      if (b.state !== "seeded" && b.state !== "working") {
        console.log(`RESULT: ABORT, unexpected state ${b.state}`);
        process.exit(3);
      }
    } catch (err) {
      errors++;
      console.log(`${utc()} tick ${n}: request error ${errors}/${DRIVE_MAX_ERRORS}: ${redact(err?.message ?? err)}`);
      if (errors >= DRIVE_MAX_ERRORS) {
        console.log("RESULT: ABORT, repeated request errors");
        process.exit(4);
      }
    }
    const wait = Math.max(started + DRIVE_INTERVAL_MS - Date.now(), 5_000);
    await new Promise((resolve) => setTimeout(resolve, wait));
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

function rollback() {
  const r = wrangler(["rollback", ROLLBACK_VERSION, "--message", "abort CA-first deploy"]);
  if (r.status !== 0) fail(`wrangler rollback exited ${r.status}`);
  const s = wrangler(["deployments", "status"], { capture: true });
  const out = `${s.stdout ?? ""}${s.stderr ?? ""}`;
  console.log(out.trim());
  if (!out.includes(ROLLBACK_VERSION)) fail(`active deployment does not show ${ROLLBACK_VERSION}`);
  console.log(`PASS: production is back on ${ROLLBACK_VERSION}`);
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
${ROLLBACK_VERSION}; this commit returns master to the code that version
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

const [cmd, arg] = process.argv.slice(2);
const commands = {
  status: () => status(),
  "runs-check": () => runsCheck(arg),
  "wait-until": () => waitUntil(arg),
  deploy: () => deploy(),
  drive: () => drive(),
  board: () => board(arg),
  rollback: () => rollback(),
  "close-orphan": () => closeOrphan(),
  "sync-master": () => syncMaster(),
};
if (!commands[cmd]) fail(`unknown command ${cmd ?? "(none)"}; one of ${Object.keys(commands).join(", ")}`);
try {
  await commands[cmd]();
} catch (err) {
  fail(redact(err?.stack ?? err));
}
