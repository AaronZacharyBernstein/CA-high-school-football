import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Marks, POLL_MS, REQUEST_TIMEOUT_MS, type MarksEnv } from "../web/src/marks";

// The frontend's shared "Preview made" store (web/src/marks.ts): optimistic
// writes that revert on failure, one write in flight per game, reads that
// never undo a newer write, and polling that runs only while the page is
// visible. The worker's endpoints have their own tests in engine.test.ts.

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

function setup() {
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
  const marks = new Marks(env);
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
const ok = (id: string, made: boolean) => ({ contestId: id, made, updatedAt: "2026-10-01T12:00:00.000Z" });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("writes", () => {
  it("flips the box at once and keeps it when the write lands", async () => {
    const t = setup();
    t.marks.set(A, true);
    // Before any network answer.
    expect(t.marks.isMade(A)).toBe(true);
    expect(t.changes).toHaveBeenCalled();
    const [put] = t.puts();
    expect(put.url).toBe("/api/marks");
    expect(new Headers(put.init.headers).get("content-type")).toBe("application/json");
    expect(t.sent(put)).toEqual({ contestId: A, made: true });
    put.answer(200, ok(A, true));
    await settle();
    expect(t.marks.isMade(A)).toBe(true);
    expect(t.marks.failure()).toBeNull();
  });

  it("sends an explicit state, never a toggle: unchecking sends made false", async () => {
    const t = setup();
    t.marks.ingest([{ contestId: A, made: true }], t.marks.readStamp());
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
      const t = setup();
      t.marks.set(A, true);
      expect(t.marks.isMade(A)).toBe(true);
      fail(t.puts()[0]);
      await settle();
      expect(t.marks.isMade(A)).toBe(false);
      expect(t.marks.failure()).toMatchObject({ contestId: A, made: true, seq: 1 });
    });
  }

  it("reverts to the state it had before, a checked box included", async () => {
    const t = setup();
    t.marks.ingest([{ contestId: A, made: true }], t.marks.readStamp());
    t.marks.set(A, false);
    expect(t.marks.isMade(A)).toBe(false);
    t.puts()[0].answer(503, null);
    await settle();
    expect(t.marks.isMade(A)).toBe(true);
    expect(t.marks.failure()).toMatchObject({ contestId: A, made: false });
  });

  it("reverts a write that never answers once the timeout passes", async () => {
    const t = setup();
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
    const t = setup();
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
    const t = setup();
    t.marks.set(A, true);
    t.marks.set(A, false);
    t.marks.set(A, true);
    t.puts()[0].answer(200, ok(A, true));
    await settle();
    expect(t.puts()).toHaveLength(1);
    expect(t.marks.isMade(A)).toBe(true);
  });

  it("sends the newest click even when the write before it failed, and reports nothing", async () => {
    const t = setup();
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
    const t = setup();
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
    const t = setup();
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
  // A poll's answer: the date's checked and cleared games.
  const marksOn = (made: string[], unmade: string[] = [], date = D) => ({ date, made, unmade });

  it("takes each game's mark from a /api/games response, leaving a missing field alone", () => {
    const t = setup();
    t.marks.ingest([{ contestId: A, made: true }, { contestId: B, made: false }], t.marks.readStamp());
    expect(t.marks.isMade(A)).toBe(true);
    expect(t.marks.isMade(B)).toBe(false);
    // A worker from before the marks sends no made field.
    t.marks.ingest([{ contestId: A }], t.marks.readStamp());
    expect(t.marks.isMade(A)).toBe(true);
    expect(t.marks.isMade("never-seen")).toBe(false);
  });

  it("never lets an older read replace a newer one", () => {
    const t = setup();
    const older = t.marks.readStamp();
    const newer = t.marks.readStamp();
    t.marks.ingest([{ contestId: A, made: true }], newer);
    t.marks.ingest([{ contestId: A, made: false }], older);
    expect(t.marks.isMade(A)).toBe(true);
  });

  it("a poll applies other people's checks and clears for the date, and tells subscribers", async () => {
    const t = setup();
    t.marks.ingest([{ contestId: A, made: false }, { contestId: B, made: false }], t.marks.readStamp());
    const stop = t.marks.watch(D);
    expect(t.gets()[0].url).toBe(`/api/marks?date=${D}`);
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
    const t = setup();
    // A is checked and listed on D, but a sweep has since moved it to
    // another date, so D's poll no longer mentions it. B is a game of
    // another date entirely.
    t.marks.ingest([{ contestId: A, made: true }, { contestId: B, made: true }], t.marks.readStamp());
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
    const t = setup();
    t.marks.ingest([{ contestId: A, made: false }], t.marks.readStamp());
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
    const t = setup();
    t.marks.ingest([{ contestId: A, made: false }], t.marks.readStamp());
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
    const t = setup();
    t.marks.ingest([{ contestId: A, made: false }], t.marks.readStamp());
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
    const t = setup();
    t.marks.ingest([{ contestId: A, made: true }], t.marks.readStamp());
    t.marks.watch(D);
    const bad: [number, unknown][] = [
      [200, marksOn([], [A], "2026-10-03")],
      [200, { date: D, made: "nope", unmade: [A] }],
      [200, { date: D, made: [], unmade: [A, 7] }],
      [200, { date: D, made: [] }],
      [500, marksOn([], [A])],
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
    const t = setup();
    t.marks.watch(D);
    expect(t.gets()).toHaveLength(1);
    t.gets()[0].answer(200, { date: D, made: [], unmade: [] });
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(t.gets()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.gets()).toHaveLength(2);
    t.gets()[1].answer(200, { date: D, made: [], unmade: [] });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(t.gets()).toHaveLength(3);
  });

  it("stops while the page is hidden and polls at once when it shows again", async () => {
    const t = setup();
    t.marks.watch(D);
    t.gets()[0].answer(200, { date: D, made: [], unmade: [] });
    await settle();
    t.hide();
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);
    expect(t.gets()).toHaveLength(1);
    t.show();
    expect(t.gets()).toHaveLength(2);
    t.gets()[1].answer(200, { date: D, made: [], unmade: [] });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(t.gets()).toHaveLength(3);
  });

  it("does not poll a date watched while hidden until the page shows", async () => {
    const t = setup();
    t.hide();
    t.marks.watch(D);
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(t.gets()).toHaveLength(0);
    t.show();
    expect(t.gets()).toHaveLength(1);
  });

  it("polls at once when the window regains focus, restarting the cadence", async () => {
    const t = setup();
    t.marks.watch(D);
    t.gets()[0].answer(200, { date: D, made: [], unmade: [] });
    await vi.advanceTimersByTimeAsync(POLL_MS / 2);
    t.win.dispatchEvent(new Event("focus"));
    expect(t.gets()).toHaveLength(2);
    t.gets()[1].answer(200, { date: D, made: [], unmade: [] });
    // The next poll comes a full POLL_MS after the focus, not at the old tick.
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(t.gets()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.gets()).toHaveLength(3);
  });

  it("never stacks a second poll for a date while one is out", async () => {
    const t = setup();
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
    const t = setup();
    t.marks.ingest([{ contestId: A, made: false }], t.marks.readStamp());
    t.marks.watch(D);
    const stuck = t.gets()[0];
    t.hide();
    t.show();
    expect(t.gets()).toHaveLength(2);
    expect(stuck.init.signal?.aborted).toBe(true);
    t.gets()[1].answer(200, { date: D, made: [A], unmade: [] });
    await settle();
    expect(t.marks.isMade(A)).toBe(true);
    // The same on focus, and a late answer to the replaced poll changes nothing.
    t.win.dispatchEvent(new Event("focus"));
    const replaced = t.gets()[2];
    t.win.dispatchEvent(new Event("focus"));
    expect(t.gets()).toHaveLength(4);
    expect(replaced.init.signal?.aborted).toBe(true);
    replaced.answer(200, { date: D, made: [], unmade: [A] });
    t.gets()[3].answer(200, { date: D, made: [A], unmade: [] });
    await settle();
    expect(t.marks.isMade(A)).toBe(true);
  });

  it("polls each watched date once per round, and stops when nothing is watched", async () => {
    const t = setup();
    const stop1 = t.marks.watch(D);
    const stop2 = t.marks.watch(D);
    const stop3 = t.marks.watch("2026-10-03");
    expect(t.gets().map((c) => c.url)).toEqual([`/api/marks?date=${D}`, "/api/marks?date=2026-10-03"]);
    for (const c of t.gets()) c.answer(200, { date: new URL(c.url, "http://x").searchParams.get("date"), made: [], unmade: [] });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(t.gets()).toHaveLength(4);
    for (const c of t.gets().slice(2)) c.answer(200, { date: new URL(c.url, "http://x").searchParams.get("date"), made: [], unmade: [] });
    stop3();
    stop1();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(t.gets().slice(4).map((c) => c.url)).toEqual([`/api/marks?date=${D}`]);
    t.gets()[4].answer(200, { date: D, made: [], unmade: [] });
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
    const t = setup();
    t.marks.watch(D);
    t.gets()[0].answer(200, { date: D, made: [], unmade: [] });
    await settle();
    t.marks.dispose();
    t.win.dispatchEvent(new Event("focus"));
    t.show();
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(t.gets()).toHaveLength(1);
  });
});
