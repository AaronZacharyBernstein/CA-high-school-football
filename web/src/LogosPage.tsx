import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import LOGOS, { type Logo } from "virtual:logos";
import { canCopyImage, onPhone, pngOfBlob, useFlash } from "./imageActions";
import { filterLogos, searchKey } from "./logoSearch";

// The Logos tab (spec 2026-10-01): every image in cahsfb-logos/, deployed
// byte for byte, as a searchable grid. A tap opens the logo larger with the
// ways to take the ORIGINAL file into a graphic: Download everywhere,
// Save/Share on phones, Copy image on desktops (the one place the bytes are
// converted, because clipboards hold PNG). Nothing is saved: the search and
// the background choice live in memory, like the Prompts forms.

type Bg = "light" | "dark";

// Format names for the type read from the bytes, and the type each file
// extension promises (jpg and jpeg are the same).
const LABEL: Record<string, string> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WebP",
  "image/svg+xml": "SVG",
};
const EXT_TYPE: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
};
const SVG = "image/svg+xml";
// Copy image draws a vector this many pixels on its longer side.
const SVG_LONG_SIDE = 2048;

// 1024 based, the same text as formatBytes in scripts/logos.mjs (the build's
// warnings): whole KB under 1 MB, else MB to one decimal.
function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${n > 0 ? Math.max(1, Math.round(n / 1024)) : 0} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// "PNG · 1024 × 1024 · 78 KB": the format the bytes really are (and what
// the file name says, when it says otherwise), the pixel size once the
// image has loaded, and the file's size.
function infoLine(logo: Logo, size: { w: number; h: number } | null): string {
  const named = EXT_TYPE[logo.ext];
  const kind = (LABEL[logo.type] ?? logo.type) + (named && named !== logo.type ? ` (file named .${logo.ext})` : "");
  const dims = logo.type === SVG ? "vector" : size ? `${size.w} × ${size.h}` : null;
  return [kind, dims, formatBytes(logo.bytes)].filter(Boolean).join(" · ");
}

const hrefOf = (logo: Logo) => "?" + new URLSearchParams({ page: "logos", logo: logo.link }).toString();

// The check's answer when the server proves the url no longer serves this
// logo. Any other failure (offline, a dropped connection, a 5xx, a stall)
// says nothing about the logo, so it can be tried again.
class Gone extends Error {}

// A check that stops getting answers would leave "Preparing..." up for
// good, so it gives up once nothing more of the body has arrived for this
// long. Not a deadline for the whole file: a logo can run to several MB
// (Palos Verdes is 8), which a slow link that keeps sending still delivers.
const STALL_MS = 20000;
// The headers get twice that: Chrome can hold the check behind the image's
// own download of the same file (seen in a private window) for 20 s before
// it asks the server itself.
const HEADERS_MS = 2 * STALL_MS;
// Where the body cannot be read as it arrives, all of it gets one deadline
// instead, scaled to its size: about 25 bytes a millisecond (200 kbps).
const BYTES_PER_MS = 25;

// The original file, checked against the manifest. The manifest is baked
// into this page's bundle, so after a deploy:logos replaced or removed a
// logo, its url here is gone (the hash in it changed), and the Worker
// answers a missing asset with the app's index.html, 200 and all. Only the
// right type and size count as the file; no-cache asks the server again
// rather than trusting a copy from before that deploy.
function fetchOriginal(logo: Logo): Promise<Blob> {
  // Without AbortController there is no giving up: a plain fetch.
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Starts the clock over: the check gives up when it runs out.
  const wait = (ms: number) => {
    clearTimeout(timer);
    if (ctl) timer = setTimeout(() => ctl.abort(), ms);
  };
  wait(HEADERS_MS);
  return fetch(logo.url, { cache: "no-cache", signal: ctl?.signal })
    .then((r) => {
      if (r.status === 404 || r.status === 410) throw new Gone(`not the logo: HTTP ${r.status}`);
      if (!r.ok) throw new Error(`could not check the logo: HTTP ${r.status}`);
      const type = (r.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (type !== logo.type) throw new Gone(`not the logo: ${type || "no type"}`);
      return readBody(r, logo, wait);
    })
    .then((blob) => {
      if (blob.size !== logo.bytes) throw new Gone(`not the logo: ${blob.size} bytes`);
      return blob;
    })
    .finally(() => clearTimeout(timer));
}

// The body as the logo's type. Read piece by piece, each piece starting the
// clock over; where the body is not a stream this browser can read, in one
// go within the size's deadline.
async function readBody(r: Response, logo: Logo, wait: (ms: number) => void): Promise<Blob> {
  const reader = typeof r.body?.getReader === "function" ? r.body.getReader() : null;
  if (!reader) {
    wait(STALL_MS + logo.bytes / BYTES_PER_MS);
    return new Blob([await r.arrayBuffer()], { type: logo.type });
  }
  wait(STALL_MS);
  const parts: BlobPart[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(parts, { type: logo.type });
    parts.push(value);
    wait(STALL_MS);
  }
}

// The clipboard's PNG, from the checked original: a PNG file's own bytes,
// anything else redrawn.
function logoPng(logo: Logo, original: Promise<Blob>): Promise<Blob> {
  return original.then((blob) =>
    logo.type === "image/png" ? blob : pngOfBlob(blob, logo.type === SVG ? { longSide: SVG_LONG_SIDE } : {}),
  );
}

function Icon({ children, className = "size-4" }: { children: ReactNode; className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
    >
      {children}
    </svg>
  );
}

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400";

// Light or dark squares behind every logo, so a white logo and a
// transparent one both show their edges. The grid and the dialog share it.
function BgToggle({ bg, onChange }: { bg: Bg; onChange: (b: Bg) => void }) {
  return (
    <div role="group" aria-label="Logo background" className="flex shrink-0 rounded-lg border border-zinc-800 bg-zinc-900 p-0.5">
      {(["light", "dark"] as const).map((b) => (
        <button
          key={b}
          type="button"
          aria-pressed={bg === b}
          onClick={() => onChange(b)}
          className={
            `flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-bold pointer-coarse:py-1.5 ${FOCUS} ` +
            (bg === b ? "bg-zinc-100 text-zinc-950" : "text-zinc-400 hover:text-zinc-200")
          }
        >
          <span
            aria-hidden
            style={{ backgroundSize: "6px 6px" }}
            className={`checker-${b} size-3 rounded-sm ring-1 ring-zinc-500/60`}
          />
          {b === "light" ? "Light" : "Dark"}
        </button>
      ))}
    </div>
  );
}

// A grid tile: a real link (the logo's deep link), so a new tab or a long
// press works too; a plain click opens the dialog as a new history entry.
const Tile = memo(function Tile({ logo, bg, onOpen }: { logo: Logo; bg: Bg; onOpen: (logo: Logo) => void }) {
  // A file the browser cannot draw (the build warns, e.g. an SVG without
  // xmlns) gets a label instead of the broken-image glyph; it still opens.
  const [broken, setBroken] = useState(false);
  const open = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onOpen(logo);
  };
  return (
    <li>
      <a data-logo={logo.link} href={hrefOf(logo)} onClick={open} className="group flex flex-col gap-1.5 focus:outline-none">
        <div
          data-bg={bg}
          className={
            `checker-${bg} relative aspect-square overflow-hidden rounded-lg border border-zinc-800 transition ` +
            "group-hover:border-amber-400/60 group-active:scale-[0.97] group-focus-visible:ring-2 group-focus-visible:ring-amber-400 group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-zinc-950 motion-reduce:transition-none"
          }
        >
          <img
            src={logo.url}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setBroken(true)}
            className={`absolute inset-0 size-full object-contain p-2.5 sm:p-3 ${broken ? "invisible" : ""}`}
          />
          {broken && (
            <div
              aria-hidden
              className="absolute inset-0 m-auto h-fit w-fit rounded bg-zinc-950/80 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-300"
            >
              No preview
            </div>
          )}
        </div>
        <span className="line-clamp-2 break-words px-0.5 text-center text-xs font-medium leading-snug text-zinc-300 group-hover:text-amber-300">
          {logo.name}
        </span>
      </a>
    </li>
  );
});

// aria-disabled: the Download link while it waits (a link cannot be disabled).
const BUTTON = `flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-bold disabled:cursor-not-allowed aria-disabled:cursor-not-allowed pointer-coarse:py-3.5 pointer-coarse:text-base ${FOCUS}`;
const PRIMARY =
  "bg-amber-400 text-zinc-950 hover:bg-amber-300 disabled:bg-zinc-800 disabled:text-zinc-500 aria-disabled:bg-zinc-800 aria-disabled:text-zinc-500";
const SECONDARY = "border border-zinc-700 text-zinc-200 hover:border-zinc-500 disabled:opacity-40 aria-disabled:opacity-40";

// The checked original (see fetchOriginal): its object URL for Download,
// and the File for Save/Share when this device can share it.
type Original = { href: string; share: File | null };

// The open logo: keyed by it, so its size, original file and clipboard PNG
// start over for each logo.
function LogoDetail({
  logo,
  bg,
  onBg,
  onClose,
}: {
  logo: Logo;
  bg: Bg;
  onBg: (b: Bg) => void;
  onClose: () => void;
}) {
  const [phone] = useState(onPhone);
  const [copyOk] = useState(() => !phone && canCopyImage());
  const shareable = phone && typeof navigator.canShare === "function";
  // Every action hands out the checked original: "preparing" while it is
  // fetched, then its link and share file, "stale" when the url no longer
  // serves this logo (Gone), or "error" when the check got no answer that
  // says either way. Try again bumps attempt, which checks again.
  const [original, setOriginal] = useState<Original | "preparing" | "stale" | "error">("preparing");
  const [attempt, setAttempt] = useState(0);
  const checked = useRef<Promise<Blob> | null>(null);
  const [shareState, flashShare] = useFlash();
  const [copyState, flashCopy] = useFlash();
  const png = useRef<Promise<Blob> | null>(null);
  const img = useRef<HTMLImageElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [broken, setBroken] = useState(false);
  const [imgTry, setImgTry] = useState(0);
  // Only the check decides staleness: a stale url can still draw the old
  // image from the browser's memory, and an image that will not draw (an
  // SVG without xmlns) can still be the right file.
  const stale = original === "stale";
  const failed = original === "error";
  const ready = typeof original === "object" ? original : null;
  // The checked bytes, which this browser cannot draw: Download and
  // Save/Share still hand them out, Copy image has nothing to redraw.
  const undrawable = broken && !!ready;
  // Save/Share: shown while preparing, then only with a file to share.
  const share = shareable && (original === "preparing" || !!ready?.share);
  // Copy image needs an image this browser can draw.
  const copy = copyOk && !broken;

  const measure = () => {
    const el = img.current;
    if (el?.complete && el.naturalWidth > 0) setSize({ w: el.naturalWidth, h: el.naturalHeight });
  };
  // A cached image can finish loading before its onLoad is attached.
  useEffect(measure, [imgTry]);

  // Fetched once on open (and again on Try again), on every device: iOS
  // opens the share sheet only straight from the tap, so the file must be
  // in hand before it, and Download links to the checked bytes rather than
  // to the url.
  useEffect(() => {
    let live = true;
    let href: string | null = null;
    const pending = fetchOriginal(logo);
    checked.current = pending;
    pending.then(
      (blob) => {
        if (!live) return;
        href = URL.createObjectURL(blob);
        const file = shareable ? new File([blob], logo.file, { type: logo.type }) : null;
        setOriginal({ href, share: file && navigator.canShare({ files: [file] }) ? file : null });
      },
      (err: unknown) => {
        if (live) setOriginal(err instanceof Gone ? "stale" : "error");
      },
    );
    return () => {
      live = false;
      if (href) URL.revokeObjectURL(href);
    };
  }, [logo, shareable, attempt]);

  // An image that failed with the check may have failed for the same reason
  // (offline), so it gets another go too: a new img element asks again. One
  // that drew is left alone.
  const retry = () => {
    setOriginal("preparing");
    setAttempt((n) => n + 1);
    if (broken) {
      setBroken(false);
      setImgTry((n) => n + 1);
    }
  };

  // Nothing is awaited before share(): the tap's activation must reach it.
  const doShare = () => {
    const file = ready?.share;
    if (!file) return;
    navigator.share({ files: [file] }).catch((err: unknown) => {
      // Closing the share sheet is not a failure.
      if (!(err instanceof DOMException && err.name === "AbortError")) flashShare("failed");
    });
  };

  const copyImage = () => {
    // ClipboardItem takes the pending PNG, so the write starts inside the
    // click (Safari requires it), even before the check is done; the PNG
    // is kept for the next click.
    const blob = (png.current ??= logoPng(logo, checked.current ?? fetchOriginal(logo)));
    blob.catch(() => undefined);
    navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).then(
      () => flashCopy("done"),
      () => {
        png.current = null;
        flashCopy("failed");
      },
    );
  };

  const kind = LABEL[logo.type] ?? "image";
  return (
    <div className="flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-5">
      <div className="flex items-start gap-3">
        {/* First in the dialog, so showModal focuses it; drawn at the end. */}
        <button
          type="button"
          data-action="close"
          onClick={onClose}
          title="Close (Esc)"
          className={`order-last -mr-1 -mt-1 flex size-9 shrink-0 items-center justify-center rounded-full bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100 pointer-coarse:size-10 ${FOCUS}`}
        >
          <Icon className="size-5">
            <path d="M6 6l12 12M18 6 6 18" />
          </Icon>
          <span className="sr-only">Close</span>
        </button>
        <div className="min-w-0 flex-1">
          <h2 id="logo-dialog-title" className="break-words text-lg font-black leading-tight tracking-tight">
            {logo.name}
          </h2>
          <p className="mt-0.5 truncate text-xs text-zinc-500">{logo.file}</p>
        </div>
      </div>

      <div
        data-bg={bg}
        className={`checker-${bg} relative aspect-square max-h-[50dvh] w-full overflow-hidden rounded-xl border border-zinc-800 sm:max-h-[60vh]`}
      >
        <img
          key={imgTry}
          ref={img}
          data-logo-image
          src={logo.url}
          alt={`${logo.name} logo`}
          onLoad={measure}
          onError={() => setBroken(true)}
          // Not the broken-image glyph: the check says what happened.
          className={`absolute inset-0 size-full object-contain p-4 sm:p-6 ${broken ? "invisible" : ""}`}
        />
        {undrawable && (
          // On a backing of its own, readable on either checkerboard.
          <div className="absolute inset-0 flex items-center justify-center p-4 sm:p-6">
            <p
              data-logo-undrawable
              role="status"
              className="max-w-xs rounded-lg bg-zinc-900/90 px-3 py-2 text-center text-sm text-zinc-300"
            >
              This browser cannot display this file; Download still gives the original.
            </p>
          </div>
        )}
      </div>

      {/* A long info line wraps beside the toggle rather than under it. */}
      <div className="flex items-center gap-3">
        <p data-logo-info className="min-w-0 flex-1 text-xs text-zinc-400 tabular-nums">
          {infoLine(logo, size)}
        </p>
        <BgToggle bg={bg} onChange={onBg} />
      </div>

      {stale ? (
        // No action is offered: each would hand out whatever the url serves
        // now. A reload brings the current logos.
        <div
          data-logo-stale
          role="status"
          className="flex flex-col gap-3 rounded-lg border border-amber-400/30 bg-amber-400/10 p-3 sm:flex-row sm:items-center"
        >
          <p className="flex-1 text-sm text-amber-200">This logo changed since the page loaded.</p>
          <button type="button" onClick={() => location.reload()} className={`${BUTTON} ${PRIMARY}`}>
            Reload
          </button>
        </div>
      ) : failed ? (
        // Nothing is known about the logo, so nothing is offered (a link to
        // the url would hand out whatever it serves) and nothing is called
        // changed; a reload while offline would lose the app.
        <div
          data-logo-error
          role="status"
          className="flex flex-col gap-3 rounded-lg border border-zinc-700 bg-zinc-800/60 p-3 sm:flex-row sm:items-center"
        >
          <p className="flex-1 text-sm text-zinc-200">Could not load the original file.</p>
          <button type="button" onClick={retry} className={`${BUTTON} ${PRIMARY}`}>
            Try again
          </button>
        </div>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {share && (
            <button
              type="button"
              data-action="share"
              disabled={!ready}
              onClick={doShare}
              className={`${BUTTON} ${PRIMARY}`}
            >
              <Icon>
                <path d="M12 3v12" />
                <path d="m8 7 4-4 4 4" />
                <path d="M8 11H6a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-2" />
              </Icon>
              {!ready ? "Preparing..." : shareState === "failed" ? "Share failed" : "Save/Share"}
            </button>
          )}
          {/* No href (so nothing to follow) until the checked bytes are in.
              Full width when it is the only action. */}
          <a
            data-action="download"
            href={ready?.href}
            download={logo.file}
            role="link"
            aria-disabled={ready ? undefined : true}
            className={`${BUTTON} ${share ? SECONDARY : PRIMARY} ${share || copy ? "" : "sm:col-span-2"}`}
          >
            <Icon>
              <path d="M12 4v11" />
              <path d="m7 10 5 5 5-5" />
              <path d="M5 20h14" />
            </Icon>
            {ready ? "Download" : "Preparing..."}
          </a>
          {copy && (
            <button type="button" data-action="copy" onClick={copyImage} className={`${BUTTON} ${SECONDARY}`}>
              <Icon>
                <rect x="9" y="9" width="11" height="11" rx="2" />
                <path d="M5 15V6a1 1 0 0 1 1-1h9" />
              </Icon>
              {copyState === "done" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy image"}
            </button>
          )}
        </div>
      )}
      {copy && !stale && !failed && logo.type !== "image/png" && (
        <p className="-mt-1 text-xs text-zinc-500">
          Copy image converts this {kind} to PNG; Download keeps the original file.
        </p>
      )}
    </div>
  );
}

// How long after opening a backdrop click is still taken for the end of the
// click or tap that opened the dialog.
const OPEN_GRACE_MS = 400;

// The detail view: a native modal dialog (focus kept inside, Escape, the
// page behind inert), a bottom sheet on phones and a centered card from sm
// up. App owns whether it is open (the URL's logo=), so every way out goes
// through onClose.
function LogoDialog({
  logo,
  open,
  bg,
  onBg,
  onClose,
}: {
  logo: Logo | null;
  open: boolean;
  bg: Bg;
  onBg: (b: Bg) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const wanted = useRef(open);
  wanted.current = open;
  // A press that starts inside the card and ends on the backdrop (a text
  // selection) is not a backdrop click.
  const pressInside = useRef(false);
  // The second click of a double click on a tile (or a quick second tap)
  // lands on the backdrop once the dialog is up, so a click within this
  // long of opening is not a backdrop click either. Touch double taps do
  // not reliably report a click count, hence the time too.
  const openedAt = useRef(0);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      openedAt.current = performance.now();
    } else if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      data-logo-dialog
      aria-labelledby="logo-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // The browser can close it on its own (a repeated Escape skips cancel):
      // App still has it open then, so it closes there too. The close event
      // arrives a task later, so one from an earlier close can land after
      // the next logo has opened: an open dialog means it is stale.
      onClose={(e) => {
        if (wanted.current && !e.currentTarget.open) onClose();
      }}
      onPointerDown={(e) => {
        pressInside.current = e.target !== e.currentTarget;
      }}
      onClick={(e) => {
        const inside = pressInside.current;
        pressInside.current = false;
        if (e.target !== e.currentTarget || inside) return;
        if (e.detail > 1 || performance.now() - openedAt.current < OPEN_GRACE_MS) return;
        onClose();
      }}
      className={
        "m-0 mt-auto max-h-[92dvh] w-full max-w-none overflow-y-auto overscroll-contain rounded-t-2xl border border-b-0 border-zinc-800 bg-zinc-900 p-0 text-zinc-100 shadow-2xl backdrop:bg-black/70 " +
        "sm:m-auto sm:max-h-[calc(100dvh-2rem)] sm:w-[calc(100%-2rem)] sm:max-w-2xl sm:rounded-2xl sm:border-b " +
        "transition-[translate,opacity] duration-200 ease-out starting:open:translate-y-8 starting:open:opacity-0 sm:starting:open:translate-y-2 motion-reduce:transition-none"
      }
    >
      {logo && <LogoDetail key={logo.link} logo={logo} bg={bg} onBg={onBg} onClose={onClose} />}
    </dialog>
  );
}

// hidden: under another tab. The page stays mounted once opened, so the
// search survives a look at the board. Memoized: the board's renders skip
// this page, whose props do not change with the board.
export default memo(function LogosPage({
  hidden,
  selected,
  missing,
  stickyTop,
  onOpen,
  onClose,
}: {
  hidden: boolean;
  // The logo the URL opens (?page=logos&logo=...), and a logo= value that
  // names none.
  selected: Logo | null;
  missing: string | null;
  // The sticky header's height: the toolbar sticks under it.
  stickyTop: number;
  onOpen: (logo: Logo) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [bg, setBg] = useState<Bg>("light");
  const input = useRef<HTMLInputElement | null>(null);
  const shown = useMemo(() => filterLogos(LOGOS, query), [query]);
  const searching = searchKey(query) !== "";
  const total = LOGOS.length;
  const noun = total === 1 ? "logo" : "logos";

  // Enter opens the only match.
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || shown.length !== 1) return;
    e.preventDefault();
    onOpen(shown[0]);
  };

  const clear = () => {
    setQuery("");
    input.current?.focus();
  };

  return (
    <section id="logos-page" aria-label="Logos" hidden={hidden} className="mx-auto max-w-5xl px-4 pb-10">
      {/* Always in the flow (sticky, not fixed), so nothing under it moves
          when it pins. Two rows on a phone, one from sm up. */}
      <div
        style={{ top: stickyTop }}
        className="sticky z-[5] -mx-4 flex flex-col gap-2 bg-zinc-950/90 px-4 py-3 backdrop-blur sm:flex-row sm:items-center sm:gap-3"
      >
        <div className="relative min-w-0 flex-1">
          <Icon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-zinc-500">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </Icon>
          <input
            ref={input}
            type="search"
            value={query}
            placeholder="Search logos"
            aria-label="Search logos"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="search"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            className="w-full rounded-lg border border-zinc-800 bg-zinc-900 py-2 pl-8 pr-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-amber-400 focus:outline-none pointer-coarse:text-base"
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          <span data-logo-count aria-live="polite" className="whitespace-nowrap text-xs text-zinc-500 tabular-nums">
            {searching ? `${shown.length} of ${total} ${noun}` : `${total} ${noun}`}
          </span>
          <BgToggle bg={bg} onChange={setBg} />
        </div>
      </div>

      {missing && (
        <p
          data-logo-missing
          role="status"
          className="mb-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-sm text-amber-200"
        >
          No logo named "{missing}".
        </p>
      )}

      {total === 0 ? (
        <p data-logo-empty className="rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center text-sm text-zinc-400">
          No logos yet. Add images to <code className="text-zinc-300">cahsfb-logos/</code> and run{" "}
          <code className="text-zinc-300">npm run deploy:logos</code>.
        </p>
      ) : shown.length === 0 ? (
        <p data-logo-empty className="rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center text-sm text-zinc-400">
          No logos match "{query.trim()}".{" "}
          <button type="button" onClick={clear} className="font-semibold text-amber-300 underline">
            Clear search
          </button>
        </p>
      ) : (
        <ul data-logo-grid className="grid grid-cols-3 gap-3 pt-1 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
          {shown.map((logo) => (
            <Tile key={logo.link} logo={logo} bg={bg} onOpen={onOpen} />
          ))}
        </ul>
      )}

      {total > 0 && (
        <p className="mt-8 text-center text-xs text-zinc-600">
          Every logo is the original file, unchanged. New logos: add them to cahsfb-logos/ and run npm run
          deploy:logos.
        </p>
      )}

      <LogoDialog logo={selected} open={!!selected && !hidden} bg={bg} onBg={setBg} onClose={onClose} />
    </section>
  );
});
