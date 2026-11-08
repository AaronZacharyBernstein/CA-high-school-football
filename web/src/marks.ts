// Shared per-game marks: "Preview made" (spec 2026-10-01; GET and PUT
// /api/marks, src/api.ts) and "Final made" (spec 2026-11-07; GET and PUT
// /api/final-marks), one flag per game, seen by everyone who uses the site
// and changed by anyone. Both work the same way, so one class serves both,
// set up per mark by a MarksConfig. Each store is the frontend's single
// source for its mark: the Games tab, the prompt pickers and the prompt
// cards all read it, so a tick shows everywhere at once. No React or DOM here
// (the browser hooks it needs are passed in), so the root test suite drives
// it (test/marks.test.ts, the whole suite for both marks); MarkBox.tsx holds
// the page's two instances.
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
// "Final made" also carries a changed flag: the game's stored final changed
// after the box was checked (a correction read from MaxPreps), so the
// graphic made from it is out of date. The server clears it only when the
// box is unchecked and checked again; a click here clears it at once, since
// a click always does one or the other, and the write's answer then says
// what the server holds. A poll or a write's answer carries the flag but not
// the corrected score, so the store tells onChanged's listeners when a
// game's flag turns on there (App then loads the lists that show the game
// again, and the new score arrives with the badge); a list that turns it on
// brings the score itself. A Final made click also sends the score its page
// showed for the game (spec 2026-11-08): a server holding a different final
// (the page was out of date) answers changed at once, and onChanged then
// brings the stored score.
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

// What a /api/games game carries for the stores. Each field is absent from
// a worker that predates its mark.
export interface GameMark {
  contestId: string;
  made?: boolean;
  finalMade?: boolean;
  finalChanged?: boolean;
}

// Which mark a store holds.
export interface MarksConfig {
  // GET <endpoint>?date=YYYY-MM-DD polls a date, PUT <endpoint> writes.
  endpoint: string;
  // The /api/games field that carries the mark.
  field: "made" | "finalMade";
  // Final marks only: the /api/games field with the changed flag. The polls
  // then also list the date's changed games (changed, a subset of made), and
  // a write's answer says whether its game is changed.
  changedField?: "finalChanged";
}

export const PREVIEW_MARKS: MarksConfig = { endpoint: "/api/marks", field: "made" };
export const FINAL_MARKS: MarksConfig = {
  endpoint: "/api/final-marks",
  field: "finalMade",
  changedField: "finalChanged",
};

// The score a page showed beside a Final made box when it was clicked: the
// game's final on the board's own away and home teams.
export interface ShownScore {
  away: number;
  home: number;
}

// The latest write that failed (and was reverted); seq grows with each.
export interface MarkFailure {
  contestId: string;
  made: boolean;
  seq: number;
}

interface Known {
  made: boolean;
  // Only ever true on a checked game.
  changed: boolean;
  // The counter value of the read or write it came from.
  at: number;
}

const ids = (x: unknown): x is string[] => Array.isArray(x) && x.every((id) => typeof id === "string");

export class Marks {
  private clock = 0;
  private known = new Map<string, Known>();
  // The state clicked for a game whose write is still out or queued, and
  // the score its page showed then (Final made only).
  private want = new Map<string, boolean>();
  private wantShown = new Map<string, ShownScore | null>();
  private sending = new Set<string>();
  // Dates on screen, counted per watcher, and each date's poll still out.
  private watched = new Map<string, number>();
  private polling = new Map<string, AbortController>();
  private timer: unknown = null;
  private listeners = new Set<() => void>();
  private changeListeners = new Set<(ids: string[], date: string | null) => void>();
  private failed: MarkFailure | null = null;
  private failures = 0;
  private disposed = false;

  constructor(
    private env: MarksEnv,
    private config: MarksConfig = PREVIEW_MARKS,
  ) {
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

  // Whether the game's final changed after its box was checked (final marks
  // only; always false for Preview made): false while a click's write is
  // out, else the newest state read or written.
  isChanged = (id: string): boolean => !this.want.has(id) && (this.known.get(id)?.changed ?? false);

  failure = (): MarkFailure | null => this.failed;

  // Final marks only: fn hears the games whose changed flag a poll (date:
  // the polled date) or a write's answer (date: null) turned on, once per
  // turn. Returns the unsubscribe function.
  onChanged = (fn: (ids: string[], date: string | null) => void): (() => void) => {
    this.changeListeners.add(fn);
    return () => {
      this.changeListeners.delete(fn);
    };
  };

  clearFailure = (seq: number): void => {
    if (this.failed?.seq !== seq) return;
    this.failed = null;
    this.emit();
  };

  // --- reads ---------------------------------------------------------------

  // Taken just before a /api/games request; ingest its games with it.
  readStamp = (): number => ++this.clock;

  ingest = (games: readonly GameMark[], stamp: number): void => {
    const { field, changedField } = this.config;
    let dirty = false;
    for (const g of games) {
      const made = g[field];
      if (typeof made !== "boolean") continue;
      const changed = changedField !== undefined && g[changedField] === true;
      dirty = this.learn(g.contestId, made, changed, stamp) || dirty;
    }
    if (dirty) this.emit();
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

  // shown: the score the page showed beside the box (Final made only; the
  // Preview made store never sends one).
  set = (id: string, made: boolean, shown: ShownScore | null = null): void => {
    if (this.disposed) return;
    this.want.set(id, made);
    this.wantShown.set(id, shown);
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
    this.changeListeners.clear();
  }

  // --- internals -----------------------------------------------------------

  private emit(): void {
    for (const fn of [...this.listeners]) fn();
  }

  private visible(): boolean {
    return this.env.doc.visibilityState === "visible";
  }

  // What a game's box and badge show, as one comparable value.
  private shown(id: string): number {
    return (this.isMade(id) ? 1 : 0) + (this.isChanged(id) ? 2 : 0);
  }

  // The changed flag as last read or written (a click's write still out
  // aside).
  private knownChanged(id: string): boolean {
    return this.known.get(id)?.changed ?? false;
  }

  private tellChanged(ids: string[], date: string | null): void {
    if (ids.length === 0) return;
    for (const fn of [...this.changeListeners]) fn(ids, date);
  }

  // Keeps a value only over an older one. True when what the game shows
  // changed.
  private learn(id: string, made: boolean, changed: boolean, at: number): boolean {
    const k = this.known.get(id);
    if (k && k.at > at) return false;
    const before = this.shown(id);
    this.known.set(id, { made, changed: made && changed, at });
    return this.shown(id) !== before;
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
      const { ok, body } = await this.request(`${this.config.endpoint}?date=${date}`, { cache: "no-store" }, ctl);
      const b = body as { date?: unknown; made?: unknown; unmade?: unknown; changed?: unknown } | null;
      if (!ok || !b || b.date !== date || !ids(b.made) || !ids(b.unmade) || this.disposed) return;
      // A final marks poll without its changed list is malformed too.
      if (this.config.changedField !== undefined && !ids(b.changed)) return;
      const changed = new Set(this.config.changedField !== undefined ? (b.changed as string[]) : []);
      let dirty = false;
      const turned: string[] = [];
      for (const id of b.made) {
        const was = this.knownChanged(id);
        dirty = this.learn(id, true, changed.has(id), stamp) || dirty;
        if (!was && this.knownChanged(id)) turned.push(id);
      }
      for (const id of b.unmade) dirty = this.learn(id, false, false, stamp) || dirty;
      if (dirty) this.emit();
      this.tellChanged(turned, date);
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
    // A checking Final made write names the score its click saw.
    const shown = this.config.changedField !== undefined && made ? (this.wantShown.get(id) ?? null) : null;
    this.sending.add(id);
    let ok = false;
    let turned = false;
    try {
      const r = await this.request(this.config.endpoint, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          shown ? { contestId: id, made, shown: { away: shown.away, home: shown.home } } : { contestId: id, made },
        ),
      });
      const b = r.body as { contestId?: unknown; made?: unknown; changed?: unknown } | null;
      if (r.ok && b && b.contestId === id && typeof b.made === "boolean") {
        // A missing changed reads as false, what a click leaves. A true one
        // means the server holds a final other than the one this page
        // showed: the box was already checked on the server (another
        // session checked it) over a final corrected since, or this page
        // still showed an older score.
        const was = this.knownChanged(id);
        this.learn(id, b.made, this.config.changedField !== undefined && b.changed === true, ++this.clock);
        turned = !was && this.knownChanged(id);
        ok = true;
      }
    } catch {
      // Reported below.
    }
    this.sending.delete(id);
    if (this.disposed) return;
    if (turned) this.tellChanged([id], null);
    const latest = this.want.get(id);
    if (latest !== undefined && latest !== made) {
      // Clicked again while this write was out: send the newest state.
      void this.send(id);
      return;
    }
    this.want.delete(id);
    this.wantShown.delete(id);
    if (!ok) this.failed = { contestId: id, made, seq: ++this.failures };
    this.emit();
  }
}
