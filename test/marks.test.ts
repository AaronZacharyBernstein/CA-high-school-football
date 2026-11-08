import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FINAL_MARKS,
  Marks,
  POLL_MS,
  PREVIEW_MARKS,
  REQUEST_TIMEOUT_MS,
  type GameMark,
  type MarksConfig,
  type MarksEnv,
} from "../web/src/marks";

// The frontend's shared mark stores (web/src/marks.ts): optimistic writes
// that revert on failure, one write in flight per game, reads that never
// undo a newer write, and polling that runs only while the page is visible.
// One class serves both marks, so the whole suite runs for each: "Preview
// made" (/api/marks, the games' made field) and "Final made"
// (/api/final-marks, finalMade, whose polls also carry changed). The score
// changed flag has its own tests after them. The worker's endpoints have
// their own tests in engine.test.ts.

const D = "2026-10-02";
const A = "aaaaaaaa-0000-0000-0000-000000000001";
const B = "bbbbbbbb-0000-0000-0000-000000000002";

// One fetch the store made, answered by the test.
interface Call {
  url: string;
  init: RequestInit;
  answer: (status: number, body: unknown) => void;
  fail: (err?: unknown) => void;
}

function setup(config: MarksConfig) {
  const calls: Call[] = [];
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  const env: MarksEnv = {
    fetch: (url, init) =>
      new Promise<Response>((resolve, reject) => {
        // A minimal response: its body resolves in microtasks only.
        const answer = (status: number, body: unknown) =>
          resolve({ ok: status >= 200 && status < 300, status, json: async () => body } as Response);
        calls.push({ url, init, answer, fail: (err) => reject(err ?? new TypeError("Failed to fetch")) });
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    doc,
    win,
  };
  const marks = new Marks(env, config);
  const changes = vi.fn();
  marks.subscribe(changes);
  const puts = () => calls.filter((c) => c.init.method === "PUT");
  const gets = () => calls.filter((c) => c.init.method !== "PUT");
  const sent = (c: Call) => JSON.parse(String(c.init.body)) as { contestId: string; made: boolean };
  const hide = () => {
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  const show = () => {
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return { marks, calls, puts, gets, sent, changes, doc, win, hide, show };
}

// Lets every pending promise chain settle (no timer runs).
const settle = () => vi.advanceTimersByTimeAsync(0);
const ok = (id: string, made: boolean, changed = false) => ({
  contestId: id,
  made,
  updatedAt: "2026-10-01T12:00:00.000Z",
  changed,
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const STORES = [
  { name: "Preview made", config: PREVIEW_MARKS, endpoint: "/api/marks", field: "made" },
  { name: "Final made", config: FINAL_MARKS, endpoint: "/api/final-marks", field: "finalMade" },
] as const;

describe.each(STORES)("$name marks", ({ config, endpoint, field }) => {
  const make = () => setup(config);
  // A /api/games game carrying this store's mark.
  const mark = (id: string, made?: boolean): GameMark => ({ contestId: id, ...(made === undefined ? {} : { [field]: made }) });
  // A poll's answer: the date's checked and cleared games (and, for final
  // marks, its changed ones, none here).
  const marksOn = (made: string[], unmade: string[] = [], date: string | null = D) => ({
    date,
    made,
    unmade,
    ...(config.changedField ? { changed: [] } : {}),
  });
  const dateOf = (c: Call) => new URL(c.url, "http://x").searchParams.get("date");

  describe("writes", () => {
    it("flips the box at once and keeps it when the write lands", async () => {
      const t = make();
      t.marks.set(A, true);
      // Before any network answer.
      expect(t.marks.isMade(A)).toBe(true);
      expect(t.changes).toHaveBeenCalled();
      const [put] = t.puts();
      expect(put.url).toBe(endpoint);
      expect(new Headers(put.init.headers).get("content-type")).toBe("application/json");
      expect(t.sent(put)).toEqual({ contestId: A, made: true });
      put.answer(200, ok(A, true));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
      expect(t.marks.failure()).toBeNull();
    });

    it("sends an explicit state, never a toggle: unchecking sends made false", async () => {
      const t = make();
      t.marks.ingest([mark(A, true)], t.marks.readStamp());
      t.marks.set(A, false);
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.sent(t.puts()[0])).toEqual({ contestId: A, made: false });
      t.puts()[0].answer(200, ok(A, false));
      await settle();
      expect(t.marks.isMade(A)).toBe(false);
    });

    for (const [what, fail] of [
      ["an HTTP error", (c: Call) => c.answer(500, { error: "boom" })],
      ["an unknown game (404)", (c: Call) => c.answer(404, { error: "unknown contestId" })],
      ["a network error", (c: Call) => c.fail()],
      ["an answer for another game", (c: Call) => c.answer(200, ok(B, true))],
    ] as const) {
      it(`reverts the box and reports the failure on ${what}`, async () => {
        const t = make();
        t.marks.set(A, true);
        expect(t.marks.isMade(A)).toBe(true);
        fail(t.puts()[0]);
        await settle();
        expect(t.marks.isMade(A)).toBe(false);
        expect(t.marks.failure()).toMatchObject({ contestId: A, made: true, seq: 1 });
      });
    }

    it("reverts to the state it had before, a checked box included", async () => {
      const t = make();
      t.marks.ingest([mark(A, true)], t.marks.readStamp());
      t.marks.set(A, false);
      expect(t.marks.isMade(A)).toBe(false);
      t.puts()[0].answer(503, null);
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
      expect(t.marks.failure()).toMatchObject({ contestId: A, made: false });
    });

    it("reverts a write that never answers once the timeout passes", async () => {
      const t = make();
      t.marks.set(A, true);
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
      expect(t.marks.isMade(A)).toBe(true);
      expect(t.marks.failure()).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.marks.failure()).toMatchObject({ contestId: A });
      expect(t.puts()[0].init.signal?.aborted).toBe(true);
    });

    it("keeps one write in flight per game and ends on the last click", async () => {
      const t = make();
      t.marks.set(A, true);
      t.marks.set(A, false);
      t.marks.set(A, true);
      t.marks.set(A, false);
      // The box follows every click; the network sees one write so far.
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.puts()).toHaveLength(1);
      t.puts()[0].answer(200, ok(A, true));
      await settle();
      // The landed write does not flip the box back; the newest state goes out.
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.puts()).toHaveLength(2);
      expect(t.sent(t.puts()[1])).toEqual({ contestId: A, made: false });
      t.puts()[1].answer(200, ok(A, false));
      await settle();
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.puts()).toHaveLength(2);
      expect(t.marks.failure()).toBeNull();
    });

    it("sends nothing more when the clicks end where the write in flight started", async () => {
      const t = make();
      t.marks.set(A, true);
      t.marks.set(A, false);
      t.marks.set(A, true);
      t.puts()[0].answer(200, ok(A, true));
      await settle();
      expect(t.puts()).toHaveLength(1);
      expect(t.marks.isMade(A)).toBe(true);
    });

    it("sends the newest click even when the write before it failed, and reports nothing", async () => {
      const t = make();
      t.marks.set(A, true);
      t.marks.set(A, false);
      t.puts()[0].fail();
      await settle();
      expect(t.sent(t.puts()[1])).toEqual({ contestId: A, made: false });
      t.puts()[1].answer(200, ok(A, false));
      await settle();
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.marks.failure()).toBeNull();
    });

    it("writes different games independently", async () => {
      const t = make();
      t.marks.set(A, true);
      t.marks.set(B, true);
      expect(t.puts().map((c) => t.sent(c).contestId)).toEqual([A, B]);
      t.puts()[1].answer(200, ok(B, true));
      t.puts()[0].answer(500, null);
      await settle();
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.marks.isMade(B)).toBe(true);
    });

    it("retires a game's error on its next click, and clears only the error it was asked to", async () => {
      const t = make();
      t.marks.set(A, true);
      t.puts()[0].answer(500, null);
      await settle();
      const first = t.marks.failure()!;
      t.marks.clearFailure(first.seq + 1);
      expect(t.marks.failure()).toBe(first);
      t.marks.set(A, true);
      expect(t.marks.failure()).toBeNull();
      t.puts()[1].answer(500, null);
      await settle();
      expect(t.marks.failure()!.seq).toBe(first.seq + 1);
      t.marks.clearFailure(first.seq + 1);
      expect(t.marks.failure()).toBeNull();
    });
  });

  describe("reads", () => {
    it("takes each game's mark from a /api/games response, leaving a missing field alone", () => {
      const t = make();
      t.marks.ingest([mark(A, true), mark(B, false)], t.marks.readStamp());
      expect(t.marks.isMade(A)).toBe(true);
      expect(t.marks.isMade(B)).toBe(false);
      // A worker from before the mark sends no such field.
      t.marks.ingest([mark(A)], t.marks.readStamp());
      expect(t.marks.isMade(A)).toBe(true);
      expect(t.marks.isMade("never-seen")).toBe(false);
    });

    it("reads only its own mark's field from a /api/games game", () => {
      const t = make();
      const other = field === "made" ? "finalMade" : "made";
      t.marks.ingest([{ contestId: A, [other]: true }], t.marks.readStamp());
      expect(t.marks.isMade(A)).toBe(false);
      t.marks.ingest([{ contestId: A, [field]: true, [other]: false }], t.marks.readStamp());
      expect(t.marks.isMade(A)).toBe(true);
    });

    it("never lets an older read replace a newer one", () => {
      const t = make();
      const older = t.marks.readStamp();
      const newer = t.marks.readStamp();
      t.marks.ingest([mark(A, true)], newer);
      t.marks.ingest([mark(A, false)], older);
      expect(t.marks.isMade(A)).toBe(true);
    });

    it("a poll applies other people's checks and clears for the date, and tells subscribers", async () => {
      const t = make();
      t.marks.ingest([mark(A, false), mark(B, false)], t.marks.readStamp());
      const stop = t.marks.watch(D);
      expect(t.gets()[0].url).toBe(`${endpoint}?date=${D}`);
      expect(t.gets()[0].init.cache).toBe("no-store");
      t.changes.mockClear();
      t.gets()[0].answer(200, marksOn([A, B]));
      await settle();
      expect([t.marks.isMade(A), t.marks.isMade(B)]).toEqual([true, true]);
      expect(t.changes).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      t.gets()[1].answer(200, marksOn([B], [A]));
      await settle();
      expect([t.marks.isMade(A), t.marks.isMade(B)]).toEqual([false, true]);
      stop();
    });

    it("leaves a game the poll does not mention as it was (moved to another date, or another date's game)", async () => {
      const t = make();
      // A is checked and listed on D, but a sweep has since moved it to
      // another date, so D's poll no longer mentions it. B is a game of
      // another date entirely.
      t.marks.ingest([mark(A, true), mark(B, true)], t.marks.readStamp());
      t.marks.watch(D);
      t.gets()[0].answer(200, marksOn([], []));
      await settle();
      expect([t.marks.isMade(A), t.marks.isMade(B)]).toEqual([true, true]);
      // Re-checking it sticks across the next polls.
      t.marks.set(A, true);
      t.puts()[0].answer(200, ok(A, true));
      await settle();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      t.gets()[1].answer(200, marksOn([], []));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
    });

    it("a poll that started before a write landed cannot undo it", async () => {
      const t = make();
      t.marks.ingest([mark(A, false)], t.marks.readStamp());
      t.marks.watch(D);
      const poll = t.gets()[0];
      t.marks.set(A, true);
      t.puts()[0].answer(200, ok(A, true));
      await settle();
      // The poll was answered from the database before the write.
      poll.answer(200, marksOn([], [A]));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
      // The next poll, started after the write, is believed.
      await vi.advanceTimersByTimeAsync(POLL_MS);
      t.gets()[1].answer(200, marksOn([], [A]));
      await settle();
      expect(t.marks.isMade(A)).toBe(false);
    });

    it("a poll started while a write is out cannot undo it either: the write ranks from when it lands", async () => {
      const t = make();
      t.marks.ingest([mark(A, false)], t.marks.readStamp());
      t.marks.watch(D);
      t.gets()[0].answer(200, marksOn([], [A]));
      await settle();
      t.marks.set(A, true);
      // A focus poll goes out after the write was sent and is answered first,
      // from before the write committed.
      t.win.dispatchEvent(new Event("focus"));
      t.gets()[1].answer(200, marksOn([], [A]));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
      t.puts()[0].answer(200, ok(A, true));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
    });

    it("a poll answered while a write is out leaves the clicked state showing", async () => {
      const t = make();
      t.marks.ingest([mark(A, false)], t.marks.readStamp());
      t.marks.watch(D);
      t.marks.set(A, true);
      t.gets()[0].answer(200, marksOn([], [A]));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
      // The write fails: back to what the server last said, and subscribers hear it.
      t.changes.mockClear();
      t.puts()[0].answer(500, null);
      await settle();
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.changes).toHaveBeenCalled();
    });

    it("ignores a malformed or failed poll", async () => {
      const t = make();
      t.marks.ingest([mark(A, true)], t.marks.readStamp());
      t.marks.watch(D);
      const bad: [number, unknown][] = [
        [200, marksOn([], [A], "2026-10-03")],
        [200, { ...marksOn([], [A]), made: "nope" }],
        [200, { ...marksOn([], [A]), unmade: [A, 7] }],
        [200, { date: D, made: [], ...(config.changedField ? { changed: [] } : {}) }],
        [500, marksOn([], [A])],
        // Final marks: a poll without its changed list, or a bad one.
        ...(config.changedField
          ? ([
              [200, { date: D, made: [], unmade: [A] }],
              [200, { date: D, made: [], unmade: [A], changed: "none" }],
              [200, { date: D, made: [], unmade: [A], changed: [null] }],
            ] as [number, unknown][])
          : []),
      ];
      for (const [i, [status, body]] of bad.entries()) {
        t.gets()[i].answer(status, body);
        await settle();
        await vi.advanceTimersByTimeAsync(POLL_MS);
      }
      t.gets()[bad.length].fail();
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
    });
  });

  describe("polling", () => {
    it("polls about every 20 seconds, and gives up on a request before the next poll is due", () => {
      expect(POLL_MS).toBe(20_000);
      expect(REQUEST_TIMEOUT_MS).toBeLessThan(POLL_MS);
    });

    it("polls a watched date at once, then every POLL_MS while visible", async () => {
      const t = make();
      t.marks.watch(D);
      expect(t.gets()).toHaveLength(1);
      t.gets()[0].answer(200, marksOn([]));
      await vi.advanceTimersByTimeAsync(POLL_MS - 1);
      expect(t.gets()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.gets()).toHaveLength(2);
      t.gets()[1].answer(200, marksOn([]));
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(t.gets()).toHaveLength(3);
    });

    it("stops while the page is hidden and polls at once when it shows again", async () => {
      const t = make();
      t.marks.watch(D);
      t.gets()[0].answer(200, marksOn([]));
      await settle();
      t.hide();
      await vi.advanceTimersByTimeAsync(10 * POLL_MS);
      expect(t.gets()).toHaveLength(1);
      t.show();
      expect(t.gets()).toHaveLength(2);
      t.gets()[1].answer(200, marksOn([]));
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(t.gets()).toHaveLength(3);
    });

    it("does not poll a date watched while hidden until the page shows", async () => {
      const t = make();
      t.hide();
      t.marks.watch(D);
      await vi.advanceTimersByTimeAsync(5 * POLL_MS);
      expect(t.gets()).toHaveLength(0);
      t.show();
      expect(t.gets()).toHaveLength(1);
    });

    it("polls at once when the window regains focus, restarting the cadence", async () => {
      const t = make();
      t.marks.watch(D);
      t.gets()[0].answer(200, marksOn([]));
      await vi.advanceTimersByTimeAsync(POLL_MS / 2);
      t.win.dispatchEvent(new Event("focus"));
      expect(t.gets()).toHaveLength(2);
      t.gets()[1].answer(200, marksOn([]));
      // The next poll comes a full POLL_MS after the focus, not at the old tick.
      await vi.advanceTimersByTimeAsync(POLL_MS - 1);
      expect(t.gets()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.gets()).toHaveLength(3);
    });

    it("never stacks a second poll for a date while one is out", async () => {
      const t = make();
      const stop = t.marks.watch(D);
      stop();
      // Watched again while the first poll is still out: no second request.
      t.marks.watch(D);
      expect(t.gets()).toHaveLength(1);
      // It times out; the next tick polls again.
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(t.gets()).toHaveLength(2);
    });

    it("showing the page again or refocusing replaces a poll still out from before", async () => {
      const t = make();
      t.marks.ingest([mark(A, false)], t.marks.readStamp());
      t.marks.watch(D);
      const stuck = t.gets()[0];
      t.hide();
      t.show();
      expect(t.gets()).toHaveLength(2);
      expect(stuck.init.signal?.aborted).toBe(true);
      t.gets()[1].answer(200, marksOn([A]));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
      // The same on focus, and a late answer to the replaced poll changes nothing.
      t.win.dispatchEvent(new Event("focus"));
      const replaced = t.gets()[2];
      t.win.dispatchEvent(new Event("focus"));
      expect(t.gets()).toHaveLength(4);
      expect(replaced.init.signal?.aborted).toBe(true);
      replaced.answer(200, marksOn([], [A]));
      t.gets()[3].answer(200, marksOn([A]));
      await settle();
      expect(t.marks.isMade(A)).toBe(true);
    });

    it("polls each watched date once per round, and stops when nothing is watched", async () => {
      const t = make();
      const stop1 = t.marks.watch(D);
      const stop2 = t.marks.watch(D);
      const stop3 = t.marks.watch("2026-10-03");
      expect(t.gets().map((c) => c.url)).toEqual([`${endpoint}?date=${D}`, `${endpoint}?date=2026-10-03`]);
      for (const c of t.gets()) c.answer(200, marksOn([], [], dateOf(c)));
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(t.gets()).toHaveLength(4);
      for (const c of t.gets().slice(2)) c.answer(200, marksOn([], [], dateOf(c)));
      stop3();
      stop1();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(t.gets().slice(4).map((c) => c.url)).toEqual([`${endpoint}?date=${D}`]);
      t.gets()[4].answer(200, marksOn([]));
      stop2();
      // Calling an unwatch twice is harmless.
      stop2();
      await vi.advanceTimersByTimeAsync(5 * POLL_MS);
      expect(t.gets()).toHaveLength(5);
      // Nothing watched: showing the page polls nothing.
      t.hide();
      t.show();
      expect(t.gets()).toHaveLength(5);
    });

    it("stops everything once disposed", async () => {
      const t = make();
      t.marks.watch(D);
      t.gets()[0].answer(200, marksOn([]));
      await settle();
      t.marks.dispose();
      t.win.dispatchEvent(new Event("focus"));
      t.show();
      await vi.advanceTimersByTimeAsync(5 * POLL_MS);
      expect(t.gets()).toHaveLength(1);
    });
  });
});

// "score changed" (Aaron's addition, 2026-11-07): the badge shows while a
// game's Final made box is checked over a final that changed since. The
// server clears it only when the box is unchecked and checked again
// (final_marks.updated_at moves only when made does); a click here clears it
// at once, since a click always does one or the other.
describe("the Final made store's score changed flag", () => {
  const final = (id: string, finalMade?: boolean, finalChanged?: boolean): GameMark => ({ contestId: id, finalMade, finalChanged });
  const poll = (made: string[], unmade: string[], changed: string[]) => ({ date: D, made, unmade, changed });
  const badge = (t: ReturnType<typeof setup>, id: string) => t.marks.isMade(id) && t.marks.isChanged(id);

  // Spec 2026-11-08: a check names the score its page showed, so the server
  // can flag a graphic made from an out-of-date page.
  const body = (c: { init: RequestInit }) => JSON.parse(String(c.init.body)) as Record<string, unknown>;

  it("a check sends the score its page showed; an uncheck, a box with no score, and Preview made send none", async () => {
    const t = setup(FINAL_MARKS);
    t.marks.set(A, true, { away: 14, home: 21 });
    expect(body(t.puts()[0])).toEqual({ contestId: A, made: true, shown: { away: 14, home: 21 } });
    t.puts()[0].answer(200, ok(A, true));
    await settle();
    t.marks.set(A, false, { away: 14, home: 21 });
    expect(body(t.puts()[1])).toEqual({ contestId: A, made: false });
    t.puts()[1].answer(200, ok(A, false));
    await settle();
    t.marks.set(B, true);
    expect(body(t.puts()[2])).toEqual({ contestId: B, made: true });
    const p = setup(PREVIEW_MARKS);
    p.marks.set(A, true, { away: 14, home: 21 });
    expect(body(p.puts()[0])).toEqual({ contestId: A, made: true });
  });

  it("a check queued behind a write in flight sends the score shown at its own click", async () => {
    const t = setup(FINAL_MARKS);
    t.marks.ingest([final(A, true)], t.marks.readStamp());
    t.marks.set(A, false);
    t.marks.set(A, true, { away: 14, home: 21 });
    expect(t.puts()).toHaveLength(1);
    t.puts()[0].answer(200, ok(A, false));
    await settle();
    expect(body(t.puts()[1])).toEqual({ contestId: A, made: true, shown: { away: 14, home: 21 } });
  });

  it("shows the badge once a check from an out-of-date page is answered changed, and asks for the stored score", async () => {
    const t = setup(FINAL_MARKS);
    const heard = vi.fn();
    t.marks.onChanged(heard);
    // The page still shows 14-17; the server holds a corrected final.
    t.marks.set(A, true, { away: 14, home: 17 });
    expect([t.marks.isMade(A), badge(t, A)]).toEqual([true, false]);
    t.puts()[0].answer(200, ok(A, true, true));
    await settle();
    expect([t.marks.isMade(A), badge(t, A), t.marks.failure()]).toEqual([true, true, null]);
    expect(heard.mock.calls).toEqual([[[A], null]]);
  });

  it("comes from /api/games' finalChanged, only on a checked box", () => {
    const t = setup(FINAL_MARKS);
    t.marks.ingest([final(A, true, true), final(B, false, true)], t.marks.readStamp());
    expect([t.marks.isChanged(A), badge(t, A)]).toEqual([true, true]);
    expect([t.marks.isChanged(B), badge(t, B)]).toEqual([false, false]);
    // A newer list without the flag (or with it false) clears it.
    t.marks.ingest([final(A, true)], t.marks.readStamp());
    expect(t.marks.isChanged(A)).toBe(false);
  });

  it("comes from a poll's changed list, and goes when the box is cleared elsewhere", async () => {
    const t = setup(FINAL_MARKS);
    t.marks.watch(D);
    t.changes.mockClear();
    t.gets()[0].answer(200, poll([A, B], [], [A]));
    await settle();
    expect([badge(t, A), badge(t, B)]).toEqual([true, false]);
    expect(t.changes).toHaveBeenCalled();
    // Only the flag changes: subscribers still hear it.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    t.changes.mockClear();
    t.gets()[1].answer(200, poll([A, B], [], [A, B]));
    await settle();
    expect([badge(t, A), badge(t, B)]).toEqual([true, true]);
    expect(t.changes).toHaveBeenCalled();
    // Someone unchecks A; a changed id that is not checked never shows.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    t.gets()[2].answer(200, poll([B], [A], [A, B]));
    await settle();
    expect([t.marks.isChanged(A), badge(t, B)]).toEqual([false, true]);
  });

  it("a click clears it at once; the write's answer then says what the server holds", async () => {
    const t = setup(FINAL_MARKS);
    t.marks.ingest([final(A, true, true)], t.marks.readStamp());
    // Uncheck: the badge goes before the write lands, and stays gone.
    t.marks.set(A, false);
    expect([t.marks.isMade(A), t.marks.isChanged(A)]).toEqual([false, false]);
    t.puts()[0].answer(200, ok(A, false, false));
    await settle();
    expect(t.marks.isChanged(A)).toBe(false);
    // Check again: still no badge, the final made from the new score.
    t.marks.set(A, true);
    expect(badge(t, A)).toBe(false);
    t.puts()[1].answer(200, ok(A, true, false));
    await settle();
    expect([t.marks.isMade(A), badge(t, A)]).toEqual([true, false]);
  });

  it("a click on a box that was already checked on the server keeps the server's flag", async () => {
    // The box showed unchecked (someone checked it since the last poll), so
    // this check repeats the server's state: updated_at stays, and so does
    // changed.
    const t = setup(FINAL_MARKS);
    t.marks.set(A, true);
    expect(badge(t, A)).toBe(false);
    t.puts()[0].answer(200, ok(A, true, true));
    await settle();
    expect(badge(t, A)).toBe(true);
  });

  it("an answer without changed reads as false", async () => {
    const t = setup(FINAL_MARKS);
    t.marks.ingest([final(A, true, true)], t.marks.readStamp());
    t.marks.set(A, true);
    t.puts()[0].answer(200, { contestId: A, made: true, updatedAt: "2026-11-07T12:00:00.000Z" });
    await settle();
    expect([t.marks.isMade(A), badge(t, A), t.marks.failure()]).toEqual([true, false, null]);
  });

  it("comes back with the box when the click's write fails", async () => {
    const t = setup(FINAL_MARKS);
    t.marks.ingest([final(A, true, true)], t.marks.readStamp());
    t.marks.set(A, false);
    expect(badge(t, A)).toBe(false);
    t.puts()[0].answer(500, null);
    await settle();
    expect([t.marks.isMade(A), badge(t, A)]).toEqual([true, true]);
    expect(t.marks.failure()).toMatchObject({ contestId: A, made: false });
  });

  it("stays clear while the write is out, whatever a poll says, and an older poll cannot bring it back", async () => {
    const t = setup(FINAL_MARKS);
    t.marks.ingest([final(A, true, true)], t.marks.readStamp());
    t.marks.watch(D);
    const before = t.gets()[0];
    t.marks.set(A, false);
    t.marks.set(A, true);
    // A focus poll answered while the write is out, from before it.
    t.win.dispatchEvent(new Event("focus"));
    t.gets()[1].answer(200, poll([A], [], [A]));
    await settle();
    expect(badge(t, A)).toBe(false);
    t.puts()[0].answer(200, ok(A, false, false));
    await settle();
    t.puts()[1].answer(200, ok(A, true, false));
    await settle();
    expect(badge(t, A)).toBe(false);
    // The first poll was replaced; a late answer to it changes nothing.
    before.answer(200, poll([A], [], [A]));
    await settle();
    expect(badge(t, A)).toBe(false);
    // A poll that started after the write is believed: the final changed
    // again since the recheck.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    t.gets()[2].answer(200, poll([A], [], [A]));
    await settle();
    expect(badge(t, A)).toBe(true);
  });

  it("is never set on the Preview made store", async () => {
    const t = setup(PREVIEW_MARKS);
    t.marks.ingest([{ contestId: A, made: true, finalMade: true, finalChanged: true }], t.marks.readStamp());
    t.marks.watch(D);
    t.gets()[0].answer(200, poll([A], [], [A]));
    await settle();
    expect([t.marks.isMade(A), t.marks.isChanged(A)]).toEqual([true, false]);
    t.marks.set(A, true);
    t.puts()[0].answer(200, ok(A, true, true));
    await settle();
    expect(t.marks.isChanged(A)).toBe(false);
  });

  // A poll or a write's answer carries the flag, not the corrected score:
  // onChanged's listeners (App, which loads the game's lists again) hear the
  // moment it turns on there, once, so the new score comes with the badge.
  it("tells onChanged when a poll turns the flag on, once, with the polled date", async () => {
    const t = setup(FINAL_MARKS);
    const heard = vi.fn();
    t.marks.onChanged(heard);
    // The list the page shows: both checked, A already changed.
    t.marks.ingest([final(A, true, true), final(B, true, false)], t.marks.readStamp());
    expect(heard).not.toHaveBeenCalled();
    t.marks.watch(D);
    t.gets()[0].answer(200, poll([A, B], [], [A, B]));
    await settle();
    expect(heard.mock.calls).toEqual([[[B], D]]);
    // The next poll says the same: nothing new to hear.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    t.gets()[1].answer(200, poll([A, B], [], [A, B]));
    await settle();
    expect(heard).toHaveBeenCalledTimes(1);
    // B is unchecked and checked again, then corrected again: heard again.
    t.marks.set(B, false);
    t.puts()[0].answer(200, ok(B, false, false));
    await settle();
    t.marks.set(B, true);
    t.puts()[1].answer(200, ok(B, true, false));
    await settle();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    t.gets()[2].answer(200, poll([A, B], [], [A, B]));
    await settle();
    expect(heard.mock.calls).toEqual([[[B], D], [[B], D]]);
  });

  it("tells onChanged when a write's answer turns it on (the server held the box checked), not for a list or a cleared box", async () => {
    const t = setup(FINAL_MARKS);
    const heard = vi.fn();
    const stop = t.marks.onChanged(heard);
    t.marks.set(A, true);
    t.puts()[0].answer(200, ok(A, true, true));
    await settle();
    expect(heard.mock.calls).toEqual([[[A], null]]);
    // A list brings its own score along with the flag: nothing to load.
    t.marks.ingest([final(B, true, true)], t.marks.readStamp());
    // A poll's changed id on a box it lists as cleared never shows.
    t.marks.watch(D);
    t.gets()[0].answer(200, poll([A], [B], [A, B]));
    await settle();
    expect(heard).toHaveBeenCalledTimes(1);
    // Unsubscribed, it hears nothing; neither does the Preview made store's.
    stop();
    t.marks.set(B, true);
    t.puts()[1].answer(200, ok(B, true, true));
    await settle();
    expect(heard).toHaveBeenCalledTimes(1);
    const p = setup(PREVIEW_MARKS);
    const previewHeard = vi.fn();
    p.marks.onChanged(previewHeard);
    p.marks.set(A, true);
    p.puts()[0].answer(200, ok(A, true, true));
    await settle();
    expect(previewHeard).not.toHaveBeenCalled();
  });
});
