import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FINALS_RUNNING_MS,
  LIVE_STATUSES,
  PERSONAL_ACCOUNT,
  SHORT_CRONS,
  USAGE,
  blockingWindow,
  caseRenames,
  codeFiles,
  commitMessage,
  cronWindows,
  deployLogos,
  gitRunner,
  liveCommit,
  liveFinals,
  liveRuns,
  liveVersion,
  logoChanges,
  nextSafeTime,
  npmArgs,
  timeAndRunGates,
} from "../scripts/deploy-logos.mjs";

// npm run deploy:logos (scripts/deploy-logos.mjs): the pure helpers, the
// whole flow against a fake io, and the commit and push step against the
// real git binary in a throwaway repo. Nothing here reaches Cloudflare,
// GitHub or this repo's own git state.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_TEXT = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
const WINDOWS = cronWindows(WRANGLER_TEXT);
const [MON, THU, FRI, TUE, SAT, DAILY] = WINDOWS;
// triggers.crons as written, read without the script's parser.
const REAL_CRONS = JSON.parse(/"crons":\s*(\[[^\]]*\])/.exec(WRANGLER_TEXT)[1]);
const FINALS_CRON_TEXT = "30 * * * *";
// The same file without the hourly finals check.
const WITHOUT_FINALS = WRANGLER_TEXT.replace(`, "${FINALS_CRON_TEXT}"]`, "]");
const HOUR = 3_600_000;
// The long windows as wrangler.jsonc's comments describe them, written out
// by hand: the cron whose window holds d, for d at minute 30 of an hour, or
// null. No window starts at minute 30, so the 5 minute margin before one
// never reaches it.
function longWindowAt(d) {
  const day = d.getUTCDay();
  const h = d.getUTCHours();
  const playoffs = d.getUTCMonth() + 1 >= 11;
  if (day === 1 && h >= 3 && h < 5) return "* 3-4 * * MON";
  if (day === 4 && h >= 19 && h < 21) return "* 19-20 * * THU";
  if (day === 5 && h >= 12 && h < 14) return "* 12-13 * * FRI";
  if (playoffs && day === 2 && h >= 16 && h < 18) return "* 16-17 * 11-12 TUE";
  if (playoffs && day === 6 && h >= 16 && h < 18) return "* 16-17 * 11-12 SAT";
  if (h >= 14 && h < 16) return "* 14-15 * * *";
  return null;
}
// Minute 30 of every hour of two weeks from Sunday 00:30 UTC: one in
// October, without the November-December sweeps, and one in November.
const HALF_HOURS = ["2026-10-04T00:30:00Z", "2026-11-08T00:30:00Z"].flatMap((start) =>
  Array.from({ length: 7 * 24 }, (_, i) => new Date(Date.parse(start) + i * HOUR)),
);
const EN_DASH = String.fromCharCode(0x2013);
const EM_DASH = String.fromCharCode(0x2014);
const Z = (...entries) => entries.map((e) => `${e}\0`).join("");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// PNG signature plus an IHDR length: NUL bytes keep git treating it as binary.
const PNG = (text) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from(text)]);
// A RIFF/WEBP header, like the five real logos that are WebP named .png.
const WEBP = (text) => {
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(text.length + 4, 4);
  head.write("WEBP", 8, "latin1");
  return Buffer.concat([head, Buffer.from(text)]);
};

describe("cronWindows", () => {
  it("reads the real wrangler.jsonc: MON 03-05, THU 19-21, FRI 12-14, Nov-Dec TUE and SAT 16-18, and daily 14-16 UTC, and no window for the hourly finals check", () => {
    expect(WINDOWS).toEqual([
      { cron: "* 3-4 * * MON", day: 1, start: 3, end: 5 },
      { cron: "* 19-20 * * THU", day: 4, start: 19, end: 21 },
      { cron: "* 12-13 * * FRI", day: 5, start: 12, end: 14 },
      { cron: "* 16-17 * 11-12 TUE", day: 2, start: 16, end: 18, months: [11, 12] },
      { cron: "* 16-17 * 11-12 SAT", day: 6, start: 16, end: 18, months: [11, 12] },
      { cron: "* 14-15 * * *", day: null, start: 14, end: 16 },
    ]);
    // Seven crons configured, the finals check last; six windows.
    expect(REAL_CRONS).toEqual([...WINDOWS.map((w) => w.cron), FINALS_CRON_TEXT]);
    // Without the finals check the file gives the very same windows.
    expect(WITHOUT_FINALS).not.toBe(WRANGLER_TEXT);
    expect(JSON.parse(/"crons":\s*(\[[^\]]*\])/.exec(WITHOUT_FINALS)[1])).toHaveLength(6);
    expect(cronWindows(WITHOUT_FINALS)).toEqual(WINDOWS);
  });

  it("gives the SHORT_CRONS (the hourly finals check) no window, alone or among others, and each is in wrangler.jsonc", () => {
    expect(SHORT_CRONS).toEqual([FINALS_CRON_TEXT]);
    for (const cron of SHORT_CRONS) expect(REAL_CRONS, cron).toContain(cron);
    expect(cronWindows(JSON.stringify({ triggers: { crons: [FINALS_CRON_TEXT] } }))).toEqual([]);
    expect(cronWindows(JSON.stringify({ triggers: { crons: [FINALS_CRON_TEXT, "* 3 * * MON", FINALS_CRON_TEXT] } }))).toEqual([{ cron: "* 3 * * MON", day: 1, start: 3, end: 4 }]);
  });

  it("is in step with the worker: src/finals.ts routes FINALS_CRON, which is a SHORT_CRONS entry and one of wrangler.jsonc's crons", async () => {
    // The worker routes by exact event.cron match: a FINALS_CRON missing
    // from wrangler.jsonc never fires, and a configured finals cron that
    // FINALS_CRON does not match would run as a full sweep tick.
    const { FINALS_CRON } = await import("../src/finals.ts");
    expect(FINALS_CRON).toBe(FINALS_CRON_TEXT);
    expect(SHORT_CRONS).toContain(FINALS_CRON);
    expect(REAL_CRONS).toContain(FINALS_CRON);
  });

  it("still throws on any other cron with a minute, near misses of the finals check's included", () => {
    const others = ["15 * * * *", "*/5 * * * *", "0 * * * *", "30 * * * MON", "30 */2 * * *", "30 3 * * *", "30 * * 11-12 *", "31 * * * *", " 30 * * * *", "30 * * * * ", "30  * * * *", "30 * * *"];
    for (const cron of others) {
      expect(() => cronWindows(JSON.stringify({ triggers: { crons: [FINALS_CRON_TEXT, cron] } })), JSON.stringify(cron)).toThrow(/unsupported cron/);
    }
  });

  it("reads a single month and a month range", () => {
    const [one, range] = cronWindows(JSON.stringify({ triggers: { crons: ["* 3 * 10 *", "* 3 * 1-2 SAT"] } }));
    expect(one).toEqual({ cron: "* 3 * 10 *", day: null, start: 3, end: 4, months: [10, 10] });
    expect(range).toEqual({ cron: "* 3 * 1-2 SAT", day: 6, start: 3, end: 4, months: [1, 2] });
  });

  it("drops comments outside strings only, and tolerates trailing commas", () => {
    const text = `{
      // a comment naming "* 1-2 * * MON" must not count
      "$schema": "https://example.com/a//b/*c*/", /* a block
      comment */ "triggers": { "crons": ["* 0 * * sun", "* 22-23 * * Sat",], },
    }`;
    expect(cronWindows(text)).toEqual([
      { cron: "* 0 * * sun", day: 0, start: 0, end: 1 },
      { cron: "* 22-23 * * Sat", day: 6, start: 22, end: 24 },
    ]);
    expect(cronWindows(JSON.stringify({ triggers: { crons: [] } }))).toEqual([]);
  });

  it("throws on a malformed file or any cron it does not understand", () => {
    expect(() => cronWindows("{ not json")).toThrow(/could not parse/);
    expect(() => cronWindows('{ "a": 1 } /* open')).toThrow(/unterminated/);
    expect(() => cronWindows(JSON.stringify({ triggers: {} }))).toThrow(/no triggers\.crons/);
    expect(() => cronWindows(JSON.stringify({ name: "x" }))).toThrow(/no triggers\.crons/);
    const bad = ["0 3 * * MON", "*/5 3 * * MON", "* 3 * * 1", "* 3 * * MON-FRI", "* 3 1 * *", "* 3 * 0 SAT", "* 3 * 13 SAT", "* 3 * 12-11 SAT", "* 3 * 11-13 SAT", "* 3 * NOV SAT", "* 3 * 11,12 SAT", "* 3,5 * * *", "* */2 * * *", "* 24 * * *", "* 5-3 * * *", "* 3 * * FOO", "* 3 * *", "", 42, null];
    for (const cron of bad) {
      expect(() => cronWindows(JSON.stringify({ triggers: { crons: [cron] } })), String(cron)).toThrow(/unsupported cron/);
    }
  });
});

describe("blockingWindow", () => {
  // 2026-10-01 is a Thursday.
  const blocked = (iso, windows = WINDOWS, margin) => blockingWindow(new Date(iso), windows, margin);

  it("blocks inside every window and in the 5 minutes before it, nowhere else", () => {
    const cases = [
      ["2026-09-28T02:54:59Z", null],
      ["2026-09-28T02:55:00Z", MON],
      ["2026-09-28T03:00:00Z", MON],
      ["2026-09-28T04:59:59Z", MON],
      ["2026-09-28T05:00:00Z", null],
      ["2026-10-01T13:54:59Z", null],
      ["2026-10-01T13:55:00Z", DAILY],
      ["2026-10-01T15:59:59Z", DAILY],
      ["2026-10-01T16:00:00Z", null],
      ["2026-10-01T18:54:59Z", null],
      ["2026-10-01T18:55:00Z", THU],
      ["2026-10-01T19:30:00Z", THU],
      ["2026-10-01T20:59:59Z", THU],
      ["2026-10-01T21:00:00Z", null],
      ["2026-10-02T11:54:59Z", null],
      ["2026-10-02T11:55:00Z", FRI],
      // FRI runs and the daily window's margin has begun: FRI explains it.
      ["2026-10-02T13:57:00Z", FRI],
      ["2026-10-02T14:00:00Z", DAILY],
      ["2026-10-02T16:00:00Z", null],
      // Day windows apply only on their day.
      ["2026-09-29T03:30:00Z", null],
      ["2026-10-02T03:30:00Z", null],
      ["2026-10-04T19:30:00Z", null],
      ["2026-10-04T14:30:00Z", DAILY],
      ["2026-11-10T16:30:00Z", TUE],
      ["2026-11-07T16:30:00Z", SAT],
      ["2026-10-06T16:30:00Z", null],
    ];
    for (const [iso, w] of cases) expect(blocked(iso), iso).toBe(w);
  });

  it("honors a custom margin", () => {
    expect(blocked("2026-10-01T18:50:00Z", WINDOWS, 15 * 60_000)).toBe(THU);
    expect(blocked("2026-10-01T18:59:59Z", WINDOWS, 0)).toBeNull();
    expect(blocked("2026-10-01T19:00:00Z", WINDOWS, 0)).toBe(THU);
  });

  it("is right across midnight and the Saturday to Sunday week boundary", () => {
    const windows = cronWindows(JSON.stringify({ triggers: { crons: ["* 0 * * SUN", "* 23 * * SAT"] } }));
    expect(blocked("2026-10-03T22:54:59Z", windows)).toBeNull();
    expect(blocked("2026-10-03T22:55:00Z", windows)).toBe(windows[1]);
    expect(blocked("2026-10-03T23:59:59Z", windows)).toBe(windows[1]);
    expect(blocked("2026-10-04T00:00:00Z", windows)).toBe(windows[0]);
    expect(blocked("2026-10-04T00:59:59Z", windows)).toBe(windows[0]);
    expect(blocked("2026-10-04T01:00:00Z", windows)).toBeNull();
    // Monday's midnight is not Sunday's.
    expect(blocked("2026-10-04T23:55:00Z", windows)).toBeNull();
    expect(blocked("2026-10-05T00:30:00Z", windows)).toBeNull();
    // Sunday 00:00 has a margin reaching back into Saturday.
    const sunday = cronWindows(JSON.stringify({ triggers: { crons: ["* 0 * * SUN"] } }));
    expect(blocked("2026-10-03T23:55:00Z", sunday)).toBe(sunday[0]);
    expect(blocked("2026-10-03T23:54:59Z", sunday)).toBeNull();
  });

  it("blocks a month-limited window only in its months, by the occurrence's UTC day", () => {
    const windows = cronWindows(JSON.stringify({ triggers: { crons: ["* 16-17 * 11-12 SAT"] } }));
    // Saturdays: Oct 31 is out, Nov 7 and Dec 26 are in, Jan 2 is out.
    expect(blocked("2026-10-31T16:30:00Z", windows)).toBeNull();
    expect(blocked("2026-11-07T15:54:59Z", windows)).toBeNull();
    expect(blocked("2026-11-07T15:55:00Z", windows)).toBe(windows[0]);
    expect(blocked("2026-11-07T17:59:59Z", windows)).toBe(windows[0]);
    expect(blocked("2026-11-07T18:00:00Z", windows)).toBeNull();
    expect(blocked("2026-12-26T16:30:00Z", windows)).toBe(windows[0]);
    expect(blocked("2027-01-02T16:30:00Z", windows)).toBeNull();
    // A margin reaching back over a month boundary still counts the
    // occurrence's own month.
    const firstOfNov = cronWindows(JSON.stringify({ triggers: { crons: ["* 0 * 11 *"] } }));
    expect(blocked("2026-10-31T23:55:00Z", firstOfNov)).toBe(firstOfNov[0]);
    expect(blocked("2026-10-31T23:54:59Z", firstOfNov)).toBeNull();
  });

  it("blocks nothing without crons", () => {
    expect(blocked("2026-10-01T11:30:00Z", [])).toBeNull();
  });

  it("never blocks for the hourly finals check: Wednesday 10:30 UTC, and minute 30 of every hour outside the long windows", () => {
    // 2026-11-04 is a Wednesday.
    expect(blocked("2026-11-04T10:30:00Z")).toBeNull();
    expect(blocked("2026-11-04T10:25:00Z")).toBeNull();
    for (const t of HALF_HOURS) {
      const want = longWindowAt(t);
      if (want === null) expect(blockingWindow(t, WINDOWS), t.toISOString()).toBeNull();
      // The long windows block exactly as before.
      else expect(blockingWindow(t, WINDOWS)?.cron, t.toISOString()).toBe(want);
    }
    // Both weeks hold free hours and every long window.
    const seen = new Set(HALF_HOURS.map(longWindowAt));
    expect([...seen].sort()).toEqual([null, ...WINDOWS.map((w) => w.cron)].sort());
  });
});

describe("nextSafeTime with month-limited windows", () => {
  const windows = cronWindows(JSON.stringify({ triggers: { crons: ["* 16-17 * 11-12 SAT"] } }));

  it("walks past a window in its months and reports the next one that fires", () => {
    const { at, until } = nextSafeTime(new Date("2026-11-07T16:30:00Z"), windows);
    expect(at.toISOString()).toBe("2026-11-07T18:00:00.000Z");
    expect(until.toISOString()).toBe("2026-11-14T15:55:00.000Z");
  });

  it("does not report an until from outside its months", () => {
    const { at, until } = nextSafeTime(new Date("2026-02-07T16:30:00Z"), windows);
    expect(at.toISOString()).toBe("2026-02-07T16:30:00.000Z");
    expect(until).toBeNull();
  });
});

describe("nextSafeTime", () => {
  const next = (iso, windows = WINDOWS, margin) => {
    const r = nextSafeTime(new Date(iso), windows, margin);
    return [r.at.toISOString(), r.until?.toISOString() ?? null];
  };

  it("walks past touching windows: Fri 12:30 is safe again at 16:00 (FRI 12-14 then daily 14-16)", () => {
    expect(next("2026-10-02T12:30:00Z")).toEqual(["2026-10-02T16:00:00.000Z", "2026-10-03T13:55:00.000Z"]);
    expect(next("2026-10-02T11:55:00Z")).toEqual(["2026-10-02T16:00:00.000Z", "2026-10-03T13:55:00.000Z"]);
  });

  it("ends a window at its end, safe until the next margin", () => {
    expect(next("2026-10-01T19:30:00Z")).toEqual(["2026-10-01T21:00:00.000Z", "2026-10-02T11:55:00.000Z"]);
    expect(next("2026-09-28T03:00:00Z")).toEqual(["2026-09-28T05:00:00.000Z", "2026-09-28T13:55:00.000Z"]);
    expect(next("2026-10-01T15:00:00Z")).toEqual(["2026-10-01T16:00:00.000Z", "2026-10-01T18:55:00.000Z"]);
  });

  it("is now when now is safe, with until at the 5 minute margin", () => {
    expect(next("2026-10-01T18:54:59Z")).toEqual(["2026-10-01T18:54:59.000Z", "2026-10-01T18:55:00.000Z"]);
    expect(next("2026-10-01T18:55:00Z")).toEqual(["2026-10-01T21:00:00.000Z", "2026-10-02T11:55:00.000Z"]);
    // Sunday afternoon, before the daily window.
    expect(next("2026-10-04T12:30:00Z")).toEqual(["2026-10-04T12:30:00.000Z", "2026-10-04T13:55:00.000Z"]);
    // Thursday 21:16 UTC, past the THU window: safe until the FRI window's margin.
    expect(next("2026-10-01T21:16:00Z")).toEqual(["2026-10-01T21:16:00.000Z", "2026-10-02T11:55:00.000Z"]);
  });

  it("wraps the week: Saturday night to Sunday, Sunday night to Monday's sweep", () => {
    expect(next("2026-10-03T23:59:00Z")).toEqual(["2026-10-03T23:59:00.000Z", "2026-10-04T13:55:00.000Z"]);
    expect(next("2026-10-04T16:30:00Z")).toEqual(["2026-10-04T16:30:00.000Z", "2026-10-05T02:55:00.000Z"]);
  });

  it("merges windows whose gap is inside the margin", () => {
    const windows = cronWindows(JSON.stringify({ triggers: { crons: ["* 10 * * *", "* 12 * * *"] } }));
    expect(next("2026-10-01T10:30:00Z", windows, 90 * 60_000)).toEqual(["2026-10-01T13:00:00.000Z", "2026-10-02T08:30:00.000Z"]);
    expect(next("2026-10-01T10:30:00Z", windows)).toEqual(["2026-10-01T11:00:00.000Z", "2026-10-01T11:55:00.000Z"]);
  });

  it("has no until without crons, and throws when the crons leave no gap", () => {
    expect(next("2026-10-01T11:30:00Z", [])).toEqual(["2026-10-01T11:30:00.000Z", null]);
    const always = cronWindows(JSON.stringify({ triggers: { crons: ["* 0-23 * * *"] } }));
    expect(() => nextSafeTime(new Date("2026-10-01T11:30:00Z"), always)).toThrow(/no safe time/);
  });

  it("is unchanged by the hourly finals check: safe at minute 30, until the next long window's margin", () => {
    // Wednesday 10:29 and 10:30: safe now, until the daily window's margin.
    expect(next("2026-11-04T10:29:00Z")).toEqual(["2026-11-04T10:29:00.000Z", "2026-11-04T13:55:00.000Z"]);
    expect(next("2026-11-04T10:30:00Z")).toEqual(["2026-11-04T10:30:00.000Z", "2026-11-04T13:55:00.000Z"]);
    // Saturday 18:30 in November, past the SAT sweep: safe until Sunday's
    // daily window.
    expect(next("2026-11-07T18:30:00Z")).toEqual(["2026-11-07T18:30:00.000Z", "2026-11-08T13:55:00.000Z"]);
    const without = cronWindows(WITHOUT_FINALS);
    for (const t of HALF_HOURS) {
      const r = nextSafeTime(t, WINDOWS);
      expect(r, t.toISOString()).toEqual(nextSafeTime(t, without));
      // Now outside a long window, else the end of one (on the hour); and
      // safe until a long window's margin, never a minute-30 tick.
      if (longWindowAt(t) === null) expect(r.at, t.toISOString()).toEqual(t);
      else expect(r.at.getUTCMinutes(), t.toISOString()).toBe(0);
      expect(r.until.getUTCMinutes(), t.toISOString()).toBe(55);
    }
  });
});

describe("liveRuns", () => {
  it("keeps only seeding and active runs, full or patch", () => {
    expect(LIVE_STATUSES).toEqual(["seeding", "active", "patch_seeding", "patch_active"]);
    const runs = ["patch_active", "done", "seeding", "patch_done", "failed", "active", "patch_seeding", "patch_failed"].map((status, i) => ({ run_id: 90 - i, status }));
    expect(liveRuns(runs).map((r) => r.run_id)).toEqual([90, 88, 85, 84]);
    expect(liveRuns([])).toEqual([]);
  });

  it("throws on a body without a runs list (fail safe)", () => {
    expect(() => liveRuns(undefined)).toThrow(/no runs list/);
    expect(() => liveRuns({ runs: [] })).toThrow(/no runs list/);
  });
});

// /api/meta's finals list: the newest finals_log rows, newest first.
const FINALS_NOW = "2026-11-04T10:31:00Z";
const minutesAgo = (m, now = FINALS_NOW) => new Date(Date.parse(now) - m * 60_000).toISOString();
const finalsRow = (over = {}) => ({ id: 12, kind: "check", contest_id: null, status: "running", started_at: minutesAgo(2), finished_at: null, pages: 0, finals: 0, notes: null, ...over });

describe("liveFinals", () => {
  const now = new Date(FINALS_NOW);
  const ids = (finals) => liveFinals(finals, now).map((r) => r.id);

  it("keeps the checks still running that started under 10 minutes ago, never a Fetch final press", () => {
    expect(FINALS_RUNNING_MS).toBe(10 * 60_000);
    const finals = [
      finalsRow({ id: 21, kind: "check", started_at: minutesAgo(0.75) }),
      // Anyone can press: a press whose invocation died before closing its
      // row would otherwise refuse every deploy for 10 minutes.
      finalsRow({ id: 20, kind: "fetch", contest_id: "a1b2", started_at: minutesAgo(0.5) }),
      finalsRow({ id: 19, status: "done", started_at: minutesAgo(1), finished_at: minutesAgo(0.8) }),
      finalsRow({ id: 18 }),
      finalsRow({ id: 17, started_at: minutesAgo(11) }),
      ...["failed", "blocked", "tripped"].map((status, i) => finalsRow({ id: 16 - i, status, started_at: minutesAgo(3) })),
      finalsRow({ id: 13, kind: undefined }),
    ];
    expect(ids(finals)).toEqual([21, 18]);
    expect(ids([])).toEqual([]);
    expect(ids(Array.from({ length: 30 }, (_, i) => finalsRow({ id: 40 + i, kind: "fetch", contest_id: `g${i}`, started_at: minutesAgo(i / 10) })))).toEqual([]);
  });

  it("draws the line at exactly 10 minutes", () => {
    expect(ids([finalsRow({ started_at: new Date(+now - FINALS_RUNNING_MS + 1).toISOString() })])).toEqual([12]);
    expect(ids([finalsRow({ started_at: new Date(+now - FINALS_RUNNING_MS).toISOString() })])).toEqual([]);
  });

  it("counts a start time it cannot read, or one ahead of this clock, as recent (fail safe)", () => {
    for (const started_at of [undefined, null, "", "soon", minutesAgo(-3)]) {
      expect(ids([finalsRow({ started_at })]), String(started_at)).toEqual([12]);
    }
  });

  it("finds nothing running without a finals field (a worker from before the finals check), and throws on one that is not a list", () => {
    expect(liveFinals(undefined, now)).toEqual([]);
    for (const finals of [null, {}, "running", 1]) {
      expect(() => liveFinals(finals, now), JSON.stringify(finals)).toThrow(/the finals field is not a list/);
    }
  });
});

describe("timeAndRunGates", () => {
  // Wednesday 10:31 UTC: outside every long window, a minute after the
  // hourly finals check fired. The fake /api/meta answers with meta.
  const RUNS = [{ run_id: 131, status: "patch_done", started_at: "2026-11-03T14:00:03Z" }, { run_id: 130, status: "done" }];
  const PASS = "PASS: outside every cron window (safe until Wed 2026-11-04 13:55 UTC); no run or finals check active";
  const gate = async (meta, now = FINALS_NOW) => {
    const io = {
      lines: [],
      fetched: [],
      now: () => new Date(now),
      fetch: async (url, init) => {
        io.fetched.push(url);
        expect(init?.headers?.["cache-control"]).toBe("no-cache");
        return new Response(JSON.stringify(meta), { headers: { "content-type": "application/json" } });
      },
      log: (line) => io.lines.push(line),
    };
    const refused = await timeAndRunGates(WINDOWS, io);
    return { refused, lines: io.lines, fetched: io.fetched };
  };

  it("refuses while a finals check that started 2 minutes ago is running, naming it", async () => {
    const { refused, lines, fetched } = await gate({ runs: RUNS, finals: [finalsRow()] });
    expect(refused).toEqual([`a finals check is running: check 12 started ${minutesAgo(2)}.`, "Run again once it finishes; checks take a minute or two."]);
    expect(lines).toEqual([]);
    expect(fetched).toEqual(["https://hs-slate.aaronbernstein2005.workers.dev/api/meta"]);
  });

  it("passes for a running row 11 minutes old, a finished one, an empty list and no finals field", async () => {
    const cases = [
      { runs: RUNS, finals: [finalsRow({ started_at: minutesAgo(11) })] },
      { runs: RUNS, finals: [finalsRow({ status: "done", finished_at: minutesAgo(1) })] },
      { runs: RUNS, finals: [] },
      { runs: RUNS },
    ];
    for (const meta of cases) {
      const { refused, lines } = await gate(meta);
      expect(refused, JSON.stringify(meta)).toBeNull();
      expect(lines, JSON.stringify(meta)).toEqual([PASS]);
    }
  });

  it("names every running check in /api/meta's order, and passes over a running Fetch final press", async () => {
    const finals = [
      finalsRow({ id: 32, started_at: minutesAgo(0.1) }),
      finalsRow({ id: 31, kind: "fetch", contest_id: "a1b2", started_at: minutesAgo(0.25) }),
      finalsRow({ id: 30, started_at: minutesAgo(1) }),
    ];
    const { refused } = await gate({ runs: RUNS, finals });
    expect(refused[0]).toBe(`a finals check is running: check 32 started ${minutesAgo(0.1)}; check 30 started ${minutesAgo(1)}.`);
    const unknown = await gate({ runs: RUNS, finals: [finalsRow({ started_at: undefined })] });
    expect(unknown.refused[0]).toBe("a finals check is running: check 12 started ?.");
    const pressing = await gate({ runs: RUNS, finals: [finalsRow({ id: 31, kind: "fetch", contest_id: "a1b2", started_at: minutesAgo(0.25) })] });
    expect(pressing.refused).toBeNull();
    expect(pressing.lines).toEqual([PASS]);
  });

  it("refuses when the finals field is not a list, since what is running is unknown", async () => {
    const { refused } = await gate({ runs: RUNS, finals: null });
    expect(refused).toEqual(["could not read the finals checks in https://hs-slate.aaronbernstein2005.workers.dev/api/meta (the finals field is not a list), so whether one is running is unknown."]);
  });

  it("puts a live run before a finals check, and a window before both without asking /api/meta", async () => {
    const live = [{ run_id: 132, status: "patch_active", started_at: "2026-11-04T10:20:00Z" }, ...RUNS];
    const both = await gate({ runs: live, finals: [finalsRow()] });
    expect(both.refused).toEqual(["a run is active: run 132 patch_active started 2026-11-04T10:20:00Z.", "Run again once /api/meta shows it finished."]);
    // 14:31, the daily patch window.
    const window = await gate({ runs: live, finals: [finalsRow({ started_at: "2026-11-04T14:30:01Z" })] }, "2026-11-04T14:31:00Z");
    expect(window.refused[0]).toBe("Inside the * 14-15 * * * window (14:00-16:00 UTC); it is Wed 2026-11-04 14:31 UTC.");
    expect(window.fetched).toEqual([]);
  });

  it("passes at minute 30 of every hour outside the long windows when nothing is running, and refuses at every one while a check runs", async () => {
    for (const t of HALF_HOURS.filter((h) => longWindowAt(h) === null)) {
      const now = t.toISOString();
      const idle = await gate({ runs: RUNS, finals: [finalsRow({ status: "done", started_at: now })] }, now);
      expect(idle.refused, now).toBeNull();
      const busy = await gate({ runs: RUNS, finals: [finalsRow({ started_at: now })] }, now);
      expect(busy.refused?.[0], now).toBe(`a finals check is running: check 12 started ${now}.`);
    }
  });
});

describe("logoChanges", () => {
  const added = (n) => ({ path: `cahsfb-logos/${n}`, change: "added" });
  const changed = (n) => ({ path: `cahsfb-logos/${n}`, change: "changed" });
  const removed = (n) => ({ path: `cahsfb-logos/${n}`, change: "removed" });

  it("reads added, modified and deleted logos, staged or not, with spaces and dots in names", () => {
    const porcelain = Z(
      "?? cahsfb-logos/St. John Bosco.png",
      " M cahsfb-logos/Mater Dei.png",
      "M  cahsfb-logos/De La Salle.png",
      "MM cahsfb-logos/Norco.png",
      " D cahsfb-logos/Old.png",
      "D  cahsfb-logos/Gone.png",
      "A  cahsfb-logos/New One.png",
      "AM cahsfb-logos/x.y.z.png",
      " T cahsfb-logos/Link.png",
    );
    expect(logoChanges(porcelain)).toEqual({
      logos: [
        changed("De La Salle.png"),
        removed("Gone.png"),
        changed("Link.png"),
        changed("Mater Dei.png"),
        added("New One.png"),
        changed("Norco.png"),
        removed("Old.png"),
        added("St. John Bosco.png"),
        added("x.y.z.png"),
      ],
      other: [],
      dropped: [],
    });
  });

  it("splits renames into an added new path and a removed old one; a copy only adds", () => {
    expect(logoChanges(Z("R  cahsfb-logos/New Name.png", "cahsfb-logos/Old Name.png"))).toEqual({
      logos: [added("New Name.png"), removed("Old Name.png")],
      other: [],
      dropped: [],
    });
    expect(logoChanges(Z("RM cahsfb-logos/b.png", "cahsfb-logos/a.png", "?? cahsfb-logos/c.png"))).toEqual({
      logos: [removed("a.png"), added("b.png"), added("c.png")],
      other: [],
      dropped: [],
    });
    expect(logoChanges(Z("C  cahsfb-logos/Copy.png", "cahsfb-logos/Orig.png"))).toEqual({ logos: [added("Copy.png")], other: [], dropped: [] });
    // Out of and into the folder: the outside side is another path.
    expect(logoChanges(Z("R  assets/x.png", "cahsfb-logos/x.png"))).toEqual({ logos: [removed("x.png")], other: ["assets/x.png"], dropped: [] });
    expect(logoChanges(Z("R  cahsfb-logos/y.png", "tmp/y.png"))).toEqual({ logos: [added("y.png")], other: ["tmp/y.png"], dropped: [] });
  });

  it("drops a logo staged as new and then deleted (AD, or RD's new name): no change, only an index entry", () => {
    expect(logoChanges(Z("AD cahsfb-logos/Late Add.png", "?? cahsfb-logos/Real.png"))).toEqual({
      logos: [added("Real.png")],
      other: [],
      dropped: ["cahsfb-logos/Late Add.png"],
    });
    // git mv, then the new name deleted: the old name is still removed.
    expect(logoChanges(Z("RD cahsfb-logos/Moved.png", "cahsfb-logos/Norco.png"))).toEqual({
      logos: [removed("Norco.png")],
      other: [],
      dropped: ["cahsfb-logos/Moved.png"],
    });
    expect(logoChanges(Z("CD cahsfb-logos/Copy.png", "cahsfb-logos/Orig.png"))).toEqual({ logos: [], other: [], dropped: ["cahsfb-logos/Copy.png"] });
    // A path HEAD has is still removed; outside the folder it is still other.
    expect(logoChanges(Z("MD cahsfb-logos/Edited.png", " D cahsfb-logos/Gone.png"))).toEqual({ logos: [removed("Edited.png"), removed("Gone.png")], other: [], dropped: [] });
    expect(logoChanges(Z("AD src/draft.ts", "RD src/b.ts", "cahsfb-logos/b.png"))).toEqual({ logos: [removed("b.png")], other: ["src/b.ts", "src/draft.ts"], dropped: [] });
  });

  it("lists every path outside cahsfb-logos/ as other, including look-alike folders", () => {
    const porcelain = Z(" M src/api.ts", "?? notes/todo list.txt", "?? cahsfb-logos-old/a.png", "M  README.md", "?? cahsfb-logos.png", "?? web/cahsfb-logos/a.png", "?? cahsfb-logos/ok.png");
    expect(logoChanges(porcelain)).toEqual({
      logos: [added("ok.png")],
      other: ["README.md", "cahsfb-logos-old/a.png", "cahsfb-logos.png", "notes/todo list.txt", "src/api.ts", "web/cahsfb-logos/a.png"],
      dropped: [],
    });
  });

  it("treats a logo deleted in the index but back in the folder as one change", () => {
    expect(logoChanges(Z("D  cahsfb-logos/a.png", "?? cahsfb-logos/a.png"))).toEqual({ logos: [changed("a.png")], other: [], dropped: [] });
  });

  it("is empty for a clean tree and throws on conflicts or garbage", () => {
    expect(logoChanges("")).toEqual({ logos: [], other: [], dropped: [] });
    expect(() => logoChanges(Z("UU cahsfb-logos/a.png"))).toThrow(/merge conflict/);
    expect(() => logoChanges(Z("AA cahsfb-logos/a.png"))).toThrow(/merge conflict/);
    expect(() => logoChanges(Z("garbage"))).toThrow(/unexpected git status entry/);
    expect(() => logoChanges("R  cahsfb-logos/a.png\0")).toThrow(/no source path/);
  });

  it("adds the case-only renames git status cannot see, over whatever it said about the old name", () => {
    const renames = [{ from: "cahsfb-logos/Sicp.png", to: "cahsfb-logos/SICP.png" }];
    expect(logoChanges("", renames)).toEqual({ logos: [added("SICP.png"), removed("Sicp.png")], other: [], dropped: [] });
    // Edited as well: git status shows the edit under the old name.
    expect(logoChanges(Z(" M cahsfb-logos/Sicp.png", " M src/x.ts"), renames)).toEqual({ logos: [added("SICP.png"), removed("Sicp.png")], other: ["src/x.ts"], dropped: [] });
  });
});

describe("caseRenames", () => {
  it("pairs a tracked logo with the folder's file of the same name in another case", () => {
    const tracked = Z("cahsfb-logos/Sicp.png", "cahsfb-logos/Mater Dei.png", "cahsfb-logos/Corona Del Mar.png");
    expect(caseRenames(tracked, ["SICP.png", "Mater Dei.png", "Corona del Mar.png"])).toEqual([
      { from: "cahsfb-logos/Sicp.png", to: "cahsfb-logos/SICP.png" },
      { from: "cahsfb-logos/Corona Del Mar.png", to: "cahsfb-logos/Corona del Mar.png" },
    ]);
  });

  it("ignores exact names, deleted files, subfolders, other folders and a name tracked in both cases", () => {
    expect(caseRenames(Z("cahsfb-logos/A.png"), ["A.png"])).toEqual([]);
    expect(caseRenames(Z("cahsfb-logos/Gone.png"), ["Other.png"])).toEqual([]);
    expect(caseRenames(Z("cahsfb-logos/old/A.png"), ["old", "a.png"])).toEqual([]);
    expect(caseRenames(Z("src/A.png"), ["a.png"])).toEqual([]);
    expect(caseRenames(Z("cahsfb-logos/A.png", "cahsfb-logos/a.png"), ["a.png"])).toEqual([]);
    expect(caseRenames("", ["a.png"])).toEqual([]);
  });
});

describe("npmArgs", () => {
  it("passes the options through and drops a bare --", () => {
    expect(npmArgs([], {})).toEqual({ argv: [], notes: [] });
    expect(npmArgs(["--", "--dry-run"], {})).toEqual({ argv: ["--dry-run"], notes: [] });
    // `npm run deploy:logos -- --dry-run -- --with-code`
    expect(npmArgs(["--dry-run", "--", "--with-code"], {})).toEqual({ argv: ["--dry-run", "--with-code"], notes: [] });
  });

  it("makes a --dry-run npm swallowed (npm_config_dry_run) a dry run again, and says so", () => {
    expect(npmArgs([], { npm_config_dry_run: "true" })).toEqual({
      argv: ["--dry-run"],
      notes: ["NOTE: npm swallowed --dry-run (it needs -- before it: npm run deploy:logos -- --dry-run), so this is a dry run."],
    });
    expect(npmArgs(["--dry-run"], { npm_config_dry_run: "true" })).toEqual({ argv: ["--dry-run"], notes: [] });
    expect(npmArgs([], { npm_config_dry_run: "false" })).toEqual({ argv: [], notes: [] });
  });

  it("refuses a --with-code npm swallowed instead of guessing", () => {
    for (const value of ["true", ""]) {
      const r = npmArgs(["--dry-run"], { npm_config_with_code: value });
      expect(r.argv).toBeUndefined();
      expect(r.error).toBe("npm took --with-code for itself (it needs -- before it); type npm run deploy:logos -- --with-code");
    }
  });

  it("is what the command line uses", { timeout: 30_000 }, () => {
    // A copy of the script whose wrangler is a stub (whoami prints nothing,
    // so any run that gets that far is refused), never the real one.
    const dir = mkdtempSync(join(tmpdir(), "deploy-logos-cli-"));
    try {
      for (const rel of ["scripts/deploy-logos.mjs", "scripts/logos.mjs", "web/src/logoSearch.js"]) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), readFileSync(join(ROOT, rel)));
      }
      const called = join(dir, "wrangler-called.txt");
      mkdirSync(join(dir, "node_modules", "wrangler", "bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "wrangler", "package.json"), '{ "name": "wrangler", "type": "commonjs" }\n');
      writeFileSync(join(dir, "node_modules", "wrangler", "bin", "wrangler.js"), `require("node:fs").appendFileSync(${JSON.stringify(called)}, process.argv.slice(2).join(" ") + "\\n");\n`);
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_(dry_run|with_code)$/i.test(k)));
      const run = (args, extra = {}) => spawnSync(process.execPath, [join(dir, "scripts", "deploy-logos.mjs"), ...args], { cwd: dir, encoding: "utf8", env: { ...env, ...extra } });

      const withCode = run([], { npm_config_with_code: "true" });
      expect(withCode.status).toBe(1);
      expect(withCode.stdout.trim().split(/\r?\n/)).toEqual([
        "FAIL: npm took --with-code for itself (it needs -- before it); type npm run deploy:logos -- --with-code",
        "Nothing was committed or deployed.",
      ]);
      expect(readdirSync(dir)).not.toContain("wrangler-called.txt");

      const dashes = run(["--", "--bogus"]);
      expect(dashes.status).toBe(1);
      expect(dashes.stdout.trim()).toBe(`FAIL: unknown option --bogus; ${USAGE}`);

      // The dry run goes on to the (stub) account check, which refuses.
      const dry = run([], { npm_config_dry_run: "true" });
      expect(dry.stdout.split(/\r?\n/)[0]).toBe("NOTE: npm swallowed --dry-run (it needs -- before it: npm run deploy:logos -- --dry-run), so this is a dry run.");
      expect(dry.status).toBe(2);
      expect(readFileSync(called, "utf8")).toBe("whoami --json\n");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("runs as a command through a junction or symlinked path, and never when imported", { timeout: 30_000 }, () => {
    // Node real-paths the main module but not process.argv[1], so a check
    // that compares the two runs nothing from such a path, and exits 0.
    const base = mkdtempSync(join(tmpdir(), "deploy-logos-link-"));
    const real = join(base, "real");
    const link = join(base, "link");
    try {
      for (const rel of ["scripts/deploy-logos.mjs", "scripts/logos.mjs", "web/src/logoSearch.js"]) {
        mkdirSync(dirname(join(real, rel)), { recursive: true });
        writeFileSync(join(real, rel), readFileSync(join(ROOT, rel)));
      }
      const called = join(base, "wrangler-called.txt");
      mkdirSync(join(real, "node_modules", "wrangler", "bin"), { recursive: true });
      writeFileSync(join(real, "node_modules", "wrangler", "package.json"), '{ "name": "wrangler", "type": "commonjs" }\n');
      writeFileSync(join(real, "node_modules", "wrangler", "bin", "wrangler.js"), `require("node:fs").appendFileSync(${JSON.stringify(called)}, "called\\n");\n`);
      writeFileSync(join(real, "importer.mjs"), 'await import("./scripts/deploy-logos.mjs");\nconsole.log("imported");\n');
      symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_(dry_run|with_code)$/i.test(k)));
      const run = (script, args) => spawnSync(process.execPath, [join(link, script), ...args], { cwd: link, encoding: "utf8", env });

      const bogus = run("scripts/deploy-logos.mjs", ["--bogus"]);
      expect(bogus.stdout.trim()).toBe(`FAIL: unknown option --bogus; ${USAGE}`);
      expect(bogus.status).toBe(1);

      // A run would refuse the option and exit 1 before "imported".
      const imported = run("importer.mjs", ["--bogus"]);
      expect(imported.stdout.trim()).toBe("imported");
      expect(imported.status).toBe(0);
      expect(existsSync(called)).toBe(false);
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

  it("has a usage line of concrete commands, each of which passes the option check", () => {
    expect(USAGE).not.toMatch(/[[\]<>]/);
    const commands = USAGE.replace(/^usage: /, "").split(/, or |, /);
    expect(commands).toEqual([
      "npm run deploy:logos",
      "npm run deploy:logos -- --dry-run",
      "npm run deploy:logos -- --with-code",
      "npm run deploy:logos -- --dry-run --with-code",
    ]);
    for (const command of commands) {
      const { argv } = npmArgs(command.split(" ").slice(3), {});
      expect(argv.every((a) => a === "--dry-run" || a === "--with-code"), command).toBe(true);
    }
  });
});

describe("commitMessage", () => {
  const c = (change, ...files) => files.map((f) => ({ path: `cahsfb-logos/${f}`, change }));
  const subject = (logos) => commitMessage(logos).split("\n")[0];

  it("names one kind of change by display name, with every path in the body", () => {
    expect(commitMessage(c("added", "St. John Bosco.png", "Mater Dei.png"))).toBe(
      "Add logos: Mater Dei, St. John Bosco\n\nadded: cahsfb-logos/Mater Dei.png\nadded: cahsfb-logos/St. John Bosco.png\n",
    );
    expect(subject(c("changed", "SICP.png"))).toBe("Update logos: SICP");
    expect(subject(c("removed", "Old.webp", "Older.svg"))).toBe("Remove logos: Old, Older");
  });

  it("counts mixed changes in the subject", () => {
    const logos = [...c("removed", "D.png"), ...c("added", "B.png", "A.png"), ...c("changed", "C.png")];
    expect(commitMessage(logos)).toBe(
      "Update logos (2 added, 1 changed, 1 removed)\n\nadded: cahsfb-logos/A.png\nadded: cahsfb-logos/B.png\nchanged: cahsfb-logos/C.png\nremoved: cahsfb-logos/D.png\n",
    );
    expect(subject([...c("added", "A.png"), ...c("removed", "B.png")])).toBe("Update logos (1 added, 1 removed)");
  });

  it("keeps the subject under 72 characters, listing names until they would not fit", () => {
    let files = [];
    try {
      files = readdirSync(join(ROOT, "cahsfb-logos"));
    } catch {
      // No logos folder in this checkout.
    }
    const names = [
      "Bishop Amat", "Buchanan", "Carlsbad", "Cathedral Catholic", "Centennial", "Central East", "Chaminade", "Clovis",
      "Corona Del Mar", "De La Salle", "Folsom", "Grant", "Huntington Beach", "Inglewood", "JSerra Catholic", "Junipero Serra",
      "Mater Dei", "Mission Hills", "Mission Viejo", "Norco", "Oak Ridge", "Orange Lutheran", "Pacifica", "Palos Verdes",
      "Pittsburg", "San Clemente", "Santa Margarita", "Servite", "SICP", "Sierra Canyon", "St. John Bosco", "Yorba Linda",
    ];
    const all = c("added", ...names.map((n) => `${n}.png`).reverse());
    const message = commitMessage(all);
    expect(subject(all)).toBe("Add logos: Bishop Amat, Buchanan, Carlsbad and 29 more");
    expect(message.split("\n").slice(2, -1)).toHaveLength(32);
    for (let n = 1; n <= 32; n++) expect(subject(all.slice(0, n)).length, String(n)).toBeLessThan(72);
    // The real folder too, whatever it holds by now.
    if (files.length > 0) expect(subject(c("added", ...files)).length).toBeLessThan(72);
    // One name too long for any subject: the count instead.
    expect(subject(c("added", `${"A".repeat(80)}.png`))).toBe("Add 1 logo");
    expect(subject(c("removed", `${"A".repeat(80)}.png`, `${"B".repeat(80)}.png`))).toBe("Remove 2 logos");
  });

  it("never carries a long dash or an attribution trailer", () => {
    const logos = c("added", `Saint Francis ${EN_DASH} Mountain View.png`, `Bishop ${EM_DASH} Amat.png`);
    const message = commitMessage(logos);
    expect(message.includes(EN_DASH) || message.includes(EM_DASH)).toBe(false);
    expect(subject(logos)).toBe("Add logos: Bishop - Amat, Saint Francis - Mountain View");
    expect(message).not.toMatch(/co-authored-by/i);
  });

  it("throws on nothing to commit or an unknown kind", () => {
    expect(() => commitMessage([])).toThrow(/no logo changes/);
    expect(() => commitMessage(c("renamed", "A.png"))).toThrow(/unknown change/);
  });
});

// `wrangler deployments list --json` entries.
const dep = (id, created_on, version_id, percentage = 100) => ({ id, source: "wrangler", annotations: { "workers/triggered_by": "deployment" }, versions: [{ version_id, percentage }], created_on });
const LIVE_VERSION = "d5bd4f42-a7f9-41bd-a561-37f2252ad336";
const PREVIOUS = dep("p", "2026-10-01T01:31:05.28347Z", "ca2ffe8c-1c6b-4f63-be76-88bcd0603735");
const CURRENT = dep("c", "2026-10-01T15:02:41.82172Z", LIVE_VERSION);

describe("liveVersion", () => {
  it("is the newest deployment's version, in any listing order", () => {
    expect(liveVersion([PREVIOUS, CURRENT])).toBe(LIVE_VERSION);
    expect(liveVersion([CURRENT, PREVIOUS])).toBe(LIVE_VERSION);
  });

  it("throws on no deployments, a split deployment or a bad date", () => {
    expect(() => liveVersion([])).toThrow(/no deployments/);
    expect(() => liveVersion(undefined)).toThrow(/no deployments/);
    expect(() => liveVersion([PREVIOUS, dep("n", "2026-10-01T16:00:00Z", LIVE_VERSION, 50)])).toThrow(/not one version at 100%/);
    expect(() => liveVersion([PREVIOUS, { ...CURRENT, versions: [] }])).toThrow(/not one version at 100%/);
    expect(() => liveVersion([{ ...CURRENT, created_on: "soon" }])).toThrow(/no created_on/);
  });
});

describe("liveCommit", () => {
  const SHA = "f899974e2ef419df4661ec42b8716e322669fb29";
  const view = (message) => ({ id: LIVE_VERSION, annotations: { "workers/message": message, "workers/triggered_by": "version_upload" } });

  it("reads the commit npm run deploy and deploy:logos write into the message", () => {
    expect(liveCommit(view(`commit ${SHA}`))).toBe(SHA);
    expect(liveCommit(view(`deploy:logos commit ${SHA}`))).toBe(SHA);
  });

  it("is null for a dirty deploy, a missing message, or no full sha", () => {
    expect(liveCommit(view(`commit ${SHA} dirty`))).toBeNull();
    expect(liveCommit({ id: LIVE_VERSION, annotations: { "workers/triggered_by": "version_upload" } })).toBeNull();
    expect(liveCommit({})).toBeNull();
    expect(liveCommit(undefined)).toBeNull();
    expect(liveCommit(view(`commit ${SHA.slice(0, 7)}`))).toBeNull();
    expect(liveCommit(view(`commit ${SHA.toUpperCase()}`))).toBeNull();
    expect(liveCommit(view(`commit ${SHA}0`))).toBeNull();
    expect(liveCommit(view("hs-admin rollback from ca2ffe8c"))).toBeNull();
  });
});

describe("codeFiles", () => {
  it("keeps what can change the deploy and drops logos, docs, tests, fixtures and Markdown", () => {
    const paths = [
      "src/api.ts", "web/src/App.tsx", "package.json", "wrangler.jsonc", "scripts/logos.mjs", "migrations/0006_x.sql", ".gitattributes",
      "cahsfb-logos/A.png", "docs/ca-focus-report.md", "docs/shot.png", "test/a.test.ts", "fixtures/x.json", "README.md", "web/NOTES.MD",
    ];
    expect(codeFiles(paths)).toEqual(["src/api.ts", "web/src/App.tsx", "package.json", "wrangler.jsonc", "scripts/logos.mjs", "migrations/0006_x.sql", ".gitattributes"]);
    expect(codeFiles([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The flow against a fake io

const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const NEW_VERSION = "11111111-2222-4333-8444-555555555555";
const SAFE = "2026-10-01T17:16:00Z";
// The asset server's content-type follows the url's extension.
const TYPE_BY_EXT = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml" };
const fakeLogo = (name, text, type = "image/png") => {
  const content = type === "image/webp" ? WEBP(text) : PNG(text);
  const hash = sha256(content);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const outExt = type === "image/webp" ? "webp" : "png";
  return { name, file: `${name}.png`, ext: "png", type, bytes: content.length, url: `/logos/${slug}.${hash.slice(0, 12)}.${outExt}`, link: name, path: `C:/repo/cahsfb-logos/${name}.png`, sha256: hash, content };
};
// Folsom is a WebP named .png, as it is in the real folder: served from a
// .webp url as image/webp.
const SAMPLES = [fakeLogo("Folsom", "fol", "image/webp"), fakeLogo("Mater Dei", "md"), fakeLogo("St. John Bosco", "sjb")];
const SCAN = { logos: SAMPLES.map(({ content, ...logo }) => logo), warnings: ['"Palos Verdes.png" is 8.0 MB, over the 5 MB guideline'], errors: [] };
const BYTES = new Map(SAMPLES.map((l) => [l.url, l.content]));
const INDEX = '<!doctype html><script type="module" crossorigin src="/assets/index-NEW123.js"></script>';
const OLD_INDEX = '<!doctype html><script type="module" crossorigin src="/assets/index-OLD999.js"></script>';
const BOARD = { from: "2026-09-24", to: "2026-10-29", runId: 80, pivotReady: true, ca: { "2026-10-02": 379, "2026-10-03": 41 }, natl: { "2026-10-02": 20 } };
const STATUS = Z("?? cahsfb-logos/St. John Bosco.png", " M cahsfb-logos/Mater Dei.png");
const NEW_DEPLOYMENT = dep("n", "2026-10-01T17:20:00.000Z", NEW_VERSION);
// Stand-in git blob ids: the same path always hashes the same.
const blobOf = (path) => createHash("sha1").update(`blob ${path}`).digest("hex");
const repoPaths = (scan) => scan.logos.map((l) => `cahsfb-logos/${l.file}`);

// A fake of every side effect deployLogos has. events records git and
// wrangler commands, builds, scans, fetches (by path) and sleeps in order;
// the fake clock only moves when the test or a sleep moves it.
function fakeIo(overrides = {}) {
  const opts = {
    now: SAFE,
    branch: "master",
    fetchExit: 0,
    behind: 0,
    unpushedFiles: [],
    status: STATUS,
    // `git ls-files` and the folder's names; null: every scanned logo.
    tracked: null,
    names: null,
    // `git ls-files -s` as { path: blob }; null: every scanned logo,
    // with the blob hash-object gives (diskBlobs overrides that).
    indexBlobs: null,
    diskBlobs: {},
    // `git ls-tree -r HEAD` as { path: blob }: none listed, so no changed
    // file is byte for byte HEAD's.
    headBlobs: {},
    whoamiExit: 0,
    accounts: [{ id: PERSONAL_ACCOUNT, name: "Aaronbernstein2005@gmail.com's Account" }],
    // The deployments list fails from the start.
    listExit: 0,
    liveMessage: `commit ${HEAD}`,
    knownCommits: [HEAD],
    liveDiff: [],
    // wrangler.jsonc in the checkout and at the live commit.
    wranglerText: WRANGLER_TEXT,
    liveWrangler: WRANGLER_TEXT,
    runs: [{ run_id: 80, status: "patch_done", started_at: "2026-10-01T14:00:03Z" }, { run_id: 79, status: "done" }],
    // /api/meta's finals list; undefined leaves the field out, as a worker
    // from before the finals check does.
    finals: undefined,
    meta: "ok",
    scan: SCAN,
    buildExit: 0,
    // An object, or a function of the io (verifyLogos runs twice).
    verify: { ok: true, problems: [] },
    commitExit: 0,
    pushExit: 0,
    deployExit: 0,
    // A failing deploy that still made the new version live, and a
    // deployments list that fails once a deploy was tried.
    deployLands: false,
    relistExit: 0,
    boardAfter: BOARD,
    liveBytes: (url) => BYTES.get(url),
    liveType: (url) => TYPE_BY_EXT[url.slice(url.lastIndexOf(".") + 1)],
    liveIndex: () => INDEX,
    onBuild: null,
    ...overrides,
  };
  let clock = Date.parse(opts.now);
  let head = HEAD;
  let unpushed = opts.unpushedFiles.length > 0 ? 1 : 0;
  // opts.status until a commit cleans the tree (a test may swap it mid-run).
  let porcelain = null;
  const staged = new Set();
  let deployed = false;
  let attempted = false;
  let landed = false;
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const failed = (stderr) => ({ status: 1, stdout: "", stderr });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const io = {
    opts,
    events: [],
    urls: [],
    inits: [],
    lines: [],
    message: null,
    root: "C:/repo",
    logosDir: "C:/repo/cahsfb-logos",
    distDir: "C:/repo/web/dist",
    // The paths the last hash-object call was given, and each reset's.
    hashed: null,
    resets: [],
    advance: (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
    git(args, { input } = {}) {
      const cmd = args.join(" ");
      io.events.push(`git ${cmd}`);
      if (cmd === "rev-parse --abbrev-ref HEAD") return ok(`${opts.branch}\n`);
      if (cmd === "fetch origin master") return opts.fetchExit ? failed("fatal: unable to access 'https://github.com/'") : ok();
      if (cmd === "rev-list --count HEAD..origin/master") return ok(`${opts.behind}\n`);
      if (cmd === "rev-list --count origin/master..HEAD") return ok(`${unpushed}\n`);
      if (cmd === "log --format= --name-only --no-renames -z origin/master..HEAD") return ok(Z(...opts.unpushedFiles));
      if (cmd === "status --porcelain=v1 -z --untracked-files=all") return ok(porcelain ?? opts.status);
      if (cmd === "ls-files -z -- cahsfb-logos") return ok(Z(...(opts.tracked ?? repoPaths(opts.scan))));
      if (cmd === "ls-files -s -z -- cahsfb-logos") {
        const blobs = opts.indexBlobs ?? Object.fromEntries(repoPaths(opts.scan).map((p) => [p, blobOf(p)]));
        return ok(Z(...Object.entries(blobs).map(([p, blob]) => `100644 ${blob} 0\t${p}`)));
      }
      if (cmd === "ls-tree -r -z HEAD -- cahsfb-logos") return ok(Z(...Object.entries(opts.headBlobs).map(([p, blob]) => `100644 blob ${blob}\t${p}`)));
      if (cmd === "hash-object --no-filters --stdin-paths") {
        // Each line is a quoted path; these quotes read as JSON strings.
        io.hashed = input.split("\n").filter(Boolean).map((line) => JSON.parse(line));
        return ok(io.hashed.map((p) => `${opts.diskBlobs[p] ?? blobOf(p)}\n`).join(""));
      }
      if (args[0] === "show" && args[1].endsWith(":wrangler.jsonc")) return ok(opts.liveWrangler);
      if (cmd === "rev-parse HEAD") return ok(`${head}\n`);
      if (args[0] === "cat-file") return opts.knownCommits.includes(args[2].replace("^{commit}", "")) ? ok() : failed("fatal: Not a valid object name");
      if (cmd === "diff --cached --name-only --no-renames -z") return ok(Z(...staged));
      if (args[0] === "diff" && args.at(-1) === "HEAD") return ok(Z(...opts.liveDiff));
      if (args[0] === "--literal-pathspecs" && (args[1] === "add" || args[1] === "rm")) {
        staged.add(args.at(-1));
        return ok();
      }
      if (args[0] === "--literal-pathspecs" && args[1] === "reset") {
        const paths = input.split("\0");
        io.resets.push(paths);
        for (const p of paths) staged.delete(p);
        return ok();
      }
      if (cmd === "commit -q -F -") {
        io.message = input;
        // A pre-commit hook says no; the index stays as it was.
        if (opts.commitExit) return failed("pre-commit hook rejected the commit");
        head = NEW_HEAD;
        unpushed += 1;
        porcelain = "";
        staged.clear();
        return ok();
      }
      if (cmd === "push origin master") {
        if (opts.pushExit) return failed(" ! [rejected]        master -> master (fetch first)");
        unpushed = 0;
        return ok();
      }
      throw new Error(`unexpected git ${cmd}`);
    },
    wrangler(args) {
      const cmd = args.join(" ");
      io.events.push(`wrangler ${cmd}`);
      if (cmd === "whoami --json") {
        return opts.whoamiExit ? failed("You are not authenticated.") : ok(JSON.stringify({ loggedIn: true, accounts: opts.accounts }));
      }
      if (cmd === "deployments list --json") {
        if (opts.listExit || (attempted && opts.relistExit)) return failed("X [ERROR] A request to the Cloudflare API failed.");
        return ok(JSON.stringify(landed ? [PREVIOUS, CURRENT, NEW_DEPLOYMENT] : [PREVIOUS, CURRENT]));
      }
      if (cmd === `versions view ${LIVE_VERSION} --json`) {
        const annotations = { "workers/triggered_by": "version_upload" };
        if (opts.liveMessage !== null) annotations["workers/message"] = opts.liveMessage;
        return ok(JSON.stringify({ id: LIVE_VERSION, annotations }));
      }
      if (args[0] === "deploy") {
        attempted = true;
        if (opts.deployExit) {
          // Uploaded and serving, then the triggers update failed.
          if (opts.deployLands) deployed = landed = true;
          return failed("X [ERROR] A request to the Cloudflare API failed.");
        }
        deployed = landed = true;
        return ok(`Uploaded hs-slate (9.81 sec)\nDeployed hs-slate triggers (1.02 sec)\nCurrent Version ID: ${NEW_VERSION}\n`);
      }
      throw new Error(`unexpected wrangler ${cmd}`);
    },
    build() {
      io.events.push("build");
      opts.onBuild?.(io);
      return opts.buildExit;
    },
    async fetch(url, init) {
      const u = new URL(url);
      io.events.push(`fetch ${u.pathname}`);
      io.urls.push(url);
      io.inits.push(init);
      if (u.pathname === "/api/meta") {
        if (opts.meta === "down") throw new TypeError("fetch failed");
        if (opts.meta === "500") return json({ error: "boom" }, 500);
        return json({ runs: opts.runs, ...(opts.finals === undefined ? {} : { finals: opts.finals }) });
      }
      if (u.pathname === "/api/dates") return json(deployed ? opts.boardAfter : BOARD);
      if (u.pathname.startsWith("/logos/")) {
        const bytes = opts.liveBytes(u.pathname, io);
        // Not there yet: the asset server's SPA fallback answers.
        if (!bytes) return new Response(OLD_INDEX, { headers: { "content-type": "text/html; charset=utf-8" } });
        return new Response(bytes, { headers: { "content-type": opts.liveType(u.pathname) } });
      }
      if (u.pathname === "/") return new Response(opts.liveIndex(io), { headers: { "content-type": "text/html; charset=utf-8" } });
      throw new Error(`unexpected fetch ${url}`);
    },
    readFile(path) {
      if (path.endsWith("wrangler.jsonc")) return Buffer.from(opts.wranglerText);
      if (path.endsWith("index.html")) return Buffer.from(INDEX);
      throw new Error(`unexpected read ${path}`);
    },
    readdir: () => opts.names ?? opts.scan.logos.map((l) => l.file),
    log: (line) => io.lines.push(line),
    sleep: async (ms) => {
      io.events.push(`sleep ${ms}`);
      clock += ms;
    },
    scanLogos(dir) {
      io.events.push(`scan ${dir}`);
      return opts.scan;
    },
    verifyLogos(logos, dir) {
      io.events.push(`verify ${dir}`);
      return typeof opts.verify === "function" ? opts.verify(io) : opts.verify;
    },
  };
  return io;
}

const SIDE_EFFECTS = /^(git --literal-pathspecs (add|rm|reset)|git commit|git push|wrangler deploy )/;
const sideEffects = (io) => io.events.filter((e) => SIDE_EFFECTS.test(e));
const deployCall = (sha) => `wrangler deploy --strict --message deploy:logos commit ${sha}`;
const triedDeploy = (io) => io.events.some((e) => e.startsWith("wrangler deploy "));
const refusal = (io) => io.lines.find((l) => l.startsWith("REFUSED:"));
// The live page serves the old build until a deploy goes out.
const indexAfterDeploy = (fake) => (triedDeploy(fake) ? INDEX : OLD_INDEX);

// Each expected event (an exact string, or a prefix ending in "*") appears
// after the previous one.
function expectInOrder(events, expected) {
  let from = 0;
  for (const want of expected) {
    const match = (e) => (want.endsWith("*") ? e.startsWith(want.slice(0, -1)) : e === want);
    const i = events.findIndex((e, j) => j >= from && match(e));
    expect(i, `${want} after event ${from} in:\n${events.join("\n")}`).toBeGreaterThanOrEqual(0);
    from = i + 1;
  }
}

describe("deployLogos refusals", () => {
  const cases = [
    ["the internship account", { accounts: [{ id: "f8f2de2f70d362be7b939027cb6a5c56", name: "snapback" }] }, /snapback \(f8f2de2f70d362be7b939027cb6a5c56\); deploy:logos only deploys when the personal account/],
    ["two accounts", { accounts: [{ id: PERSONAL_ACCOUNT, name: "personal" }, { id: "f8f2de2f70d362be7b939027cb6a5c56", name: "snapback" }] }, /is the only one/],
    ["not logged in", { whoamiExit: 1 }, /wrangler whoami failed \(exit 1\): You are not authenticated/],
    ["not on master", { branch: "logos-tab" }, /on branch logos-tab, not master/],
    ["git fetch failing", { fetchExit: 1 }, /git fetch origin master exited 1/],
    ["master behind origin", { behind: 2 }, /master is 2 commit\(s\) behind origin\/master; pull first/],
    ["unpushed code commits", { unpushedFiles: ["cahsfb-logos/A.png", "src/api.ts"] }, /1 unpushed commit\(s\) touch files outside cahsfb-logos\/: src\/api\.ts\.$/],
    ["dirty code files", { status: STATUS + Z(" M src/api.ts", "?? notes.txt") }, /changes outside cahsfb-logos\/: notes\.txt, src\/api\.ts\.$/],
    ["a merge conflict in the logos", { status: Z("UU cahsfb-logos/A.png") }, /merge conflict/],
    ["live code that differs", { liveDiff: ["src/engine.ts", "docs/x.md", "cahsfb-logos/A.png"] }, /code differs from the live version d5bd4f42-.* \(commit aaaaaaa\): src\/engine\.ts\.$/],
    ["an unknown live commit", { liveMessage: null }, /was not deployed by deploy:logos or npm run deploy, so its commit is unknown/],
    ["a dirty live deploy", { liveMessage: `commit ${HEAD} dirty` }, /was deployed with uncommitted changes \("dirty"\), so its commit is unknown/],
    ["a live commit missing locally", { knownCommits: [] }, /runs commit aaaaaaa, which is not in this clone/],
    ["what is live unreadable", { listExit: 1 }, /^REFUSED: could not tell what is live: wrangler deployments list exited 1/],
    ["inside a window", { now: "2026-10-01T19:30:00Z" }, /Inside the \* 19-20 \* \* THU window \(19:00-21:00 UTC\); it is Thu 2026-10-01 19:30 UTC\./],
    ["the 5 minutes before a window", { now: "2026-10-01T18:57:00Z" }, /Inside the 5 minutes before the \* 19-20 \* \* THU window/],
    ["a live run", { runs: [{ run_id: 81, status: "patch_active", started_at: "2026-10-01T14:00:03Z" }] }, /a run is active: run 81 patch_active started 2026-10-01T14:00:03Z/],
    ["/api/meta unreachable", { meta: "down" }, /could not read https:\/\/hs-slate\.aaronbernstein2005\.workers\.dev\/api\/meta \(fetch failed\)/],
    ["/api/meta failing", { meta: "500" }, /\/api\/meta \(HTTP 500\)/],
    ["a finals check running", { finals: [finalsRow({ id: 7, started_at: "2026-10-01T17:14:00Z" })] }, /^REFUSED: a finals check is running: check 7 started 2026-10-01T17:14:00Z\.$/],
    // A press running beside the check is not named: presses never refuse.
    ["a finals check running beside a Fetch final press", { finals: [finalsRow({ id: 9, kind: "fetch", contest_id: "a1b2", started_at: "2026-10-01T17:15:58Z" }), finalsRow({ id: 8, started_at: "2026-10-01T17:15:30Z" })] }, /^REFUSED: a finals check is running: check 8 started 2026-10-01T17:15:30Z\.$/],
    ["a finals field that is not a list", { finals: null }, /^REFUSED: could not read the finals checks in .*\/api\/meta \(the finals field is not a list\)/],
    [
      "changed files the build skips (another type, a subfolder, a dot file)",
      { status: Z(" M cahsfb-logos/Mater Dei.png", "?? cahsfb-logos/Bishop Amat.gif", "?? cahsfb-logos/old/Mater Dei original.png", "?? cahsfb-logos/._Folsom.png") },
      /not logos the site would serve: cahsfb-logos\/\._Folsom\.png, cahsfb-logos\/Bishop Amat\.gif, cahsfb-logos\/old\/Mater Dei original\.png\.$/,
    ],
    ["a changed file that is no longer an image", { status: Z(" M cahsfb-logos/notes.txt") }, /not logos the site would serve: cahsfb-logos\/notes\.txt\.$/],
  ];
  for (const [name, overrides, reason] of cases) {
    it(`refuses (exit 2) on ${name}, before building, committing, pushing or deploying`, async () => {
      const io = fakeIo(overrides);
      expect(await deployLogos([], io)).toBe(2);
      expect(refusal(io)).toMatch(reason);
      expect(sideEffects(io)).toEqual([]);
      expect(io.events).not.toContain("build");
      expect(io.lines.at(-1)).toBe("Nothing was committed or deployed.");
    });
  }

  it("says to move or delete files the build skips, and lets their removal through", async () => {
    const io = fakeIo({ status: Z("?? cahsfb-logos/Bishop Amat.gif") });
    expect(await deployLogos(["--dry-run"], io)).toBe(2);
    expect(io.lines).toContain(
      "Move or delete them: only png, jpg, jpeg, webp and svg images directly in cahsfb-logos/ ship, and deploy:logos commits only those.",
    );

    const removal = fakeIo({ status: Z(" D cahsfb-logos/notes.txt", "D  cahsfb-logos/old/x.png", "?? cahsfb-logos/St. John Bosco.png") });
    expect(await deployLogos([], removal)).toBe(0);
    expect(sideEffects(removal).slice(0, 3)).toEqual([
      "git --literal-pathspecs rm -q --cached --ignore-unmatch -- cahsfb-logos/notes.txt",
      "git --literal-pathspecs rm -q --cached --ignore-unmatch -- cahsfb-logos/old/x.png",
      "git --literal-pathspecs add -A -- cahsfb-logos/St. John Bosco.png",
    ]);
  });

  it("with --with-code, refuses inside a window the live crons still have, though HEAD moved it", async () => {
    // HEAD moves FRI 12-13 to 15-16; the live commit still fires at 12:00.
    const LIVE = "c".repeat(40);
    const moved = WRANGLER_TEXT.replace('"* 12-13 * * FRI"', '"* 15-16 * * FRI"');
    expect(moved).not.toBe(WRANGLER_TEXT);
    const overrides = { now: "2026-10-02T11:58:00Z", liveMessage: `commit ${LIVE}`, knownCommits: [LIVE], liveDiff: ["wrangler.jsonc"], wranglerText: moved };
    const io = fakeIo(overrides);
    expect(await deployLogos(["--with-code"], io)).toBe(2);
    expect(io.events).toContain(`git show ${LIVE}:wrangler.jsonc`);
    expect(refusal(io)).toContain("Inside the 5 minutes before the live version's * 12-13 * * FRI window (12:00-14:00 UTC)");
    // Live FRI 12-14, the daily 14-16 and HEAD's FRI 15-17 run together.
    expect(io.lines.join("\n")).toMatch(/Next safe time: Fri 2026-10-02 17:00 UTC/);

    // HEAD's own windows still count: at 16:30 Friday, past the daily window, HEAD's FRI 15-16 blocks.
    const later = fakeIo({ ...overrides, now: "2026-10-02T16:30:00Z" });
    expect(await deployLogos(["--with-code"], later)).toBe(2);
    expect(refusal(later)).toContain("Inside the * 15-16 * * FRI window (15:00-17:00 UTC)");

    // The live commit's file cannot be read: refused, not guessed.
    const missing = fakeIo(overrides);
    const git = missing.git;
    missing.git = (args, o) => (args[0] === "show" ? (git(args, o), { status: 128, stdout: "", stderr: "fatal: path 'wrangler.jsonc' does not exist" }) : git(args, o));
    expect(await deployLogos(["--with-code"], missing)).toBe(2);
    expect(refusal(missing)).toMatch(/could not read wrangler\.jsonc at the live commit ccccccc for its cron windows/);
  });

  it("with --with-code and an unknown live commit, says only this checkout's crons were checked", async () => {
    const io = fakeIo({ liveMessage: null });
    expect(await deployLogos(["--with-code", "--dry-run"], io)).toBe(0);
    expect(io.lines).toContain("NOTE: the live version's wrangler.jsonc is unknown, so only this checkout's cron windows are checked");
    expect(io.events.some((e) => e.startsWith("git show"))).toBe(false);
  });

  it("refuses inside a window with the next safe time, without asking /api/meta", async () => {
    const io = fakeIo({ now: "2026-10-01T19:30:00Z" });
    expect(await deployLogos([], io)).toBe(2);
    // The part in parentheses is this machine's local time.
    expect(io.lines.join("\n")).toMatch(/Next safe time: Thu 2026-10-01 21:00 UTC \([^)]+\), safe until Fri 2026-10-02 11:55 UTC\./);
    expect(io.events).not.toContain("fetch /api/meta");

    const friday = fakeIo({ now: "2026-10-02T12:30:00Z" });
    expect(await deployLogos([], friday)).toBe(2);
    expect(refusal(friday)).toContain("Inside the * 12-13 * * FRI window (12:00-14:00 UTC)");
    expect(friday.lines.join("\n")).toMatch(/Next safe time: Fri 2026-10-02 16:00 UTC \([^)]+\), safe until Sat 2026-10-03 13:55 UTC\./);
  });

  it("refuses inside a window, or with a run live, before the code gate: what to do first is wait", async () => {
    // Thursday 19:30 UTC, the THU window: the first ship (no message on the
    // live version), code that differs, a live commit not here, or what is
    // live unreadable all get the window and the next safe time, and only that.
    for (const overrides of [{ liveMessage: null }, { liveDiff: ["src/engine.ts"] }, { knownCommits: [] }, { listExit: 1 }]) {
      const io = fakeIo({ ...overrides, now: "2026-10-01T19:30:00Z" });
      expect(await deployLogos([], io), JSON.stringify(overrides)).toBe(2);
      expect(refusal(io)).toBe("REFUSED: Inside the * 19-20 * * THU window (19:00-21:00 UTC); it is Thu 2026-10-01 19:30 UTC.");
      expect(io.lines.at(-2)).toMatch(/^Next safe time: Thu 2026-10-01 21:00 UTC \([^)]+\), safe until Fri 2026-10-02 11:55 UTC\.$/);
      expect(io.lines.join("\n")).not.toMatch(/code differs|commit is unknown|not in this clone|could not tell|npm run deploy/);
      expect(io.events).not.toContain("fetch /api/meta");
      expect(sideEffects(io)).toEqual([]);
    }
    // 14:20, the daily patch window: refused for the window whatever runs.
    const patch = fakeIo({ now: "2026-10-01T14:20:00Z", liveMessage: null, runs: [{ run_id: 81, status: "patch_active", started_at: "2026-10-01T14:00:03Z" }] });
    expect(await deployLogos([], patch)).toBe(2);
    expect(refusal(patch)).toBe("REFUSED: Inside the * 14-15 * * * window (14:00-16:00 UTC); it is Thu 2026-10-01 14:20 UTC.");
    // Outside every window with a run live and code that differs: the run.
    const running = fakeIo({ liveDiff: ["src/engine.ts"], runs: [{ run_id: 82, status: "seeding", started_at: "2026-10-01T17:10:00Z" }] });
    expect(await deployLogos([], running)).toBe(2);
    expect(refusal(running)).toBe("REFUSED: a run is active: run 82 seeding started 2026-10-01T17:10:00Z.");
    expect(running.lines.join("\n")).not.toMatch(/code differs/);
  });

  it("refuses while a finals check runs, before the code gate, and deploys once it finished or died", async () => {
    // Thursday 17:16 UTC, two minutes into a check (the gates give the
    // hourly check no window, so only /api/meta can tell).
    const check = finalsRow({ id: 7, started_at: "2026-10-01T17:14:00Z", pages: 3, finals: 1 });
    const io = fakeIo({ finals: [check], liveDiff: ["src/engine.ts"] });
    expect(await deployLogos([], io)).toBe(2);
    expect(io.lines.slice(-3)).toEqual([
      "REFUSED: a finals check is running: check 7 started 2026-10-01T17:14:00Z.",
      "Run again once it finishes; checks take a minute or two.",
      "Nothing was committed or deployed.",
    ]);
    expect(io.lines.join("\n")).not.toMatch(/code differs/);
    expect(io.events).not.toContain("build");
    expect(sideEffects(io)).toEqual([]);
    // Finished, or still marked running 11 minutes on (one that died).
    for (const finals of [[{ ...check, status: "done", finished_at: "2026-10-01T17:15:30Z" }], [{ ...check, started_at: "2026-10-01T17:05:00Z" }]]) {
      const ok = fakeIo({ finals });
      expect(await deployLogos([], ok), JSON.stringify(finals)).toBe(0);
      expect(ok.lines).toContain("PASS: outside every cron window (safe until Thu 2026-10-01 18:55 UTC); no run or finals check active");
      expect(ok.events).toContain(deployCall(NEW_HEAD));
    }
  });

  it("sends code that is not live to npm run deploy:logos -- --with-code, and to npm run deploy only when that would record a clean commit", async () => {
    const both =
      "To ship this checkout's code along with the logos, run npm run deploy:logos -- --with-code; or deploy the code first with npm run deploy (the code deploy, which checks the cron windows and runs too).";
    const only = "To ship this checkout's code, run npm run deploy:logos -- --with-code (it commits any logo changes and ships the code with the logos).";
    // Advice to run npm run deploy itself (not deploy:logos), anywhere after
    // the reason (which may say npm run deploy records commits).
    const CODE_DEPLOY = /npm run deploy(?!:)/;
    const advice = (io) => io.lines.slice(io.lines.findIndex((l) => l.startsWith("REFUSED:")) + 1).join("\n");
    const causes = [{ liveMessage: null }, { liveDiff: ["src/engine.ts"] }, { knownCommits: [] }];
    for (const cause of causes) {
      const io = fakeIo({ ...cause, status: "" });
      expect(await deployLogos([], io), JSON.stringify(cause)).toBe(2);
      // The clock and runs passed first.
      expect(io.lines).toContain("PASS: outside every cron window (safe until Thu 2026-10-01 18:55 UTC); no run or finals check active");
      expect(io.lines.at(-2)).toBe(both);
      expect(io.events).not.toContain("build");
    }
    // Anything pending in cahsfb-logos/ (npm run deploy would ship it
    // uncommitted and be dirty), or a live version that already is dirty.
    const pending = [
      { status: STATUS },
      { status: Z("?? cahsfb-logos/St. John Bosco.png") },
      { status: Z(" D cahsfb-logos/Folsom.png") },
      { status: Z("AD cahsfb-logos/Late Add.png") },
      { status: Z("MM cahsfb-logos/Mater Dei.png"), headBlobs: { "cahsfb-logos/Mater Dei.png": blobOf("cahsfb-logos/Mater Dei.png") } },
    ];
    const cases = [...pending.flatMap((p) => causes.map((cause) => ({ ...cause, ...p }))), { liveMessage: `commit ${HEAD} dirty`, status: "" }, { liveMessage: `commit ${HEAD} dirty` }];
    for (const overrides of cases) {
      const io = fakeIo(overrides);
      expect(await deployLogos([], io), JSON.stringify(overrides)).toBe(2);
      expect(io.lines.at(-2), JSON.stringify(overrides)).toBe(only);
      expect(advice(io), JSON.stringify(overrides)).not.toMatch(CODE_DEPLOY);
    }

    // Unpushed code: the same rule.
    const unpushed = fakeIo({ unpushedFiles: ["src/api.ts"], status: "" });
    expect(await deployLogos([], unpushed)).toBe(2);
    expect(unpushed.lines.at(-2)).toBe(
      "Push them first (git push origin master); then npm run deploy:logos -- --with-code ships that code along with the logos, or npm run deploy (the code deploy, which checks the cron windows and runs too) deploys it first.",
    );
    // An uncommitted code file would make npm run deploy dirty too.
    for (const p of [...pending, { status: Z(" M src/x.ts") }]) {
      const io = fakeIo({ unpushedFiles: ["src/api.ts"], ...p });
      expect(await deployLogos([], io), JSON.stringify(p)).toBe(2);
      expect(refusal(io)).toBe("REFUSED: 1 unpushed commit(s) touch files outside cahsfb-logos/: src/api.ts.");
      expect(io.lines.at(-2)).toBe("Push them first (git push origin master); then run npm run deploy:logos -- --with-code (it commits any logo changes and ships that code with the logos).");
      expect(io.lines.join("\n")).not.toMatch(CODE_DEPLOY);
      expect(advice(io)).toMatch(/npm run deploy:logos -- --with-code/);
    }
  });

  it("asks /api/meta without the cache", async () => {
    const io = fakeIo({ meta: "500" });
    await deployLogos([], io);
    expect(io.inits.every((init) => init?.headers?.["cache-control"] === "no-cache")).toBe(true);
  });

  it("rejects an unknown option (exit 1) before doing anything", async () => {
    const io = fakeIo();
    expect(await deployLogos(["--force"], io)).toBe(1);
    expect(io.events).toEqual([]);
    expect(io.lines).toEqual([`FAIL: unknown option --force; ${USAGE}`]);
  });
});

describe("deployLogos", () => {
  it("builds, verifies, stages each path, commits, pushes, re-checks, snapshots the board, proves HEAD, deploys, verifies live and compares the board", async () => {
    const io = fakeIo();
    expect(await deployLogos([], io)).toBe(0);
    expectInOrder(io.events, [
      "wrangler whoami --json",
      "git fetch origin master",
      "git status --porcelain=v1 -z --untracked-files=all",
      "git ls-files -z -- cahsfb-logos",
      "wrangler versions view *",
      "fetch /api/meta",
      "scan C:/repo/cahsfb-logos",
      "build",
      "verify C:/repo/web/dist",
      // The folder looks to git as it did before the build.
      "git status --porcelain=v1 -z --untracked-files=all",
      "git ls-files -z -- cahsfb-logos",
      "git --literal-pathspecs add -A -- cahsfb-logos/Mater Dei.png",
      "git --literal-pathspecs add -A -- cahsfb-logos/St. John Bosco.png",
      "git diff --cached --name-only --no-renames -z",
      "git commit -q -F -",
      "git push origin master",
      "fetch /api/meta",
      "fetch /api/dates",
      // What ships is exactly HEAD's logos.
      "verify C:/repo/web/dist",
      "git ls-files -s -z -- cahsfb-logos",
      "git hash-object --no-filters --stdin-paths",
      deployCall(NEW_HEAD),
      `fetch ${SAMPLES[0].url}`,
      `fetch ${SAMPLES[1].url}`,
      `fetch ${SAMPLES[2].url}`,
      "fetch /",
      "fetch /api/dates",
    ]);
    // Logo changes to deploy: the live page is not consulted before.
    expect(io.events.filter((e) => e === "fetch /")).toHaveLength(1);
    expect(io.hashed).toEqual(["cahsfb-logos/Folsom.png", "cahsfb-logos/Mater Dei.png", "cahsfb-logos/St. John Bosco.png"]);
    expect(io.message).toBe("Update logos (1 added, 1 changed)\n\nadded: cahsfb-logos/St. John Bosco.png\nchanged: cahsfb-logos/Mater Dei.png\n");
    expect(io.urls.find((u) => u.includes("/api/dates"))).toBe("https://hs-slate.aaronbernstein2005.workers.dev/api/dates?from=2026-09-24&to=2026-10-29");
    expect(io.urls.find((u) => u.includes("/logos/"))).toMatch(/\?v=\d+$/);
    // The WebP named .png is checked at its .webp url.
    expect(SAMPLES[0].url).toMatch(/^\/logos\/folsom\.[0-9a-f]{12}\.webp$/);
    expect(io.events.filter((e) => e.startsWith("sleep"))).toEqual([]);
    expect(io.lines).toContain("PASS: the 3 logos in the build are exactly those in commit bbbbbbb");
    expect(io.lines).toContain("PASS: all 3 logo files are served byte for byte, and / serves /assets/index-NEW123.js");
    expect(io.lines).toContain("Board counts identical (2 dates, 420 California and 20 national games).");
    expect(io.lines).toContain(`DONE: commit bbbbbbb is live as version ${NEW_VERSION} with 3 logos.`);
    expect(io.lines.at(-1)).toBe('WARNING (again): "Palos Verdes.png" is 8.0 MB, over the 5 MB guideline');
  });

  it("checks every logo's live content-type against its sniffed type, not its extension", async () => {
    // A .webp url served as something else, then not served at all (the SPA fallback answers).
    const wrongType = fakeIo({ liveType: (url) => (url.endsWith(".webp") ? "application/octet-stream" : "image/png") });
    expect(await deployLogos([], wrongType)).toBe(3);
    expect(wrongType.lines.join("\n")).toContain(`${SAMPLES[0].url}: content-type application/octet-stream, expected image/webp`);
    expect(wrongType.lines.at(-1)).toMatch(/node scripts\/hs-admin\.mjs rollback/);

    const missing = fakeIo({ liveBytes: (url) => (url.endsWith(".webp") ? null : BYTES.get(url)) });
    expect(await deployLogos([], missing)).toBe(3);
    expect(missing.lines.join("\n")).toContain(`${SAMPLES[0].url}: content-type text/html, expected image/webp`);
    expect(missing.lines.join("\n")).not.toContain(SAMPLES[1].url);
  });

  it("stages a removal with rm --cached, so an already staged one cannot fail", async () => {
    const io = fakeIo({ status: Z("D  cahsfb-logos/Gone.png", " D cahsfb-logos/Old.png") });
    expect(await deployLogos([], io)).toBe(0);
    expect(sideEffects(io).slice(0, 2)).toEqual([
      "git --literal-pathspecs rm -q --cached --ignore-unmatch -- cahsfb-logos/Gone.png",
      "git --literal-pathspecs rm -q --cached --ignore-unmatch -- cahsfb-logos/Old.png",
    ]);
    expect(io.message.split("\n")[0]).toBe("Remove logos: Gone, Old");
  });

  it("only unstages a logo staged as new and then deleted: never committed, expected or listed", async () => {
    // AD, and a git mv whose new name was deleted (RD): HEAD has neither.
    const status = Z("AD cahsfb-logos/Late Add.png", "RD cahsfb-logos/Moved.png", "cahsfb-logos/Norco.png", "?? cahsfb-logos/St. John Bosco.png");
    const dry = fakeIo({ status });
    expect(await deployLogos(["--dry-run"], dry)).toBe(0);
    expect(sideEffects(dry)).toEqual([]);
    expect(dry.lines).toContain("  Update logos (1 added, 1 removed)");
    expect(dry.lines.join("\n")).not.toMatch(/Late Add|Moved/);

    const io = fakeIo({ status });
    expect(await deployLogos([], io)).toBe(0);
    expect(sideEffects(io)).toEqual([
      "git --literal-pathspecs reset -q --pathspec-from-file=- --pathspec-file-nul",
      "git --literal-pathspecs rm -q --cached --ignore-unmatch -- cahsfb-logos/Norco.png",
      "git --literal-pathspecs add -A -- cahsfb-logos/St. John Bosco.png",
      "git commit -q -F -",
      "git push origin master",
      deployCall(NEW_HEAD),
    ]);
    expect(io.resets).toEqual([["cahsfb-logos/Late Add.png", "cahsfb-logos/Moved.png"]]);
    expect(io.message).toBe("Update logos (1 added, 1 removed)\n\nadded: cahsfb-logos/St. John Bosco.png\nremoved: cahsfb-logos/Norco.png\n");
    expect(io.lines.join("\n")).not.toMatch(/Late Add|Moved/);

    // Nothing else changed: nothing to commit, so a redeploy of HEAD only
    // unstages it, and with HEAD live and served nothing is touched at all.
    const alone = { status: Z("AD cahsfb-logos/Late Add.png") };
    const redeploy = fakeIo({ ...alone, liveIndex: indexAfterDeploy });
    expect(await deployLogos([], redeploy)).toBe(0);
    expect(sideEffects(redeploy)).toEqual(["git --literal-pathspecs reset -q --pathspec-from-file=- --pathspec-file-nul", deployCall(HEAD)]);
    expect(redeploy.resets).toEqual([["cahsfb-logos/Late Add.png"]]);
    const nothing = fakeIo(alone);
    expect(await deployLogos([], nothing)).toBe(0);
    expect(sideEffects(nothing)).toEqual([]);
    expect(nothing.lines.at(-1)).toBe("Nothing new: commit aaaaaaa is already live.");
  });

  it("only unstages a changed logo whose file is byte for byte HEAD's: never committed, expected or listed", async () => {
    // MM back to HEAD's bytes, and an index deletion with the file kept.
    const status = Z("MM cahsfb-logos/Mater Dei.png", "D  cahsfb-logos/Folsom.png", "?? cahsfb-logos/Folsom.png", "?? cahsfb-logos/St. John Bosco.png");
    const headBlobs = Object.fromEntries(["cahsfb-logos/Folsom.png", "cahsfb-logos/Mater Dei.png"].map((p) => [p, blobOf(p)]));
    const dry = fakeIo({ status, headBlobs });
    expect(await deployLogos(["--dry-run"], dry)).toBe(0);
    expect(dry.lines.filter((l) => l.startsWith("  "))).toEqual(["  Add logos: St. John Bosco", "  ", "  added: cahsfb-logos/St. John Bosco.png"]);
    expect(dry.lines).toContain("PASS: master is up to date with origin; 0 unpushed logo commit(s), 1 logo change(s) to commit");
    expect(sideEffects(dry)).toEqual([]);

    const io = fakeIo({ status, headBlobs });
    expect(await deployLogos([], io)).toBe(0);
    expect(io.resets).toEqual([["cahsfb-logos/Folsom.png", "cahsfb-logos/Mater Dei.png"]]);
    expect(io.message).toBe("Add logos: St. John Bosco\n\nadded: cahsfb-logos/St. John Bosco.png\n");

    // Bytes that differ from HEAD's are a change, whatever the index says.
    const edited = fakeIo({ status, headBlobs, diskBlobs: { "cahsfb-logos/Mater Dei.png": "0".repeat(40) } });
    expect(await deployLogos(["--dry-run"], edited)).toBe(0);
    expect(edited.lines).toContain("  Update logos (1 added, 1 changed)");
    expect(edited.lines).toContain("  changed: cahsfb-logos/Mater Dei.png");
  });

  it("--with-code lets differing or unknown live code through, and says so", async () => {
    for (const overrides of [{ liveDiff: ["src/engine.ts"] }, { liveMessage: null }, { knownCommits: [] }]) {
      const io = fakeIo(overrides);
      expect(await deployLogos(["--with-code"], io), JSON.stringify(overrides)).toBe(0);
      expect(io.events).toContain(deployCall(NEW_HEAD));
      expect(io.lines.some((l) => l.startsWith("NOTE: --with-code: "))).toBe(true);
    }
  });

  it("does nothing (exit 0, no deploy) when no logo changed, HEAD is live and / serves this build", async () => {
    const io = fakeIo({ status: "" });
    expect(await deployLogos([], io)).toBe(0);
    expect(sideEffects(io)).toEqual([]);
    expectInOrder(io.events, ["build", "verify C:/repo/web/dist", "fetch /"]);
    expect(io.urls.find((u) => new URL(u).pathname === "/")).toMatch(/\?v=\d+$/);
    expect(io.lines.at(-1)).toBe("Nothing new: commit aaaaaaa is already live.");
  });

  it("deploys HEAD again when the live page is not this build (a stale web/dist went out as HEAD)", async () => {
    const io = fakeIo({ status: "", liveIndex: indexAfterDeploy });
    expect(await deployLogos([], io)).toBe(0);
    expect(sideEffects(io)).toEqual([deployCall(HEAD)]);
    expect(io.lines).toContain(
      "NOTE: commit aaaaaaa is live, but / serves /assets/index-OLD999.js and this build has /assets/index-NEW123.js; live differs from this build, so it deploys again",
    );
    expect(io.lines).toContain(`DONE: commit aaaaaaa is live as version ${NEW_VERSION} with 3 logos.`);

    // The live page cannot be read: deploying is the safe way to be sure.
    const unreadable = fakeIo({
      status: "",
      liveIndex: (fake) => {
        if (!triedDeploy(fake)) throw new TypeError("fetch failed");
        return INDEX;
      },
    });
    expect(await deployLogos([], unreadable)).toBe(0);
    expect(unreadable.lines).toContain("NOTE: could not read the live page: fetch failed");
    expect(sideEffects(unreadable)).toEqual([deployCall(HEAD)]);

    const dry = fakeIo({ status: "", liveIndex: indexAfterDeploy });
    expect(await deployLogos(["--dry-run"], dry)).toBe(0);
    expect(sideEffects(dry)).toEqual([]);
    expect(dry.lines).toContain("DRY RUN: would deploy commit aaaaaaa with 3 logos");
  });

  it("stops (exit 1) when web/dist/index.html names no index script", async () => {
    const io = fakeIo({ status: "" });
    io.readFile = (path) => (path.endsWith("index.html") ? Buffer.from("<!doctype html>") : Buffer.from(WRANGLER_TEXT));
    expect(await deployLogos([], io)).toBe(1);
    expect(io.lines).toContain("FAIL: web/dist/index.html names no /assets/index-*.js script");
    expect(sideEffects(io)).toEqual([]);
  });

  it("commits a case-only rename git status cannot see: the old name removed first, then the new one added", async () => {
    const scan = { ...SCAN, logos: SCAN.logos.map((l) => (l.name === "Mater Dei" ? { ...l, name: "MATER DEI", file: "MATER DEI.png" } : l)) };
    const tracked = ["cahsfb-logos/Folsom.png", "cahsfb-logos/Mater Dei.png", "cahsfb-logos/St. John Bosco.png"];
    const io = fakeIo({ status: "", scan, tracked });
    expect(await deployLogos([], io)).toBe(0);
    expect(sideEffects(io)).toEqual([
      "git --literal-pathspecs rm -q --cached --ignore-unmatch -- cahsfb-logos/Mater Dei.png",
      "git --literal-pathspecs add -A -- cahsfb-logos/MATER DEI.png",
      "git commit -q -F -",
      "git push origin master",
      deployCall(NEW_HEAD),
    ]);
    expect(io.message).toBe("Update logos (1 added, 1 removed)\n\nadded: cahsfb-logos/MATER DEI.png\nremoved: cahsfb-logos/Mater Dei.png\n");
  });

  it("pushes unpushed logo commits, then deploys HEAD without a new commit, proving HEAD first", async () => {
    const io = fakeIo({ status: "", unpushedFiles: ["cahsfb-logos/A.png", "cahsfb-logos/B.png"] });
    expect(await deployLogos([], io)).toBe(0);
    expect(sideEffects(io)).toEqual(["git push origin master", deployCall(HEAD)]);
    expectInOrder(io.events, ["git push origin master", "git ls-files -s -z -- cahsfb-logos", "git hash-object --no-filters --stdin-paths", deployCall(HEAD)]);
  });

  it("redeploys HEAD when only docs or tests changed since the live commit", async () => {
    const LIVE = "c".repeat(40);
    const io = fakeIo({ status: "", liveMessage: `commit ${LIVE}`, knownCommits: [LIVE], liveDiff: ["docs/logos.md", "test/x.test.ts"] });
    expect(await deployLogos([], io)).toBe(0);
    expect(sideEffects(io)).toEqual([deployCall(HEAD)]);
  });

  it("--dry-run checks and builds but never commits, pushes or deploys", async () => {
    const io = fakeIo();
    expect(await deployLogos(["--dry-run"], io)).toBe(0);
    expect(io.events).toContain("build");
    expect(sideEffects(io)).toEqual([]);
    expect(io.lines).toContain("  Update logos (1 added, 1 changed)");
    expect(io.lines).toContain("DRY RUN: would push to origin master");
    expect(io.lines.at(-1)).toBe("DRY RUN: nothing was committed, pushed or deployed.");
  });

  it("refuses after the push when a cron window opens during the build", async () => {
    // 18:40 is safe until 18:55; the build takes 20 minutes.
    const io = fakeIo({ now: "2026-10-01T18:40:00Z", onBuild: (fake) => fake.advance(20 * 60_000) });
    expect(await deployLogos([], io)).toBe(2);
    expectInOrder(io.events, ["git commit -q -F -", "git push origin master"]);
    expect(io.events.some((e) => e.startsWith("wrangler deploy "))).toBe(false);
    expect(refusal(io)).toContain("Inside the * 19-20 * * THU window (19:00-21:00 UTC)");
    expect(io.lines.join("\n")).toContain("Next safe time: Thu 2026-10-01 21:00 UTC");
    expect(io.lines.at(-1)).toBe("bbbbbbb is committed and pushed, not deployed; run npm run deploy:logos again at the next safe time.");
  });

  it("refuses after the push when a run starts during the build", async () => {
    const io = fakeIo({ onBuild: (fake) => (fake.opts.runs = [{ run_id: 82, status: "seeding", started_at: "2026-10-01T17:20:00Z" }]) });
    expect(await deployLogos([], io)).toBe(2);
    expect(refusal(io)).toMatch(/a run is active: run 82 seeding/);
    expect(io.events.some((e) => e.startsWith("wrangler deploy "))).toBe(false);
    expect(io.lines.at(-1)).toMatch(/committed and pushed, not deployed/);
  });

  it("refuses after the push when a finals check starts during the build", async () => {
    // The build takes a minute; a check starts 30 s into it.
    const io = fakeIo({
      onBuild: (fake) => {
        fake.advance(60_000);
        fake.opts.finals = [finalsRow({ id: 8, started_at: "2026-10-01T17:16:30Z" })];
      },
    });
    expect(await deployLogos([], io)).toBe(2);
    expectInOrder(io.events, ["git commit -q -F -", "git push origin master", "fetch /api/meta"]);
    expect(io.events.some((e) => e.startsWith("wrangler deploy "))).toBe(false);
    expect(io.lines.slice(-3)).toEqual([
      "REFUSED: a finals check is running: check 8 started 2026-10-01T17:16:30Z.",
      "Run again once it finishes; checks take a minute or two.",
      "bbbbbbb is committed and pushed, not deployed; run npm run deploy:logos again at the next safe time.",
    ]);
  });

  it("stops without committing when the working tree changes during the build", async () => {
    const io = fakeIo({ onBuild: (fake) => (fake.opts.status = STATUS + Z("?? cahsfb-logos/Late.png")) });
    expect(await deployLogos([], io)).toBe(1);
    expect(sideEffects(io)).toEqual([]);
    expect(io.lines).toContain("FAIL: the working tree changed during the build; run again");
  });

  it("re-reads git after the build even with no logo changes, so a file saved meanwhile never ships uncommitted", async () => {
    const LIVE = "c".repeat(40);
    const base = { status: "", liveMessage: `commit ${LIVE}`, knownCommits: [LIVE], liveDiff: ["README.md"] };
    const late = fakeIo({ ...base, onBuild: (fake) => (fake.opts.status = Z("?? cahsfb-logos/Late.png")) });
    expect(await deployLogos([], late)).toBe(1);
    expect(late.lines).toContain("FAIL: the working tree changed during the build; run again");
    expect(sideEffects(late)).toEqual([]);

    // A case-only rename made during the build changes nothing in git status.
    const renamed = fakeIo({ ...base, onBuild: (fake) => (fake.opts.names = ["Folsom.png", "mater dei.png", "St. John Bosco.png"]) });
    expect(await deployLogos([], renamed)).toBe(1);
    expect(renamed.lines).toContain("FAIL: the working tree changed during the build; run again");
    expect(sideEffects(renamed)).toEqual([]);
  });

  it("does not deploy (exit 1) when what would ship is not exactly HEAD's logos", async () => {
    const all = Object.fromEntries(repoPaths(SCAN).map((p) => [p, blobOf(p)]));
    const { "cahsfb-logos/St. John Bosco.png": _, ...withoutSjb } = all;
    const cases = [
      [{ indexBlobs: withoutSjb }, "cahsfb-logos/St. John Bosco.png is not committed"],
      [{ indexBlobs: { ...withoutSjb, "cahsfb-logos/st. john bosco.png": blobOf("x") } }, "cahsfb-logos/St. John Bosco.png is committed as cahsfb-logos/st. john bosco.png (rename it with git mv)"],
      [{ diskBlobs: { "cahsfb-logos/Folsom.png": "0".repeat(40) } }, "cahsfb-logos/Folsom.png differs from the committed file"],
      [
        { verify: (fake) => (fake.events.filter((e) => e.startsWith("verify")).length > 1 ? { ok: false, problems: ['"Mater Dei.png" changed after the scan; build again'] } : { ok: true, problems: [] }) },
        '"Mater Dei.png" changed after the scan; build again',
      ],
    ];
    for (const [overrides, problem] of cases) {
      const io = fakeIo(overrides);
      expect(await deployLogos([], io), problem).toBe(1);
      expect(triedDeploy(io), problem).toBe(false);
      expect(io.lines.find((l) => l.startsWith("FAIL: the build is not exactly the logos in commit bbbbbbb: ")), problem).toContain(problem);
      expect(io.lines.at(-1)).toBe("bbbbbbb is committed and pushed, not deployed; run again.");
    }

    // Nothing committed or pushed (a redeploy of HEAD): nothing done.
    const redeploy = fakeIo({ status: "", liveIndex: indexAfterDeploy, indexBlobs: withoutSjb });
    expect(await deployLogos([], redeploy)).toBe(1);
    expect(triedDeploy(redeploy)).toBe(false);
    expect(redeploy.lines.at(-1)).toBe("Nothing was committed or deployed.");
  });

  it("a failed commit (a hook says no) unstages the logos and stops (exit 1) without pushing", async () => {
    const io = fakeIo({ commitExit: 1 });
    expect(await deployLogos([], io)).toBe(1);
    expectInOrder(io.events, ["git commit -q -F -", "git --literal-pathspecs reset -q --pathspec-from-file=- --pathspec-file-nul"]);
    expect(io.events.some((e) => e === "git push origin master" || e.startsWith("wrangler deploy "))).toBe(false);
    expect(io.lines).toContain("FAIL: git commit exited 1: pre-commit hook rejected the commit");
    expect(io.lines.at(-1)).toBe("Nothing was committed or deployed.");
  });

  it("unstages and stops when the index holds more than the logo changes", async () => {
    const io = fakeIo();
    const git = io.git;
    io.git = (args, o) => (args.join(" ") === "diff --cached --name-only --no-renames -z" ? { status: 0, stdout: Z("cahsfb-logos/Mater Dei.png", "cahsfb-logos/St. John Bosco.png", "src/sneaky.ts"), stderr: "" } : git(args, o));
    expect(await deployLogos([], io)).toBe(1);
    expect(io.events).toContain("git --literal-pathspecs reset -q --pathspec-from-file=- --pathspec-file-nul");
    expect(io.events.some((e) => e.startsWith("git commit") || e.startsWith("wrangler deploy "))).toBe(false);
    expect(io.lines.join("\n")).toMatch(/not exactly the logo changes/);
  });

  it("a failed push returns 1 without deploying", async () => {
    const io = fakeIo({ pushExit: 1 });
    expect(await deployLogos([], io)).toBe(1);
    expect(io.events).toContain("git commit -q -F -");
    expect(io.events.some((e) => e.startsWith("wrangler deploy "))).toBe(false);
    expect(io.lines.at(-1)).toBe("bbbbbbb: committed locally, not pushed or deployed; run again.");
  });

  it("stops (exit 1) on scan errors, a failed build or a bad copy, before committing", async () => {
    const scanError = fakeIo({ scan: { logos: [], warnings: [], errors: ['"Huge.png" is 30.0 MB, over Cloudflare\'s 25 MB per-file limit'] } });
    expect(await deployLogos([], scanError)).toBe(1);
    expect(scanError.events).not.toContain("build");
    expect(scanError.lines).toContain('FAIL: "Huge.png" is 30.0 MB, over Cloudflare\'s 25 MB per-file limit');

    const buildFails = fakeIo({ buildExit: 1 });
    expect(await deployLogos([], buildFails)).toBe(1);
    expect(buildFails.lines).toContain("FAIL: vite build exited 1");

    const badCopy = fakeIo({ verify: { ok: false, problems: ['"Mater Dei.png": /logos/x.png in the build does not match the source byte for byte'] } });
    expect(await deployLogos([], badCopy)).toBe(1);
    for (const io of [scanError, buildFails, badCopy]) {
      expect(sideEffects(io)).toEqual([]);
      expect(io.lines.at(-1)).toBe("Nothing was committed or deployed.");
    }
  });

  it("a failed wrangler deploy that left the live version alone returns 1 after the push", async () => {
    const io = fakeIo({ deployExit: 1 });
    expect(await deployLogos([], io)).toBe(1);
    // It looks at what is live again before saying not deployed.
    expectInOrder(io.events, [deployCall(NEW_HEAD), "wrangler deployments list --json"]);
    expect(io.lines).toContain(`FAIL: wrangler deploy exited 1; ${LIVE_VERSION} is still the live version`);
    expect(io.events.some((e) => e.startsWith("fetch /logos/"))).toBe(false);
    expect(io.lines.at(-1)).toBe("bbbbbbb is committed and pushed, not deployed.");
  });

  it("a failed wrangler deploy whose new version went live anyway is checked and returns 3 with the rollback", async () => {
    const io = fakeIo({ deployExit: 1, deployLands: true });
    expect(await deployLogos([], io)).toBe(3);
    expectInOrder(io.events, [deployCall(NEW_HEAD), "wrangler deployments list --json", `fetch ${SAMPLES[0].url}`, "fetch /", "fetch /api/dates"]);
    const text = io.lines.join("\n");
    expect(text).toContain(`FAIL: wrangler deploy exited 1, but version ${NEW_VERSION} is live now (it was ${LIVE_VERSION}); checking it`);
    expect(text).toContain("PASS: all 3 logo files are served byte for byte");
    expect(text).toContain("Board counts identical");
    expect(text).not.toMatch(/not deployed/);
    expect(io.lines.at(-1)).toMatch(/^The deploy is live\. To go back: node scripts\/hs-admin\.mjs rollback/);

    // What is live cannot be read again: never "not deployed".
    const unknown = fakeIo({ deployExit: 1, relistExit: 1 });
    expect(await deployLogos([], unknown)).toBe(3);
    expect(unknown.lines.join("\n")).toMatch(/FAIL: wrangler deploy exited 1, and what is live could not be read again \(wrangler deployments list exited 1/);
    expect(unknown.lines.join("\n")).not.toMatch(/not deployed/);
    expect(unknown.lines.at(-1)).toMatch(/^If a new version went out, go back with: node scripts\/hs-admin\.mjs rollback/);
  });

  it("waits while new assets propagate, re-fetching only what is not live yet", async () => {
    const t0 = Date.parse(SAFE);
    const io = fakeIo({
      liveBytes: (url, fake) => (fake.now() - t0 >= 20_000 ? BYTES.get(url) : null),
      liveIndex: (fake) => (fake.now() - t0 >= 10_000 ? INDEX : OLD_INDEX),
    });
    expect(await deployLogos([], io)).toBe(0);
    expect(io.events.filter((e) => e === "sleep 10000")).toHaveLength(2);
    expect(io.events.filter((e) => e === `fetch ${SAMPLES[0].url}`)).toHaveLength(3);
    expect(io.events.filter((e) => e === `fetch ${SAMPLES[2].url}`)).toHaveLength(3);
    expect(io.events.filter((e) => e === "fetch /")).toHaveLength(2);
  });

  it("exits 3 with the rollback command when the live bytes never match within 3 minutes", async () => {
    const io = fakeIo({ liveBytes: () => PNG("something else") });
    expect(await deployLogos([], io)).toBe(3);
    expect(io.events).toContain(deployCall(NEW_HEAD));
    expect(io.events.filter((e) => e === "sleep 10000")).toHaveLength(18);
    expect(io.lines.join("\n")).toMatch(/FAIL: still not live after 3 minutes: .*differ from "Mater Dei\.png"/);
    expect(io.lines.at(-1)).toMatch(/node scripts\/hs-admin\.mjs rollback/);
    expect(io.events.filter((e) => e === "fetch /api/dates")).toHaveLength(1);
  });

  it("exits 3 when the board counts change across the deploy", async () => {
    const io = fakeIo({ boardAfter: { ...BOARD, ca: { ...BOARD.ca, "2026-10-02": 378 }, natl: { "2026-10-02": 20, "2026-10-04": 1 } } });
    expect(await deployLogos([], io)).toBe(3);
    expect(io.lines.join("\n")).toContain("FAIL: board counts changed: 2026-10-02 ca 379 -> 378, 2026-10-04 natl 0 -> 1");
    expect(io.lines.at(-1)).toMatch(/node scripts\/hs-admin\.mjs rollback/);
  });
});

// ---------------------------------------------------------------------------
// The commit and push step through the real git binary, in a temp repo
// with a bare remote. Only git is real; wrangler, the network, the build
// and the clock stay fake.

// A work repo with a bare origin in a temp folder, files committed and
// pushed as the starting point (with this repo's wrangler.jsonc, which the
// cron gate reads at the live commit). hooks: a hooks folder that is empty
// unless a test puts one in.
function tempRepo(files, config = []) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-logos-"));
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  const hooks = join(dir, "hooks");
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
    return r.stdout;
  };
  git(dir, "init", "-q", "--bare", "-b", "master", remote);
  git(dir, "init", "-q", "-b", "master", work);
  mkdirSync(hooks);
  for (const [key, value] of [
    ["user.name", "deploy-logos test"],
    ["user.email", "deploy-logos-test@example.com"],
    ["core.autocrlf", "false"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", hooks],
    ...config,
  ]) {
    git(work, "config", key, value);
  }
  git(work, "remote", "add", "origin", remote);
  const logosDir = join(work, "cahsfb-logos");
  mkdirSync(logosDir);
  const put = (rel, text) => {
    mkdirSync(dirname(join(work, rel)), { recursive: true });
    writeFileSync(join(work, rel), rel.endsWith(".png") ? PNG(text) : text);
  };
  for (const [rel, text] of Object.entries({ "wrangler.jsonc": WRANGLER_TEXT, ...files })) put(rel, text);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "initial");
  git(work, "push", "-q", "origin", "master");
  return { dir, remote, work, hooks, logosDir, git, put, initial: git(work, "rev-parse", "HEAD").trim() };
}

// The fake io with real git in repo, a scan of its folder good enough for
// the flow (hashes and urls), and a live site that serves what was scanned.
function realGitIo(repo) {
  const live = new Map();
  const scanDir = (d) => {
    const logos = readdirSync(d).sort().map((file, i) => {
      const bytes = readFileSync(join(d, file));
      const hash = sha256(bytes);
      const url = `/logos/${i}.${hash.slice(0, 12)}.png`;
      live.set(url, bytes);
      return { name: file.slice(0, file.lastIndexOf(".")), file, ext: "png", type: "image/png", bytes: bytes.length, url, link: file, path: join(d, file), sha256: hash };
    });
    return { logos, warnings: [], errors: [] };
  };
  const io = fakeIo({ liveMessage: `commit ${repo.initial}`, liveBytes: (url) => live.get(url) });
  return Object.assign(io, { root: repo.work, logosDir: repo.logosDir, git: gitRunner(repo.work), scanLogos: scanDir, readdir: (d) => readdirSync(d) });
}

describe("deployLogos with real git", () => {
  it("refuses over an unrelated file, then stages, commits and pushes exactly the logo paths", { timeout: 60_000 }, async () => {
    const repo = tempRepo({
      "cahsfb-logos/Keep.png": "keep",
      "cahsfb-logos/Change.png": "v1",
      "cahsfb-logos/Gone.png": "gone",
      "cahsfb-logos/Old Name.png": "renamed",
      "src/index.ts": "export {};\n",
    });
    const { dir, remote, work, logosDir, git, put, initial } = repo;
    try {
      put("cahsfb-logos/St. John Bosco.png", "sjb");
      put("cahsfb-logos/Change.png", "v2");
      unlinkSync(join(logosDir, "Gone.png"));
      git(work, "mv", "cahsfb-logos/Old Name.png", "cahsfb-logos/New Name.png");
      put("cahsfb-logos/A.B.C.png", "abc");
      git(work, "add", "cahsfb-logos/A.B.C.png");
      mkdirSync(join(work, "notes"));
      put("notes/todo.txt", "not a logo\n");

      const first = realGitIo(repo);
      expect(await deployLogos([], first)).toBe(2);
      expect(refusal(first)).toBe("REFUSED: the working tree has changes outside cahsfb-logos/: notes/todo.txt.");
      expect(git(work, "rev-parse", "HEAD").trim()).toBe(initial);
      expect(git(remote, "rev-parse", "master").trim()).toBe(initial);
      // The index is as the test left it: nothing staged by the refusal.
      expect(git(work, "diff", "--cached", "--name-only", "--no-renames").split("\n").filter(Boolean).sort()).toEqual([
        "cahsfb-logos/A.B.C.png",
        "cahsfb-logos/New Name.png",
        "cahsfb-logos/Old Name.png",
      ]);

      rmSync(join(work, "notes"), { recursive: true });
      const second = realGitIo(repo);
      expect(await deployLogos([], second)).toBe(0);
      const head = git(work, "rev-parse", "HEAD").trim();
      expect(head).not.toBe(initial);
      expect(git(work, "rev-parse", "HEAD~1").trim()).toBe(initial);
      expect(git(remote, "rev-parse", "master").trim()).toBe(head);
      const files = git(work, "show", "--name-status", "--no-renames", "--format=", "HEAD").trim().split("\n").map((l) => l.split("\t"));
      expect(files.sort()).toEqual([
        ["A", "cahsfb-logos/A.B.C.png"],
        ["A", "cahsfb-logos/New Name.png"],
        ["A", "cahsfb-logos/St. John Bosco.png"],
        ["D", "cahsfb-logos/Gone.png"],
        ["D", "cahsfb-logos/Old Name.png"],
        ["M", "cahsfb-logos/Change.png"],
      ]);
      expect(git(work, "log", "-1", "--format=%B").trim()).toBe(
        [
          "Update logos (3 added, 1 changed, 2 removed)",
          "",
          "added: cahsfb-logos/A.B.C.png",
          "added: cahsfb-logos/New Name.png",
          "added: cahsfb-logos/St. John Bosco.png",
          "changed: cahsfb-logos/Change.png",
          "removed: cahsfb-logos/Gone.png",
          "removed: cahsfb-logos/Old Name.png",
        ].join("\n"),
      );
      expect(git(work, "status", "--porcelain", "--untracked-files=all")).toBe("");
      // Real ls-files and hash-object agree that the build is HEAD's logos.
      expect(second.lines).toContain(`PASS: the 5 logos in the build are exactly those in commit ${head.slice(0, 7)}`);
      expect(second.events).toContain(deployCall(head));
      expect(second.lines).toContain(`DONE: commit ${head.slice(0, 7)} is live as version ${NEW_VERSION} with 5 logos.`);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("commits a case-only rename that core.ignorecase hides from git status", { timeout: 60_000 }, async () => {
    const repo = tempRepo({ "cahsfb-logos/Keep.png": "keep", "cahsfb-logos/Sicp.png": "sicp" }, [["core.ignorecase", "true"]]);
    const { dir, remote, work, logosDir, git } = repo;
    try {
      renameSync(join(logosDir, "Sicp.png"), join(logosDir, "SICP.png"));
      const io = realGitIo(repo);
      expect(await deployLogos([], io)).toBe(0);
      const head = git(work, "rev-parse", "HEAD").trim();
      expect(head).not.toBe(repo.initial);
      expect(git(remote, "rev-parse", "master").trim()).toBe(head);
      const files = git(work, "show", "--name-status", "--no-renames", "--format=", "HEAD").trim().split("\n").map((l) => l.split("\t"));
      expect(files.sort()).toEqual([
        ["A", "cahsfb-logos/SICP.png"],
        ["D", "cahsfb-logos/Sicp.png"],
      ]);
      expect(git(work, "ls-files", "--", "cahsfb-logos").trim().split("\n")).toEqual(["cahsfb-logos/Keep.png", "cahsfb-logos/SICP.png"]);
      expect(git(work, "log", "-1", "--format=%s").trim()).toBe("Update logos (1 added, 1 removed)");
      expect(io.lines).toContain(`PASS: the 2 logos in the build are exactly those in commit ${head.slice(0, 7)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("takes a logo git added and then deleted out of the index, committing only the real changes", { timeout: 60_000 }, async () => {
    const repo = tempRepo({ "cahsfb-logos/Keep.png": "keep" }, [["core.ignorecase", "true"]]);
    const { dir, remote, work, logosDir, git, put, initial } = repo;
    try {
      put("cahsfb-logos/Late Add.png", "late");
      git(work, "add", "--", "cahsfb-logos/Late Add.png");
      unlinkSync(join(logosDir, "Late Add.png"));
      const status = () => git(work, "status", "--porcelain=v1", "-z", "--untracked-files=all");
      expect(status()).toBe("AD cahsfb-logos/Late Add.png\0");

      // Alone it is no change: HEAD is live, so nothing new, and nothing touched.
      const alone = realGitIo(repo);
      expect(await deployLogos([], alone)).toBe(0);
      expect(alone.lines.at(-1)).toBe(`Nothing new: commit ${initial.slice(0, 7)} is already live.`);
      expect(git(work, "rev-parse", "HEAD").trim()).toBe(initial);
      expect(git(remote, "rev-parse", "master").trim()).toBe(initial);
      expect(status()).toBe("AD cahsfb-logos/Late Add.png\0");

      // With a real logo next to it, the commit holds only that one.
      put("cahsfb-logos/New.png", "new");
      const io = realGitIo(repo);
      expect(await deployLogos([], io)).toBe(0);
      const head = git(work, "rev-parse", "HEAD").trim();
      expect(git(work, "rev-parse", "HEAD~1").trim()).toBe(initial);
      expect(git(remote, "rev-parse", "master").trim()).toBe(head);
      expect(git(work, "show", "--name-status", "--no-renames", "--format=", "HEAD").trim()).toBe("A\tcahsfb-logos/New.png");
      expect(git(work, "log", "-1", "--format=%B").trim()).toBe("Add logos: New\n\nadded: cahsfb-logos/New.png");
      expect(git(work, "ls-files", "--", "cahsfb-logos").trim().split("\n")).toEqual(["cahsfb-logos/Keep.png", "cahsfb-logos/New.png"]);
      expect(status()).toBe("");
      expect(io.lines.join("\n")).not.toContain("Late Add");
      expect(io.events).toContain(deployCall(head));
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("commits only the removal when a logo was git mv'd and the new name deleted", { timeout: 60_000 }, async () => {
    const repo = tempRepo({ "cahsfb-logos/Keep.png": "keep", "cahsfb-logos/Norco.png": "norco" }, [["core.ignorecase", "true"]]);
    const { dir, remote, work, logosDir, git, initial } = repo;
    try {
      git(work, "mv", "cahsfb-logos/Norco.png", "cahsfb-logos/Moved.png");
      unlinkSync(join(logosDir, "Moved.png"));
      expect(git(work, "status", "--porcelain=v1", "-z", "--untracked-files=all")).toBe("RD cahsfb-logos/Moved.png\0cahsfb-logos/Norco.png\0");

      const io = realGitIo(repo);
      expect(await deployLogos([], io)).toBe(0);
      const head = git(work, "rev-parse", "HEAD").trim();
      expect(git(work, "rev-parse", "HEAD~1").trim()).toBe(initial);
      expect(git(remote, "rev-parse", "master").trim()).toBe(head);
      expect(git(work, "show", "--name-status", "--no-renames", "--format=", "HEAD").trim()).toBe("D\tcahsfb-logos/Norco.png");
      expect(git(work, "log", "-1", "--format=%B").trim()).toBe("Remove logos: Norco\n\nremoved: cahsfb-logos/Norco.png");
      expect(git(work, "ls-files", "--", "cahsfb-logos").trim()).toBe("cahsfb-logos/Keep.png");
      expect(git(work, "status", "--porcelain", "--untracked-files=all")).toBe("");
      expect(io.lines.join("\n")).not.toContain("Moved");
      expect(io.events).toContain(deployCall(head));
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("never commits a logo whose index state cancels out against HEAD: git rm --cached with the file kept, or MM back to the original bytes", { timeout: 120_000 }, async () => {
    const states = [
      ["git rm --cached", (repo) => repo.git(repo.work, "rm", "-q", "--cached", "--", "cahsfb-logos/A.png"), "D  cahsfb-logos/A.png\0?? cahsfb-logos/A.png\0"],
      [
        "MM",
        (repo) => {
          repo.put("cahsfb-logos/A.png", "edited");
          repo.git(repo.work, "add", "--", "cahsfb-logos/A.png");
          repo.put("cahsfb-logos/A.png", "a");
        },
        "MM cahsfb-logos/A.png\0",
      ],
    ];
    for (const [state, setup, porcelain] of states) {
      const repo = tempRepo({ "cahsfb-logos/A.png": "a", "cahsfb-logos/Keep.png": "keep" }, [["core.ignorecase", "true"]]);
      const { dir, remote, work, git, put, initial } = repo;
      try {
        setup(repo);
        const status = () => git(work, "status", "--porcelain=v1", "-z", "--untracked-files=all");
        expect(status(), state).toBe(porcelain);

        // Alone it is no change: HEAD is live, so nothing new, and nothing touched.
        const alone = realGitIo(repo);
        expect(await deployLogos([], alone), state).toBe(0);
        expect(alone.lines.at(-1), state).toBe(`Nothing new: commit ${initial.slice(0, 7)} is already live.`);
        expect(status(), state).toBe(porcelain);

        // Next to a real logo, the dry run and the commit hold only that one.
        put("cahsfb-logos/New.png", "new");
        const dry = realGitIo(repo);
        expect(await deployLogos(["--dry-run"], dry), state).toBe(0);
        expect(dry.lines.filter((l) => l.startsWith("  ")), state).toEqual(["  Add logos: New", "  ", "  added: cahsfb-logos/New.png"]);
        expect(dry.lines.join("\n"), state).not.toContain("A.png");

        const io = realGitIo(repo);
        expect(await deployLogos([], io), state).toBe(0);
        const head = git(work, "rev-parse", "HEAD").trim();
        expect(git(work, "rev-parse", "HEAD~1").trim(), state).toBe(initial);
        expect(git(remote, "rev-parse", "master").trim(), state).toBe(head);
        expect(git(work, "show", "--name-status", "--no-renames", "--format=", "HEAD").trim(), state).toBe("A\tcahsfb-logos/New.png");
        expect(git(work, "log", "-1", "--format=%B").trim(), state).toBe("Add logos: New\n\nadded: cahsfb-logos/New.png");
        // A.png is still HEAD's, and the index agrees again.
        expect(git(work, "rev-parse", "HEAD:cahsfb-logos/A.png"), state).toBe(git(work, "rev-parse", `${initial}:cahsfb-logos/A.png`));
        expect(status(), state).toBe("");
        expect(io.lines.join("\n"), state).not.toContain("A.png");
        expect(io.events, state).toContain(deployCall(head));
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  });

  it("will not deploy a logo git stored converted (autocrlf without the binary attribute)", { timeout: 60_000 }, async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg">\r\n<rect width="1" height="1"/>\r\n</svg>\r\n';
    // No .gitattributes: git stores the SVG with LF, the folder (and the deploy) has CRLF.
    const plain = tempRepo({ "cahsfb-logos/Keep.png": "keep" }, [["core.autocrlf", "true"]]);
    try {
      plain.put("cahsfb-logos/Crest.svg", svg);
      const io = realGitIo(plain);
      expect(await deployLogos([], io)).toBe(1);
      expect(io.lines.join("\n")).toContain("cahsfb-logos/Crest.svg differs from the committed file");
      expect(triedDeploy(io)).toBe(false);
    } finally {
      rmSync(plain.dir, { recursive: true, force: true, maxRetries: 3 });
    }
    // The repo's .gitattributes keeps the folder binary: the same file ships.
    const binary = tempRepo({ "cahsfb-logos/Keep.png": "keep", ".gitattributes": "cahsfb-logos/** binary\n" }, [["core.autocrlf", "true"]]);
    try {
      binary.put("cahsfb-logos/Crest.svg", svg);
      const io = realGitIo(binary);
      expect(await deployLogos([], io)).toBe(0);
      expect(io.lines.some((l) => l.startsWith("PASS: the 2 logos in the build are exactly those in commit "))).toBe(true);
    } finally {
      rmSync(binary.dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("leaves nothing staged when a pre-commit hook rejects the commit", { timeout: 60_000 }, async () => {
    const repo = tempRepo({ "cahsfb-logos/Keep.png": "keep" });
    const { dir, remote, work, hooks, git, put, initial } = repo;
    try {
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho no logos today >&2\nexit 1\n", { mode: 0o755 });
      put("cahsfb-logos/New.png", "new");
      const io = realGitIo(repo);
      expect(await deployLogos([], io)).toBe(1);
      expect(io.lines.join("\n")).toMatch(/FAIL: git commit exited 1: .*no logos today/);
      expect(io.lines.at(-1)).toBe("Nothing was committed or deployed.");
      expect(git(work, "diff", "--cached", "--name-only")).toBe("");
      expect(git(work, "status", "--porcelain", "--untracked-files=all")).toBe("?? cahsfb-logos/New.png\n");
      expect(git(work, "rev-parse", "HEAD").trim()).toBe(initial);
      expect(git(remote, "rev-parse", "master").trim()).toBe(initial);
      expect(triedDeploy(io)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
