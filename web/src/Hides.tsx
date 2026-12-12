import { useSyncExternalStore } from "react";
import { matchupName } from "./gamePrefill";
import type { Game } from "./lib";

// The shared Hide (spec 2026-12-12): a person takes an upstream duplicate
// off the board (PUT /api/hides, stored in game_hides, which no sweep
// touches). The page hides the game at once and puts it back if the write
// fails; the next /api/games load leaves it out on the worker's side. The
// last hide offers Undo until it is dismissed or another game is hidden.

type State = { hidden: ReadonlySet<string>; undo: Game | null; error: string | null };

let state: State = { hidden: new Set(), undo: null, error: null };
const subs = new Set<() => void>();
const emit = (next: Partial<State>) => {
  state = { ...state, ...next };
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
const snapshot = () => state;

export function useHides(): State {
  return useSyncExternalStore(subscribe, snapshot);
}

export async function setHidden(g: Game, hidden: boolean): Promise<void> {
  const id = g.contestId;
  const before = state.hidden;
  const next = new Set(before);
  if (hidden) next.add(id);
  else next.delete(id);
  emit({ hidden: next, undo: hidden ? g : null, error: null });
  try {
    const res = await fetch("/api/hides", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contestId: id, hidden }),
    });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    const back = new Set(state.hidden);
    if (hidden) back.delete(id);
    else back.add(id);
    emit({
      hidden: back,
      undo: null,
      error: `Could not ${hidden ? "hide" : "restore"} ${matchupName(g)}. Try again.`,
    });
  }
}

const dismiss = () => emit({ undo: null, error: null });

// The duplicate warning on a card or compact row: which team has two games,
// the guess at the real one and why, and the Hide button. Nothing while the
// other games of the group are hidden.
export function DupNote({ g, compact }: { g: Game; compact?: boolean }) {
  const { hidden } = useHides();
  const d = g.duplicate;
  if (!d || !d.others.some((id) => !hidden.has(id))) return null;
  const verdict =
    d.likely === true ? "Probably the real game" : d.likely === false ? "Probably not the real game" : "Can't tell which is real";
  const tone =
    d.likely === true
      ? "border-emerald-800/70 bg-emerald-950/40 text-emerald-200"
      : d.likely === false
        ? "border-rose-800/70 bg-rose-950/40 text-rose-200"
        : "border-amber-800/70 bg-amber-950/40 text-amber-200";
  return (
    <div
      data-duplicate={g.contestId}
      className={`${compact ? "col-span-3 mt-1" : "mt-2"} flex items-start gap-2 rounded-md border px-2 py-1.5 text-[11px] leading-snug ${tone}`}
    >
      <span className="min-w-0 flex-1">
        <span className="font-semibold">Possible duplicate:</span> {d.team} has another game today.{" "}
        <span className="font-semibold">{verdict}</span>
        {d.reason && <span className="opacity-80"> ({d.reason})</span>}.
      </span>
      <button
        type="button"
        onClick={() => void setHidden(g, true)}
        className="-my-1 shrink-0 rounded px-2 py-1 font-semibold text-white underline-offset-2 hover:underline"
      >
        Hide
      </button>
    </div>
  );
}

// Undo for the last hide, and the error of a failed write.
export function HideToast() {
  const { undo, error } = useHides();
  if (!undo && !error) return null;
  return (
    <div className="fixed inset-x-0 bottom-16 z-20 flex justify-center px-4">
      <div role="status" className="flex items-center gap-3 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-100 shadow-lg">
        <span>{error ?? `Hidden: ${matchupName(undo as Game)}`}</span>
        {undo && (
          <button type="button" onClick={() => void setHidden(undo, false)} className="font-semibold text-amber-300">
            Undo
          </button>
        )}
        <button type="button" onClick={dismiss} aria-label="Dismiss" className="text-zinc-400 hover:text-white">
          &#10005;
        </button>
      </div>
    </div>
  );
}
