import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { copyText } from "./copy";
import {
  blankValues,
  fieldsOf,
  fillFromSaved,
  fillPrompt,
  fillText,
  isBlank,
  missingSummary,
  parseDraft,
  parseSaved,
  savedFrom,
  storageKey,
  type FieldDef,
  type FieldGroup,
  type PromptDef,
  type Saved,
  type Values,
} from "./promptKit";
import { PROMPTS } from "./promptRegistry";

// The Prompts tab (spec 2026-09-28): a card per prompt file in ./prompts/,
// each with its reference image, a form, a live preview of the completed
// prompt and the actions that take it to ChatGPT. The draft and the list
// behind "Fill last week" stay in this browser (per-device, decided
// 2026-09-28).

// Browser storage can throw (private mode, blocked site data): every access
// is guarded, and the card works without it.
function readStore(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Full or blocked: the form still works, just unsaved.
  }
}

type Flash = "idle" | "done" | "failed";

// A button's brief "Copied" (or failed) state.
function useFlash(): [Flash, (s: Exclude<Flash, "idle">) => void] {
  const [state, setState] = useState<Flash>("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const flash = useCallback((s: Exclude<Flash, "idle">) => {
    setState(s);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 1500);
  }, []);
  return [state, flash];
}

// Phones get Save/Share image (the Web Share API with the file), desktops
// Copy image (a PNG on the clipboard). Each hides where unsupported.
const onPhone = () => window.matchMedia("(pointer: coarse)").matches;

function canCopyImage(): boolean {
  if (typeof ClipboardItem === "undefined" || typeof navigator.clipboard?.write !== "function") return false;
  const supports = (ClipboardItem as unknown as { supports?: (type: string) => boolean }).supports;
  return typeof supports !== "function" || supports("image/png");
}

// Clipboard images must be PNG: redraw the JPEG on a canvas (same origin,
// so the canvas stays readable).
function pngOf(src: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("no 2d canvas"));
      ctx.drawImage(img, 0, 0);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no PNG"))), "image/png");
    };
    img.onerror = () => reject(new Error("image did not load"));
    img.src = src;
  });
}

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
      {group.prefix && (
        <span aria-hidden className="shrink-0 text-sm text-zinc-400">
          {group.prefix}
        </span>
      )}
      <input
        type="text"
        data-field={f.key}
        value={value}
        aria-label={f.label}
        aria-required={f.required || undefined}
        aria-invalid={invalid || undefined}
        placeholder={f.placeholder}
        inputMode={f.numeric ? "numeric" : undefined}
        pattern={f.numeric ? "[0-9]*" : undefined}
        maxLength={f.numeric ? 3 : 100}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize={f.numeric ? "off" : f.caps}
        spellCheck={false}
        enterKeyHint={last ? "done" : "next"}
        onChange={(e) => onEdit(f.key, f.numeric ? e.target.value.replace(/\D/g, "") : e.target.value)}
        className={
          `${INPUT} ${f.numeric ? "max-w-24" : ""} ` +
          (invalid ? "border-red-500/70" : "border-zinc-800")
        }
      />
    </label>
  );
}

function PromptCard({ def }: { def: PromptDef }) {
  const [values, setValues] = useState<Values>(
    () => parseDraft(def, readStore(storageKey(def, "draft"))) ?? blankValues(def),
  );
  const [saved, setSaved] = useState<Saved | null>(() => parseSaved(def, readStore(storageKey(def, "saved"))));
  // The form before the last Fill or Clear, while no edit has followed.
  const [undo, setUndo] = useState<{ note: string; values: Values } | null>(null);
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

  // Autosaved draft (decided 2026-09-28): a reload on this device keeps the
  // form. A blank form leaves nothing behind.
  useEffect(() => {
    writeStore(storageKey(def, "draft"), isBlank(values) ? null : JSON.stringify(values));
  }, [def, values]);

  // A copy in another tab saves a newer list: pick it up.
  useEffect(() => {
    const key = storageKey(def, "saved");
    const onStorage = (e: StorageEvent) => {
      if (e.key === key || e.key === null) setSaved(parseSaved(def, readStore(key)));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [def]);

  // iOS opens the share sheet only straight from the tap, so the file is
  // fetched up front and the button shows once it can be shared.
  useEffect(() => {
    if (!phone || typeof navigator.canShare !== "function") return;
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
  }, [phone, def.image.src, def.image.fileName]);

  const edit = useCallback((key: string, value: string) => {
    setUndo(null);
    setValues((v) => ({ ...v, [key]: value }));
  }, []);

  const savedName = saved && def.carry ? fillText(def, def.carry.name, saved.values) : null;
  // The form still holds the list already copied (the autosaved draft keeps
  // it): next week has to start from Fill, not from this form.
  const copiedForm = useMemo(() => {
    const current = savedFrom(def, values, "");
    return !!saved && !!current && Object.keys(current.values).every((k) => current.values[k] === saved.values[k]);
  }, [def, values, saved]);

  const fill = () => {
    // Storage first: another tab may have saved a newer list.
    const latest = parseSaved(def, readStore(storageKey(def, "saved"))) ?? saved;
    if (!latest || !def.carry) return;
    setSaved(latest);
    setUndo({ note: `Filled from your ${fillText(def, def.carry.name, latest.values)} list.`, values });
    setValues(fillFromSaved(def, latest));
  };

  const clear = () => {
    setUndo({ note: "Cleared the form.", values });
    setValues(blankValues(def));
  };

  const revert = () => {
    if (!undo) return;
    setValues(undo.values);
    setUndo(null);
  };

  // Every successful copy saves the list for next week's fill.
  const copyPrompt = async () => {
    if (!filled.complete) return;
    if (!(await copyText(filled.text))) {
      flashCopy("failed");
      return;
    }
    const s = savedFrom(def, values, new Date().toISOString());
    if (s) {
      writeStore(storageKey(def, "saved"), JSON.stringify(s));
      setSaved(s);
    }
    flashCopy("done");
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

  const savedDay = saved
    ? new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(new Date(saved.savedAt))
    : null;
  const copyLabel = copyState === "done" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy prompt";
  const imageLabel = (idle: string) =>
    imageState === "done" ? "Copied" : imageState === "failed" ? `${idle} failed` : idle;
  const id = (part: string) => `${def.id}-${part}`;

  return (
    <article aria-labelledby={id("title")} className="rounded-xl border border-zinc-800 bg-zinc-900 p-3 sm:p-4">
      <div className="flex gap-3">
        <a
          href={def.image.src}
          target="_blank"
          rel="noreferrer"
          title="Open the reference image"
          className="shrink-0 self-start"
        >
          <img
            src={def.image.src}
            alt={def.image.alt}
            className="aspect-[4/5] h-24 rounded-md border border-zinc-800 object-cover"
          />
        </a>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <h2 id={id("title")} className="text-lg font-black leading-tight tracking-tight">
            {def.title}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            {def.carry && (
              <button
                type="button"
                onClick={fill}
                disabled={!saved}
                className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 text-sm font-semibold text-amber-300 hover:border-amber-400/70 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {def.carry.label}
              </button>
            )}
            <button
              type="button"
              onClick={clear}
              disabled={blank}
              className="rounded-lg px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Clear
            </button>
          </div>
          <p role="status" className={"text-xs " + (!undo && copiedForm ? "text-amber-200/90" : "text-zinc-400")}>
            {undo ? (
              <>
                {undo.note}{" "}
                <button type="button" onClick={revert} className="font-semibold text-amber-300 underline">
                  Undo
                </button>
              </>
            ) : savedName && copiedForm && def.carry ? (
              `This is your ${savedName} list, copied ${savedDay} and saved on this device. For next week, start with ${def.carry.label}.`
            ) : savedName ? (
              `Saved on this device: your ${savedName} list, copied ${savedDay}.`
            ) : def.carry ? (
              "Copy a finished prompt to save its list for next week."
            ) : null}
          </p>
        </div>
      </div>

      <div className="mt-4 grid gap-5 md:grid-cols-2 md:gap-6" onKeyDown={onKeyDown}>
        <div className="flex min-w-0 flex-col gap-4">
          {def.groups.map((g) => (
            <fieldset key={g.title} className="min-w-0">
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
          ))}

          <section aria-label="Actions" className="grid gap-4 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 sm:grid-cols-2">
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
                  <li key={item}>
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={ticks[i]}
                        onChange={() => setTicks((t) => t.map((on, j) => (j === i ? !on : on)))}
                        className="mt-0.5 size-4 shrink-0 accent-amber-400"
                      />
                      <span className={ticks[i] ? "text-zinc-500 line-through" : "text-zinc-200"}>
                        {i + 1}. {item}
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
          <div className="mt-1.5 whitespace-pre-wrap break-words rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-[13px] leading-relaxed text-zinc-300">
            {filled.parts.map((p, i) =>
              p.slot === undefined ? (
                <Fragment key={i}>{p.text}</Fragment>
              ) : (
                <mark
                  key={i}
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

// hidden: under the Games tab. The page stays mounted once opened, so Undo
// and the checklist ticks survive a look at the board.
export default function PromptsPage({ hidden }: { hidden: boolean }) {
  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-4 px-4 py-4" hidden={hidden}>
      {PROMPTS.map((def) => (
        <PromptCard key={def.id} def={def} />
      ))}
    </main>
  );
}
