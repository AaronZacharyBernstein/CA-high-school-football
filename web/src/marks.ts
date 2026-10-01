// Shared "Preview made" marks (spec 2026-10-01): one flag per game, seen by
// everyone who uses the site and changed by anyone (GET and PUT /api/marks,
// src/api.ts). This store is the frontend's single source for them: the
// Games tab, the Game Preview picker and the Game Preview card all read it,
// so a tick shows everywhere at once. No React or DOM here (the browser
// hooks it needs are passed in), so the root test suite drives it
// (test/marks.test.ts); MarkBox.tsx holds the page's instance.
//
// Writes are optimistic: the box flips at once, and a failed write reverts
// it and reports the failure. Each write sets an explicit state, never a
// toggle, and a game has at most one write in flight: a click made
// meanwhile is sent once it lands, so the server ends on the last click.
//
// Reads: every /api/games response carries its games' marks, and while the
// page is visible the store polls each watched date every POLL_MS, at once
// when the page shows again or regains focus (replacing a poll still out
// from before), and never while it is hidden. A poll reports the date's
// checked and cleared games; a game it does not mention keeps its state
// (never marked, or moved to another date since its list was fetched).
//
// Ordering: each read takes a number from one counter when it starts, and
// each write when it lands; a game's value is replaced only by a newer
// number, so a read that started before a write landed cannot undo it.

export const POLL_MS = 20_000;
// A request with no answer by then counts as failed.
export const REQUEST_TIMEOUT_MS = 15_000;

interface Listenable {
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

export interface MarksEnv {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  // The page's document (visibilityState, visibilitychange) and window (focus).
  doc: Listenable & { readonly visibilityState: string };
  win: Listenable;
}

// What a /api/games game carries for the store. made is absent from a
// worker that predates the marks.
export interface GameMark {
  contestId: string;
  made?: boolean;
}

// The latest write that failed (and was reverted); seq grows with each.
export interface MarkFailure {
  contestId: string;
  made: boolean;
  seq: number;
}

interface Known {
  made: boolean;
  // The counter value of the read or write it came from.
  at: number;
}

export class Marks {
  private clock = 0;
  private known = new Map<string, Known>();
  // The state clicked for a game whose write is still out or queued.
  private want = new Map<string, boolean>();
  private sending = new Set<string>();
  // Dates on screen, counted per watcher, and each date's poll still out.
  private watched = new Map<string, number>();
  private polling = new Map<string, AbortController>();
  private timer: unknown = null;
  private listeners = new Set<() => void>();
  private failed: MarkFailure | null = null;
  private failures = 0;
  private disposed = false;

  constructor(private env: MarksEnv) {
    env.doc.addEventListener("visibilitychange", this.onShow);
    env.win.addEventListener("focus", this.onShow);
  }

  // --- reading (stable functions, for useSyncExternalStore) ---------------

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  // What the box shows: the clicked state while its write is out, else the
  // newest state read or written.
  isMade = (id: string): boolean => this.want.get(id) ?? this.known.get(id)?.made ?? false;

  failure = (): MarkFailure | null => this.failed;

  clearFailure = (seq: number): void => {
    if (this.failed?.seq !== seq) return;
    this.failed = null;
    this.emit();
  };

  // --- reads ---------------------------------------------------------------

  // Taken just before a /api/games request; ingest its games with it.
  readStamp = (): number => ++this.clock;

  ingest = (games: readonly GameMark[], stamp: number): void => {
    let changed = false;
    for (const g of games) {
      if (typeof g.made === "boolean") changed = this.learn(g.contestId, g.made, stamp) || changed;
    }
    if (changed) this.emit();
  };

  // Polls the date while anything watches it (the page showing it is on
  // screen); returns the unwatch function.
  watch = (date: string): (() => void) => {
    const n = this.watched.get(date) ?? 0;
    this.watched.set(date, n + 1);
    if (n === 0 && !this.disposed && this.visible()) {
      void this.poll(date);
      if (this.timer === null) this.schedule();
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.watched.get(date) ?? 1) - 1;
      if (left > 0) this.watched.set(date, left);
      else this.watched.delete(date);
      if (this.watched.size === 0) this.stop();
    };
  };

  // --- writes --------------------------------------------------------------

  set = (id: string, made: boolean): void => {
    if (this.disposed) return;
    this.want.set(id, made);
    // A new click on the game that failed retires its error.
    if (this.failed?.contestId === id) this.failed = null;
    this.emit();
    if (!this.sending.has(id)) void this.send(id);
  };

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.env.doc.removeEventListener("visibilitychange", this.onShow);
    this.env.win.removeEventListener("focus", this.onShow);
    this.listeners.clear();
  }

  // --- internals -----------------------------------------------------------

  private emit(): void {
    for (const fn of [...this.listeners]) fn();
  }

  private visible(): boolean {
    return this.env.doc.visibilityState === "visible";
  }

  // Keeps a value only over an older one. True when the shown state changed.
  private learn(id: string, made: boolean, at: number): boolean {
    const k = this.known.get(id);
    if (k && k.at > at) return false;
    const before = this.isMade(id);
    this.known.set(id, { made, at });
    return this.isMade(id) !== before;
  }

  // A JSON request that settles within REQUEST_TIMEOUT_MS whatever the
  // network does (an unanswered write would otherwise hold its game's
  // queue forever), or once ctl is aborted.
  private async request(
    url: string,
    init: RequestInit,
    ctl = new AbortController(),
  ): Promise<{ ok: boolean; body: unknown }> {
    let handle: unknown;
    const timeout = new Promise<never>((_, reject) => {
      handle = this.env.setTimeout(() => {
        ctl.abort();
        reject(new Error("timed out"));
      }, REQUEST_TIMEOUT_MS);
      ctl.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
    const work = (async () => {
      const res = await this.env.fetch(url, { ...init, signal: ctl.signal });
      return { ok: res.ok, body: (await res.json().catch(() => null)) as unknown };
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

  // fresh: replace a poll of the date that is still out (a page shown again
  // or refocused wants an answer from now); otherwise one is enough.
  private async poll(date: string, fresh = false): Promise<void> {
    if (this.disposed) return;
    const out = this.polling.get(date);
    if (out && !fresh) return;
    out?.abort();
    const ctl = new AbortController();
    this.polling.set(date, ctl);
    const stamp = ++this.clock;
    try {
      const { ok, body } = await this.request(`/api/marks?date=${date}`, { cache: "no-store" }, ctl);
      const b = body as { date?: unknown; made?: unknown; unmade?: unknown } | null;
      const ids = (x: unknown): x is string[] => Array.isArray(x) && x.every((id) => typeof id === "string");
      if (!ok || !b || b.date !== date || !ids(b.made) || !ids(b.unmade) || this.disposed) return;
      let changed = false;
      for (const id of b.made) changed = this.learn(id, true, stamp) || changed;
      for (const id of b.unmade) changed = this.learn(id, false, stamp) || changed;
      if (changed) this.emit();
    } catch {
      // Offline, timed out or replaced: the next poll tries again.
    } finally {
      if (this.polling.get(date) === ctl) this.polling.delete(date);
    }
  }

  private pollAll(fresh = false): void {
    for (const date of this.watched.keys()) void this.poll(date, fresh);
  }

  private schedule(): void {
    this.stop();
    if (this.disposed || !this.visible() || this.watched.size === 0) return;
    this.timer = this.env.setTimeout(() => {
      this.timer = null;
      this.pollAll();
      this.schedule();
    }, POLL_MS);
  }

  private stop(): void {
    if (this.timer === null) return;
    this.env.clearTimeout(this.timer);
    this.timer = null;
  }

  // Shown again or focused: poll now and restart the cadence. Hidden: stop.
  private onShow = (): void => {
    if (this.disposed) return;
    if (!this.visible()) {
      this.stop();
      return;
    }
    this.pollAll(true);
    this.schedule();
  };

  private async send(id: string): Promise<void> {
    const made = this.want.get(id);
    if (made === undefined) return;
    this.sending.add(id);
    let ok = false;
    try {
      const r = await this.request("/api/marks", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contestId: id, made }),
      });
      const b = r.body as { contestId?: unknown; made?: unknown } | null;
      if (r.ok && b && b.contestId === id && typeof b.made === "boolean") {
        this.learn(id, b.made, ++this.clock);
        ok = true;
      }
    } catch {
      // Reported below.
    }
    this.sending.delete(id);
    if (this.disposed) return;
    const latest = this.want.get(id);
    if (latest !== undefined && latest !== made) {
      // Clicked again while this write was out: send the newest state.
      void this.send(id);
      return;
    }
    this.want.delete(id);
    if (!ok) this.failed = { contestId: id, made, seq: ++this.failures };
    this.emit();
  }
}
