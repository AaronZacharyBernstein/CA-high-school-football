// The board's finals on the client (spec 2026-11-07): the Fetch final
// button's requests (POST /api/finals/fetch, on the worker) and the finals they
// bring back. A /api/games list carries each game's stored final; a press
// asks the worker to read the game from MaxPreps now. The final it brings
// back shows everywhere the game does (the Games tab, the Final Score picker
// and card) at once: this store holds it over the list's, until a list
// fetched after it carries a final for that game. No React or DOM here (the
// browser hooks it needs are passed in), so the root test suite drives it
// (test/finals-client.test.ts); MarkBox.tsx holds the page's instance.
//
// A game has at most one request in flight: a press while one is out does
// nothing. Anyone can press; the worker limits presses (once per game per 5
// minutes, 30 per 10 minutes overall) and answers when to try again. Each
// outcome other than a final shows on the button for FLASH_MS, then the
// button is back to Fetch final; "deleted" stays (a new press replaces it).

import { PT, finalInfo, gameFinal, type FinalInfo } from "./lib";

export const FETCH_URL = "/api/finals/fetch";
// A press with no answer by then counts as failed. Longer than the marks'
// 15 s: the worker reads MaxPreps while the request waits (each read capped
// at 20 s by the Fetcher, src/fetcher.ts), and a press that times out here
// still stores what it found, which a second press then returns at once.
export const FETCH_TIMEOUT_MS = 30_000;
// How long an outcome stays on the button.
export const FLASH_MS = 4000;

// What a game's Fetch final button shows.
//   idle     Fetch final (also after a final: the score takes its place)
//   busy     the request is out
//   pending  MaxPreps has no final for it yet (gameState: the worker's
//            "pregame", "in progress", "no result" or "missing")
//   deleted  MaxPreps deleted the contest (it stays shown)
//   early    the worker says the game has not started (startsAt, its
//            kickoff: one MaxPreps moved later since the list came, or a
//            device clock running fast)
//   retry    refused until retryAt: limit "game" (pressed in the last 5
//            minutes), "all" (30 presses in 10 minutes) or "breaker"
//            (MaxPreps refused recent reads; the worker is cooling down)
//   failed   anything else; why, the tooltip, when the worker said
export type FetchStatus =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "pending"; gameState: string | null }
  | { kind: "deleted" }
  | { kind: "early"; startsAt: string | null }
  | { kind: "retry"; retryAt: string; limit: "game" | "all" | "breaker" }
  | { kind: "failed"; why?: string };

export const IDLE: FetchStatus = { kind: "idle" };
const BUSY: FetchStatus = { kind: "busy" };
const DELETED: FetchStatus = { kind: "deleted" };
const FAILED: FetchStatus = { kind: "failed" };
const REFUSED: FetchStatus = { kind: "failed", why: "MaxPreps refused this read. Try again in a few minutes." };

export interface FinalsEnv {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

// The latest press's outcome, for the page's screen reader announcement.
// name: the game as the press named it ("Away at Home").
export interface Outcome {
  contestId: string;
  name: string;
  status: FetchStatus;
  final: FinalInfo | null;
  seq: number;
}

const clockFmt = new Intl.DateTimeFormat("en-US", { timeZone: PT, hour: "numeric", minute: "2-digit" });

// A retryAt instant as a Pacific clock time, "7:42 PM", like the board's
// kickoffs. Rounded up to the minute, so the time shown is never early.
// Some ICU builds put a narrow no-break space before "PM"; every Unicode
// space becomes a plain one. Null for a time that does not parse.
export function retryClock(iso: string): string | null {
  const ms = Math.ceil(Date.parse(iso) / 60_000) * 60_000;
  return Number.isFinite(ms) ? clockFmt.format(ms).replace(/\p{Zs}/gu, " ") : null;
}

// The button's text for a status. short: the compact rows' and picker
// rows' button (tight), where "Deleted on MaxPreps" widened a row's
// right-hand column over the team names on a 320 px phone (its tooltip
// still names MaxPreps).
export function fetchLabel(s: FetchStatus, short = false): string {
  switch (s.kind) {
    case "busy":
      return "Fetching...";
    case "pending":
      return "No final yet";
    case "deleted":
      return short ? "Deleted" : "Deleted on MaxPreps";
    case "early": {
      const at = s.startsAt ? retryClock(s.startsAt) : null;
      return at ? `Starts ${at}` : "Not started";
    }
    case "retry": {
      const at = retryClock(s.retryAt);
      return at ? `Try at ${at}` : "Try later";
    }
    case "failed":
      return "Fetch failed";
    default:
      return "Fetch final";
  }
}

// The button's tooltip: why a press was refused. Undefined otherwise.
export function fetchHint(s: FetchStatus): string | undefined {
  if (s.kind === "pending") return "MaxPreps has not posted this game's final yet.";
  if (s.kind === "deleted") return "MaxPreps deleted this game.";
  if (s.kind === "early") return "This game has not started yet; Fetch final works from its kickoff on.";
  if (s.kind === "failed") return s.why;
  if (s.kind !== "retry") return undefined;
  if (s.limit === "game") return "This game was fetched in the last 5 minutes.";
  if (s.limit === "all") return "The site's fetch limit (30 every 10 minutes) is used up.";
  return "MaxPreps refused recent requests, so fetching pauses for a while.";
}

// What a screen reader hears when a press lands: the game, then the
// outcome (points away first, as the game is named).
export function outcomeText(o: Outcome): string {
  if (o.final) return `${o.name}: final, ${o.final.away} to ${o.final.home}${o.final.forfeit ? ", a forfeit" : ""}.`;
  const s = o.status;
  if (s.kind === "pending") return `${o.name}: no final yet.`;
  if (s.kind === "deleted") return `${o.name}: deleted on MaxPreps.`;
  if (s.kind === "early") {
    const at = s.startsAt ? retryClock(s.startsAt) : null;
    return `${o.name}: not started yet${at ? `, starts at ${at}` : ""}.`;
  }
  if (s.kind === "retry") {
    const at = retryClock(s.retryAt);
    return `${o.name}: try again ${at ? `at ${at}` : "later"}.`;
  }
  return `${o.name}: the fetch failed.`;
}

const instant = (x: unknown): x is string => typeof x === "string" && Number.isFinite(Date.parse(x));

// Reads the worker's answer to a press (the API contract) into
// a status and, for a final, the final.
export function readAnswer(id: string, status: number, body: unknown): { status: FetchStatus; final: FinalInfo | null } {
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (status === 200 && b.contestId === id) {
    if (b.state === "final") {
      const final = finalInfo(b.final);
      if (final) return { status: IDLE, final };
    }
    if (b.state === "pending") {
      return { status: { kind: "pending", gameState: typeof b.gameState === "string" ? b.gameState : null }, final: null };
    }
    if (b.state === "deleted") return { status: DELETED, final: null };
  }
  if (status === 409) {
    return { status: { kind: "early", startsAt: instant(b.startsAt) ? b.startsAt : null }, final: null };
  }
  if (status === 429 && instant(b.retryAt)) {
    return { status: { kind: "retry", retryAt: b.retryAt, limit: b.limit === "game" ? "game" : "all" }, final: null };
  }
  // A 503 with retryAt is the circuit breaker's cooldown; one without is a
  // press MaxPreps itself refused.
  if (status === 503) {
    if (instant(b.retryAt)) return { status: { kind: "retry", retryAt: b.retryAt, limit: "breaker" }, final: null };
    return { status: REFUSED, final: null };
  }
  return { status: FAILED, final: null };
}

interface Held {
  final: FinalInfo;
  // The counter value of when the press landed.
  at: number;
}

export class Finals {
  private clock = 0;
  private held = new Map<string, Held>();
  private statuses = new Map<string, FetchStatus>();
  private flashes = new Map<string, unknown>();
  private busy = new Set<string>();
  private listeners = new Set<() => void>();
  private last: Outcome | null = null;
  private outcomes = 0;
  private disposed = false;

  constructor(private env: FinalsEnv) {}

  // --- reading (stable functions, for useSyncExternalStore) ---------------

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  // The final to show for a game: one a press brought back, until a list
  // fetched after it carries one, else the list's. The same object until it
  // changes.
  finalOf = (g: { contestId: string; final?: unknown }): FinalInfo | null =>
    this.held.get(g.contestId)?.final ?? gameFinal(g);

  status = (id: string): FetchStatus => this.statuses.get(id) ?? IDLE;

  lastOutcome = (): Outcome | null => this.last;

  clearOutcome = (seq: number): void => {
    if (this.last?.seq !== seq) return;
    this.last = null;
    this.emit();
  };

  // --- lists ---------------------------------------------------------------

  // Taken just before a /api/games request; ingest its games with it.
  readStamp = (): number => ++this.clock;

  // A list that started after a press landed and carries a final for its
  // game takes over from the press's (it is the same final, or a newer
  // correction). A list without one leaves the press's showing.
  ingest = (games: readonly { contestId: string; final?: unknown }[], stamp: number): void => {
    let dirty = false;
    for (const g of games) {
      const h = this.held.get(g.contestId);
      if (h && h.at < stamp && gameFinal(g)) {
        this.held.delete(g.contestId);
        dirty = true;
      }
    }
    if (dirty) this.emit();
  };

  // --- presses -------------------------------------------------------------

  // Asks the worker for the game's final now. name ("Away at Home") goes
  // into the announcement. onLand runs when the answer is in, just before
  // anything on the page changes, with the final if one came back: a button
  // about to give way to the score can still tell whether it has focus.
  fetch = (id: string, name: string, onLand?: (final: FinalInfo | null) => void): void => {
    if (this.disposed || this.busy.has(id)) return;
    this.busy.add(id);
    this.unflash(id);
    this.statuses.set(id, BUSY);
    this.emit();
    void this.run(id, name, onLand);
  };

  dispose(): void {
    this.disposed = true;
    for (const h of this.flashes.values()) this.env.clearTimeout(h);
    this.flashes.clear();
    this.listeners.clear();
  }

  // --- internals -----------------------------------------------------------

  private emit(): void {
    for (const fn of [...this.listeners]) fn();
  }

  private unflash(id: string): void {
    const h = this.flashes.get(id);
    if (h === undefined) return;
    this.env.clearTimeout(h);
    this.flashes.delete(id);
  }

  private async run(id: string, name: string, onLand?: (final: FinalInfo | null) => void): Promise<void> {
    let answer: { status: FetchStatus; final: FinalInfo | null } = { status: FAILED, final: null };
    try {
      const r = await this.request(FETCH_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contestId: id }),
        cache: "no-store",
      });
      answer = readAnswer(id, r.status, r.body);
    } catch {
      // Offline or timed out: failed.
    }
    this.busy.delete(id);
    if (this.disposed) return;
    try {
      onLand?.(answer.final);
    } catch {
      // A caller's hook must not leave the button stuck on Fetching.
    }
    if (answer.final) {
      this.held.set(id, { final: answer.final, at: ++this.clock });
      this.statuses.delete(id);
    } else {
      // The outcome shows until its timer runs out; a new press on the game
      // clears the timer first (fetch), so the timer always ends this one.
      // A deleted game stays so: MaxPreps does not bring a contest back, and
      // the button offering Fetch final again only invited another read.
      this.statuses.set(id, answer.status);
      if (answer.status.kind !== "deleted") {
        this.flashes.set(
          id,
          this.env.setTimeout(() => {
            this.flashes.delete(id);
            this.statuses.delete(id);
            this.emit();
          }, FLASH_MS),
        );
      }
    }
    this.last = { contestId: id, name, status: answer.status, final: answer.final, seq: ++this.outcomes };
    this.emit();
  }

  // A JSON request that settles within FETCH_TIMEOUT_MS whatever the network
  // does.
  private async request(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    const ctl = new AbortController();
    let handle: unknown;
    const timeout = new Promise<never>((_, reject) => {
      handle = this.env.setTimeout(() => {
        ctl.abort();
        reject(new Error("timed out"));
      }, FETCH_TIMEOUT_MS);
    });
    const work = (async () => {
      const res = await this.env.fetch(url, { ...init, signal: ctl.signal });
      return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
    })();
    try {
      return await Promise.race([work, timeout]);
    } finally {
      this.env.clearTimeout(handle);
      // Whichever lost the race may still reject; nobody waits on it.
      work.catch(() => undefined);
      timeout.catch(() => undefined);
    }
  }
}
