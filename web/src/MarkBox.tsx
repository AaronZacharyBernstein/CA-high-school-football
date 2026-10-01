import { useEffect, useSyncExternalStore } from "react";
import { Marks } from "./marks";

// The page's "Preview made" store (see marks.ts), one for the whole app, so
// the Games tab, the Game Preview picker and its card share every mark.
export const marks = new Marks({
  fetch: (url, init) => window.fetch(url, init),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
  doc: document,
  win: window,
});

export const MARK_LABEL = "Preview made";

export function useMade(id: string): boolean {
  return useSyncExternalStore(marks.subscribe, () => marks.isMade(id));
}

// Polls the date's marks while active: the page that shows it is on screen
// (the store itself also stops while the browser tab is hidden).
export function useWatchMarks(date: string | null, active: boolean): void {
  useEffect(() => (date && active ? marks.watch(date) : undefined), [date, active]);
}

// A game's "Preview made" checkbox. name ("Away at Home") goes into the
// accessible name, so a screen reader can tell a list's boxes apart.
//   full     the box and its label (game cards, the Game Preview card)
//   compact  a 14 px box alone, for the tight compact rows and picker rows,
//            under a heading that explains it (MarkKey)
// The label element is the tap area; the caller sizes it (padding, and the
// text size of a full one) through className.
export function MarkBox({
  id,
  name,
  compact,
  className = "",
  tabIndex,
  onFocus,
}: {
  id: string;
  name: string;
  compact?: boolean;
  className?: string;
  tabIndex?: number;
  onFocus?: () => void;
}) {
  const made = useMade(id);
  const failed = useSyncExternalStore(marks.subscribe, () => marks.failure()?.contestId === id);
  return (
    <label
      title={compact ? MARK_LABEL : undefined}
      className={
        "flex cursor-pointer select-none items-center " +
        (compact ? "justify-center " : "gap-1.5 rounded font-medium ") +
        (failed ? "text-red-300 " : made ? "text-emerald-300 " : "text-zinc-400 ") +
        className
      }
    >
      <input
        type="checkbox"
        data-mark={id}
        checked={made}
        onChange={(e) => marks.set(id, e.target.checked)}
        aria-label={`${MARK_LABEL}, ${name}`}
        aria-invalid={failed || undefined}
        tabIndex={tabIndex}
        onFocus={onFocus}
        className={
          (compact ? "size-3.5 " : "size-4 ") +
          "shrink-0 cursor-pointer accent-emerald-500 " +
          (failed ? "rounded-sm outline-2 outline-offset-1 outline-red-500" : "")
        }
      />
      {!compact && MARK_LABEL}
    </label>
  );
}

// Explains the compact boxes in a list heading: a small drawn box, then the
// label.
export function MarkKey({ className = "" }: { className?: string }) {
  return (
    <span aria-hidden className={"inline-flex shrink-0 items-center gap-1 normal-case tracking-normal " + className}>
      <span className="inline-block size-2.5 rounded-[2px] border border-zinc-500" />
      {MARK_LABEL}
    </span>
  );
}

// The latest failed write, briefly: the box has already flipped back.
export function MarkErrorToast() {
  const failure = useSyncExternalStore(marks.subscribe, marks.failure);
  useEffect(() => {
    if (!failure) return;
    const t = window.setTimeout(() => marks.clearFailure(failure.seq), 4000);
    return () => window.clearTimeout(t);
  }, [failure]);
  return (
    <div
      role="alert"
      data-mark-error={failure ? "" : undefined}
      className="pointer-events-none fixed inset-x-0 bottom-4 z-20 flex justify-center px-4"
    >
      {failure && (
        <p className="rounded-lg border border-red-900 bg-red-950/95 px-3 py-2 text-xs font-medium text-red-200 shadow-lg">
          Could not save "{MARK_LABEL}". The box was put back; try again.
        </p>
      )}
    </div>
  );
}
