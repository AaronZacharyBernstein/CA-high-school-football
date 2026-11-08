import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { deploy, deployMessage, drive, rollback, rollbackTarget, status } from "../scripts/hs-admin.mjs";
import { liveCommit } from "../scripts/deploy-logos.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The deploy helper's rollback (scripts/hs-admin.mjs): the target is read
// from the deployments list at run time, never pinned, and production is
// rolled back only when the operator names that exact version.

// `wrangler deployments list --json` as it stood on 2026-10-01 (oldest
// first, as wrangler prints it; author fields dropped).
const dep = (id, created_on, version_id, by = "deployment", percentage = 100) => ({
  id,
  source: "wrangler",
  strategy: "percentage",
  annotations: { "workers/triggered_by": by },
  versions: [{ version_id, percentage }],
  created_on,
});
const HISTORY = [
  dep("d1", "2026-08-12T19:24:21.293814Z", "a9b48df9-87e2-4c79-853b-c2a1f90d4915"),
  dep("d2", "2026-08-12T19:56:11.48028Z", "2e59a672-5e3c-4848-a402-d00550b8504e", "secret"),
  dep("d3", "2026-08-19T07:13:03.923347Z", "20ae17f2-c762-4dec-b3ad-c56faba46ca5"),
  dep("d4", "2026-09-25T20:38:25.424252Z", "24f2140e-4933-4282-9f54-47298f22edbd"),
  dep("d5", "2026-09-25T21:04:58.16754Z", "1d11927c-f2d4-4c16-b409-35f6bafce0b2"),
  dep("d6", "2026-09-25T22:20:34.522042Z", "bf31ead3-8b6a-4333-8933-564c61de9dd2"),
  dep("d7", "2026-09-28T16:00:21.780093Z", "ace995ef-01cd-4ead-a901-90d67534a1d1"),
  dep("d8", "2026-09-29T04:02:40.339674Z", "e0aecfae-30e3-4760-a2d7-7b931a1f0d14"),
  dep("d9", "2026-10-01T00:09:12.648105Z", "aecadb22-cbc3-424c-92d6-0da3774f3fc9"),
  dep("d10", "2026-10-01T01:31:05.28347Z", "ca2ffe8c-1c6b-4f63-be76-88bcd0603735"),
];
const LIVE = "ca2ffe8c-1c6b-4f63-be76-88bcd0603735";
const BEFORE = "aecadb22-cbc3-424c-92d6-0da3774f3fc9";
const NEXT = "11111111-2222-4333-8444-555555555555";

describe("rollbackTarget", () => {
  it("is the version deployed just before the live one, in any listing order", () => {
    expect(rollbackTarget(HISTORY)).toEqual({
      live: LIVE,
      liveAt: "2026-10-01T01:31:05.28347Z",
      target: BEFORE,
      targetAt: "2026-10-01T00:09:12.648105Z",
    });
    expect(rollbackTarget([...HISTORY].reverse()).target).toBe(BEFORE);
    expect(rollbackTarget([HISTORY[9], HISTORY[2], HISTORY[8], HISTORY[0]]).target).toBe(BEFORE);
  });

  it("moves with each deploy instead of staying pinned (the old helper always went to bf31ead3)", () => {
    const after = [...HISTORY, dep("d11", "2026-10-01T16:00:00.000Z", NEXT)];
    expect(rollbackTarget(after)).toMatchObject({ live: NEXT, target: LIVE });
    expect(rollbackTarget(HISTORY.slice(0, 7))).toMatchObject({ live: "ace995ef-01cd-4ead-a901-90d67534a1d1", target: "bf31ead3-8b6a-4333-8933-564c61de9dd2" });
  });

  it("skips earlier deployments of the live version itself", () => {
    const redeployed = [...HISTORY, dep("d11", "2026-10-01T02:00:00.000Z", LIVE), dep("d12", "2026-10-01T03:00:00.000Z", LIVE)];
    expect(rollbackTarget(redeployed)).toMatchObject({ live: LIVE, target: BEFORE, targetAt: "2026-10-01T00:09:12.648105Z" });
  });

  it("refuses to guess: no deployments, a split deployment, or no earlier version", () => {
    expect(() => rollbackTarget([])).toThrow(/no deployments/);
    expect(() => rollbackTarget(undefined)).toThrow(/no deployments/);
    const split = { ...dep("d11", "2026-10-01T16:00:00.000Z", NEXT), versions: [{ version_id: NEXT, percentage: 50 }, { version_id: LIVE, percentage: 50 }] };
    expect(() => rollbackTarget([...HISTORY, split])).toThrow(/not one version at 100%/);
    expect(() => rollbackTarget([...HISTORY, dep("d11", "2026-10-01T16:00:00.000Z", NEXT, "deployment", 10)])).toThrow(/not one version at 100%/);
    expect(() => rollbackTarget([HISTORY[9]])).toThrow(/no version before the live/);
    expect(() => rollbackTarget([HISTORY[9], dep("d0", "2026-09-30T00:00:00.000Z", LIVE)])).toThrow(/no version before the live/);
  });
});

describe("rollback", () => {
  // A fake wrangler: the history it lists, what the rollback and status
  // commands answer, and every rollback it was asked for.
  const io = ({ history = HISTORY, rollbackExit = 0, status = (v) => `Version(s):  (100%) ${v}` } = {}) => {
    const calls = [];
    const lines = [];
    let active = rollbackTarget(history).live;
    return {
      calls,
      lines,
      deployments: () => history,
      rollbackTo: (version, message) => {
        calls.push({ version, message });
        if (rollbackExit === 0) active = version;
        return rollbackExit;
      },
      deploymentsStatus: () => status(active),
      log: (line) => lines.push(line),
    };
  };

  // Cloudflare keeps the cron triggers through a rollback (they are not part
  // of a version), and code from before the finals check sends "30 * * * *"
  // to the full sweep.
  const CRON_NOTE =
    `NOTE: a rollback keeps the cron triggers, "30 * * * *" included. If ${BEFORE} runs code from before the hourly ` +
    "finals check (commit f45f601 or earlier), that code sends minute 30 of every hour to the full sweep: right " +
    "after rolling back, run npx wrangler triggers deploy from a checkout of the commit it runs (README, Rollback and crons).";

  it("without a version, prints the live version and the target and rolls nothing back", async () => {
    const fake = io();
    expect(await rollback(undefined, fake)).toBe(2);
    expect(fake.calls).toEqual([]);
    expect(fake.lines.join("\n")).toContain(`live version:    ${LIVE}`);
    expect(fake.lines.join("\n")).toContain(`rollback target: ${BEFORE}`);
    expect(fake.lines).toContain(CRON_NOTE);
    expect(fake.lines.at(-1)).toBe(`NOT ROLLED BACK: to roll back to it, run: node scripts/hs-admin.mjs rollback ${BEFORE}`);
  });

  it("rolls nothing back when the named version is not exactly the target", async () => {
    for (const expected of ["aecadb22", "bf31ead3-8b6a-4333-8933-564c61de9dd2", LIVE, BEFORE.toUpperCase(), ` ${BEFORE}`]) {
      const fake = io();
      expect(await rollback(expected, fake), expected).toBe(2);
      expect(fake.calls).toEqual([]);
      expect(fake.lines.at(-1)).toMatch(/^FAIL: you expected .* nothing rolled back$/);
    }
  });

  it("rolls back to the named target and confirms it is active, saying the crons stay as they are", async () => {
    const fake = io();
    expect(await rollback(BEFORE, fake)).toBe(0);
    expect(fake.calls).toEqual([{ version: BEFORE, message: `hs-admin rollback from ${LIVE}` }]);
    expect(fake.lines).toContain(CRON_NOTE);
    expect(fake.lines.at(-1)).toBe(`PASS: production is back on ${BEFORE}`);
  });

  it("fails when wrangler's rollback fails, or the active deployment does not show the target", async () => {
    const refused = io({ rollbackExit: 1 });
    expect(await rollback(BEFORE, refused)).toBe(1);
    expect(refused.lines.at(-1)).toBe("FAIL: wrangler rollback exited 1");
    const stuck = io({ status: () => `Version(s):  (100%) ${LIVE}` });
    expect(await rollback(BEFORE, stuck)).toBe(1);
    expect(stuck.lines.at(-1)).toBe(`FAIL: the active deployment does not show ${BEFORE}`);
  });

  it("fails without touching anything when the history cannot be read", async () => {
    const broken = { ...io(), deployments: () => { throw new Error("wrangler deployments list exited 1: not logged in"); } };
    expect(await rollback(BEFORE, broken)).toBe(1);
    expect(broken.calls).toEqual([]);
    expect(broken.lines).toEqual(["FAIL: wrangler deployments list exited 1: not logged in"]);
  });
});

describe("deployMessage", () => {
  // npm run deploy records the commit it shipped, which deploy:logos reads
  // back from `wrangler versions view` to tell what code is live.
  const SHA = "f899974e2ef419df4661ec42b8716e322669fb29";

  it("names the commit, and marks a deploy with uncommitted tracked changes dirty", () => {
    expect(deployMessage(SHA, "")).toBe(`commit ${SHA}`);
    expect(deployMessage(SHA, "\n")).toBe(`commit ${SHA}`);
    expect(deployMessage(SHA, " M src/api.ts\n")).toBe(`commit ${SHA} dirty`);
    expect(deployMessage(SHA, "M  web/src/App.tsx\nD  README.md\n")).toBe(`commit ${SHA} dirty`);
  });

  it("is read back by deploy:logos: a clean deploy names its commit, a dirty one is unknown", () => {
    const view = (message) => ({ annotations: { "workers/message": message, "workers/triggered_by": "version_upload" } });
    expect(liveCommit(view(deployMessage(SHA, "")))).toBe(SHA);
    expect(liveCommit(view(deployMessage(SHA, " M src/api.ts\n")))).toBeNull();
  });

  it("refuses anything but a full lower-case sha", () => {
    for (const bad of ["f899974", SHA.toUpperCase(), `${SHA}\n`, "", undefined, `${SHA}0`]) {
      expect(() => deployMessage(bad, ""), String(bad)).toThrow(/not a full commit sha/);
    }
  });
});

describe("deploy", () => {
  // npm run deploy against a fake clock, /api/meta, git, build, logo check
  // and wrangler: calls records each in order, wrangler deploy with the
  // options it was given. The cron windows are the real wrangler.jsonc's,
  // in the checkout and at the live commit.
  const SHA = "f899974e2ef419df4661ec42b8716e322669fb29";
  const LIVE_SHA = "c".repeat(40);
  const LIVE_VERSION = "d5bd4f42-a7f9-41bd-a561-37f2252ad336";
  const SCAN = { logos: [{ file: "Mater Dei.png", url: "/logos/mater-dei.0123456789ab.png" }], warnings: ['"Palos Verdes.png" is 8.0 MB, over the 5 MB guideline'], errors: [] };
  const META = "https://hs-slate.aaronbernstein2005.workers.dev/api/meta";
  // Thursday 17:16 UTC: past the daily window, safe until the THU window's.
  const SAFE = "2026-10-01T17:16:00Z";
  const WRANGLER_TEXT = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
  const UNKNOWN = "NOTE: the live version's wrangler.jsonc is unknown, so only this checkout's cron windows are checked";
  // What reading the live version and its wrangler.jsonc calls, in order.
  const liveReads = (sha) => ["wrangler deployments list --json", `wrangler versions view ${LIVE_VERSION} --json`, `git cat-file -e ${sha}^{commit}`, `git show ${sha}:wrangler.jsonc`];
  const fake = ({
    env = {},
    now = SAFE,
    wranglerText = WRANGLER_TEXT,
    // The live version's message (null: none), the commits this clone has,
    // and wrangler.jsonc at the live commit (null: git show fails).
    liveMessage = `commit ${SHA}`,
    known = [SHA, LIVE_SHA],
    liveWrangler = WRANGLER_TEXT,
    listExit = 0,
    runs = [{ run_id: 80, status: "patch_done", started_at: "2026-10-01T14:00:03Z" }, { run_id: 79, status: "done" }],
    // /api/meta's finals list; undefined leaves the field out, as a worker
    // from before the finals check does.
    finals,
    meta = "ok",
    heads = [SHA],
    status = "",
    statusExit = 0,
    headExit = 0,
    scan = SCAN,
    buildExit = 0,
    verify = { ok: true, problems: [] },
    deployExit = 0,
    onBuild,
  } = {}) => {
    const calls = [];
    const lines = [];
    const inits = [];
    let headCalls = 0;
    const io = {
      calls,
      lines,
      inits,
      status,
      root: "C:/repo",
      env,
      now: () => new Date(now),
      async fetch(url, init) {
        calls.push(`fetch ${url}`);
        inits.push(init);
        if (url !== META) throw new Error(`unexpected fetch ${url}`);
        if (meta === "down") throw new TypeError("fetch failed");
        if (meta === "500") return new Response('{"error":"boom"}', { status: 500 });
        return new Response(JSON.stringify({ runs, ...(finals === undefined ? {} : { finals }) }), { headers: { "content-type": "application/json" } });
      },
      readFile(path) {
        if (!path.endsWith("wrangler.jsonc")) throw new Error(`unexpected read ${path}`);
        if (wranglerText === null) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });
        return wranglerText;
      },
      git(args) {
        calls.push(`git ${args.join(" ")}`);
        if (args.join(" ") === "rev-parse HEAD") {
          const head = heads[Math.min(headCalls++, heads.length - 1)];
          return headExit ? { status: 128, stdout: "", stderr: "fatal: not a git repository" } : { status: 0, stdout: `${head}\n`, stderr: "" };
        }
        if (args.join(" ") === "status --porcelain --untracked-files=all") return { status: statusExit, stdout: io.status, stderr: "" };
        if (args[0] === "cat-file") return { status: known.includes(args[2].replace("^{commit}", "")) ? 0 : 128, stdout: "", stderr: "" };
        if (args[0] === "show" && args[1].endsWith(":wrangler.jsonc")) {
          return liveWrangler === null ? { status: 128, stdout: "", stderr: "fatal: path 'wrangler.jsonc' does not exist" } : { status: 0, stdout: liveWrangler, stderr: "" };
        }
        throw new Error(`unexpected git ${args.join(" ")}`);
      },
      scanLogos: () => {
        calls.push("scan");
        return scan;
      },
      build: () => {
        calls.push("build");
        onBuild?.(io);
        return buildExit;
      },
      verifyLogos: (logos) => {
        calls.push({ verify: logos });
        return verify;
      },
      wrangler: (args, opts) => {
        if (args[0] !== "deploy") {
          // Reading what is live: captured, never on the terminal.
          calls.push(`wrangler ${args.join(" ")}`);
          if (opts?.capture !== true) throw new Error(`wrangler ${args.join(" ")} not captured`);
          if (args.join(" ") === "deployments list --json") {
            if (listExit) return { status: listExit, stdout: "", stderr: "X [ERROR] A request to the Cloudflare API failed." };
            return { status: 0, stdout: JSON.stringify([dep("d", "2026-10-01T15:02:41.82172Z", LIVE_VERSION)]), stderr: "" };
          }
          if (args.join(" ") === `versions view ${LIVE_VERSION} --json`) {
            const annotations = { "workers/triggered_by": "version_upload", ...(liveMessage === null ? {} : { "workers/message": liveMessage }) };
            return { status: 0, stdout: JSON.stringify({ id: LIVE_VERSION, annotations }), stderr: "" };
          }
          throw new Error(`unexpected wrangler ${args.join(" ")}`);
        }
        calls.push({ wrangler: args, opts });
        return { status: deployExit };
      },
      log: (line) => lines.push(line),
    };
    return io;
  };
  const wranglerCalls = (io) => io.calls.filter((c) => c.wrangler);
  // Everything but reading what is live and asking /api/meta.
  const READS = /^(wrangler (deployments list|versions view) |git (cat-file|show) |fetch )/;
  const beyondReads = (io) => io.calls.filter((c) => typeof c !== "string" || !READS.test(c));

  it("checks the clock and runs, builds, checks the logo copies, then deploys on the terminal with the commit in the message", async () => {
    const io = fake();
    expect(await deploy([], io)).toBe(0);
    expect(io.calls).toEqual([
      // The live commit's crons count too, even when it is HEAD.
      ...liveReads(SHA),
      `fetch ${META}`,
      "git rev-parse HEAD",
      "git status --porcelain --untracked-files=all",
      "scan",
      "build",
      { verify: SCAN.logos },
      "git rev-parse HEAD",
      "git status --porcelain --untracked-files=all",
      { wrangler: ["deploy", "--message", `commit ${SHA}`], opts: { stdin: "inherit" } },
    ]);
    expect(io.lines[0]).toBe("PASS: outside every cron window (safe until Thu 2026-10-01 18:55 UTC); no run or finals check active");
    expect(io.inits.map((init) => init?.headers?.["cache-control"])).toEqual(["no-cache"]);
    expect(io.lines).toContain('WARNING: "Palos Verdes.png" is 8.0 MB, over the 5 MB guideline');
    expect(io.lines).toContain(`deploy message: commit ${SHA}`);
  });

  // The same gates as deploy:logos, before anything but reading what is
  // live and its crons.
  const refusals = [
    [
      "inside a window",
      { now: "2026-10-01T19:30:00Z" },
      [
        "REFUSED: Inside the * 19-20 * * THU window (19:00-21:00 UTC); it is Thu 2026-10-01 19:30 UTC.",
        /^Next safe time: Thu 2026-10-01 21:00 UTC \([^)]+\), safe until Fri 2026-10-02 11:55 UTC\.$/,
      ],
    ],
    [
      "the 5 minutes before a window",
      { now: "2026-10-01T13:57:00Z" },
      [
        "REFUSED: Inside the 5 minutes before the * 14-15 * * * window (14:00-16:00 UTC); it is Thu 2026-10-01 13:57 UTC.",
        /^Next safe time: Thu 2026-10-01 16:00 UTC \([^)]+\), safe until Thu 2026-10-01 18:55 UTC\.$/,
      ],
    ],
    [
      "a live run",
      { runs: [{ run_id: 81, status: "patch_active", started_at: "2026-10-01T14:00:03Z" }, { run_id: 80, status: "done" }] },
      ["REFUSED: a run is active: run 81 patch_active started 2026-10-01T14:00:03Z.", "Run again once /api/meta shows it finished."],
    ],
    ["/api/meta unreachable", { meta: "down" }, [`REFUSED: could not read ${META} (fetch failed), so whether a run is active is unknown.`]],
    ["/api/meta failing", { meta: "500" }, [`REFUSED: could not read ${META} (HTTP 500), so whether a run is active is unknown.`]],
    [
      "a finals check running",
      { finals: [{ id: 7, kind: "check", contest_id: null, status: "running", started_at: "2026-10-01T17:14:00Z", finished_at: null, pages: 0, finals: 0, notes: null }] },
      ["REFUSED: a finals check is running: check 7 started 2026-10-01T17:14:00Z.", "Run again once it finishes; checks take a minute or two."],
    ],
    [
      // A press running beside it is not named: presses never refuse.
      "a finals check running beside a Fetch final press",
      { finals: [{ id: 9, kind: "fetch", contest_id: "a1b2", status: "running", started_at: "2026-10-01T17:15:58Z" }, { id: 8, kind: "check", status: "running", started_at: "2026-10-01T17:15:30Z" }] },
      ["REFUSED: a finals check is running: check 8 started 2026-10-01T17:15:30Z.", "Run again once it finishes; checks take a minute or two."],
    ],
    ["a finals field that is not a list", { finals: null }, [`REFUSED: could not read the finals checks in ${META} (the finals field is not a list), so whether one is running is unknown.`]],
    ["no wrangler.jsonc", { wranglerText: null }, [/^REFUSED: could not read the cron windows: ENOENT/]],
    ["a cron it does not understand", { wranglerText: '{ "triggers": { "crons": ["*/5 * * * *"] } }' }, [/^REFUSED: could not read the cron windows: unsupported cron/]],
    ["an hourly cron other than the finals check", { wranglerText: '{ "triggers": { "crons": ["30 * * * *", "15 * * * *"] } }' }, [/^REFUSED: could not read the cron windows: unsupported cron "15 \* \* \* \*"/]],
  ];
  for (const [name, options, expected] of refusals) {
    it(`refuses (exit 2) on ${name}, before the build or wrangler deploy`, async () => {
      const io = fake(options);
      expect(await deploy([], io)).toBe(2);
      expect(io.lines).toHaveLength(expected.length + 1);
      expected.forEach((want, i) => (typeof want === "string" ? expect(io.lines[i]).toBe(want) : expect(io.lines[i]).toMatch(want)));
      expect(io.lines.at(-1)).toBe("Not deployed.");
      expect(beyondReads(io)).toEqual([]);
    });
  }

  it("does not ask /api/meta inside a window, and asks it past any cache otherwise", async () => {
    const inside = fake({ now: "2026-10-01T19:30:00Z" });
    expect(await deploy([], inside)).toBe(2);
    expect(inside.calls).toEqual(liveReads(SHA));
    const run = fake({ runs: [{ run_id: 82, status: "seeding", started_at: "2026-10-01T17:10:00Z" }] });
    expect(await deploy([], run)).toBe(2);
    expect(run.calls).toEqual([...liveReads(SHA), `fetch ${META}`]);
    expect(run.inits[0]?.headers?.["cache-control"]).toBe("no-cache");
    // One second before the margin, the daily window does not block yet.
    const edge = fake({ now: "2026-10-01T13:54:59Z" });
    expect(await deploy([], edge)).toBe(0);
    expect(wranglerCalls(edge)).toHaveLength(1);
  });

  it("deploys at minute 30, when the hourly finals check fires, unless /api/meta lists one running", async () => {
    // Wednesday 10:30 UTC, with the real wrangler.jsonc's seven crons.
    const now = "2026-11-04T10:30:00Z";
    const row = { id: 40, kind: "check", contest_id: null, status: "running", started_at: "2026-11-04T10:30:01Z", finished_at: null, pages: 0, finals: 0, notes: null };
    for (const finals of [undefined, [], [{ ...row, status: "done", finished_at: "2026-11-04T10:31:10Z" }], [{ ...row, started_at: "2026-11-04T10:19:00Z" }]]) {
      const io = fake({ now, finals });
      expect(await deploy([], io), JSON.stringify(finals)).toBe(0);
      expect(io.lines[0]).toBe("PASS: outside every cron window (safe until Wed 2026-11-04 13:55 UTC); no run or finals check active");
      expect(wranglerCalls(io)).toEqual([{ wrangler: ["deploy", "--message", `commit ${SHA}`], opts: { stdin: "inherit" } }]);
    }
    // A check that started a second ago (by the worker's clock, ahead of this one).
    const busy = fake({ now, finals: [row] });
    expect(await deploy([], busy)).toBe(2);
    expect(busy.lines).toEqual(["REFUSED: a finals check is running: check 40 started 2026-11-04T10:30:01Z.", "Run again once it finishes; checks take a minute or two.", "Not deployed."]);
    expect(beyondReads(busy)).toEqual([]);
  });

  // HEAD moves FRI 12-13 to 15-16; production still fires every minute
  // 12:00-13:59 on Friday until this deploy lands.
  const MOVED = WRANGLER_TEXT.replace('"* 12-13 * * FRI"', '"* 15-16 * * FRI"');

  it("refuses inside the live commit's cron windows too, as deploy:logos does, though this checkout moved them", async () => {
    expect(MOVED).not.toBe(WRANGLER_TEXT);
    const moved = { wranglerText: MOVED, liveMessage: `commit ${LIVE_SHA}` };
    for (const [now, refused] of [
      ["2026-10-02T11:58:00Z", "REFUSED: Inside the 5 minutes before the live version's * 12-13 * * FRI window (12:00-14:00 UTC); it is Fri 2026-10-02 11:58 UTC."],
      ["2026-10-02T13:30:00Z", "REFUSED: Inside the live version's * 12-13 * * FRI window (12:00-14:00 UTC); it is Fri 2026-10-02 13:30 UTC."],
    ]) {
      const io = fake({ ...moved, now });
      expect(await deploy([], io), now).toBe(2);
      expect(io.lines[0], now).toBe(refused);
      // The live FRI 12-14, the daily 14-16 and this checkout's FRI 15-17 run together.
      expect(io.lines[1], now).toMatch(/^Next safe time: Fri 2026-10-02 17:00 UTC \([^)]+\), safe until Sat 2026-10-03 13:55 UTC\.$/);
      expect(io.calls, now).toEqual(liveReads(LIVE_SHA));
    }
    // The same edit uncommitted, with HEAD live: HEAD's crons are the ones firing.
    const uncommitted = fake({ wranglerText: MOVED, now: "2026-10-02T13:30:00Z" });
    expect(await deploy([], uncommitted)).toBe(2);
    expect(uncommitted.lines[0]).toBe("REFUSED: Inside the live version's * 12-13 * * FRI window (12:00-14:00 UTC); it is Fri 2026-10-02 13:30 UTC.");
    expect(wranglerCalls(uncommitted)).toEqual([]);
    // Past every window of both, it deploys.
    const after = fake({ ...moved, now: "2026-10-02T17:00:00Z" });
    expect(await deploy([], after)).toBe(0);
    expect(wranglerCalls(after)).toHaveLength(1);
  });

  it("checks only this checkout's crons, and says so, when the live commit is unknown", async () => {
    // No message (the first ship), a dirty deploy, a commit not in this clone, or wrangler failing.
    for (const options of [{ liveMessage: null }, { liveMessage: `commit ${LIVE_SHA} dirty` }, { liveMessage: `commit ${LIVE_SHA}`, known: [SHA] }, { listExit: 1 }]) {
      const io = fake({ ...options, wranglerText: MOVED, now: "2026-10-02T13:30:00Z" });
      expect(await deploy([], io), JSON.stringify(options)).toBe(0);
      expect(io.lines, JSON.stringify(options)).toContain(UNKNOWN);
      expect(io.calls.some((c) => typeof c === "string" && c.startsWith("git show"))).toBe(false);
      expect(wranglerCalls(io)).toHaveLength(1);
    }
    const down = fake({ listExit: 1 });
    expect(await deploy([], down)).toBe(0);
    expect(down.lines.slice(0, 2)).toEqual(["NOTE: could not tell what is live: wrangler deployments list exited 1: X [ERROR] A request to the Cloudflare API failed.", UNKNOWN]);
  });

  it("refuses when the live commit's wrangler.jsonc cannot be read or understood", async () => {
    const missing = fake({ liveMessage: `commit ${LIVE_SHA}`, liveWrangler: null });
    expect(await deploy([], missing)).toBe(2);
    expect(missing.lines).toEqual(["REFUSED: could not read wrangler.jsonc at the live commit ccccccc for its cron windows: fatal: path 'wrangler.jsonc' does not exist", "Not deployed."]);
    const strange = fake({ liveMessage: `commit ${LIVE_SHA}`, liveWrangler: '{ "triggers": { "crons": ["*/5 * * * *"] } }' });
    expect(await deploy([], strange)).toBe(2);
    expect(strange.lines[0]).toMatch(/^REFUSED: could not read the cron windows: unsupported cron "\*\/5 \* \* \* \*"/);
    for (const io of [missing, strange]) expect(beyondReads(io)).toEqual([]);
  });

  it("marks the deploy dirty when git status lists anything, untracked files included, before or after the build", async () => {
    for (const status of [" M src/api.ts\n", "?? cahsfb-logos/New.png\n", "?? web/src/Draft.tsx\n", "D  README.md\n"]) {
      const io = fake({ status });
      expect(await deploy([], io), status).toBe(0);
      expect(wranglerCalls(io), status).toEqual([{ wrangler: ["deploy", "--message", `commit ${SHA} dirty`], opts: { stdin: "inherit" } }]);
    }
    // Clean before the build, a file saved during it.
    const during = fake({ onBuild: (io) => (io.status = "?? cahsfb-logos/Late.png\n") });
    expect(await deploy([], during)).toBe(0);
    expect(wranglerCalls(during)[0].wrangler).toEqual(["deploy", "--message", `commit ${SHA} dirty`]);
    // Dirty before, committed during: still dirty, as the build saw the edit.
    const committed = fake({ status: " M src/api.ts\n", onBuild: (io) => (io.status = "") });
    expect(await deploy([], committed)).toBe(0);
    expect(wranglerCalls(committed)[0].wrangler).toEqual(["deploy", "--message", `commit ${SHA} dirty`]);
  });

  it("refuses any option, and npm's swallowed --dry-run, before touching git, the build or wrangler", async () => {
    for (const argv of [["--dry-run"], ["--outdir", "x"], ["--"], [""]]) {
      const io = fake();
      expect(await deploy(argv, io), JSON.stringify(argv)).toBe(1);
      expect(io.calls).toEqual([]);
      expect(io.lines).toEqual(["FAIL: npm run deploy takes no options; for a dry run, run npx wrangler deploy --dry-run"]);
    }
    const npm = fake({ env: { npm_config_dry_run: "true" } });
    expect(await deploy([], npm)).toBe(1);
    expect(npm.calls).toEqual([]);
    // npm_config_dry_run=false is a plain deploy.
    expect(await deploy([], fake({ env: { npm_config_dry_run: "false" } }))).toBe(0);
  });

  it("never reaches wrangler when the scan, the build or the copy check fails", async () => {
    const scanError = fake({ scan: { logos: [], warnings: [], errors: ['"Huge.png" is 30.0 MB, over Cloudflare\'s 25 MB per-file limit'] } });
    expect(await deploy([], scanError)).toBe(1);
    expect(scanError.calls).not.toContain("build");
    expect(scanError.lines).toContain('FAIL: "Huge.png" is 30.0 MB, over Cloudflare\'s 25 MB per-file limit');

    const buildFails = fake({ buildExit: 1 });
    expect(await deploy([], buildFails)).toBe(1);
    expect(buildFails.lines).toContain("FAIL: vite build exited 1; not deployed");

    const badCopy = fake({ verify: { ok: false, problems: ['"Mater Dei.png": /logos/x.png in the build does not match the source byte for byte'] } });
    expect(await deploy([], badCopy)).toBe(1);
    expect(badCopy.lines).toContain('FAIL: "Mater Dei.png": /logos/x.png in the build does not match the source byte for byte');

    for (const io of [scanError, buildFails, badCopy]) expect(wranglerCalls(io)).toEqual([]);
  });

  it("never reaches wrangler when git fails or HEAD moves during the build", async () => {
    const noHead = fake({ headExit: 1 });
    expect(await deploy([], noHead)).toBe(1);
    expect(noHead.lines.at(-1)).toBe("FAIL: git rev-parse HEAD exited 128; not deployed");

    const noStatus = fake({ statusExit: 128 });
    expect(await deploy([], noStatus)).toBe(1);
    expect(noStatus.lines.at(-1)).toBe("FAIL: git status exited 128; not deployed");

    const moved = fake({ heads: [SHA, "b".repeat(40)] });
    expect(await deploy([], moved)).toBe(1);
    expect(moved.lines.at(-1)).toBe("FAIL: HEAD moved during the build (f899974 to bbbbbbb); not deployed, run again");

    const notSha = fake({ heads: ["HEAD"] });
    expect(await deploy([], notSha)).toBe(1);
    expect(notSha.lines.at(-1)).toMatch(/^FAIL: not a full commit sha/);

    for (const io of [noHead, noStatus, moved, notSha]) expect(wranglerCalls(io)).toEqual([]);
  });

  it("fails when wrangler deploy fails", async () => {
    const io = fake({ deployExit: 1 });
    expect(await deploy([], io)).toBe(1);
    expect(io.lines.at(-1)).toBe("FAIL: wrangler deploy exited 1");
  });

  it("refuses options on the command line too, before anything runs", { timeout: 30_000 }, () => {
    // A copy of the script whose wrangler is a stub that only records it
    // was called, so a broken guard can never reach the real one.
    const dir = mkdtempSync(join(tmpdir(), "hs-admin-cli-"));
    try {
      mkdirSync(join(dir, "scripts"));
      copyFileSync(join(ROOT, "scripts", "hs-admin.mjs"), join(dir, "scripts", "hs-admin.mjs"));
      const called = join(dir, "wrangler-called.txt");
      mkdirSync(join(dir, "node_modules", "wrangler", "bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "wrangler", "package.json"), '{ "name": "wrangler", "type": "commonjs" }\n');
      writeFileSync(join(dir, "node_modules", "wrangler", "bin", "wrangler.js"), `require("node:fs").appendFileSync(${JSON.stringify(called)}, "called\\n");\n`);
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_dry_run$/i.test(k)));
      for (const [args, extra] of [[["deploy", "--dry-run"], {}], [["deploy", "--", "--dry-run"], {}], [["deploy"], { npm_config_dry_run: "true" }]]) {
        const r = spawnSync(process.execPath, [join(dir, "scripts", "hs-admin.mjs"), ...args], { cwd: dir, encoding: "utf8", env: { ...env, ...extra } });
        expect(r.stdout.trim(), JSON.stringify(args)).toBe("FAIL: npm run deploy takes no options; for a dry run, run npx wrangler deploy --dry-run");
        expect(r.status).toBe(1);
      }
      expect(existsSync(called)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("runs the real gates, build, logo check and wrangler steps (stub fetch, vite and wrangler), wrangler on the caller's stdin", { timeout: 60_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "hs-admin-e2e-"));
    try {
      const put = (rel, text) => {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), text);
      };
      for (const rel of ["scripts/hs-admin.mjs", "scripts/deploy-logos.mjs", "scripts/logos.mjs", "web/src/logoSearch.js"]) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        copyFileSync(join(ROOT, rel), join(dir, rel));
      }
      const record = join(dir, "record.txt");
      const append = (what) => `require("node:fs").appendFileSync(${JSON.stringify(record)}, ${what} + "\\n");`;
      // The real clock, against crons this test picks: one three days from
      // now and the hourly finals check (neither ever blocking), then the
      // current and next hour (always).
      const crons = (list) => put("wrangler.jsonc", `{\n  // test crons\n  "triggers": { "crons": ${JSON.stringify(list)} }\n}\n`);
      const hour = new Date().getUTCHours();
      const harmless = [`* 0 * * ${["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"][(new Date().getUTCDay() + 3) % 7]}`, "30 * * * *"];
      crons(harmless);
      // fetch: notes each request and answers /api/meta with no live run,
      // plus a finals check that started a minute ago when
      // HS_ADMIN_TEST_FINALS is "running" (no finals field otherwise, as a
      // worker from before the finals check answers).
      put(
        "preload.mjs",
        `import { appendFileSync } from "node:fs";\nglobalThis.fetch = async (url, init) => {\n  appendFileSync(${JSON.stringify(record)}, "fetch " + url + " cache-control=" + init?.headers?.["cache-control"] + "\\n");\n` +
          `  const finals = process.env.HS_ADMIN_TEST_FINALS === "running" ? { finals: [{ id: 3, kind: "check", contest_id: null, status: "running", started_at: new Date(Date.now() - 60000).toISOString() }] } : {};\n` +
          `  return new Response(JSON.stringify({ runs: [{ run_id: 80, status: "done" }], ...finals }), { headers: { "content-type": "application/json" } });\n};\n`,
      );
      // vite: notes the logos override it saw and writes a page; wrangler:
      // notes its arguments and whatever reaches its stdin.
      put("web/node_modules/vite/package.json", '{ "name": "vite", "type": "commonjs" }\n');
      put(
        "web/node_modules/vite/bin/vite.js",
        `${append('"vite " + process.argv.slice(2).join(" ") + " logos=" + Object.keys(process.env).filter((k) => k.toUpperCase() === "HS_SLATE_LOGOS_DIR").length')}\n` +
          'require("node:fs").mkdirSync("dist", { recursive: true });\nrequire("node:fs").writeFileSync("dist/index.html", "<script src=\\"/assets/index-X.js\\"></script>");\n',
      );
      put(".gitignore", "node_modules/\nweb/node_modules/\nweb/dist/\nrecord.txt\n");
      mkdirSync(join(dir, "cahsfb-logos"));
      mkdirSync(join(dir, "hooks"));
      const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(dir, "hooks")}`, ...args], { cwd: dir, encoding: "utf8" });
      git("init", "-q", "-b", "master");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      const sha = git("rev-parse", "HEAD").stdout.trim();
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      // wrangler: notes its arguments and whatever reaches its stdin, and
      // lists a live version that runs this commit.
      const listed = [dep("d", "2026-10-01T15:02:41.82172Z", "v1")];
      const viewed = { id: "v1", annotations: { "workers/message": `commit ${sha}` } };
      put("node_modules/wrangler/package.json", '{ "name": "wrangler", "type": "commonjs" }\n');
      put(
        "node_modules/wrangler/bin/wrangler.js",
        `${append('"wrangler " + JSON.stringify(process.argv.slice(2)) + " stdin=" + require("node:fs").readFileSync(0, "utf8").trim()')}\n` +
          `if (process.argv[2] === "deployments") console.log(${JSON.stringify(JSON.stringify(listed))});\n` +
          `if (process.argv[2] === "versions") console.log(${JSON.stringify(JSON.stringify(viewed))});\n`,
      );

      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_dry_run$/i.test(k)));
      const run = (extra = {}) =>
        spawnSync(process.execPath, ["--import", pathToFileURL(join(dir, "preload.mjs")).href, join(dir, "scripts", "hs-admin.mjs"), "deploy"], {
          cwd: dir,
          encoding: "utf8",
          input: "typed answer\n",
          env: { ...env, hs_slate_logos_dir: join(dir, "elsewhere"), ...extra },
        });
      const r = run();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/^PASS: outside every cron window \(safe until .* UTC\); no run or finals check active$/m);
      expect(r.stdout).toContain(`deploy message: commit ${sha}`);
      // Reading what is live never takes the typed answer meant for the deploy.
      const reads = [`wrangler ${JSON.stringify(["deployments", "list", "--json"])} stdin=`, `wrangler ${JSON.stringify(["versions", "view", "v1", "--json"])} stdin=`];
      const recorded = [
        ...reads,
        "fetch https://hs-slate.aaronbernstein2005.workers.dev/api/meta cache-control=no-cache",
        "vite build logos=0",
        `wrangler ${JSON.stringify(["deploy", "--message", `commit ${sha}`])} stdin=typed answer`,
      ];
      expect(readFileSync(record, "utf8").trim().split(/\r?\n/)).toEqual(recorded);
      expect(r.stdout).not.toContain("NOTE:");

      // A finals check running: refused after /api/meta, before the build
      // or wrangler deploy.
      const checking = run({ HS_ADMIN_TEST_FINALS: "running" });
      expect(checking.status, checking.stdout + checking.stderr).toBe(2);
      expect(checking.stdout).toMatch(/^REFUSED: a finals check is running: check 3 started \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\.$/m);
      expect(checking.stdout).toMatch(/^Run again once it finishes; checks take a minute or two\.$/m);
      expect(checking.stdout.trim().split(/\r?\n/).at(-1)).toBe("Not deployed.");
      recorded.push(...reads, "fetch https://hs-slate.aaronbernstein2005.workers.dev/api/meta cache-control=no-cache");
      expect(readFileSync(record, "utf8").trim().split(/\r?\n/)).toEqual(recorded);

      // Inside a window (the checkout's, not yet committed): refused before
      // /api/meta, the build or wrangler deploy.
      crons([`* ${hour} * * *`, `* ${(hour + 1) % 24} * * *`]);
      const refused = run();
      expect(refused.status, refused.stdout + refused.stderr).toBe(2);
      expect(refused.stdout).toMatch(/^REFUSED: Inside the \* \d+ \* \* \* window \(\d\d:00-\d\d:00 UTC\); it is .* UTC\.$/m);
      expect(refused.stdout).toMatch(/^Next safe time: .* UTC \(.+\), safe until .* UTC\.$/m);
      expect(refused.stdout.trim().split(/\r?\n/).at(-1)).toBe("Not deployed.");
      expect(readFileSync(record, "utf8").trim().split(/\r?\n/)).toEqual([...recorded, ...reads]);

      // Live runs a commit with those crons, and HEAD moved them away: the
      // live version's window, read from git, still refuses.
      git("commit", "-q", "-a", "-m", "crons now");
      const liveSha = git("rev-parse", "HEAD").stdout.trim();
      crons(harmless);
      git("commit", "-q", "-a", "-m", "crons moved");
      const stub = join(dir, "node_modules", "wrangler", "bin", "wrangler.js");
      writeFileSync(stub, readFileSync(stub, "utf8").replace(sha, liveSha));
      const moved = run();
      expect(moved.status, moved.stdout + moved.stderr).toBe(2);
      expect(moved.stdout).toMatch(/^REFUSED: Inside the live version's \* \d+ \* \* \* window \(\d\d:00-\d\d:00 UTC\); it is .* UTC\.$/m);
      expect(readFileSync(record, "utf8").trim().split(/\r?\n/)).toEqual([...recorded, ...reads, ...reads]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe("status", () => {
  // GET /admin/status as the fake answers it (an Error is thrown).
  const fake = (answer) => {
    const calls = [];
    const lines = [];
    return {
      calls,
      lines,
      async get(path, opts) {
        calls.push({ path, opts });
        if (answer instanceof Error) throw answer;
        return { text: JSON.stringify(answer.body), ...answer };
      },
      log: (line) => lines.push(line),
    };
  };

  it("exits 0 on HTTP 200 with JSON, printing the alerts field and the body", async () => {
    const body = { alerts: [{ kind: "stale" }], runs: [{ run_id: 80, status: "patch_done" }] };
    const io = fake({ status: 200, body });
    expect(await status(io)).toBe(0);
    expect(io.calls).toEqual([{ path: "/admin/status", opts: { admin: true } }]);
    expect(io.lines).toEqual(["HTTP 200", "alerts field: array(1)", JSON.stringify(body)]);
    const before = fake({ status: 200, body: { runs: [] } });
    expect(await status(before)).toBe(0);
    expect(before.lines[1]).toBe("alerts field: missing");
  });

  it("exits 1 on any other status, after printing the body", async () => {
    for (const code of [401, 500]) {
      const io = fake({ status: code, body: { error: "unauthorized" } });
      expect(await status(io), String(code)).toBe(1);
      expect(io.lines).toEqual([`HTTP ${code}`, "alerts field: missing", '{"error":"unauthorized"}']);
    }
  });

  it("exits 1 on a body that is not JSON", async () => {
    for (const code of [200, 502]) {
      const io = fake({ status: code, body: null, text: "<html>bad gateway</html>" });
      expect(await status(io), String(code)).toBe(1);
      expect(io.lines).toEqual([`HTTP ${code}`, "FAIL: non-JSON body: <html>bad gateway</html>"]);
    }
  });

  it("throws when the request fails (the command line prints FAIL and exits 1)", async () => {
    await expect(status(fake(new TypeError("fetch failed")))).rejects.toThrow("fetch failed");
  });
});

describe("drive", () => {
  // /admin/run answering in order: a body is HTTP 200 JSON, [status, text]
  // anything else, an Error is thrown. Every call takes callMs on the fake
  // clock and every sleep what it slept, so no test waits.
  const T0 = Date.parse("2026-10-02T16:00:00Z");
  const fake = (answers, { callMs = 3_000 } = {}) => {
    let clock = T0;
    const calls = [];
    const sleeps = [];
    const lines = [];
    return {
      calls,
      sleeps,
      lines,
      now: () => clock,
      async get(path, opts) {
        calls.push({ path, opts });
        clock += callMs;
        const a = answers[Math.min(calls.length - 1, answers.length - 1)];
        if (a instanceof Error) throw a;
        if (Array.isArray(a)) {
          let body = null;
          try {
            body = JSON.parse(a[1]);
          } catch {}
          return { status: a[0], body, text: a[1] };
        }
        return { status: 200, body: a, text: JSON.stringify(a) };
      },
      async sleep(ms) {
        sleeps.push(ms);
        clock += ms;
      },
      log: (line) => lines.push(line),
    };
  };
  const seeded = { state: "seeded", runId: 81 };
  const working = { state: "working", runId: 81, processed: 250, failed: 0, notFound: 1, queue: { pending: 900, done: 250 } };

  it("exits 0 once the run is done, calling /admin/run about once a minute", async () => {
    const io = fake([seeded, working, { ...working, note: "national ranks applied" }, { state: "done", runId: 81 }]);
    expect(await drive(io)).toBe(0);
    expect(io.calls).toEqual(Array(4).fill({ path: "/admin/run", opts: { admin: true } }));
    // A minute from the start of each call, which took 3 s.
    expect(io.sleeps).toEqual([57_000, 57_000, 57_000]);
    expect(io.lines).toEqual([
      "16:00:03Z tick 1: state=seeded run=81 processed=- failed=- notFound=- queue={}",
      '16:01:03Z tick 2: state=working run=81 processed=250 failed=0 notFound=1 queue={"pending":900,"done":250}',
      '16:02:03Z tick 3: state=working run=81 processed=250 failed=0 notFound=1 queue={"pending":900,"done":250} note=national ranks applied',
      "16:03:03Z tick 4: state=done run=81 processed=- failed=- notFound=- queue={}",
      "RESULT: DONE, run 81 finalized 3 min after the first call",
    ]);
  });

  it("exits 2 when the run fails, and 3 on any other state", async () => {
    const failed = fake([working, { state: "failed", runId: 81, note: "circuit breaker: 40% of items failed" }]);
    expect(await drive(failed)).toBe(2);
    expect(failed.lines.at(-1)).toBe("RESULT: ABORT, run 81 failed: circuit breaker: 40% of items failed");
    const bare = fake([{ state: "failed", runId: 81 }]);
    expect(await drive(bare)).toBe(2);
    expect(bare.lines.at(-1)).toBe("RESULT: ABORT, run 81 failed");
    for (const state of ["idle", "patch_active", undefined]) {
      const io = fake([seeded, { state, runId: null, note: "recent run exists; not reseeding" }]);
      expect(await drive(io), String(state)).toBe(3);
      expect(io.lines.at(-1)).toBe(`RESULT: ABORT, unexpected state ${state}`);
      expect(io.calls).toHaveLength(2);
    }
  });

  it("exits 6 at once when the admin key is refused, without calling again", async () => {
    const io = fake([working, [401, '{"error":"unauthorized"}'], working]);
    expect(await drive(io)).toBe(6);
    expect(io.calls).toHaveLength(2);
    expect(io.lines.slice(1)).toEqual(["16:01:03Z tick 2: HTTP 401 unauthorized", "RESULT: ABORT, admin key refused"]);
  });

  it("exits 4 after 5 request errors in a row, and an answer in between resets the count", async () => {
    const errors = [new TypeError("fetch failed"), [500, '{"error":"boom"}'], [502, "<html>bad gateway</html>"], new Error("The operation was aborted due to timeout"), [200, "not json"]];
    const io = fake(errors);
    expect(await drive(io)).toBe(4);
    expect(io.calls).toHaveLength(5);
    expect(io.sleeps).toHaveLength(4);
    expect(io.lines).toEqual([
      "16:00:03Z tick 1: request error 1/5: fetch failed",
      '16:01:03Z tick 2: request error 2/5: HTTP 500: {"error":"boom"}',
      "16:02:03Z tick 3: request error 3/5: HTTP 502: <html>bad gateway</html>",
      "16:03:03Z tick 4: request error 4/5: The operation was aborted due to timeout",
      "16:04:03Z tick 5: request error 5/5: HTTP 200: not json",
      "RESULT: ABORT, repeated request errors",
    ]);
    const recovered = fake([...errors.slice(0, 4), working, ...errors.slice(0, 4), { state: "done", runId: 81 }]);
    expect(await drive(recovered)).toBe(0);
    expect(recovered.calls).toHaveLength(10);
    expect(recovered.lines.filter((l) => l.includes("request error 4/5"))).toHaveLength(2);
  });

  it("exits 5 when 30 minutes pass without a final state, before calling again", async () => {
    const io = fake([seeded, working]);
    expect(await drive(io)).toBe(5);
    // Calls at minutes 0..29; the 31st would start 30 minutes after the first.
    expect(io.calls).toHaveLength(30);
    expect(io.lines.at(-1)).toBe("RESULT: ABORT, not finalized within 30 minutes of the first /admin/run call");
  });

  it("waits a minute from the start of each call, but at least 5 s after a slow one", async () => {
    const quick = fake([working, { state: "done", runId: 81 }], { callMs: 0 });
    expect(await drive(quick)).toBe(0);
    expect(quick.sleeps).toEqual([60_000]);
    const slow = fake([working, working, { state: "done", runId: 81 }], { callMs: 70_000 });
    expect(await drive(slow)).toBe(0);
    expect(slow.sleeps).toEqual([5_000, 5_000]);
  });
});

describe("as a command", () => {
  it("never calls process.exit(), which can abort the process after a fetch on Windows", () => {
    // Whole-line comments may name it; code may not.
    const code = readFileSync(join(ROOT, "scripts", "hs-admin.mjs"), "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/process\.exit\s*\(/);
    expect(code.match(/process\.exitCode =/g)).toHaveLength(1);
  });

  it("exits with each command's own code after real compressed fetches", { timeout: 60_000 }, async () => {
    // A copy of the script whose fetch reaches a local server instead of
    // production (a preload swaps the origin), with drive's minute between
    // calls and 5 s floor cut to 10 ms. The server compresses every answer,
    // as Cloudflare does. On Windows (Node 24.14), process.exit() after two
    // such fetches failed libuv's UV_HANDLE_CLOSING assertion, so a drive
    // that finished "done" exited 127 in Git Bash (3221226505 here).
    const KEY = "test-admin-key-5f0c";
    const ORIGIN = "https://hs-slate.aaronbernstein2005.workers.dev";
    let answers = [];
    const requests = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      requests.push(`${url.pathname} key=${url.searchParams.get("key") === KEY ? "ok" : url.searchParams.get("key")}`);
      const [code, body] = answers.shift() ?? [500, { error: "no answer left" }];
      if (code === "hang up") return req.socket.destroy();
      // A string body is the request's own URL in HTML, admin key and all.
      const text = typeof body === "string" ? `<html>${body} ${req.url}</html>` : JSON.stringify(body);
      const gz = gzipSync(text);
      res.writeHead(code, { "content-type": typeof body === "string" ? "text/html" : "application/json", "content-encoding": "gzip", "content-length": gz.length });
      res.end(gz);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = mkdtempSync(join(tmpdir(), "hs-admin-exit-"));
    try {
      const source = readFileSync(join(ROOT, "scripts", "hs-admin.mjs"), "utf8");
      const fast = source.replace("const DRIVE_INTERVAL_MS = 60_000;", "const DRIVE_INTERVAL_MS = 10;").replace("const DRIVE_MIN_WAIT_MS = 5_000;", "const DRIVE_MIN_WAIT_MS = 10;");
      expect(fast).toContain("const DRIVE_INTERVAL_MS = 10;");
      expect(fast).toContain("const DRIVE_MIN_WAIT_MS = 10;");
      mkdirSync(join(dir, "scripts"));
      writeFileSync(join(dir, "scripts", "hs-admin.mjs"), fast);
      writeFileSync(join(dir, "ADMIN_KEY.txt"), `${KEY}\n`);
      const local = `http://127.0.0.1:${server.address().port}`;
      // Anything the swap misses fails instead of reaching production.
      writeFileSync(
        join(dir, "preload.mjs"),
        `const realFetch = globalThis.fetch;\n` +
          `globalThis.fetch = (url, init) => {\n` +
          `  const target = String(url).replace(${JSON.stringify(ORIGIN)}, ${JSON.stringify(local)});\n` +
          `  if (!target.startsWith(${JSON.stringify(`${local}/`)})) return Promise.reject(new Error("not the test server: " + target));\n` +
          `  return realFetch(target, init);\n` +
          `};\n`,
      );
      // wrangler: notes its arguments and answers d1 with two live runs.
      const record = join(dir, "wrangler.txt");
      const twoLive = [{ results: [{ run_id: 81, status: "active", engine: "ca-first" }, { run_id: 82, status: "seeding", engine: "ca-first" }], success: true }];
      mkdirSync(join(dir, "node_modules", "wrangler", "bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "wrangler", "package.json"), '{ "name": "wrangler", "type": "commonjs" }\n');
      writeFileSync(
        join(dir, "node_modules", "wrangler", "bin", "wrangler.js"),
        `require("node:fs").appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log(${JSON.stringify(JSON.stringify(twoLive))});\n`,
      );
      // Asynchronous, so this process's server can answer.
      const run = (args, queued) =>
        new Promise((resolve, reject) => {
          answers = [...queued];
          requests.length = 0;
          const child = spawn(process.execPath, ["--import", pathToFileURL(join(dir, "preload.mjs")).href, join(dir, "scripts", "hs-admin.mjs"), ...args], { cwd: dir });
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => (out += d));
          child.stderr.on("data", (d) => (err += d));
          child.on("error", reject);
          child.on("close", (code, signal) => resolve({ code, signal, out, err, lines: out.trim().split(/\r?\n/) }));
        });
      const working = [200, { state: "working", runId: 81, processed: 250, failed: 0, notFound: 0, queue: { pending: 10 } }];

      for (const [name, last, code, result] of [
        ["done", [200, { state: "done", runId: 81 }], 0, "RESULT: DONE, run 81 finalized 0 min after the first call"],
        ["failed", [200, { state: "failed", runId: 81, note: "circuit breaker" }], 2, "RESULT: ABORT, run 81 failed: circuit breaker"],
        ["idle", [200, { state: "idle", runId: null }], 3, "RESULT: ABORT, unexpected state idle"],
        ["401", [401, { error: "unauthorized" }], 6, "RESULT: ABORT, admin key refused"],
      ]) {
        const r = await run(["drive"], [working, working, last]);
        expect({ code: r.code, signal: r.signal, err: r.err }, `drive ${name}: ${r.out}`).toEqual({ code, signal: null, err: "" });
        expect(r.lines.at(-1)).toBe(result);
        expect(requests).toEqual(Array(3).fill("/admin/run key=ok"));
      }
      const errors = await run(["drive"], Array(5).fill([500, { error: "boom" }]));
      expect({ code: errors.code, err: errors.err }, errors.out).toEqual({ code: 4, err: "" });
      expect(errors.lines.at(-1)).toBe("RESULT: ABORT, repeated request errors");

      const ok = await run(["status"], [[200, { alerts: [], runs: [] }]]);
      expect({ code: ok.code, err: ok.err }, ok.out).toEqual({ code: 0, err: "" });
      expect(ok.lines).toEqual(["HTTP 200", "alerts field: array(0)", '{"alerts":[],"runs":[]}']);
      const down = await run(["status"], [[500, { error: "boom" }]]);
      expect({ code: down.code, err: down.err }, down.out).toEqual({ code: 1, err: "" });
      // A page that echoes the URL never prints the admin key.
      const page = await run(["status"], [[502, "bad gateway"]]);
      expect({ code: page.code, err: page.err }, page.out).toEqual({ code: 1, err: "" });
      expect(page.lines.at(-1)).toBe("FAIL: non-JSON body: <html>bad gateway /admin/status?key=<key></html>");
      expect(page.out).not.toContain(KEY);
      expect(requests).toEqual(["/admin/status key=ok"]);

      // A command's own failure, through the same exit.
      const rc = await run(["runs-check", "2026-10-01"], [[200, { runs: [{ run_id: 81, status: "patch_active", started_at: "2026-10-01T14:00:03Z" }] }]]);
      expect({ code: rc.code, err: rc.err }, rc.out).toEqual({ code: 1, err: "" });
      expect(rc.lines.at(-1)).toBe("FAIL: no full run started 2026-10-01 03:00-05:00 UTC finished done (found: none); live run(s): 81 patch_active");
      // A failure's own code: close-orphan leaves two live runs alone, exit 3.
      const orphans = await run(["close-orphan"], []);
      expect({ code: orphans.code, err: orphans.err }, orphans.out).toEqual({ code: 3, err: "" });
      expect(orphans.lines.at(-1)).toBe("FAIL: expected exactly one seeding or active ca-first run; left untouched for Aaron");
      const d1Calls = readFileSync(record, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      expect(d1Calls).toHaveLength(1);
      expect(d1Calls[0].at(-1)).toMatch(/^SELECT /);
      // Anything else thrown exits 1, here a connection the server dropped.
      const dropped = await run(["status"], [["hang up"]]);
      expect({ code: dropped.code, err: dropped.err }, dropped.out).toEqual({ code: 1, err: "" });
      expect(dropped.lines[0]).toBe("FAIL: TypeError: fetch failed");
      // Only the commands themselves, not names every object has.
      for (const name of ["toString", "constructor"]) {
        const unknown = await run([name], []);
        expect({ code: unknown.code, err: unknown.err }, unknown.out).toEqual({ code: 1, err: "" });
        expect(unknown.lines).toEqual([`FAIL: unknown command ${name}; one of status, runs-check, wait-until, deploy, drive, board, rollback, close-orphan, sync-master`]);
      }
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("runs through a junction or symlinked path, and never when imported", { timeout: 30_000 }, () => {
    // Node real-paths the main module but not process.argv[1], so a check
    // that compares the two runs nothing from such a path, and exits 0.
    const base = mkdtempSync(join(tmpdir(), "hs-admin-link-"));
    const real = join(base, "real");
    const link = join(base, "link");
    try {
      mkdirSync(join(real, "scripts"), { recursive: true });
      copyFileSync(join(ROOT, "scripts", "hs-admin.mjs"), join(real, "scripts", "hs-admin.mjs"));
      writeFileSync(join(real, "importer.mjs"), 'await import("./scripts/hs-admin.mjs");\nconsole.log("imported");\n');
      symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
      const run = (script, args) => spawnSync(process.execPath, [join(link, script), ...args], { cwd: link, encoding: "utf8" });

      const unknown = run("scripts/hs-admin.mjs", ["nosuch"]);
      expect(unknown.stdout.trim()).toBe("FAIL: unknown command nosuch; one of status, runs-check, wait-until, deploy, drive, board, rollback, close-orphan, sync-master");
      expect(unknown.status).toBe(1);

      // A run would fail on the unknown command before "imported".
      const imported = run("importer.mjs", ["nosuch"]);
      expect(imported.stdout.trim()).toBe("imported");
      expect(imported.status).toBe(0);
    } finally {
      // The link goes first, so nothing is ever deleted through it.
      try {
        unlinkSync(link);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
