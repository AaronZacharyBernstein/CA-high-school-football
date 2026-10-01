import { describe, expect, it } from "vitest";
import { rollback, rollbackTarget } from "../scripts/hs-admin.mjs";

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

  it("without a version, prints the live version and the target and rolls nothing back", async () => {
    const fake = io();
    expect(await rollback(undefined, fake)).toBe(2);
    expect(fake.calls).toEqual([]);
    expect(fake.lines.join("\n")).toContain(`live version:    ${LIVE}`);
    expect(fake.lines.join("\n")).toContain(`rollback target: ${BEFORE}`);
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

  it("rolls back to the named target and confirms it is active", async () => {
    const fake = io();
    expect(await rollback(BEFORE, fake)).toBe(0);
    expect(fake.calls).toEqual([{ version: BEFORE, message: `hs-admin rollback from ${LIVE}` }]);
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
