import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "marks-check.mjs");

// npm run marks-check (scripts/marks-check.mjs) exits through
// process.exitCode. On Windows (Node 24.14), process.exit() moments after a
// burst of fetches failed libuv's UV_HANDLE_CLOSING assertion, so a finished
// run exited 127 in Git Bash (3221226505 here) instead of its own code.
// Without process.exit(), anything left open (a Chrome whose session setup
// failed) would keep the script running, so that is covered too.

// Stand-ins for scripts/cdp.mjs, so no Chrome starts:
//   throws  launch() fails at once
//   opens   launch() returns a "Chrome" that holds the event loop open (as a
//           real one's process and socket do) and fails every command, so
//           the session's setup fails after launch; close() lets go and
//           notes it in closed.txt
const CDP_STUBS = {
  throws: () => `export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nexport async function launch() {\n  throw new Error("no chrome in this test");\n}\n`,
  opens: (closed) =>
    `import { appendFileSync } from "node:fs";\n` +
    `export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n` +
    `let n = 0;\n` +
    `export async function launch() {\n` +
    `  const id = ++n;\n` +
    `  const handle = setInterval(() => undefined, 1000);\n` +
    `  return {\n` +
    `    listeners: new Set(),\n` +
    `    send: async (method) => { throw new Error("no chrome in this test: " + method); },\n` +
    `    newPage: async () => { throw new Error("no chrome in this test: newPage"); },\n` +
    `    close: async () => { clearInterval(handle); appendFileSync(${JSON.stringify(closed)}, id + "\\n"); },\n` +
    `  };\n` +
    `}\n`,
};

// The engine tests the Final made half names (it checks they exist), copied
// beside a copy of the script so it finds them there too.
const RUN_TESTS = ["test/engine.test.ts", "test/finals.test.ts"];

// Runs the script with a preload that fails any fetch outside the test
// server, so nothing here can reach production. With a cdp stub it runs a
// copy of the script beside that stub. env adds to the child's environment,
// which never inherits MARKS_CHECK_ONLY. A run still going after deadlineMs
// is killed and reported as timedOut, output and all.
function runScript(args, local, { cdp = null, deadlineMs = 20_000, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "marks-check-exit-"));
  const closedFile = join(dir, "closed.txt");
  let script = SCRIPT;
  if (cdp) {
    mkdirSync(join(dir, "scripts"));
    script = join(dir, "scripts", "marks-check.mjs");
    copyFileSync(SCRIPT, script);
    writeFileSync(join(dir, "scripts", "cdp.mjs"), CDP_STUBS[cdp](closedFile));
    mkdirSync(join(dir, "test"));
    for (const file of RUN_TESTS) copyFileSync(join(ROOT, file), join(dir, file));
  }
  const childEnv = { ...process.env };
  delete childEnv.MARKS_CHECK_ONLY;
  Object.assign(childEnv, env);
  const preload = join(dir, "preload.mjs");
  writeFileSync(
    preload,
    `const realFetch = globalThis.fetch;\n` +
      `globalThis.fetch = (url, init) => {\n` +
      `  const target = String(url);\n` +
      `  if (!${JSON.stringify(local ?? "")} || !target.startsWith(${JSON.stringify(`${local}/`)})) return Promise.reject(new Error("not the test server: " + target));\n` +
      `  return realFetch(target, init);\n` +
      `};\n`,
  );
  const out = join(dir, "out");
  const cleanUp = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, script, out, ...args], { cwd: ROOT, env: childEnv });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, deadlineMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      cleanUp();
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const made = existsSync(out);
      const results = existsSync(join(out, "results.json")) ? JSON.parse(readFileSync(join(out, "results.json"), "utf8")) : null;
      const closed = existsSync(closedFile) ? readFileSync(closedFile, "utf8").trim().split(/\r?\n/).filter(Boolean) : [];
      cleanUp();
      resolve({ code, signal, timedOut, stdout, stderr, made, results, closed });
    });
  });
}

// A fake board whose answers are gzip compressed, as Cloudflare's are: one
// date (DAY) with `listed` California games, its count in /api/dates as
// `counted`, and marks that answer like the worker's. The 13th game starts
// made. With finals, every game has a final (DAY is then also the latest
// date with finals) and the last one's Final made box starts checked;
// without, /api/finals/latest names no date. Anything else answers 404.
const DAY = "2026-10-09";
async function fakeBoard({ counted = 13, listed = 13, finals = false } = {}) {
  const side = (n) => ({ schoolId: `s${n}`, name: `School ${n}`, city: null, state: "CA", homeState: "CA", section: null, sectionDivision: null, league: null, stateRank: n, natlRank: null, rating: 50, record: "1-0", mascotUrl: null });
  const final = { away: 21, home: 14, winner: "away", forfeit: null, at: "2026-10-10T06:00:00.000Z" };
  const games = Array.from({ length: listed }, (_, i) => ({
    contestId: `0000000${i.toString(16)}-0000-4000-8000-000000000000`,
    dateLocal: DAY,
    away: side(2 * i),
    home: side(2 * i + 1),
    neutral: false,
    ...(finals ? { final, finalMade: i === listed - 1, finalChanged: false } : {}),
  }));
  const made = new Set(games[12] ? [games[12].contestId] : []);
  const finalMade = new Set(finals ? [games[listed - 1].contestId] : []);
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      requests.push(`${req.method} ${url.pathname}`);
      const put = (set) => {
        const { contestId, made: on } = JSON.parse(body);
        if (on) set.add(contestId);
        else set.delete(contestId);
        return { contestId, made: on };
      };
      let answer;
      let status = 200;
      if (url.pathname === "/api/dates") answer = { ca: { [DAY]: counted, "2026-10-10": 2 }, natl: { [DAY]: 20 } };
      else if (url.pathname === "/api/games") answer = { date: DAY, scope: url.searchParams.get("scope"), runId: 1, games: url.searchParams.get("scope") === "ca" ? games : [] };
      else if (url.pathname === "/api/marks" && req.method === "PUT") answer = put(made);
      else if (url.pathname === "/api/marks") answer = { date: url.searchParams.get("date"), made: [...made], unmade: [] };
      else if (url.pathname === "/api/final-marks" && req.method === "PUT") answer = { ...put(finalMade), updatedAt: "2026-10-10T07:00:00.000Z", changed: false };
      else if (url.pathname === "/api/final-marks") answer = { date: url.searchParams.get("date"), made: [...finalMade], unmade: [], changed: [] };
      else if (url.pathname === "/api/finals/latest") answer = { date: finals ? DAY : null };
      else [status, answer] = [404, { error: "not found" }];
      const gz = gzipSync(JSON.stringify(answer));
      res.writeHead(status, { "content-type": "application/json", "content-encoding": "gzip", "content-length": gz.length });
      res.end(gz);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    local: `http://127.0.0.1:${server.address().port}`,
    games,
    made,
    finalMade,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const READS = ["GET /api/dates", "GET /api/games", "GET /api/games", "GET /api/marks"];
// 4 touched marks put back after each mode and again at the end, then the
// date's marks read once more.
const CLOSING = [...Array(12).fill("PUT /api/marks"), "GET /api/marks"];
// The Final made half's reads: the latest date with finals, its two lists,
// and both kinds of marks on it.
const FINAL_READS = ["GET /api/finals/latest", "GET /api/games", "GET /api/games", "GET /api/marks", "GET /api/final-marks"];
// Both halves put back after each mode and again at the end: the Preview
// made date's 4 marks, then the finals date's 4 Final made marks and 2
// Preview made marks. Then each date's marks are read once more.
const PUT_BACK = [...Array(4).fill("PUT /api/marks"), ...Array(4).fill("PUT /api/final-marks"), ...Array(2).fill("PUT /api/marks")];
const BOTH_CLOSING = [...PUT_BACK, ...PUT_BACK, ...PUT_BACK, "GET /api/marks", "GET /api/final-marks", "GET /api/marks"];
const PREVIEW_ONLY = { MARKS_CHECK_ONLY: "preview" };

describe("marks-check as a command", () => {
  it("never calls process.exit(), which can abort the process after a fetch on Windows", () => {
    // Whole-line comments may name it; code may not.
    const code = readFileSync(SCRIPT, "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/process\.exit\s*\(/);
    expect(code.match(/process\.exitCode =/g)).toHaveLength(2);
  });

  it("exits with the run's own code after its closing burst of compressed writes and reads", { timeout: 60_000 }, async () => {
    // Chrome never starts, so every check run fails (exit 1), and the run
    // ends as a real one does: the closing writes, one read, then the exit.
    // The old process.exit() there crashed on Windows. The Preview made half
    // alone (the default run is below).
    const board = await fakeBoard();
    try {
      const r = await runScript([board.local], board.local, { cdp: "throws", env: PREVIEW_ONLY });
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stderr: r.stderr }).toEqual({ code: 1, signal: null, timedOut: false, stderr: "" });
      expect(r.stdout.trim().split(/\r?\n/).at(-1)).toMatch(/^1 passed, 2 failed; screenshots in /);
      expect(r.results.map((x) => [x.name, x.ok])).toEqual([
        ["phone: ran to the end", false],
        ["desktop: ran to the end", false],
        ["every mark the check touched is back as it was", true],
      ]);
      expect(r.results[0].detail).toContain("no chrome in this test");
      expect(board.requests).toEqual([...READS, ...CLOSING]);
      // Card, row and both picks put back as they were: only the row was made.
      expect([...board.made]).toEqual([board.games[12].contestId]);
    } finally {
      board.close();
    }
  });

  it("closes a Chrome whose session setup failed, so the run still ends", { timeout: 60_000 }, async () => {
    // Each mode launches one "Chrome" whose first command fails. Left open,
    // it would keep the script running after its summary.
    const board = await fakeBoard();
    try {
      const r = await runScript([board.local], board.local, { cdp: "opens", env: PREVIEW_ONLY });
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stderr: r.stderr }).toEqual({ code: 1, signal: null, timedOut: false, stderr: "" });
      expect(r.results.map((x) => [x.name, x.ok])).toEqual([
        ["phone: ran to the end", false],
        ["desktop: ran to the end", false],
        ["every mark the check touched is back as it was", true],
      ]);
      expect(r.results[0].detail).toContain("no chrome in this test: Browser.grantPermissions");
      // Each one closed once, the phone's before the desktop's launched.
      expect(r.closed).toEqual(["1", "2"]);
      expect(board.requests).toEqual([...READS, ...CLOSING]);
    } finally {
      board.close();
    }
  });

  it("a default run checks both halves, puts back every mark of both, then exits with its own code", { timeout: 60_000 }, async () => {
    // 16 games: the Final made half takes three cards and a compact row past
    // the 12th that the Preview made half leaves alone, none of them marked.
    // Without --persist-to the database checks are skipped.
    const board = await fakeBoard({ listed: 16, finals: true });
    const before = { made: [...board.made], finalMade: [...board.finalMade] };
    try {
      const r = await runScript([board.local], board.local, { cdp: "throws" });
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stderr: r.stderr }).toEqual({ code: 1, signal: null, timedOut: false, stderr: "" });
      expect(r.stdout.trim().split(/\r?\n/).at(-1)).toMatch(/^2 passed, 4 failed, 1 skipped; screenshots in /);
      expect(r.results.map((x) => [x.name, x.ok])).toEqual([
        ["phone: ran to the end", false],
        ["phone: Final made: ran to the end", false],
        ["desktop: ran to the end", false],
        ["desktop: Final made: ran to the end", false],
        ["Final made survives every run: the engine tests that run sweeps, patches and the finals check over marked games", true],
        ["Final made survives every run: rewriting a marked game's games row leaves final_marks as it was", null],
        ["every mark the check touched is back as it was", true],
      ]);
      expect(r.results[1].detail).toContain("no chrome in this test");
      expect(board.requests).toEqual([...READS, ...FINAL_READS, ...BOTH_CLOSING]);
      // Only the 13th game's Preview made and the last one's Final made, as
      // they started.
      expect({ made: [...board.made], finalMade: [...board.finalMade] }).toEqual(before);
    } finally {
      board.close();
    }
  });

  it("exits 2, writing nothing, when no date has finals for the Final made half", { timeout: 30_000 }, async () => {
    const board = await fakeBoard();
    try {
      const r = await runScript([board.local], board.local);
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout }).toEqual({ code: 2, signal: null, timedOut: false, stdout: "" });
      expect(r.stderr).toBe("GET /api/finals/latest names no date with finals\n");
      expect(board.requests).toEqual([...READS, "GET /api/finals/latest"]);
    } finally {
      board.close();
    }
  });

  it("exits 2, writing nothing, when the latest date with finals lacks the games the Final made half uses", { timeout: 30_000 }, async () => {
    // 13 games: the only compact row past the 12th is the Preview made half's.
    const board = await fakeBoard({ finals: true });
    try {
      const r = await runScript([board.local], board.local);
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout }).toEqual({ code: 2, signal: null, timedOut: false, stdout: "" });
      expect(r.stderr).toBe(`${DAY} lacks unmarked California games with a plain final: three among the cards and a compact row past the 12th\n`);
      expect(board.requests).toEqual([...READS, ...FINAL_READS]);
    } finally {
      board.close();
    }
  });

  it("refuses --persist-to without a folder, with a site that is not local or with a missing folder, and a bad MARKS_CHECK_ONLY, exit 2 before any request or output folder", { timeout: 30_000 }, async () => {
    const missing = join(tmpdir(), "marks-check-no-such-folder");
    rmSync(missing, { recursive: true, force: true });
    const cases = [
      [["http://127.0.0.1:8787", "--persist-to"], {}, "--persist-to needs the folder wrangler dev keeps the local D1 in"],
      [["http://10.0.0.2:8787", "--persist-to", tmpdir()], {}, "refusing --persist-to with http://10.0.0.2:8787: the database steps edit a local D1, which only a local wrangler dev serves"],
      [["http://127.0.0.1:8787", `--persist-to=${missing}`], {}, `no folder ${missing}`],
      [["http://127.0.0.1:8787"], { MARKS_CHECK_ONLY: "both" }, "MARKS_CHECK_ONLY must be preview or finals, not both"],
    ];
    for (const [args, env, message] of cases) {
      const r = await runScript(args, null, { env });
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout, stderr: r.stderr, made: r.made }).toEqual({ code: 2, signal: null, timedOut: false, stdout: "", stderr: `${message}\n`, made: false });
    }
  });

  it("exits 2 when the busiest date has fewer than the 13 California games the checks use", { timeout: 30_000 }, async () => {
    // 12 is not enough: the compact row it checks is the 13th game.
    const board = await fakeBoard({ counted: 12, listed: 12 });
    try {
      const r = await runScript([board.local], board.local);
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout }).toEqual({ code: 2, signal: null, timedOut: false, stdout: "" });
      expect(r.stderr).toMatch(/^no date with 13\+ California games between \d{4}-\d{2}-\d{2} and \d{4}-\d{2}-\d{2}\r?\n$/);
      expect(board.requests).toEqual(["GET /api/dates"]);
    } finally {
      board.close();
    }
  });

  it("exits 2, writing nothing, when the date's list is shorter than its count", { timeout: 30_000 }, async () => {
    const board = await fakeBoard({ counted: 13, listed: 12 });
    try {
      const r = await runScript([board.local], board.local);
      expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout }).toEqual({ code: 2, signal: null, timedOut: false, stdout: "" });
      expect(r.stderr).toBe(`${DAY} listed 12 California games, fewer than the 13 its count promised\n`);
      expect(board.requests).toEqual(["GET /api/dates", "GET /api/games", "GET /api/games"]);
    } finally {
      board.close();
    }
  });

  it("refuses production without --allow-prod, exit 2, before any request or output folder", { timeout: 30_000 }, async () => {
    const r = await runScript(["https://hs-slate.aaronbernstein2005.workers.dev"], null);
    expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout, made: r.made }).toEqual({ code: 2, signal: null, timedOut: false, stdout: "", made: false });
    expect(r.stderr).toBe("refusing to write marks on https://hs-slate.aaronbernstein2005.workers.dev (production) without --allow-prod\n");
  });

  it("exits 1 with the error when a request fails, as an uncaught error did", { timeout: 30_000 }, async () => {
    // The preload refuses every fetch: the first request throws.
    const r = await runScript(["http://127.0.0.1:9"], null);
    expect({ code: r.code, signal: r.signal, timedOut: r.timedOut, stdout: r.stdout }).toEqual({ code: 1, signal: null, timedOut: false, stdout: "" });
    expect(r.stderr).toContain("not the test server: http://127.0.0.1:9/api/dates?from=");
  });
});
