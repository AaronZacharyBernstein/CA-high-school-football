import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FETCH_TIMEOUT_MS,
  FETCH_URL,
  FLASH_MS,
  Finals,
  IDLE,
  fetchHint,
  fetchLabel,
  outcomeText,
  readAnswer,
  retryClock,
  type FetchStatus,
  type FinalsEnv,
} from "../web/src/finals";
import type { FinalInfo } from "../web/src/lib";

// The frontend's finals store (web/src/finals.ts): the Fetch final button's
// requests and the finals they bring back, which show over the list's until
// a list fetched after them carries one. One request in flight per game,
// every answer of the API contract mapped to what the button shows, retry
// times in Pacific time, and a timeout. The worker's endpoint has its own
// tests in engine.test.ts.

const A = "aaaaaaaa-0000-0000-0000-000000000001";
const B = "bbbbbbbb-0000-0000-0000-000000000002";
const NAME = "St. John Bosco at Mater Dei";

const fin = (away: number, home: number, over: Partial<FinalInfo> = {}): FinalInfo => ({
  away,
  home,
  winner: away > home ? "away" : away < home ? "home" : null,
  forfeit: null,
  at: "2026-11-07T06:12:00.000Z",
  ...over,
});
const finalAnswer = (id: string, f: FinalInfo) => ({ contestId: id, state: "final", final: f });

// One fetch the store made, answered by the test.
interface Call {
  url: string;
  init: RequestInit;
  answer: (status: number, body: unknown) => void;
  fail: (err?: unknown) => void;
}

function setup() {
  const calls: Call[] = [];
  const env: FinalsEnv = {
    fetch: (url, init) =>
      new Promise<Response>((resolve, reject) => {
        // A minimal response: its body resolves in microtasks only, and a
        // body that is not JSON throws like the real one.
        const answer = (status: number, body: unknown) =>
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => {
              if (body === "not json") throw new SyntaxError("Unexpected token");
              return body;
            },
          } as Response);
        calls.push({ url, init, answer, fail: (err) => reject(err ?? new TypeError("Failed to fetch")) });
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const finals = new Finals(env);
  const changes = vi.fn();
  finals.subscribe(changes);
  const sent = (c: Call) => JSON.parse(String(c.init.body)) as unknown;
  return { finals, calls, changes, sent };
}

// Lets every pending promise chain settle (no timer runs).
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a press", () => {
  it("asks the worker for that game's final: one POST, JSON, never cached", () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    expect(t.calls).toHaveLength(1);
    const [c] = t.calls;
    expect(c.url).toBe(FETCH_URL);
    expect(FETCH_URL).toBe("/api/finals/fetch");
    expect(c.init.method).toBe("POST");
    expect(new Headers(c.init.headers).get("content-type")).toBe("application/json");
    expect(c.init.cache).toBe("no-store");
    expect(t.sent(c)).toEqual({ contestId: A });
  });

  it("shows Fetching... at once, and a second press while it is out does nothing", async () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    expect(t.finals.status(A)).toEqual({ kind: "busy" });
    expect(fetchLabel(t.finals.status(A))).toBe("Fetching...");
    expect(t.changes).toHaveBeenCalledTimes(1);
    t.finals.fetch(A, NAME);
    t.finals.fetch(A, NAME);
    expect(t.calls).toHaveLength(1);
    expect(t.changes).toHaveBeenCalledTimes(1);
    // Another game is its own request.
    t.finals.fetch(B, "B at C");
    expect(t.calls.map((c) => t.sent(c))).toEqual([{ contestId: A }, { contestId: B }]);
    t.calls[0].answer(200, { contestId: A, state: "pending", final: null, gameState: "in progress" });
    await settle();
    // Once the answer is in, the game can be pressed again.
    t.finals.fetch(A, NAME);
    expect(t.calls).toHaveLength(3);
  });

  it("puts a final in place of the button: the store holds it over the list's empty one", async () => {
    const t = setup();
    const listed = { contestId: A, final: null };
    expect(t.finals.finalOf(listed)).toBeNull();
    t.finals.fetch(A, NAME);
    const f = fin(51, 14);
    t.calls[0].answer(200, finalAnswer(A, f));
    await settle();
    expect(t.finals.finalOf(listed)).toEqual(f);
    // The same object every time, as React's snapshots need.
    expect(t.finals.finalOf(listed)).toBe(t.finals.finalOf(listed));
    // A game with no final field (a worker from before the finals) too.
    expect(t.finals.finalOf({ contestId: A })).toEqual(f);
    expect(t.finals.status(A)).toBe(IDLE);
    expect(t.finals.finalOf({ contestId: B, final: null })).toBeNull();
  });

  it("an already stored final comes back the same way (answered without a MaxPreps read)", async () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    t.calls[0].answer(200, finalAnswer(A, fin(2, 0, { winner: "away", forfeit: "home" })));
    await settle();
    expect(t.finals.finalOf({ contestId: A, final: null })).toMatchObject({ away: 2, home: 0, forfeit: "home" });
  });
});

describe("each answer, as the button shows it", () => {
  // Every row of the API contract (POST /api/finals/fetch), and what the
  // button reads for it.
  const cases: [string, number, unknown, string][] = [
    ["pending: pregame", 200, { contestId: A, state: "pending", final: null, gameState: "pregame" }, "No final yet"],
    ["pending: in progress", 200, { contestId: A, state: "pending", final: null, gameState: "in progress" }, "No final yet"],
    ["pending: no result", 200, { contestId: A, state: "pending", final: null, gameState: "no result" }, "No final yet"],
    ["pending: missing", 200, { contestId: A, state: "pending", final: null, gameState: "missing" }, "No final yet"],
    ["429, this game", 429, { error: "slow down", retryAt: "2026-11-07T03:42:00.000Z", limit: "game" }, "Try at 7:42 PM"],
    ["429, the site's cap", 429, { error: "slow down", retryAt: "2026-11-07T03:47:10.000Z", limit: "all" }, "Try at 7:48 PM"],
    ["503 with retryAt (the breaker)", 503, { error: "cooling down", retryAt: "2026-11-07T05:15:00.000Z" }, "Try at 9:15 PM"],
    ["503 without retryAt (MaxPreps refused it)", 503, { error: "MaxPreps refused" }, "Fetch failed"],
    ["429 without retryAt", 429, { error: "slow down" }, "Fetch failed"],
    ["429 with a retryAt that does not parse", 429, { error: "slow down", retryAt: "soon", limit: "game" }, "Fetch failed"],
    ["502", 502, { error: "MaxPreps unreachable" }, "Fetch failed"],
    // A kickoff MaxPreps moved later since the list came, or a fast clock.
    ["409 not started", 409, { error: "not started", startsAt: "2026-11-08T03:00:00.000Z" }, "Starts 7:00 PM"],
    ["409 not started, a start that does not parse", 409, { error: "not started", startsAt: "2026-11-07T19:00:00-08:00x" }, "Not started"],
    ["404 unknown game", 404, { error: "unknown contestId" }, "Fetch failed"],
    ["400", 400, { error: "bad body" }, "Fetch failed"],
    ["413", 413, { error: "too big" }, "Fetch failed"],
    ["415", 415, { error: "json please" }, "Fetch failed"],
    ["500", 500, null, "Fetch failed"],
    ["a body that is not JSON", 200, "not json", "Fetch failed"],
    ["an answer for another game", 200, finalAnswer(B, fin(7, 3)), "Fetch failed"],
    ["a final that is not well formed", 200, { contestId: A, state: "final", final: { away: "51", home: 14 } }, "Fetch failed"],
    ["a final with no points", 200, { contestId: A, state: "final", final: null }, "Fetch failed"],
    ["a state it does not know", 200, { contestId: A, state: "postponed", final: null }, "Fetch failed"],
  ];

  for (const [what, status, body, label] of cases) {
    it(`${what}: "${label}" for ${FLASH_MS / 1000} s, then Fetch final again`, async () => {
      const t = setup();
      t.finals.fetch(A, NAME);
      t.calls[0].answer(status, body);
      await settle();
      expect(fetchLabel(t.finals.status(A))).toBe(label);
      expect(t.finals.finalOf({ contestId: A, final: null })).toBeNull();
      await vi.advanceTimersByTimeAsync(FLASH_MS - 1);
      expect(fetchLabel(t.finals.status(A))).toBe(label);
      t.changes.mockClear();
      await vi.advanceTimersByTimeAsync(1);
      expect(t.finals.status(A)).toBe(IDLE);
      expect(fetchLabel(t.finals.status(A))).toBe("Fetch final");
      expect(t.changes).toHaveBeenCalledTimes(1);
    });
  }

  it(`deleted: "Deleted on MaxPreps" ("Deleted" on a compact row) stays, until the next press`, async () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    t.calls[0].answer(200, { contestId: A, state: "deleted", final: null });
    await settle();
    expect([fetchLabel(t.finals.status(A)), fetchLabel(t.finals.status(A), true)]).toEqual(["Deleted on MaxPreps", "Deleted"]);
    expect(fetchHint(t.finals.status(A))).toBe("MaxPreps deleted this game.");
    await vi.advanceTimersByTimeAsync(10 * FLASH_MS);
    expect(fetchLabel(t.finals.status(A))).toBe("Deleted on MaxPreps");
    // A list does not undo it (MaxPreps never brings a contest back).
    t.finals.ingest([{ contestId: A, final: null }], t.finals.readStamp());
    expect(t.finals.status(A)).toMatchObject({ kind: "deleted" });
    // A new press replaces it.
    t.finals.fetch(A, NAME);
    expect(fetchLabel(t.finals.status(A))).toBe("Fetching...");
    t.calls[1].answer(200, { contestId: A, state: "pending", final: null, gameState: "missing" });
    await settle();
    await vi.advanceTimersByTimeAsync(FLASH_MS);
    expect(t.finals.status(A)).toBe(IDLE);
  });

  it("keeps the details the button's tooltip explains", async () => {
    const t = setup();
    for (const [i, [status, body]] of [
      [429, { retryAt: "2026-11-07T03:42:00.000Z", limit: "game" }],
      [429, { retryAt: "2026-11-07T03:42:00.000Z", limit: "all" }],
      [503, { retryAt: "2026-11-07T03:42:00.000Z" }],
      [200, { contestId: A, state: "pending", final: null, gameState: "in progress" }],
      [409, { error: "the game has not started yet", startsAt: "2026-11-08T03:30:00.000Z" }],
      [503, { error: "MaxPreps refused this fetch (HTTP 403)" }],
    ].entries()) {
      t.finals.fetch(A, NAME);
      t.calls[i].answer(status as number, body);
      await settle();
      const s = t.finals.status(A);
      expect(s).toMatchObject(
        [
          { kind: "retry", limit: "game" },
          { kind: "retry", limit: "all" },
          { kind: "retry", limit: "breaker" },
          { kind: "pending", gameState: "in progress" },
          { kind: "early", startsAt: "2026-11-08T03:30:00.000Z" },
          { kind: "failed" },
        ][i],
      );
      expect(fetchHint(s)).toMatch(/\.$/);
    }
    expect(fetchHint(t.finals.status(A))).toBe("MaxPreps refused this read. Try again in a few minutes.");
    expect(fetchHint(IDLE)).toBeUndefined();
    expect(fetchHint({ kind: "failed" })).toBeUndefined();
  });

  it("a network error, and a press with no answer by the timeout, both read Fetch failed", async () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    t.calls[0].fail();
    await settle();
    expect(fetchLabel(t.finals.status(A))).toBe("Fetch failed");

    t.finals.fetch(B, "B at C");
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1);
    expect(t.finals.status(B)).toEqual({ kind: "busy" });
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchLabel(t.finals.status(B))).toBe("Fetch failed");
    expect(t.calls[1].init.signal?.aborted).toBe(true);
    // Its late answer, if any, changes nothing.
    t.calls[1].answer(200, finalAnswer(B, fin(21, 20)));
    await settle();
    expect(t.finals.finalOf({ contestId: B, final: null })).toBeNull();
  });

  it("waits longer than one MaxPreps read may take, but never a minute, and shows each outcome for 4 s", () => {
    // The Fetcher caps each upstream read at 20 s (src/fetcher.ts).
    expect(FETCH_TIMEOUT_MS).toBeGreaterThan(20_000);
    expect(FETCH_TIMEOUT_MS).toBeLessThan(60_000);
    expect(FLASH_MS).toBe(4000);
  });

  it("a press during an outcome starts over: the old outcome's timer cannot clear the new Fetching...", async () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    t.calls[0].answer(200, { contestId: A, state: "pending", final: null, gameState: "in progress" });
    await settle();
    await vi.advanceTimersByTimeAsync(FLASH_MS - 100);
    t.finals.fetch(A, NAME);
    await vi.advanceTimersByTimeAsync(200);
    expect(t.finals.status(A)).toEqual({ kind: "busy" });
    t.calls[1].answer(429, { retryAt: "2026-11-07T03:42:00.000Z", limit: "game" });
    await settle();
    expect(fetchLabel(t.finals.status(A))).toBe("Try at 7:42 PM");
    await vi.advanceTimersByTimeAsync(FLASH_MS);
    expect(t.finals.status(A)).toBe(IDLE);
  });

  it("keeps each status the same object until it changes, as React's snapshots need", async () => {
    const t = setup();
    expect(t.finals.status(A)).toBe(t.finals.status(B));
    t.finals.fetch(A, NAME);
    const busy = t.finals.status(A);
    expect(t.finals.status(A)).toBe(busy);
    t.calls[0].answer(503, { retryAt: "2026-11-07T03:42:00.000Z" });
    await settle();
    expect(t.finals.status(A)).toBe(t.finals.status(A));
  });
});

describe("retry times", () => {
  it("are Pacific clock times, like the board's kickoffs, on both sides of DST", () => {
    // PST (after November 1, 2026) and PDT.
    expect(retryClock("2026-11-07T03:42:00.000Z")).toBe("7:42 PM");
    expect(retryClock("2026-10-03T02:42:00.000Z")).toBe("7:42 PM");
    expect(retryClock("2026-11-07T17:05:00.000Z")).toBe("9:05 AM");
    expect(retryClock("2026-11-07T08:00:00.000Z")).toBe("12:00 AM");
  });

  it("round up to the minute, so the time shown is never early", () => {
    expect(retryClock("2026-11-07T03:41:00.001Z")).toBe("7:42 PM");
    expect(retryClock("2026-11-07T03:41:59.000Z")).toBe("7:42 PM");
    expect(retryClock("2026-11-07T07:59:30.000Z")).toBe("12:00 AM");
  });

  it("use plain spaces only, and say Try later for a time that does not parse", () => {
    expect(retryClock("2026-11-07T03:42:00.000Z")).toMatch(/^[\x20-\x7e]+$/);
    expect(retryClock("soon")).toBeNull();
    expect(fetchLabel({ kind: "retry", retryAt: "soon", limit: "game" })).toBe("Try later");
  });
});

describe("the list's finals", () => {
  const f = fin(51, 14);
  const correction = fin(51, 17);

  it("are what a game shows without a press, when well formed", () => {
    const t = setup();
    expect(t.finals.finalOf({ contestId: A, final: f })).toBe(f);
    expect(t.finals.finalOf({ contestId: A, final: null })).toBeNull();
    expect(t.finals.finalOf({ contestId: A })).toBeNull();
    expect(t.finals.finalOf({ contestId: A, final: { away: 51, home: 14 } })).toBeNull();
  });

  it("take over from a press's final once a list fetched after it carries one (the same, or a correction)", async () => {
    const t = setup();
    // A list request that started before the press landed.
    const before = t.finals.readStamp();
    t.finals.fetch(A, NAME);
    t.calls[0].answer(200, finalAnswer(A, f));
    await settle();
    // That list, answered now: the press's final stays, even over a final
    // the list carries.
    t.finals.ingest([{ contestId: A, final: correction }], before);
    expect(t.finals.finalOf({ contestId: A, final: correction })).toEqual(f);
    // A list fetched after it without a final leaves the press's showing.
    t.finals.ingest([{ contestId: A, final: null }], t.finals.readStamp());
    expect(t.finals.finalOf({ contestId: A, final: null })).toEqual(f);
    // One fetched after it with a final takes over, and subscribers hear it.
    t.changes.mockClear();
    t.finals.ingest([{ contestId: A, final: correction }], t.finals.readStamp());
    expect(t.changes).toHaveBeenCalledTimes(1);
    expect(t.finals.finalOf({ contestId: A, final: correction })).toBe(correction);
    // From then on the list rules, an empty one included.
    expect(t.finals.finalOf({ contestId: A, final: null })).toBeNull();
  });

  it("leave other games' held finals alone, and say nothing when nothing changed", async () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    t.calls[0].answer(200, finalAnswer(A, f));
    await settle();
    t.changes.mockClear();
    t.finals.ingest([{ contestId: B, final: correction }], t.finals.readStamp());
    expect(t.changes).not.toHaveBeenCalled();
    expect(t.finals.finalOf({ contestId: A, final: null })).toEqual(f);
  });
});

describe("what the page hears", () => {
  it("onLand runs with the final before subscribers hear of it, and with null otherwise", async () => {
    const t = setup();
    const order: string[] = [];
    t.finals.subscribe(() => order.push(`emit ${fetchLabel(t.finals.status(A))}`));
    const f = fin(28, 27);
    t.finals.fetch(A, NAME, (final) => order.push(`land ${final ? `${final.away}-${final.home}` : "none"}`));
    t.calls[0].answer(200, finalAnswer(A, f));
    await settle();
    expect(order).toEqual(["emit Fetching...", "land 28-27", "emit Fetch final"]);
    const seen: (FinalInfo | null)[] = [];
    t.finals.fetch(B, "B at C", (final) => seen.push(final));
    t.calls[1].answer(200, { contestId: B, state: "deleted", final: null });
    await settle();
    expect(seen).toEqual([null]);
  });

  it("a throwing onLand still lets the outcome show", async () => {
    const t = setup();
    t.finals.fetch(A, NAME, () => {
      throw new Error("boom");
    });
    t.calls[0].answer(200, finalAnswer(A, fin(10, 7)));
    await settle();
    expect(t.finals.finalOf({ contestId: A, final: null })).toMatchObject({ away: 10, home: 7 });
  });

  it("keeps the latest outcome for the screen reader announcement, until it is cleared", async () => {
    const t = setup();
    expect(t.finals.lastOutcome()).toBeNull();
    t.finals.fetch(A, NAME);
    t.calls[0].answer(200, finalAnswer(A, fin(51, 14)));
    await settle();
    const first = t.finals.lastOutcome()!;
    expect(first).toMatchObject({ contestId: A, name: NAME, seq: 1 });
    expect(outcomeText(first)).toBe("St. John Bosco at Mater Dei: final, 51 to 14.");
    t.finals.fetch(B, "Corner Canyon at Davis");
    t.calls[1].answer(429, { retryAt: "2026-11-07T03:42:00.000Z", limit: "all" });
    await settle();
    const second = t.finals.lastOutcome()!;
    expect(second.seq).toBe(2);
    expect(outcomeText(second)).toBe("Corner Canyon at Davis: try again at 7:42 PM.");
    // Clearing an older one does nothing.
    t.finals.clearOutcome(first.seq);
    expect(t.finals.lastOutcome()).toBe(second);
    t.finals.clearOutcome(second.seq);
    expect(t.finals.lastOutcome()).toBeNull();
  });

  it("names every outcome in plain words", () => {
    const o = (status: FetchStatus, final: FinalInfo | null = null) => ({ contestId: A, name: "A at B", status, final, seq: 1 });
    expect(outcomeText(o(IDLE, fin(2, 0, { winner: "away", forfeit: "home" })))).toBe("A at B: final, 2 to 0, a forfeit.");
    expect(outcomeText(o({ kind: "pending", gameState: "pregame" }))).toBe("A at B: no final yet.");
    expect(outcomeText(o({ kind: "deleted" }))).toBe("A at B: deleted on MaxPreps.");
    expect(outcomeText(o({ kind: "early", startsAt: "2026-11-08T03:30:00.000Z" }))).toBe("A at B: not started yet, starts at 7:30 PM.");
    expect(outcomeText(o({ kind: "early", startsAt: null }))).toBe("A at B: not started yet.");
    expect(outcomeText(o({ kind: "retry", retryAt: "x", limit: "game" }))).toBe("A at B: try again later.");
    expect(outcomeText(o({ kind: "failed" }))).toBe("A at B: the fetch failed.");
  });

  it("stops once disposed: a late answer changes nothing", async () => {
    const t = setup();
    t.finals.fetch(A, NAME);
    t.finals.dispose();
    t.calls[0].answer(200, finalAnswer(A, fin(51, 14)));
    await settle();
    expect(t.finals.finalOf({ contestId: A, final: null })).toBeNull();
    expect(t.changes).toHaveBeenCalledTimes(1);
    t.finals.fetch(B, NAME);
    expect(t.calls).toHaveLength(1);
  });
});

describe("readAnswer, the contract alone", () => {
  it("reads a final only for the game asked about, and only a well formed one", () => {
    const f = fin(35, 35);
    expect(readAnswer(A, 200, finalAnswer(A, f))).toEqual({ status: IDLE, final: f });
    expect(readAnswer(A, 200, finalAnswer(B, f)).final).toBeNull();
    expect(readAnswer(A, 201, finalAnswer(A, f)).final).toBeNull();
    for (const bad of [
      { ...f, away: -1 },
      { ...f, home: 1.5 },
      { ...f, winner: "visitor" },
      { ...f, forfeit: "both" },
      { away: 35, home: 35, winner: null, forfeit: null },
    ]) {
      expect(readAnswer(A, 200, finalAnswer(A, bad as FinalInfo)), JSON.stringify(bad)).toEqual({ status: { kind: "failed" }, final: null });
    }
    // winner and forfeit left out of the JSON read as none.
    expect(readAnswer(A, 200, { contestId: A, state: "final", final: { away: 7, home: 7, at: f.at } }).final).toEqual({ away: 7, home: 7, at: f.at });
  });

  it("is failed for anything that is not an object", () => {
    for (const body of [null, undefined, "x", 3, [finalAnswer(A, fin(1, 0))]]) {
      expect(readAnswer(A, 200, body).status).toEqual({ kind: "failed" });
    }
  });
});
