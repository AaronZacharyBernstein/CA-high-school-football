import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { copyText } from "./copy";
import GamePicker, { type Board, type Selection } from "./GamePicker";
import {
  SCOPES,
  finalPrefill,
  findGame,
  listKey,
  matchupName,
  nextFill,
  previewValues,
  type Fill,
  type Prefill,
} from "./gamePrefill";
import { canCopyImage, onPhone, pngOf, useFlash } from "./imageActions";
import { MarkBox, ScoreChangedBadge, finals, useWatchMarks } from "./MarkBox";
import {
  blankValues,
  copyPayload,
  fieldsOf,
  fillPrompt,
  isBlank,
  missingSummary,
  numericInput,
  swapGroups,
  type FieldDef,
  type FieldGroup,
  type PromptDef,
  type Values,
} from "./promptKit";
import { PROMPTS } from "./promptRegistry";
import { finalNote, type FinalInfo, type Game } from "./lib";

// The Prompts tab (spec 2026-09-28, Game Preview 2026-09-30): a card per
// prompt file in ./prompts/, each with its reference image, a form, a live
// preview of the completed prompt and the actions that take it to ChatGPT.
// The selector in App's header shows one card at a time (spec 2026-11-07).
// Nothing is saved (decided 2026-09-30): every visit starts blank, and the
// forms live in memory only, so a look at the Games tab or at another
// prompt keeps them.

const HEADING = "text-[11px] font-extrabold uppercase tracking-wider text-zinc-500";
// 16 px on touch screens: iOS zooms the page into any smaller focused field.
// The focused field turns amber, red outlines included, so the next
// keystroke's target stays obvious.
const INPUT =
  "min-w-0 flex-1 rounded-lg border bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-amber-400 focus:outline-none pointer-coarse:text-base";
const BUTTON =
  "rounded-lg border border-zinc-700 px-3 py-2 text-center text-sm font-semibold text-zinc-200 hover:border-zinc-500 disabled:cursor-not-allowed disabled:opacity-40";
// Two columns fill top to bottom (1-5, then 6-10); --rows is set per group.
const COLUMNS: Record<number, string> = {
  1: "",
  2: "sm:grid-flow-col sm:grid-cols-2 sm:grid-rows-[repeat(var(--rows),auto)] sm:gap-x-3",
  3: "sm:grid-cols-3 sm:gap-x-3",
};

function Field({
  f,
  n,
  group,
  value,
  invalid,
  last,
  onEdit,
}: {
  f: FieldDef;
  n: number;
  group: FieldGroup;
  value: string;
  invalid: boolean;
  last: boolean;
  onEdit: (key: string, value: string) => void;
}) {
  return (
    <label className="flex min-w-0 items-center gap-2">
      {group.numbered && (
        <span aria-hidden className="w-5 shrink-0 text-right text-sm font-black text-amber-400 tabular-nums">
          {n}
        </span>
      )}
      {group.labels && (
        <span aria-hidden className="w-24 shrink-0 text-xs text-zinc-400">
          {f.short ?? f.label}
        </span>
      )}
      {group.prefix && (
        <span aria-hidden className="shrink-0 text-sm text-zinc-400">
          {group.prefix}
        </span>
      )}
      {/* A numeric field has the same length cap as the rest: its old cap
          of 3 cut a paste short before numericInput saw it ("W 51-14" read
          5). fieldValue still takes three digits at most. */}
      <input
        type="text"
        data-field={f.key}
        value={value}
        aria-label={f.label}
        aria-required={f.required || undefined}
        aria-invalid={invalid || undefined}
        placeholder={f.placeholder}
        inputMode={f.numeric || f.rank ? "numeric" : undefined}
        pattern={f.numeric ? "[0-9]*" : undefined}
        maxLength={100}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize={f.numeric || f.rank ? "off" : f.caps}
        spellCheck={false}
        enterKeyHint={last ? "done" : "next"}
        onChange={(e) => onEdit(f.key, f.numeric ? numericInput(e.target.value) : e.target.value)}
        className={
          `${INPUT} ${f.numeric ? "max-w-24" : ""} ` +
          (invalid ? "border-red-500/70" : "border-zinc-800")
        }
      />
    </label>
  );
}

// The selected game's shared "Preview made" box (Game Preview), named so
// it is clear which game it marks.
function SelectedMark({ g }: { g: Game }) {
  const name = matchupName(g);
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/50 pl-1.5 pr-2.5">
      <MarkBox id={g.contestId} name={name} className="shrink-0 py-1.5 pr-1 text-sm" />
      <span className="min-w-0 truncate text-xs text-zinc-500">{name}</span>
    </div>
  );
}

// Final Score's counterpart: the selected game's shared "Final made" box,
// and after it, when the final changed since the box was checked, the score
// changed badge. The badge stands beside the chip rather than in it, so on a
// phone it wraps under it instead of cutting the name short. A game without
// a final has no box (a Final made mark goes with a final), so the chip then
// only names the game, at the same height.
function SelectedFinal({ g, final }: { g: Game; final: FinalInfo | null }) {
  const name = matchupName(g);
  return (
    <>
      <div
        className={
          "flex min-w-0 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950/50 pr-2.5 " +
          (final ? "pl-1.5" : "pl-2.5")
        }
      >
        {final && <MarkBox kind="final" id={g.contestId} name={name} score={final} className="shrink-0 py-1.5 pr-1 text-sm" />}
        <span className={"min-w-0 truncate text-xs text-zinc-500 " + (final ? "" : "py-2")}>{name}</span>
      </div>
      {final && <ScoreChangedBadge id={g.contestId} className="py-0.5" />}
    </>
  );
}

function PromptCard({
  def,
  hidden,
  prefill,
  top,
  badge,
  note,
}: {
  def: PromptDef;
  // Another prompt is selected, or the Prompts page is hidden (under
  // Games): nothing has a size then.
  hidden: boolean;
  prefill?: Prefill | null;
  top?: ReactNode;
  // Under the Clear button (Game Preview and Final Score: the selected
  // game's mark).
  badge?: ReactNode;
  // Under the status line (Final Score: a forfeit's or a tie's note).
  note?: string | null;
}) {
  const [values, setValues] = useState<Values>(() => blankValues(def));
  // The last fill or clear, and the form before it while no edit has
  // followed (Undo). In memory only.
  const [status, setStatus] = useState<{ note: string; before: Values | null } | null>(null);
  const [ticks, setTicks] = useState<boolean[]>(() => def.checklist.items.map(() => false));
  const [copyState, flashCopy] = useFlash();
  const [imageState, flashImage] = useFlash();
  const [phone] = useState(onPhone);
  const [copyImageOk] = useState(() => !phone && canCopyImage());
  const [shareFile, setShareFile] = useState<File | null>(null);
  const png = useRef<Promise<Blob> | null>(null);

  const filled = useMemo(() => fillPrompt(def, values), [def, values]);
  const blank = isBlank(values);
  // Red outlines once the form is started; a blank form only lists them.
  const invalid = useMemo(
    () => new Set(blank ? [] : filled.missing.map((f) => f.key)),
    [blank, filled],
  );
  const lastKey = fieldsOf(def).at(-1)?.key;

  const current = useRef(values);
  current.current = values;
  // The preview follows the form: after an edit it scrolls (itself, never
  // the page) to that field's value, after a fill or swap to the first one.
  // Game Preview's values sit near the end of a ~1,300-line prompt.
  const box = useRef<HTMLDivElement | null>(null);
  const reveal = useRef<string | null>(null);
  const slotsOf = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const [name, slot] of Object.entries(def.slots)) {
      for (const k of typeof slot === "string" ? [slot] : slot.join) m.set(k, [...(m.get(k) ?? []), name]);
    }
    return m;
  }, [def]);
  useEffect(() => {
    const el = box.current;
    if (!reveal.current || !el || hidden) return;
    const want = reveal.current === "*" ? null : (slotsOf.get(reveal.current) ?? []);
    reveal.current = null;
    const mark = [...el.querySelectorAll<HTMLElement>("mark")].find(
      (m) => want === null || want.includes(m.dataset.slot ?? ""),
    );
    if (!mark) return;
    const b = el.getBoundingClientRect();
    const r = mark.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) el.scrollTop += r.top - b.top - el.clientHeight / 3;
  }, [filled, hidden, slotsOf]);

  // A pick fills the form once per nonce (see Prefill); Final Score's can
  // fill it again when the game's final comes in later (nextFill decides).
  const applied = useRef<Fill | null>(null);
  useEffect(() => {
    if (!prefill) return;
    const before = current.current;
    const step = nextFill(prefill, applied.current, before, blankValues(def));
    if (!step) return;
    applied.current = { nonce: prefill.nonce, values: step.values };
    setStatus({ note: step.note, before: isBlank(before) ? null : before });
    reveal.current = "*";
    setValues(step.values);
  }, [def, prefill]);

  // Whether the card has shown yet: the share file below is fetched only
  // then (the thumbnail is lazy for the same reason), since a reference
  // image runs up to 2.3 MB and most visits use one prompt.
  const [seen, setSeen] = useState(!hidden);
  useEffect(() => {
    if (!hidden) setSeen(true);
  }, [hidden]);

  // iOS opens the share sheet only straight from the tap, so the file is
  // fetched up front (once the card has shown) and the button shows once it
  // can be shared.
  useEffect(() => {
    if (!seen || !phone || typeof navigator.canShare !== "function") return;
    let live = true;
    fetch(def.image.src)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.blob();
      })
      .then((b) => {
        const file = new File([b], def.image.fileName, { type: b.type || "image/jpeg" });
        if (live && navigator.canShare({ files: [file] })) setShareFile(file);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [seen, phone, def.image.src, def.image.fileName]);

  const edit = useCallback((key: string, value: string) => {
    setStatus(null);
    reveal.current = key;
    setValues((v) => ({ ...v, [key]: value }));
  }, []);

  const clear = () => {
    setStatus({ note: "Cleared the form.", before: values });
    setValues(blankValues(def));
  };

  const revert = () => {
    if (!status?.before) return;
    setValues(status.before);
    setStatus(null);
  };

  const swap = (g: FieldGroup) => {
    if (!g.swap) return;
    setStatus(null);
    reveal.current = "*";
    setValues((v) => swapGroups(def, v, g.title, g.swap!.with));
  };

  // Copy writes the whole filled prompt (filled.text), never what the
  // preview box shows or has scrolled to.
  const copyPrompt = async () => {
    const text = copyPayload(filled);
    if (text === null) return;
    flashCopy((await copyText(text)) ? "done" : "failed");
  };

  const share = async () => {
    if (!shareFile) return;
    try {
      await navigator.share({ files: [shareFile] });
    } catch (err) {
      // Closing the share sheet is not a failure.
      if (!(err instanceof DOMException && err.name === "AbortError")) flashImage("failed");
    }
  };

  const copyImage = async () => {
    // ClipboardItem takes the pending PNG, so the write starts inside the
    // click (Safari requires it); the PNG is kept for the next click.
    const blob = (png.current ??= pngOf(def.image.src));
    blob.catch(() => undefined);
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      flashImage("done");
    } catch {
      png.current = null;
      flashImage("failed");
    }
  };

  // Enter moves to the next field, like the phone keyboard's Next key.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target;
    if (e.key !== "Enter" || !(t instanceof HTMLInputElement) || !t.dataset.field) return;
    e.preventDefault();
    const inputs = [...e.currentTarget.querySelectorAll<HTMLInputElement>("input[data-field]")];
    const next = inputs[inputs.indexOf(t) + 1];
    if (next) next.focus();
    else t.blur();
  };

  const copyLabel = copyState === "done" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy prompt";
  const imageLabel = (idle: string) =>
    imageState === "done" ? "Copied" : imageState === "failed" ? `${idle} failed` : idle;
  const id = (part: string) => `${def.id}-${part}`;
  // Long checklist items (a label and its detail) get the full width.
  const detailed = def.checklist.items.some((item) => item.detail);

  return (
    <article
      id={id("card")}
      aria-labelledby={id("title")}
      hidden={hidden}
      className="rounded-xl border border-zinc-800 bg-zinc-900 p-3 sm:p-4"
    >
      <div className="flex gap-3">
        <a
          href={def.image.src}
          target="_blank"
          rel="noreferrer"
          title="Open the reference image"
          className="shrink-0 self-start"
        >
          {/* Lazy: a hidden card's image is not fetched until it shows. */}
          <img
            src={def.image.src}
            alt={def.image.alt}
            loading="lazy"
            className="aspect-[4/5] h-24 rounded-md border border-zinc-800 object-cover"
          />
        </a>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <h2 id={id("title")} tabIndex={-1} className="text-lg font-black leading-tight tracking-tight focus:outline-none">
            {def.title}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={clear}
              disabled={blank}
              className="rounded-lg border border-zinc-800 px-3 py-1.5 text-sm text-zinc-400 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Clear
            </button>
            {badge}
          </div>
          <p role="status" className="text-xs text-zinc-400">
            {status && (
              <>
                {status.note}
                {status.before && (
                  <>
                    {" "}
                    <button type="button" onClick={revert} className="font-semibold text-amber-300 underline">
                      Undo
                    </button>
                  </>
                )}
              </>
            )}
          </p>
          {note && <p className="text-xs font-medium text-amber-200/90">{note}</p>}
        </div>
      </div>

      <div className="mt-4 grid gap-5 md:grid-cols-2 md:gap-6" onKeyDown={onKeyDown}>
        <div className="flex min-w-0 flex-col gap-4">
          {top}
          {def.groups.map((g) => (
            <Fragment key={g.title}>
              <fieldset className="min-w-0">
                <legend className={HEADING}>
                  {g.title}
                  {g.hint && (
                    <>
                      {" "}
                      <span className="ml-1 font-semibold normal-case tracking-normal text-zinc-400">{g.hint}</span>
                    </>
                  )}
                </legend>
                <div
                  className={`mt-1.5 grid gap-1.5 ${COLUMNS[g.columns ?? 1]}`}
                  style={{ "--rows": Math.ceil(g.fields.length / (g.columns ?? 1)) } as CSSProperties}
                >
                  {g.fields.map((f, i) => (
                    <Field
                      key={f.key}
                      f={f}
                      n={i + 1}
                      group={g}
                      value={values[f.key] ?? ""}
                      invalid={invalid.has(f.key)}
                      last={f.key === lastKey}
                      onEdit={edit}
                    />
                  ))}
                </div>
              </fieldset>
              {/* Between the two groups it trades (Team 1 and Team 2). */}
              {g.swap && (
                <div className="-my-1.5 flex justify-center">
                  <button
                    type="button"
                    onClick={() => swap(g)}
                    disabled={blank}
                    aria-label={g.swap.label}
                    className="rounded-md border border-zinc-800 px-3 py-1 text-xs font-semibold text-zinc-300 hover:border-zinc-600 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    &#8645; {g.swap.label}
                  </button>
                </div>
              )}
            </Fragment>
          ))}

          <section
            aria-label="Actions"
            className={
              "grid gap-4 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 " + (detailed ? "" : "sm:grid-cols-2")
            }
          >
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void copyPrompt()}
                disabled={!filled.complete}
                aria-describedby={id("missing")}
                className="rounded-lg bg-amber-400 px-3 py-2.5 text-sm font-bold text-zinc-950 hover:bg-amber-300 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                {copyLabel}
              </button>
              <p id={id("missing")} className={"text-xs " + (filled.complete ? "text-emerald-400" : "text-red-300")}>
                {filled.complete ? "Ready to copy." : `Missing: ${missingSummary(filled.missing).join(" · ")}`}
              </p>
              {shareFile && (
                <button type="button" onClick={() => void share()} className={BUTTON}>
                  {imageState === "failed" ? "Share failed" : "Save/Share image"}
                </button>
              )}
              {copyImageOk && (
                <button type="button" onClick={() => void copyImage()} className={BUTTON}>
                  {imageLabel("Copy image")}
                </button>
              )}
              <a href={def.image.src} download={def.image.fileName} className={BUTTON}>
                Download reference image
              </a>
            </div>
            <fieldset>
              <legend className={HEADING}>{def.checklist.title}</legend>
              <ol className="mt-2 flex flex-col gap-1.5">
                {def.checklist.items.map((item, i) => (
                  <li key={item.label}>
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={ticks[i]}
                        onChange={() => setTicks((t) => t.map((on, j) => (j === i ? !on : on)))}
                        className="mt-0.5 size-4 shrink-0 accent-amber-400"
                      />
                      <span className={ticks[i] ? "text-zinc-500 line-through" : "text-zinc-200"}>
                        {item.detail ? (
                          <>
                            <span className="font-semibold">{item.label}</span>{" "}
                            <span className={ticks[i] ? "" : "text-zinc-400"}>{item.detail}</span>
                          </>
                        ) : (
                          item.label
                        )}
                      </span>
                    </label>
                  </li>
                ))}
              </ol>
            </fieldset>
          </section>
        </div>

        <section aria-labelledby={id("preview")} className="min-w-0">
          <h3 id={id("preview")} className={HEADING}>
            Preview
          </h3>
          {/* A fixed max height: the prompt scrolls inside the box and the
              page does not grow with it (focusable, so keys scroll it too). */}
          <div
            id={id("preview-box")}
            ref={box}
            tabIndex={0}
            className="scroll-box mt-1.5 max-h-[26rem] overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-[13px] leading-relaxed text-zinc-300 focus:border-zinc-600 focus:outline-none md:max-h-[40rem]"
          >
            {filled.parts.map((p, i) =>
              p.slot === undefined ? (
                <Fragment key={i}>{p.text}</Fragment>
              ) : (
                <mark
                  key={i}
                  data-slot={p.slot}
                  className={p.empty ? "rounded bg-red-950/70 px-0.5 text-red-300" : "bg-transparent text-amber-200"}
                >
                  {p.text}
                </mark>
              ),
            )}
          </div>
        </section>
      </div>
    </article>
  );
}

// hidden: under the Games tab. The page stays mounted once opened, so the
// forms, Undo and the checklist ticks survive a look at the board.
// Memoized: the board's renders (every search keystroke) skip this hidden
// page, whose props do not change with the board.
export default memo(function PromptsPage({
  hidden,
  prompt,
  board,
  today,
  selection,
  onPick,
  finalSelection,
  onPickFinal,
  nowMs,
}: {
  hidden: boolean;
  // The prompt the selector shows (App keeps it in the URL: prompt=<id>).
  prompt: string;
  board: Board;
  today: string;
  // The game the Game Preview form was last filled from (App keeps it in
  // the URL: ?page=prompts&prompt=game-preview&date=...&game=...).
  selection: Selection | null;
  onPick: (g: Game) => void;
  // The same for Final Score (?page=prompts&prompt=final-score&date=...&game=...),
  // and App's clock (Date.now(), read again every minute) for which games
  // have started: its picker offers Fetch final on those without a final.
  finalSelection: Selection | null;
  onPickFinal: (g: Game) => void;
  nowMs: number;
}) {
  const { data, errors, load } = board;

  // Each selected game's mark stays polled while its card is up (the picker
  // watches the date it lists, which can differ): "Preview made" on Game
  // Preview, "Final made" on Final Score.
  const shownCard = hidden ? undefined : PROMPTS.find((def) => def.id === prompt);
  useWatchMarks(selection?.date ?? null, shownCard?.prefill === "game");
  useWatchMarks(finalSelection?.date ?? null, shownCard?.prefill === "final", "final");

  // The selections' lists (one may come from a link, before the board has
  // loaded that date).
  useEffect(() => {
    for (const sel of [selection, finalSelection]) {
      if (!sel) continue;
      for (const s of SCOPES) {
        const k = listKey(s, sel.date);
        if (!data[k] && !errors[k]) void load(s, sel.date);
      }
    }
  }, [selection, finalSelection, data, errors, load]);

  // A selection's game on its date's lists, and whether those lists say it
  // is gone (both answered, neither failed, the game on neither).
  const lookUp = (sel: Selection | null) => {
    if (!sel) return { found: undefined, missing: false };
    const keys = SCOPES.map((s) => listKey(s, sel.date));
    const found = findGame(data, sel.date, sel.game);
    const settled = keys.every((k) => data[k] || errors[k]);
    const failed = keys.some((k) => errors[k]);
    return { found, missing: settled && !failed && !found };
  };

  const preview = lookUp(selection);
  const found = preview.found;
  const prefill = useMemo<Prefill | null>(
    () =>
      selection && found
        ? { nonce: selection.nonce, values: previewValues(found), note: `Filled from ${matchupName(found)}.` }
        : null,
    [selection, found],
  );

  // Final Score fills from the game's final as the finals store has it, so
  // one a Fetch final press brought back fills the form at once, and one
  // that comes in after the pick (or a correction) fills it in then, while
  // the form is as the pick left it (see Prefill).
  const finalPick = lookUp(finalSelection);
  const finalGame = finalPick.found;
  const final = useSyncExternalStore(finals.subscribe, () => (finalGame ? finals.finalOf(finalGame) : null));
  const finalFill = useMemo<Prefill | null>(
    () => (finalSelection && finalGame ? finalPrefill(finalSelection.nonce, finalGame, final) : null),
    [finalSelection, finalGame, final],
  );

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-4 px-4 py-4" hidden={hidden}>
      {PROMPTS.map((def) => {
        // Every card stays mounted, the ones not selected hidden, so their
        // forms, Undo and checklist ticks survive a look at another prompt.
        const off = hidden || def.id !== prompt;
        const isFinal = def.prefill === "final";
        return (
          <PromptCard
            key={def.id}
            def={def}
            hidden={off}
            prefill={def.prefill === "game" ? prefill : isFinal ? finalFill : null}
            badge={
              def.prefill === "game" && found ? (
                <SelectedMark g={found} />
              ) : isFinal && finalGame ? (
                <SelectedFinal g={finalGame} final={final} />
              ) : undefined
            }
            note={isFinal && finalGame ? finalNote(finalGame, final) : null}
            top={
              def.prefill === "game" ? (
                <GamePicker
                  board={board}
                  today={today}
                  selection={selection}
                  missing={preview.missing}
                  hidden={off}
                  onPick={onPick}
                />
              ) : isFinal ? (
                <GamePicker
                  mode="final"
                  board={board}
                  today={today}
                  selection={finalSelection}
                  missing={finalPick.missing}
                  hidden={off}
                  onPick={onPickFinal}
                  nowMs={nowMs}
                />
              ) : undefined
            }
          />
        );
      })}
    </main>
  );
});
