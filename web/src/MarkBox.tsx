import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import { FLASH_MS, Finals, fetchHint, fetchLabel, outcomeText, type FetchStatus } from "./finals";
import { matchupName } from "./gamePrefill";
import type { FinalInfo, Game } from "./lib";
import { FINAL_MARKS, Marks, PREVIEW_MARKS, type MarksEnv, type ShownScore } from "./marks";

// The page's per-game stores, one of each for the whole app, so the Games
// tab, the prompt pickers and the prompt cards share every mark and final:
//   marks       the "Preview made" marks (marks.ts)
//   finalMarks  the "Final made" marks, with their score changed flag
//   finals      the finals that Fetch final presses brought back (finals.ts)
const browser: MarksEnv = {
  fetch: (url, init) => window.fetch(url, init),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
  doc: document,
  win: window,
};
export const marks = new Marks(browser, PREVIEW_MARKS);
export const finalMarks = new Marks(browser, FINAL_MARKS);
export const finals = new Finals(browser);

export const MARK_LABEL = "Preview made";
export const FINAL_MARK_LABEL = "Final made";

export type MarkKind = "preview" | "final";

// Each mark's store, label and accent: Preview made emerald, Final made sky,
// on a checked box and in the list headings' key alike.
const KINDS = {
  preview: {
    store: marks,
    label: MARK_LABEL,
    made: "text-emerald-300",
    accent: "accent-emerald-500",
    key: "text-emerald-300/90",
    swatch: "border-emerald-400 bg-emerald-500/70",
  },
  final: {
    store: finalMarks,
    label: FINAL_MARK_LABEL,
    made: "text-sky-300",
    accent: "accent-sky-500",
    key: "text-sky-300/90",
    swatch: "border-sky-400 bg-sky-500/70",
  },
} as const;

// Hands one /api/games list to every per-game store. Call it just before the
// request: each store ranks the list's values against its own reads and
// writes by when the request started. The returned function takes the
// list's games.
export function listReader(): (games: readonly Game[]) => void {
  const preview = marks.readStamp();
  const final = finalMarks.readStamp();
  const fetched = finals.readStamp();
  return (games) => {
    marks.ingest(games, preview);
    finalMarks.ingest(games, final);
    finals.ingest(games, fetched);
  };
}

export function useMade(id: string, kind: MarkKind = "preview"): boolean {
  const { store } = KINDS[kind];
  return useSyncExternalStore(store.subscribe, () => store.isMade(id));
}

// Polls the date's marks of one kind while active: the page that shows it is
// on screen (the store itself also stops while the browser tab is hidden).
export function useWatchMarks(date: string | null, active: boolean, kind: MarkKind = "preview"): void {
  useEffect(() => (date && active ? KINDS[kind].store.watch(date) : undefined), [date, active, kind]);
}

// Whether the game's "Final made" box is checked over a final that has
// changed since (see ScoreChangedBadge).
export function useScoreChanged(id: string): boolean {
  return useSyncExternalStore(finalMarks.subscribe, () => finalMarks.isMade(id) && finalMarks.isChanged(id));
}

// The final to show for a game: one a Fetch final press brought back, else
// its list's. Null while it has none.
export function useFinal(g: Game): FinalInfo | null {
  return useSyncExternalStore(finals.subscribe, () => finals.finalOf(g));
}

export function useFetchStatus(id: string): FetchStatus {
  return useSyncExternalStore(finals.subscribe, () => finals.status(id));
}

// A game's "Preview made" (kind "preview", the default) or "Final made"
// (kind "final") checkbox. name ("Away at Home") goes into the accessible
// name, so a screen reader can tell a list's boxes apart.
//   full     the box and its label (game cards, the prompt cards)
//   compact  a 14 px box alone, for the tight compact rows and picker rows,
//            under a heading that explains it (MarkKey)
// The label element is the tap area; the caller sizes it (padding, and the
// text size of a full one) through className. A Preview made box carries
// data-mark=<contest id>, a Final made box data-final-mark=<contest id>.
export function MarkBox({
  id,
  name,
  kind = "preview",
  compact,
  className = "",
  tabIndex,
  onFocus,
  score,
}: {
  id: string;
  name: string;
  kind?: MarkKind;
  compact?: boolean;
  className?: string;
  tabIndex?: number;
  onFocus?: () => void;
  // Final made only: the score the page shows beside the box, sent with a
  // click so the server can tell when the page was out of date (marks.ts).
  score?: ShownScore | null;
}) {
  const k = KINDS[kind];
  const made = useMade(id, kind);
  const failed = useSyncExternalStore(k.store.subscribe, () => k.store.failure()?.contestId === id);
  return (
    <label
      title={compact ? k.label : undefined}
      className={
        "flex cursor-pointer select-none items-center " +
        (compact ? "justify-center " : "gap-1.5 rounded font-medium ") +
        (failed ? "text-red-300 " : made ? `${k.made} ` : "text-zinc-400 ") +
        className
      }
    >
      <input
        type="checkbox"
        data-mark={kind === "preview" ? id : undefined}
        data-final-mark={kind === "final" ? id : undefined}
        checked={made}
        onChange={(e) => k.store.set(id, e.target.checked, kind === "final" && score ? { away: score.away, home: score.home } : null)}
        aria-label={`${k.label}, ${name}`}
        aria-invalid={failed || undefined}
        tabIndex={tabIndex}
        onFocus={onFocus}
        className={
          (compact ? "size-3.5 " : "size-4 ") +
          `shrink-0 cursor-pointer ${k.accent} ` +
          (failed ? "rounded-sm outline-2 outline-offset-1 outline-red-500" : "")
        }
      />
      {!compact && k.label}
    </label>
  );
}

// Explains the compact boxes of one kind in a list heading: a small swatch
// in the kind's color, then the label in it too. In forced colors the
// swatch keeps its border. short: below 390 px the label drops "made"
// ("Preview", "Final"), so a heading with both keys stays one line on a 360
// px phone.
export function MarkKey({
  kind = "preview",
  short,
  className = "",
}: {
  kind?: MarkKind;
  short?: boolean;
  className?: string;
}) {
  const k = KINDS[kind];
  const [word, rest] = k.label.split(" ");
  return (
    <span aria-hidden className={`inline-flex shrink-0 items-center gap-1 normal-case tracking-normal ${k.key} ` + className}>
      <span className={`inline-block size-2.5 rounded-[2px] border ${k.swatch}`} />
      <span>
        {word}
        <span className={short ? "hidden min-[390px]:inline" : ""}> {rest}</span>
      </span>
    </span>
  );
}

// One kind's latest failed write, briefly: the box has already flipped back.
function MarkError({ kind }: { kind: MarkKind }) {
  const { store, label } = KINDS[kind];
  const failure = useSyncExternalStore(store.subscribe, store.failure);
  useEffect(() => {
    if (!failure) return;
    const t = window.setTimeout(() => store.clearFailure(failure.seq), 4000);
    return () => window.clearTimeout(t);
  }, [failure, store]);
  if (!failure) return null;
  return (
    <p className="rounded-lg border border-red-900 bg-red-950/95 px-3 py-2 text-xs font-medium text-red-200 shadow-lg">
      Could not save "{label}". The box was put back; try again.
    </p>
  );
}

// The page's toast for failed mark writes, naming the box that failed.
export function MarkErrorToast() {
  const preview = useSyncExternalStore(marks.subscribe, marks.failure);
  const final = useSyncExternalStore(finalMarks.subscribe, finalMarks.failure);
  return (
    <div
      role="alert"
      data-mark-error={preview || final ? "" : undefined}
      className="pointer-events-none fixed inset-x-0 bottom-4 z-20 flex flex-col items-center gap-2 px-4"
    >
      <MarkError kind="preview" />
      <MarkError kind="final" />
    </div>
  );
}

// "score changed": the game's stored final changed after its Final made box
// was checked (a correction from MaxPreps), so the graphic is out of date.
// It shows until the box is unchecked and checked again. compact (the
// compact rows): below 390 px it draws only an "!" (the words stay in its
// title and for screen readers), since the full badge widened the rows'
// right-hand column past its second line and squeezed the team names to
// nothing at 320 px (measured 2026-11-07, the record painted over the
// score). The "!" is the badge's ::before, so its text is "score changed"
// at every width.
export function ScoreChangedBadge({ id, compact, className = "" }: { id: string; compact?: boolean; className?: string }) {
  const changed = useScoreChanged(id);
  if (!changed) return null;
  return (
    <span
      data-score-changed={id}
      title="The final changed after Final made was checked. Uncheck and check the box once the graphic is redone."
      className={
        "shrink-0 whitespace-nowrap rounded bg-orange-900/60 px-1 text-[9px] font-bold uppercase text-orange-300 " +
        (compact ? "before:content-['!'] min-[390px]:before:content-none " : "") +
        className
      }
    >
      {compact ? <span className="sr-only min-[390px]:not-sr-only">score changed</span> : "score changed"}
    </span>
  );
}

const TONE: Record<FetchStatus["kind"], string> = {
  idle: "font-medium text-zinc-300 hover:text-amber-300",
  busy: "text-zinc-500",
  pending: "text-zinc-400",
  deleted: "text-red-300",
  early: "text-zinc-400",
  retry: "text-amber-300",
  failed: "text-red-400",
};

// A started game's "Fetch final" (spec 2026-11-07): anyone can press it, and
// the worker reads the game's final from MaxPreps right away. It shows
// Fetching... while the request is out (a second press then does nothing),
// then each outcome for a few seconds; a final replaces the button
// wherever the game shows, through the finals store. tight: the compact
// row's narrower padding, as Copy's, and its shorter labels (fetchLabel).
// onLanded runs when a final comes back, with whether this button had
// keyboard focus (see useFinalHandoff). tabIndex and onFocus: a list that
// keeps one Tab stop per kind (the Final Score picker) passes its own. The
// page's FinalsAnnouncer says the outcome to screen readers.
export function FetchFinalButton({
  g,
  tight,
  className = "",
  onLanded,
  tabIndex,
  onFocus,
}: {
  g: Game;
  tight?: boolean;
  className?: string;
  onLanded?: (hadFocus: boolean) => void;
  tabIndex?: number;
  onFocus?: () => void;
}) {
  const status = useFetchStatus(g.contestId);
  const ref = useRef<HTMLButtonElement | null>(null);
  const name = matchupName(g);
  const label = fetchLabel(status, tight);
  return (
    <button
      ref={ref}
      type="button"
      data-fetch-final={g.contestId}
      tabIndex={tabIndex}
      onFocus={onFocus}
      aria-label={`${label}, ${name}`}
      aria-disabled={status.kind === "busy" || undefined}
      title={fetchHint(status)}
      onClick={() =>
        finals.fetch(g.contestId, name, (final) => {
          if (final) onLanded?.(document.activeElement === ref.current);
        })
      }
      className={`whitespace-nowrap rounded ${tight ? "px-1" : "px-1.5"} py-1 text-xs ${TONE[status.kind]} ` + className}
    >
      {label}
    </button>
  );
}

// A Fetch final button that had keyboard focus would leave it at the top of
// the page when a final replaces it: the focus moves to linkRef's element
// (the game's Final link) instead. Pass onLanded to the button and linkRef
// to the element, both on the same game as final.
export function useFinalHandoff<T extends HTMLElement>(
  final: FinalInfo | null,
): { linkRef: RefObject<T | null>; onLanded: (hadFocus: boolean) => void } {
  const linkRef = useRef<T | null>(null);
  const pending = useRef(false);
  useLayoutEffect(() => {
    if (!final || !pending.current) return;
    pending.current = false;
    linkRef.current?.focus();
  }, [final]);
  const onLanded = useCallback((hadFocus: boolean) => {
    pending.current = hadFocus;
  }, []);
  return { linkRef, onLanded };
}

// Says each press's outcome to screen readers (the button may be gone by
// then, replaced by the score): one polite live region for the page.
export function FinalsAnnouncer() {
  const outcome = useSyncExternalStore(finals.subscribe, finals.lastOutcome);
  useEffect(() => {
    if (!outcome) return;
    const t = window.setTimeout(() => finals.clearOutcome(outcome.seq), FLASH_MS);
    return () => window.clearTimeout(t);
  }, [outcome]);
  return (
    <div aria-live="polite" className="sr-only">
      {outcome && <span key={outcome.seq}>{outcomeText(outcome)}</span>}
    </div>
  );
}
