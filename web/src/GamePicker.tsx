import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  addDays,
  finalText,
  hasStarted,
  isRealDate,
  type DatesResponse,
  type Game,
  type GamesResponse,
  type Scope,
} from "./lib";
import {
  SCOPES,
  finalsStartDate,
  gameTimeOf,
  listKey,
  longDate,
  matchupName,
  pickerRange,
  pickerStartDate,
  searchGames,
} from "./gamePrefill";
import {
  FetchFinalButton,
  MarkBox,
  MarkKey,
  ScoreChangedBadge,
  finals,
  useFinal,
  useFinalHandoff,
  useWatchMarks,
} from "./MarkBox";

// Game Preview's "Select a game" (spec 2026-09-30): a date's games from both
// the California and National lists, searchable; choosing one fills the
// form (every field stays editable). Final Score has the same picker (spec
// 2026-11-07, mode "final"), its rows built around each game's final.

// Which card the picker serves.
//   preview  Game Preview: each row's "Preview made" box, then the matchup
//            over its kickoff and venue; opens on the first date with games
//   final    Final Score: each row's "Final made" box (only a game with a
//            final has one), then the matchup over its final, its Fetch
//            final button (started without a final) or its kickoff, and
//            its venue; opens on the latest date with finals
export type PickerMode = "preview" | "final";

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

// Final Score's row: the "Final made" box once the game has a final (an
// empty slot of the box's width otherwise, so the matchups line up), then
// the matchup over a line with the final and its score changed badge, the
// Fetch final button for a game that has started without one, or the
// kickoff, then the venue. The final comes from the finals store, so one a
// press brings back shows at once. A button cannot hold another, so the
// row's pick button holds the matchup and stretches over the whole row (its
// ::after) and Fetch final sits above it. When a final replaces a Fetch
// final button that had keyboard focus, the focus moves to the row's pick
// button (useFinalHandoff).
const FinalRow = memo(function FinalRow({
  g,
  selected,
  active,
  boxActive,
  started,
  onPick,
  onFocus,
}: {
  g: Game;
  selected: boolean;
  active: boolean;
  // The boxes' Tab stop sits on this row's box.
  boxActive: boolean;
  started: boolean;
  onPick: (g: Game) => void;
  onFocus: (id: string) => void;
}) {
  const final = useFinal(g);
  const { linkRef, onLanded } = useFinalHandoff<HTMLButtonElement>(final);
  const lineId = useId();
  return (
    <div
      className={
        "flex border-b border-l-2 border-b-zinc-800/60 " +
        (selected ? "border-l-amber-400 bg-amber-400/10" : "border-l-transparent")
      }
    >
      {final ? (
        <MarkBox
          kind="final"
          id={g.contestId}
          name={matchupName(g)}
          score={final}
          compact
          tabIndex={boxActive ? 0 : -1}
          onFocus={() => onFocus(g.contestId)}
          className="self-stretch pl-2 pr-1.5"
        />
      ) : (
        <span aria-hidden className="w-7 shrink-0" />
      )}
      <div
        data-pick
        className="relative flex min-w-0 flex-1 flex-col gap-0.5 py-1.5 pl-1 pr-2.5 focus-within:bg-zinc-900 hover:bg-zinc-900"
      >
        <button
          ref={linkRef}
          type="button"
          data-row
          tabIndex={active ? 0 : -1}
          onClick={() => onPick(g)}
          onFocus={() => onFocus(g.contestId)}
          aria-pressed={selected}
          aria-describedby={lineId}
          className="min-w-0 text-left after:absolute after:inset-0 focus:outline-none"
        >
          <span className="block truncate text-[13px] font-semibold text-zinc-100">
            {g.away.name} <span className="font-normal text-zinc-500">{g.neutral ? "vs" : "at"}</span> {g.home.name}
          </span>
        </button>
        {/* On one baseline: Fetch final's larger text sat low when centered. */}
        <span className="flex w-full min-w-0 items-baseline gap-1 text-[11px] text-zinc-400">
          {!final && started && (
            // Positioned, so it paints over the stretched pick button (later
            // in the page) but under the list's sticky heading (z-index 1).
            // Its margins take back more than its padding, so it never sets
            // the line's height (every row stays as tall as one with a
            // final), and its label lines up with the line's other text.
            // Like the boxes, only the active row's is a Tab stop: on a
            // Friday night every game shows one.
            <FetchFinalButton
              g={g}
              tight
              tabIndex={active ? 0 : -1}
              onFocus={() => onFocus(g.contestId)}
              onLanded={onLanded}
              className="relative -mx-1 -my-1.5 shrink-0"
            />
          )}
          {/* The pick button's description: the final or the kickoff, then
              the venue (Fetch final sits outside it, the separator is
              hidden from it). */}
          <span id={lineId} className="flex min-w-0 items-baseline gap-1">
            {final ? (
              <>
                <span className="shrink-0 font-semibold text-zinc-100 tabular-nums">{finalText(final)}</span>
                <ScoreChangedBadge id={g.contestId} />
              </>
            ) : (
              !started && <span className="shrink-0">{gameTimeOf(g) || "TBA"}</span>
            )}
            <span aria-hidden className="shrink-0">
              ·
            </span>
            <span className="truncate">
              {g.venueCity ?? "?"}, {g.venueState ?? "?"}
            </span>
          </span>
        </span>
      </div>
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
  mode = "preview",
  nowMs = 0,
}: {
  board: Board;
  today: string;
  selection: Selection | null;
  // The selection's game is on neither list of its date any more.
  missing: boolean;
  // The card is hidden (another prompt shown, or the Prompts page under
  // Games): the list has no size then.
  hidden: boolean;
  onPick: (g: Game) => void;
  mode?: PickerMode;
  // App's clock, for which games have started (mode "final" only).
  nowMs?: number;
}) {
  const isFinal = mode === "final";
  const [date, setDate] = useState(selection?.date ?? today);
  // Whether a pick, a selection or the user set the date; until then the
  // picker opens on the date it looks up (see below).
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

  // A new selection lists its own date. One chosen elsewhere (a Preview or
  // Final tap, a deep link, Back or Forward) also clears a search that would
  // hide it; one picked here is already on screen, so the list does not
  // move.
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

  // Whether the picker has shown yet: a hidden one (another prompt shown
  // first) looks nothing up until then.
  const [seen, setSeen] = useState(!hidden);
  useEffect(() => {
    if (!hidden) setSeen(true);
  }, [hidden]);

  // Game Preview: today when it has games (either list), otherwise the next
  // date that has any (decided 2026-09-30). Final Score: the latest date
  // with a final (spec 2026-11-07), or today when none has one. A failed
  // lookup stays on today. Its lists load after it (ready).
  useEffect(() => {
    if (chosen.current || !seen) return;
    let live = true;
    const { from, to } = pickerRange(today);
    fetch(isFinal ? "/api/finals/latest" : `/api/dates?from=${from}&to=${to}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<unknown>;
      })
      .then((d) => {
        if (!live || chosen.current) return;
        setDate(isFinal ? finalsStartDate(today, d) : pickerStartDate(today, d as DatesResponse));
      })
      .catch(() => undefined)
      .finally(() => {
        if (live) setReady(true);
      });
    return () => {
      live = false;
    };
  }, [today, seen, isFinal]);

  // The listed date's marks of the picker's kind ("Preview made" or "Final
  // made") stay polled while the page is up.
  useWatchMarks(ready ? date : null, !hidden, isFinal ? "final" : "preview");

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
  // Final Score: the listed games with a final, which have a box, from the
  // finals store (a fetched final counts at once). The boxes' Tab stop sits
  // on the active row's box, else on the first box in the list. Game
  // Preview's rows all have a box, so it is always the active row's.
  const boxedKey = useSyncExternalStore(finals.subscribe, () =>
    isFinal
      ? shown
          .filter((g) => finals.finalOf(g) !== null)
          .map((g) => g.contestId)
          .join(" ")
      : "",
  );
  const boxed = useMemo(() => new Set(boxedKey ? boxedKey.split(" ") : []), [boxedKey]);
  const hasBox = (id: string) => !isFinal || boxed.has(id);
  const boxId = activeId && hasBox(activeId) ? activeId : shown.find((g) => hasBox(g.contestId))?.contestId;

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const focused = document.activeElement;
    // From a row's Fetch final the keys move between rows, as from the row
    // itself (not every row has one).
    const from =
      focused instanceof HTMLButtonElement && focused.dataset.fetchFinal !== undefined
        ? (focused.closest("[data-pick]")?.querySelector<HTMLElement>("button[data-row]") ?? focused)
        : focused;
    const kind = !(from instanceof HTMLInputElement)
      ? "button[data-row]"
      : from.dataset.mark !== undefined
        ? "input[data-mark]"
        : from.dataset.finalMark !== undefined
          ? "input[data-final-mark]"
          : "button[data-row]";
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
    // Final Score's pick button holds only the matchup line: its row's
    // stretch area ([data-pick]) is the whole row.
    const pressed = box?.querySelector<HTMLElement>('button[aria-pressed="true"]');
    const row = pressed?.closest<HTMLElement>("[data-pick]") ?? pressed;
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
                      <MarkKey kind={isFinal ? "final" : "preview"} className="font-semibold" />
                    </h4>
                    {l.games.map((g) =>
                      isFinal ? (
                        <FinalRow
                          key={g.contestId}
                          g={g}
                          selected={selection?.game === g.contestId}
                          active={g.contestId === activeId}
                          boxActive={g.contestId === boxId}
                          started={hasStarted(g, nowMs)}
                          onPick={pick}
                          onFocus={focusRow}
                        />
                      ) : (
                        <Row
                          key={g.contestId}
                          g={g}
                          selected={selection?.game === g.contestId}
                          active={g.contestId === activeId}
                          onPick={pick}
                          onFocus={focusRow}
                        />
                      ),
                    )}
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
