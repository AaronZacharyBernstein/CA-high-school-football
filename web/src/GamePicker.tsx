import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { addDays, isRealDate, type DatesResponse, type Game, type GamesResponse, type Scope } from "./lib";
import { SCOPES, gameTimeOf, listKey, longDate, matchupName, pickerRange, pickerStartDate, searchGames } from "./gamePrefill";
import { MarkBox, MarkKey, useWatchMarks } from "./MarkBox";

// Game Preview's "Select a game" (spec 2026-09-30): a date's games from both
// the California and National lists, searchable; choosing one fills the
// form (every field stays editable).

// The board's list cache, shared from App: a date the picker opens loads
// once, and the board and the picker reuse each other's lists.
export interface Board {
  data: Record<string, GamesResponse>;
  errors: Record<string, string>;
  load: (scope: Scope, date: string) => Promise<void>;
}

// The game the form was last filled from: the Games tab's Preview action, a
// deep link, Back or Forward, or this picker. nonce grows with every pick, so
// choosing the same game again refills the form.
export interface Selection {
  date: string;
  game: string;
  nonce: number;
}

const NAMES: Record<Scope, string> = { ca: "California", natl: "National" };
const HEADING = "text-[11px] font-extrabold uppercase tracking-wider text-zinc-500";
// 16 px on touch screens: iOS zooms the page into any smaller focused field.
const FIELD =
  "min-w-0 rounded-lg border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-amber-400 focus:outline-none pointer-coarse:text-base";
const STEP = "shrink-0 rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-zinc-400 hover:border-zinc-600";

// One game: its "Preview made" box, then the row that picks it. The list
// keeps one Tab stop per kind (the active row's box and its row); the arrow
// keys, Home and End move between rows, or between boxes from a box.
const Row = memo(function Row({
  g,
  selected,
  active,
  onPick,
  onFocus,
}: {
  g: Game;
  selected: boolean;
  active: boolean;
  onPick: (g: Game) => void;
  onFocus: (id: string) => void;
}) {
  return (
    <div
      className={
        "flex border-b border-l-2 border-b-zinc-800/60 " +
        (selected ? "border-l-amber-400 bg-amber-400/10" : "border-l-transparent")
      }
    >
      <MarkBox
        id={g.contestId}
        name={matchupName(g)}
        compact
        tabIndex={active ? 0 : -1}
        onFocus={() => onFocus(g.contestId)}
        className="self-stretch pl-2 pr-1.5"
      />
      <button
        type="button"
        data-row
        tabIndex={active ? 0 : -1}
        onClick={() => onPick(g)}
        onFocus={() => onFocus(g.contestId)}
        aria-pressed={selected}
        className="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5 pl-1 pr-2.5 text-left hover:bg-zinc-900 focus:bg-zinc-900 focus:outline-none"
      >
        <span className="w-full truncate text-[13px] font-semibold text-zinc-100">
          {g.away.name} <span className="font-normal text-zinc-500">{g.neutral ? "vs" : "at"}</span> {g.home.name}
        </span>
        <span className="w-full truncate text-[11px] text-zinc-400">
          {gameTimeOf(g) || "TBA"} · {g.venueCity ?? "?"}, {g.venueState ?? "?"}
        </span>
      </button>
    </div>
  );
});

export default function GamePicker({
  board,
  today,
  selection,
  missing,
  hidden,
  onPick,
}: {
  board: Board;
  today: string;
  selection: Selection | null;
  // The selection's game is on neither list of its date any more.
  missing: boolean;
  // The Prompts page is hidden (under Games): the list has no size then.
  hidden: boolean;
  onPick: (g: Game) => void;
}) {
  const [date, setDate] = useState(selection?.date ?? today);
  // Whether a pick, a selection or the user set the date; until then the
  // picker opens on the first date with games.
  const chosen = useRef(!!selection);
  // False while that first date is being looked up: nothing loads yet.
  const [ready, setReady] = useState(!!selection);
  const [q, setQ] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const { data, errors, load } = board;

  // A pick made in this list (its search stays; the row is on screen).
  const pickedHere = useRef<string | null>(null);
  // The selection whose row has been brought into view (see below), and
  // whether a search cleared for a new selection has yet to render.
  const shownFor = useRef(0);
  const waitClear = useRef(false);
  const pick = useCallback(
    (g: Game) => {
      pickedHere.current = g.contestId;
      onPick(g);
    },
    [onPick],
  );
  const focusRow = useCallback((id: string) => setFocusId(id), []);

  // A new selection lists its own date. One chosen elsewhere (a Preview tap,
  // a deep link, Back or Forward) also clears a search that would hide it;
  // one picked here is already on screen, so the list does not move.
  useEffect(() => {
    if (!selection) return;
    chosen.current = true;
    setReady(true);
    setDate(selection.date);
    if (selection.game === pickedHere.current) shownFor.current = selection.nonce;
    else {
      waitClear.current = q !== "";
      setQ("");
    }
    pickedHere.current = null;
    // Only a new selection runs this; q is read as it stands then.
  }, [selection]);

  // Today when it has games (either list), otherwise the next date that has
  // any (decided 2026-09-30). A failed lookup stays on today.
  useEffect(() => {
    if (chosen.current) return;
    let live = true;
    const { from, to } = pickerRange(today);
    fetch(`/api/dates?from=${from}&to=${to}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<DatesResponse>;
      })
      .then((d) => {
        if (live && !chosen.current) setDate(pickerStartDate(today, d));
      })
      .catch(() => undefined)
      .finally(() => {
        if (live) setReady(true);
      });
    return () => {
      live = false;
    };
  }, [today]);

  // The listed date's "Preview made" marks stay polled while the page is up.
  useWatchMarks(ready ? date : null, !hidden);

  useEffect(() => {
    if (!ready) return;
    for (const s of SCOPES) {
      const k = listKey(s, date);
      if (!data[k] && !errors[k]) void load(s, date);
    }
  }, [ready, date, data, errors, load]);

  const setDay = (d: string) => {
    if (!isRealDate(d)) return;
    chosen.current = true;
    setReady(true);
    setDate(d);
  };

  const lists = SCOPES.map((s) => {
    const k = listKey(s, date);
    const resp = data[k];
    return { scope: s, resp, error: errors[k], games: searchGames(resp?.games ?? [], q) };
  });
  const loaded = ready && lists.every((l) => l.resp || l.error);
  const total = lists.reduce((n, l) => n + (l.resp?.games.length ?? 0), 0);
  const shown = lists.flatMap((l) => l.games);
  const failed = lists.some((l) => l.error);
  // The row the list's Tab stop sits on: the focused one, else the
  // selected one, else the first.
  const ids = new Set(shown.map((g) => g.contestId));
  const activeId =
    (focusId && ids.has(focusId) && focusId) ||
    (selection && ids.has(selection.game) && selection.game) ||
    shown[0]?.contestId;

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = document.activeElement;
    const kind = from instanceof HTMLInputElement && from.dataset.mark !== undefined ? "input[data-mark]" : "button[data-row]";
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(kind)];
    const at = items.indexOf(from as HTMLElement);
    if (at < 0) return;
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, to))].focus();
  };

  // Once per selection from elsewhere, bring its row into the list's view
  // when it is out of sight (a Preview tap or a link lands far down a
  // Friday's ~400 games). Only the list scrolls, never the page; it waits
  // until the list is on screen, unfiltered, with the row in it.
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!selection || shownFor.current === selection.nonce || !loaded || hidden || date !== selection.date) return;
    if (waitClear.current) {
      if (q !== "") return;
      waitClear.current = false;
    }
    const box = listRef.current;
    const row = box?.querySelector<HTMLElement>('button[aria-pressed="true"]');
    if (!box || !row || box.getClientRects().length === 0) return;
    shownFor.current = selection.nonce;
    const b = box.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    // Just under the sticky list heading (about 28 px).
    if (r.top < b.top + 28 || r.bottom > b.bottom) box.scrollTop += r.top - b.top - 32;
  }, [selection, loaded, hidden, date, q]);

  return (
    <fieldset className="min-w-0">
      <legend className={HEADING}>
        Select a game{" "}
        <span className="ml-1 font-semibold normal-case tracking-normal text-zinc-400">fills the form</span>
      </legend>
      <div className="mt-1.5 flex flex-col gap-1.5">
        <div className="flex gap-1.5">
          <button type="button" aria-label="Previous day" onClick={() => setDay(addDays(date, -1))} className={STEP}>
            &#8249;
          </button>
          <input
            type="date"
            aria-label="Date to list games for"
            value={date}
            onChange={(e) => setDay(e.target.value)}
            className={`${FIELD} flex-1`}
          />
          <button type="button" aria-label="Next day" onClick={() => setDay(addDays(date, 1))} className={STEP}>
            &#8250;
          </button>
        </div>
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search team"
          aria-label="Search team"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          className={FIELD}
        />
        {missing && selection && (
          <p className="text-xs text-red-300">
            The linked game is no longer on the board for {longDate(selection.date)}.
          </p>
        )}
        <div
          ref={listRef}
          onKeyDown={onListKey}
          className="scroll-box max-h-64 scroll-pt-7 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950"
        >
          {!loaded ? (
            <p className="p-3 text-sm text-zinc-500">Loading games...</p>
          ) : total === 0 && !failed ? (
            <p className="p-3 text-sm text-zinc-500">No games on {longDate(date)}.</p>
          ) : (
            <>
              {lists.map((l) =>
                l.error ? (
                  <p key={l.scope} className="p-3 text-sm text-red-300">
                    Could not load the {NAMES[l.scope]} list ({l.error}).{" "}
                    <button type="button" onClick={() => void load(l.scope, date)} className="font-semibold underline">
                      Retry
                    </button>
                  </p>
                ) : l.games.length > 0 ? (
                  <section key={l.scope} aria-label={`${NAMES[l.scope]} games`}>
                    <h4
                      className={`sticky top-0 z-[1] flex items-baseline justify-between gap-2 border-b border-zinc-800 bg-zinc-950 px-2.5 py-1 ${HEADING}`}
                    >
                      <span>
                        {NAMES[l.scope]} · {l.games.length}
                      </span>
                      <MarkKey className="font-semibold" />
                    </h4>
                    {l.games.map((g) => (
                      <Row
                        key={g.contestId}
                        g={g}
                        selected={selection?.game === g.contestId}
                        active={g.contestId === activeId}
                        onPick={pick}
                        onFocus={focusRow}
                      />
                    ))}
                  </section>
                ) : null,
              )}
              {shown.length === 0 && total > 0 && (
                <p className="p-3 text-sm text-zinc-500">No team on {longDate(date)} matches "{q.trim()}".</p>
              )}
            </>
          )}
        </div>
      </div>
    </fieldset>
  );
}
