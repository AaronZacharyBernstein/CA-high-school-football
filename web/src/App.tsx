import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import LOGOS, { type Logo } from "virtual:logos";
import {
  ALL,
  FEATURED,
  PT,
  addDays,
  dateParts,
  featuredHeading,
  filterGames,
  filtersActive,
  gameLine,
  isNiaa,
  isRealDate,
  isOos,
  kickoffPt,
  localHint,
  maxprepsUrl,
  nameHit,
  rankTag,
  scopedOptions,
  scoreOf,
  scoreTitle,
  sectionCounts,
  sectionKey,
  sectionSlug,
  shortSection,
  slugLabel,
  todayPt,
  weakerRating,
  type DatesResponse,
  type Game,
  type GamesResponse,
  type Scope,
  type TeamInfo,
} from "./lib";
import { copyText } from "./copy";
import type { Selection } from "./GamePicker";
import { matchupName } from "./gamePrefill";
import { findLogo } from "./logoSearch";
import LogosPage from "./LogosPage";
import MaxPrepsIcon from "./MaxPrepsIcon";
import { MarkBox, MarkErrorToast, MarkKey, marks, useWatchMarks } from "./MarkBox";
import PromptsPage from "./PromptsPage";

// California-first board (docs/ca-focus-report.md, section F and G Phase 5).
// Layout decided 2026-09-26: the California tab shows the top 10 games by
// average rating as cards, then every other game as a compact row, in one
// flat list; every row renders, with off-screen rows lazily painted. The
// National tab is the day's top games between national-pool teams.

// A list older than this refetches when shown again (the tab returns to the
// foreground, or its date is revisited), so a daily patch or a new sweep
// shows without a reload.
const STALE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Small pieces

function Mascot({ team }: { team: TeamInfo }) {
  const [ok, setOk] = useState(true);
  if (team.mascotUrl && ok) {
    return (
      <img
        src={team.mascotUrl}
        alt=""
        loading="lazy"
        onError={() => setOk(false)}
        className="size-6 shrink-0 rounded-full bg-zinc-800 object-contain"
      />
    );
  }
  const initials = team.name
    .split(/[\s.-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join("")
    .toUpperCase();
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-zinc-800 text-[9px] font-bold text-zinc-300">
      {initials}
    </span>
  );
}

function Tags({ team }: { team: TeamInfo }) {
  if (isNiaa(team)) {
    return (
      <span className="shrink-0 rounded bg-emerald-900/60 px-1 text-[9px] font-bold uppercase text-emerald-300">NIAA</span>
    );
  }
  if (isOos(team)) {
    // The rank already names the state ("#57 NV") whenever it shows.
    const state = rankTag(team, "ca") === "-" && team.homeState ? ` ${team.homeState}` : "";
    return (
      <span className="shrink-0 rounded bg-sky-900/60 px-1 text-[9px] font-bold uppercase text-sky-300">OOS{state}</span>
    );
  }
  return null;
}

function Name({ team, prefix, hit }: { team: TeamInfo; prefix?: string; hit: boolean }) {
  const text = `${prefix ? `${prefix} ` : ""}${team.name}`;
  return <span className={"truncate font-semibold " + (hit ? "text-amber-300" : "")}>{text}</span>;
}

// tight: the compact row's narrower padding (its line holds Copy, Preview
// and the MaxPreps arrow).
function CopyButton({ g, tight }: { g: Game; tight?: boolean }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const flash = (s: "done" | "failed") => {
    setState(s);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 1500);
  };
  const label = state === "done" ? "Copied" : state === "failed" ? "Copy failed" : "Copy";
  return (
    <button
      type="button"
      aria-label={state === "idle" ? "Copy game line" : label}
      onClick={async () => flash((await copyText(gameLine(g))) ? "done" : "failed")}
      className={
        `rounded ${tight ? "px-1" : "px-1.5"} py-1 text-xs hover:text-amber-300 ` +
        (state === "failed" ? "text-red-400" : "text-zinc-500")
      }
    >
      {label}
    </button>
  );
}

// Opens the Game Preview prompt filled from this game. A real link (its
// deep link), so a new tab or a long press works too; a plain click stays
// in the page and adds a history entry, so Back returns to the board.
function PreviewLink({ g, onPreview, tight }: { g: Game; onPreview: (g: Game) => void; tight?: boolean }) {
  return (
    <a
      href={previewHref(g)}
      aria-label={`Preview ${matchupName(g)}`}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        onPreview(g);
      }}
      className={`rounded ${tight ? "px-1" : "px-1.5"} py-1 text-xs text-zinc-500 hover:text-amber-300`}
    >
      Preview
    </a>
  );
}

const BADGE =
  "rounded-md border border-amber-400/20 bg-amber-400/10 px-2 py-0.5 text-sm font-bold text-amber-300 tabular-nums";

function ScoreBadge({ g, scope }: { g: Game; scope: Scope }) {
  const [open, setOpen] = useState(false);
  const s = scoreOf(g, scope);
  const text = s != null ? s.toFixed(1) : "-";
  const title = scoreTitle(g, scope);
  // The national score already is the weaker side's rating.
  if (scope === "natl") {
    return (
      <span title={title} className={BADGE}>
        {text}
      </span>
    );
  }
  // The California average: a tap (hover has no touch equivalent) shows
  // the weaker side's rating under it.
  const weaker = weakerRating(g);
  return (
    <span className="flex flex-col items-end">
      <button
        type="button"
        title={title}
        aria-label={title}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={BADGE}
      >
        {text}
      </button>
      {open && (
        <span className="text-[10px] text-zinc-400 tabular-nums">
          {weaker != null ? `min ${weaker.toFixed(1)}` : "CA rating only"}
        </span>
      )}
    </span>
  );
}

function TeamLine({ team, prefix, scope, hit }: { team: TeamInfo; prefix?: string; scope: Scope; hit: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Mascot team={team} />
      <Name team={team} prefix={prefix} hit={hit} />
      {/* On the national list every team is out of state: no tags there. */}
      {scope === "ca" && <Tags team={team} />}
      <span className="shrink-0 text-sm text-zinc-400 tabular-nums">{team.record ?? ""}</span>
      {/* State rank / national rank, a dash when absent (report B.1, F Shared 1). */}
      <span className="ml-auto shrink-0 whitespace-nowrap pl-2 text-xs text-zinc-400 tabular-nums">
        {rankTag(team, scope)} / {team.natlRank != null ? `#${team.natlRank}` : "-"} natl
      </span>
    </div>
  );
}

const GameCard = memo(function GameCard({
  g,
  scope,
  hitAway,
  hitHome,
  index,
  onPreview,
}: {
  g: Game;
  scope: Scope;
  hitAway: boolean;
  hitHome: boolean;
  index?: number;
  onPreview: (g: Game) => void;
}) {
  const hint = scope === "natl" ? localHint(g) : null;
  const sections = scope === "ca" ? [...new Set([sectionKey(g.away), sectionKey(g.home)].filter(Boolean))] : [];
  const url = maxprepsUrl(g);
  return (
    <article className="rounded-xl border border-zinc-800 bg-zinc-900 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 pt-0.5 text-sm font-medium text-zinc-300">
          {index != null && <span className="w-5 shrink-0 font-black text-amber-400 tabular-nums">{index}</span>}
          <span className="truncate">
            {kickoffPt(g)}
            {hint && <span className="text-zinc-500"> ({hint})</span>}
          </span>
          {g.neutral && (
            <span className="rounded bg-sky-900/60 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-300">
              Neutral
            </span>
          )}
        </div>
        <ScoreBadge g={g} scope={scope} />
      </div>
      <div className="mt-2 flex flex-col gap-1.5">
        <TeamLine team={g.away} scope={scope} hit={hitAway} />
        <TeamLine team={g.home} prefix={g.neutral ? "vs" : "at"} scope={scope} hit={hitHome} />
      </div>
      {/* On a narrow card a long venue keeps its line and the actions wrap
          under it, so the section stays readable. */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-zinc-800/60 pt-2 text-xs text-zinc-500">
        <span className="min-w-0 truncate">
          {g.venueCity ?? "?"}, {g.venueState ?? "?"}
          {sections.length > 0 && ` · ${sections.map((s) => shortSection(s as string)).join(" / ")}`}
        </span>
        {/* The actions wrap among themselves on the narrowest phones (under
            about 350 px), never past the card's edge. */}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
          {/* A 32 px tall tap area in the line's 24 px. */}
          <MarkBox id={g.contestId} name={matchupName(g)} className="-my-1 px-1.5 py-2 text-xs" />
          <CopyButton g={g} />
          <PreviewLink g={g} onPreview={onPreview} />
          {url && (
            <a href={url} target="_blank" rel="noreferrer" className="font-medium text-amber-400/90 hover:text-amber-300">
              MaxPreps &#8599;
            </a>
          )}
        </span>
      </div>
    </article>
  );
});

function RowTeam({ team, prefix, hit }: { team: TeamInfo; prefix?: string; hit: boolean }) {
  const rank = rankTag(team, "ca");
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
      {/* 42 px: the widest rank tag on the Oct 2-16, 2026 slates measured
          41 px; the column was 48 px before the Preview made box. */}
      <span className="w-[42px] shrink-0 whitespace-nowrap text-right text-[11px] text-zinc-500 tabular-nums">
        {rank === "-" ? "" : rank}
      </span>
      <Mascot team={team} />
      <Name team={team} prefix={prefix} hit={hit} />
      <Tags team={team} />
      <span className="shrink-0 text-xs text-zinc-400 tabular-nums">{team.record ?? ""}</span>
    </div>
  );
}

const GameRow = memo(function GameRow({
  g,
  hitAway,
  hitHome,
  onPreview,
}: {
  g: Game;
  hitAway: boolean;
  hitHome: boolean;
  onPreview: (g: Game) => void;
}) {
  // The row reaches into the page's left and right padding (its separator
  // does not), so the box's and the MaxPreps arrow's tap areas can too:
  // content-visibility on .lazy-row clips painting and taps to the row's
  // own box.
  return (
    <div className="lazy-row relative -mx-4 grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-0.5 py-1.5 pr-4 after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:border-b after:border-zinc-800/70">
      {/* The "Preview made" box: 14 px, with a tap area that runs the row's
          full height, from the page's left padding across the empty gap
          beside it (pr-1 -mr-2 keeps the column 26 px), away from Copy and
          Preview. The sticky heading above the rows explains it. */}
      <MarkBox
        id={g.contestId}
        name={matchupName(g)}
        compact
        className="row-span-2 -my-1.5 -mr-2 self-stretch pl-4 pr-1"
      />
      <RowTeam team={g.away} hit={hitAway} />
      {/* The kickoff sits beside the score and Copy, Preview and the
          MaxPreps arrow share the line under it; a third line would make
          every row taller. That line now sets the column's width, 100 px;
          before the arrow the wider line set it, at 84 to 95 px (measured
          2026-10-02 at 390 px: 7 to 10 more names truncated a Friday). */}
      <div className="row-span-2 flex flex-col items-end gap-0.5">
        <span className="flex items-center gap-1 text-[11px] text-zinc-400">
          {kickoffPt(g).replace(/^\w+ /, "").replace(" PT", "")}
          <ScoreBadge g={g} scope="ca" />
        </span>
        <span className="flex items-center">
          <CopyButton g={g} tight />
          <PreviewLink g={g} onPreview={onPreview} tight />
          <MaxPrepsIcon g={g} />
        </span>
      </div>
      <RowTeam team={g.home} prefix={g.neutral ? "vs" : "at"} hit={hitHome} />
    </div>
  );
});

function DateChip({
  date,
  count,
  selected,
  onClick,
}: {
  date: string;
  count: number | undefined;
  selected: boolean;
  onClick: () => void;
}) {
  const { weekday, day, month } = dateParts(date);
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      aria-label={`${weekday} ${month} ${day}${count != null ? `, ${count} ${count === 1 ? "game" : "games"}` : ""}`}
      className={
        "flex min-w-[3.4rem] shrink-0 flex-col items-center rounded-lg border px-2 py-1.5 transition-colors " +
        (selected
          ? "border-amber-400 bg-amber-400 text-zinc-950"
          : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-600")
      }
    >
      <span className="text-[10px] font-medium uppercase">{weekday}</span>
      <span className="text-base font-bold leading-tight tabular-nums">{day === 1 || selected ? `${month} ${day}` : day}</span>
      <span
        className={
          "mt-0.5 rounded-full px-1.5 text-[10px] font-semibold tabular-nums " +
          (selected ? "bg-zinc-950/15 text-zinc-900" : count ? "bg-zinc-800 text-zinc-300" : "text-zinc-600")
        }
      >
        {/* A dot while the count is unknown (loading, or /api/dates failed). */}
        {count ?? "·"}
      </span>
    </button>
  );
}

function Chip({
  label,
  ariaLabel,
  on,
  shown,
  onClick,
}: {
  label: string;
  ariaLabel: string;
  on: boolean;
  // False while the board is hidden under Prompts: the bar has no size then,
  // so the scroll below waits until the board shows.
  shown: boolean;
  onClick: () => void;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  // Bring the active chip into the bar's view, horizontally only (never
  // scrolling the page).
  useEffect(() => {
    const el = ref.current;
    const bar = el?.parentElement;
    if (!on || !shown || !el || !bar) return;
    const start = el.offsetLeft;
    const end = start + el.offsetWidth;
    if (start < bar.scrollLeft || end > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = Math.max(0, start - 16);
  }, [on, shown]);
  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      aria-pressed={on}
      aria-label={ariaLabel}
      className={
        "shrink-0 rounded-full border px-3 py-1 text-xs font-medium " +
        (on ? "border-amber-400/60 bg-amber-400/10 text-amber-300" : "border-zinc-800 bg-zinc-900 text-zinc-400")
      }
    >
      {label}
    </button>
  );
}

// 16 px on touch screens: iOS zooms the page into any smaller focused field.
const FIELD =
  "min-w-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200 pointer-coarse:text-base";

function Select({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  // A value missing from this date's options (kept across a date change or
  // from a shared link) still shows as selected, so it can be cleared.
  const opts = value !== ALL && !options.includes(value) ? [value, ...options] : options;
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className={`${FIELD} flex-1`}>
      <option value={ALL}>{`${label}: all`}</option>
      {opts.map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </select>
  );
}

// ---------------------------------------------------------------------------
// URL state: the top-level page, and the board's tab, date and California
// filters, so a slate can be shared.

// Games (the board) is the default and never shows in the URL, so every
// link from before the Prompts tab still opens the board.
type Page = "games" | "prompts" | "logos";

const PAGES: [Page, string][] = [
  ["games", "Games"],
  ["prompts", "Prompts"],
  ["logos", "Logos"],
];

const readPage = (): Page => {
  const p = new URLSearchParams(window.location.search).get("page");
  return p === "prompts" || p === "logos" ? p : "games";
};

// The logo open on the Logos page (?page=logos&logo=<link>); other pages
// never read it.
const readLogo = (): string | null => {
  const p = new URLSearchParams(window.location.search);
  return p.get("page") === "logos" ? p.get("logo") : null;
};

// Stamped on the logo entries this page load pushes. After a refresh the
// entry's state survives but the entries before it belong to the old
// document, so closing a logo there rewrites the URL instead of going Back.
const LOAD_ID = Math.random().toString(36).slice(2);

interface View {
  tab: Scope;
  date: string;
  // A sectionSlug, or ALL; division and league apply only with a section.
  section: string;
  division: string;
  league: string;
  q: string;
}

function readView(): View {
  const p = new URLSearchParams(window.location.search);
  const date = p.get("date");
  const section = sectionSlug(p.get("section") ?? "");
  return {
    tab: p.get("tab") === "natl" ? "natl" : "ca",
    date: date && isRealDate(date) ? date : todayPt(),
    section: section || ALL,
    division: section ? (p.get("division") ?? ALL) : ALL,
    league: section ? (p.get("league") ?? ALL) : ALL,
    q: p.get("q") ?? "",
  };
}

// The Game Preview deep link (spec 2026-09-30):
// ?page=prompts&prompt=game-preview&date=YYYY-MM-DD&game=<contest id>. Its
// date is the game's list date, which the board shares (a Preview tap comes
// from that date's list, and a pick in the picker moves the board there).
const PREVIEW_PROMPT = "game-preview";
const CONTEST_ID = /^[0-9a-f-]{8,64}$/i;

const previewHref = (g: Game) =>
  `?page=prompts&prompt=${PREVIEW_PROMPT}&date=${g.dateLocal}&game=${encodeURIComponent(g.contestId)}`;

function readPreview(): { date: string; game: string } | null {
  const p = new URLSearchParams(window.location.search);
  const date = p.get("date") ?? "";
  const game = p.get("game") ?? "";
  if (p.get("page") !== "prompts" || p.get("prompt") !== PREVIEW_PROMPT) return null;
  return isRealDate(date) && CONTEST_ID.test(game) ? { date, game } : null;
}

// The board part of a query: everything but the page, the Game Preview
// selection and the open logo.
function boardQuery(search: string): string {
  const p = new URLSearchParams(search);
  for (const k of ["page", "prompt", "game", "logo"]) p.delete(k);
  return p.toString();
}

// board: whether the board's view was changed here; until then the URL
// keeps base, the board state the app opened with (so a bare "/" stays
// undated, even after a Preview put a date on the Prompts URL). On Prompts,
// the Game Preview selection rides along, on Logos the open logo's link;
// the Games page drops both.
function viewUrl(
  v: View,
  page: Page,
  board: boolean,
  preview: Selection | null,
  base: string,
  logo: string | null = null,
): string {
  const p = new URLSearchParams();
  if (page !== "games") p.set("page", page);
  if (board) {
    if (v.tab !== "ca") p.set("tab", v.tab);
    // Always dated, so a shared link keeps its slate on later days.
    p.set("date", v.date);
    if (v.tab === "ca") {
      if (v.section !== ALL) {
        p.set("section", v.section);
        if (v.division !== ALL) p.set("division", v.division);
        if (v.league !== ALL) p.set("league", v.league);
      }
      if (v.q) p.set("q", v.q);
    }
  } else {
    for (const [k, val] of new URLSearchParams(base)) p.append(k, val);
  }
  if (page === "prompts" && preview) {
    p.set("prompt", PREVIEW_PROMPT);
    p.set("date", preview.date);
    p.set("game", preview.game);
  }
  if (page === "logos" && logo) p.set("logo", logo);
  const qs = p.toString();
  return qs ? `?${qs}` : window.location.pathname;
}

// Rewrites the current history entry, keeping its state (the board's
// scroll spot saved for Back).
function writeView(
  v: View,
  page: Page,
  board: boolean,
  preview: Selection | null,
  base: string,
  logo: string | null,
): void {
  window.history.replaceState(window.history.state, "", viewUrl(v, page, board, preview, base, logo));
}

// Three tabs beside the title and "updated ..." or Today overflowed phones
// with the two-tab spacing (measured 2026-10-01: 27 to 42 px over at 320 and
// 360 px). So the tabs' padding tightens below sm and again below 360 px,
// where the title also steps down a size, and "updated" waits for 390 px.
function PageTabs({ page, onChange }: { page: Page; onChange: (p: Page) => void }) {
  return (
    <div role="group" aria-label="Page" className="flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5">
      {PAGES.map(([p, name]) => (
        <button
          key={p}
          type="button"
          aria-pressed={page === p}
          onClick={() => onChange(p)}
          className={
            "rounded-md px-1 py-1 text-xs font-bold min-[360px]:px-1.5 sm:px-2.5 " +
            (page === p ? "bg-zinc-100 text-zinc-950" : "text-zinc-400 hover:text-zinc-200")
          }
        >
          {name}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------

type Counts = { ca: Record<string, number>; natl: Record<string, number> };

export default function App() {
  const [page, setPage] = useState<Page>(readPage);
  // Once opened, Prompts stays mounted (hidden under Games) so its forms,
  // Undo and checklist ticks survive a look at the board. Logos likewise
  // keeps its search.
  const [promptsOpened, setPromptsOpened] = useState(page === "prompts");
  const [logosOpened, setLogosOpened] = useState(page === "logos");
  // The URL's logo= value. The open logo is the one it names; a value that
  // names none shows a notice over the grid and leaves the URL at the next
  // write.
  const [logoParam, setLogoParam] = useState<string | null>(readLogo);
  const selectedLogo = useMemo(() => (page === "logos" ? findLogo(LOGOS, logoParam) : null), [page, logoParam]);
  const missingLogo = page === "logos" && logoParam?.trim() && !selectedLogo ? logoParam : null;
  const logoLink = selectedLogo?.link ?? null;
  const [view, setView] = useState<View>(readView);
  // The game the Game Preview form was last filled from (see Selection).
  const [preview, setPreview] = useState<Selection | null>(() => {
    const r = readPreview();
    return r ? { ...r, nonce: 1 } : null;
  });
  const [today, setToday] = useState(todayPt);
  const [data, setData] = useState<Record<string, GamesResponse>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [counts, setCounts] = useState<Counts>({ ca: {}, natl: {} });
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  // Bumped when the page returns to the foreground: counts and "updated"
  // refetch, and the current list if it is stale.
  const [refresh, setRefresh] = useState(0);
  // The sticky header's height: the compact rows' heading sticks under it.
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerH, setHeaderH] = useState(0);
  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeaderH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const key = `${view.tab}|${view.date}`;
  const resp = data[key];
  const error = errors[key];

  // The URL mirrors the view once the user changes it (a bare "/" keeps
  // meaning today). It is written outside the state updater, debounced so
  // typing stays under Safari's history rate limit, and guarded so a
  // throttled write cannot take the page down.
  const touched = useRef(false);
  const pageTouched = useRef(false);
  // The board state the app opened with, kept until the board is touched.
  const openedWith = useRef(boardQuery(window.location.search));
  const update = useCallback((patch: Partial<View>) => {
    touched.current = true;
    setView((v) => ({ ...v, ...patch }));
    // A new tab, date or filter is a new list: open it at its top.
    if (Object.keys(patch).some((k) => k !== "q")) window.scrollTo({ top: 0 });
  }, []);
  // The logo entry this load pushed last, while the entry behind it is still
  // the grid it was pushed from (see closeLogo).
  const logoSeq = useRef(0);
  const gridBehind = useRef<number | null>(null);
  // A tab switch also drops a logo= value (only an unmatched one can be
  // left: an open logo's dialog keeps the tabs out of reach). It rewrites
  // this entry as another page, so a logo pushed from it no longer has the
  // grid behind it.
  const goTo = useCallback((p: Page) => {
    pageTouched.current = true;
    gridBehind.current = null;
    setPage(p);
    if (p === "prompts") setPromptsOpened(true);
    if (p === "logos") setLogosOpened(true);
    setLogoParam(null);
    window.scrollTo({ top: 0 });
  }, []);
  useEffect(() => {
    if (!touched.current && !pageTouched.current) return;
    const t = window.setTimeout(() => {
      try {
        writeView(view, page, touched.current, preview, openedWith.current, logoLink);
      } catch {
        // Rate limited: the next change writes the URL again.
      }
    }, 250);
    return () => window.clearTimeout(t);
  }, [view, page, preview, logoLink]);

  // The Games tab's Preview action: Game Preview filled from the game, as a
  // new history entry (Back returns to the board at the same spot).
  const latest = useRef({ view, page, preview, logoLink });
  latest.current = { view, page, preview, logoLink };
  const openPreview = useCallback((g: Game) => {
    const { view: v, page: from, preview: prev, logoLink: logo } = latest.current;
    const next: Selection = { date: g.dateLocal, game: g.contestId, nonce: (prev?.nonce ?? 0) + 1 };
    try {
      // This entry first gets the board's current URL (a debounced write may
      // still be pending) and its scroll spot.
      window.history.replaceState(
        { ...window.history.state, scrollY: window.scrollY },
        "",
        viewUrl(v, from, touched.current, prev, openedWith.current, logo),
      );
      window.history.pushState(null, "", viewUrl(v, "prompts", touched.current, next, openedWith.current));
    } catch {
      // Rate limited: the page still opens; the URL catches up on the next write.
    }
    pageTouched.current = true;
    setPreview(next);
    setPage("prompts");
    setPromptsOpened(true);
    window.scrollTo({ top: 0 });
    // The tapped link is hidden now: keyboard focus goes to the card it filled.
    requestAnimationFrame(() => document.getElementById("game-preview-title")?.focus({ preventScroll: true }));
  }, []);

  // A pick in Game Preview's picker: fill from that game, and move the
  // board to its date so the URL's one date stays true for both pages. The
  // URL is written at once, not debounced, so a quick Back keeps the pick.
  const pickGame = useCallback((g: Game) => {
    const { view: v, preview: prev } = latest.current;
    const next: Selection = { date: g.dateLocal, game: g.contestId, nonce: (prev?.nonce ?? 0) + 1 };
    const moved = v.date === g.dateLocal ? v : { ...v, date: g.dateLocal };
    touched.current = true;
    try {
      writeView(moved, "prompts", true, next, openedWith.current, null);
    } catch {
      // Rate limited: the debounced write catches up.
    }
    setView(moved);
    setPreview(next);
  }, []);

  // A Logos tile: the logo opens as a new history entry, so Back (or the
  // dialog's Close) returns to the grid at the same spot.
  const backPending = useRef(false);
  const openLogo = useCallback((logo: Logo) => {
    const { view: v, page: from, preview: prev, logoLink: cur } = latest.current;
    try {
      // This entry first gets its current URL (a debounced write may still
      // be pending) and its scroll spot.
      window.history.replaceState(
        { ...window.history.state, scrollY: window.scrollY },
        "",
        viewUrl(v, from, touched.current, prev, openedWith.current, cur),
      );
      const seq = ++logoSeq.current;
      window.history.pushState(
        { hsLogo: logo.link, hsLoad: LOAD_ID, hsSeq: seq },
        "",
        viewUrl(v, "logos", touched.current, prev, openedWith.current, logo.link),
      );
      gridBehind.current = seq;
    } catch {
      // Rate limited: the dialog still opens; the URL catches up on the next write.
    }
    setLogoParam(logo.link);
  }, []);

  // Close, Escape or the backdrop. A logo opened here goes Back (popstate
  // closes it), so Back and Close agree; one opened from a link or a
  // refresh has no entry of ours behind it, so its URL drops the logo in
  // place and Back still leaves as it would have. So does one whose grid
  // entry became another page (Back, a tab switch, then Forward): going
  // Back there would close the logo onto that page.
  const closeLogo = useCallback(() => {
    if (backPending.current) return;
    const { view: v, preview: prev, logoLink: cur } = latest.current;
    const st = window.history.state as { hsLogo?: unknown; hsLoad?: unknown; hsSeq?: unknown } | null;
    if (cur && st?.hsLogo === cur && st.hsLoad === LOAD_ID && st.hsSeq === gridBehind.current) {
      // Until popstate lands, a second Escape must not go Back again.
      backPending.current = true;
      window.history.back();
      return;
    }
    try {
      window.history.replaceState(
        window.history.state,
        "",
        viewUrl(v, "logos", touched.current, prev, openedWith.current, null),
      );
    } catch {
      // Rate limited: the debounced write catches up.
    }
    setLogoParam(null);
  }, []);

  // Back and Forward: the page, the board, the selection and the open logo
  // follow the entry's URL. A selection that is already applied is kept
  // (the form keeps what was typed); a different one refills the form.
  const restoreY = useRef<number | null>(null);
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      backPending.current = false;
      const p = readPage();
      setPage(p);
      if (p === "prompts") setPromptsOpened(true);
      if (p === "logos") setLogosOpened(true);
      setLogoParam(readLogo());
      setView(readView());
      const r = readPreview();
      if (r) {
        setPreview((prev) =>
          prev && prev.date === r.date && prev.game === r.game ? prev : { ...r, nonce: (prev?.nonce ?? 0) + 1 },
        );
      }
      const y = (e.state as { scrollY?: unknown } | null)?.scrollY;
      restoreY.current = typeof y === "number" ? y : null;
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // After the entry's page has rendered, back to where the board was.
  useLayoutEffect(() => {
    if (restoreY.current === null) return;
    const y = restoreY.current;
    restoreY.current = null;
    window.scrollTo({ top: y });
  });

  useEffect(() => {
    document.title =
      page === "prompts"
        ? "Prompts · hs-slate"
        : page === "logos"
          ? `${selectedLogo ? `${selectedLogo.name} · ` : ""}Logos · hs-slate`
          : "hs-slate";
  }, [page, selectedLogo]);

  const stripDates = useMemo(() => Array.from({ length: 14 }, (_, i) => addDays(view.date, i - 3)), [view.date]);

  const inflight = useRef(new Set<string>());
  const fetchedAt = useRef<Record<string, number>>({});
  const load = useCallback(async (tab: Scope, date: string) => {
    const k = `${tab}|${date}`;
    if (inflight.current.has(k)) return;
    inflight.current.add(k);
    setErrors((e) => ({ ...e, [k]: "" }));
    try {
      // The list's "Preview made" marks rank against the marks store's other
      // reads and writes by when this request started.
      const stamp = marks.readStamp();
      const res = await fetch(`/api/games?date=${date}&scope=${tab}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as GamesResponse;
      fetchedAt.current[k] = Date.now();
      marks.ingest(body.games ?? [], stamp);
      setData((d) => ({ ...d, [k]: body }));
    } catch (err) {
      setErrors((e) => ({ ...e, [k]: String(err) }));
    } finally {
      inflight.current.delete(k);
    }
  }, []);

  // Load the current list when missing or stale. A failed load waits for
  // Retry instead of looping.
  useEffect(() => {
    const stale = Date.now() - (fetchedAt.current[key] ?? 0) > STALE_MS;
    if ((!data[key] || stale) && !errors[key]) void load(view.tab, view.date);
  }, [key, view.tab, view.date, data, errors, load, refresh]);

  useEffect(() => {
    const from = stripDates[0];
    const to = stripDates[stripDates.length - 1];
    let live = true;
    fetch(`/api/dates?from=${from}&to=${to}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<DatesResponse>;
      })
      .then((d) => {
        if (!live) return;
        // Every day in the window is written, so a date the API stops
        // returning drops to 0 instead of keeping an old count.
        setCounts((c) => {
          const ca = { ...c.ca };
          const natl = { ...c.natl };
          for (const day of stripDates) {
            ca[day] = d.ca?.[day] ?? 0;
            natl[day] = d.natl?.[day] ?? 0;
          }
          return { ca, natl };
        });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [stripDates, refresh]);

  useEffect(() => {
    fetch("/api/meta")
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<{ runs: { status: string; finished_at: string | null }[] }>;
      })
      .then((d) => {
        const done = d.runs.find((r) => r.status === "done");
        if (done?.finished_at) {
          setUpdatedAt(
            new Intl.DateTimeFormat("en-US", { timeZone: PT, month: "short", day: "numeric" }).format(
              new Date(done.finished_at),
            ),
          );
        }
      })
      .catch(() => undefined);
  }, [refresh]);

  // Back in the foreground: move an undated board to the new day and
  // refresh what may have changed.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const t = todayPt();
      setToday(t);
      // An untouched board's own URL state is what it opened with (on Prompts
      // the address bar carries the preview's date, not the board's).
      if (!touched.current && !new URLSearchParams(openedWith.current).has("date")) {
        setView((v) => (v.date === t ? v : { ...v, date: t }));
      }
      setRefresh((n) => n + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // The shown date's "Preview made" marks stay polled while the board is up.
  useWatchMarks(view.date, page === "games");

  const games = resp?.games ?? null;
  // The list cache, shared with Game Preview's picker and deep link.
  const board = useMemo(() => ({ data, errors, load }), [data, errors, load]);

  // California filters (pure, in lib.ts). The search runs on a deferred
  // value so typing stays responsive over about 450 rows.
  const q = useDeferredValue(view.q);
  const query = q.trim();
  const sections = useMemo(() => (view.tab === "ca" ? sectionCounts(games ?? []) : []), [games, view.tab]);
  const chips = useMemo(() => {
    const list = sections.map(([s, n]) => ({ slug: sectionSlug(s), label: shortSection(s), n }));
    // The active section stays visible (lit, with 0) on a date where it has
    // no games, so it can be cleared.
    if (view.section !== ALL && !list.some((c) => c.slug === view.section)) {
      list.push({ slug: view.section, label: slugLabel(view.section), n: 0 });
    }
    return list;
  }, [sections, view.section]);
  const scoped = useMemo(() => scopedOptions(games ?? [], view.section), [games, view.section]);
  const visible = useMemo(
    () =>
      view.tab === "ca"
        ? filterGames(games ?? [], { section: view.section, division: view.division, league: view.league, q })
        : (games ?? []),
    [games, view.tab, view.section, view.division, view.league, q],
  );
  const anyFilter = filtersActive({ ...view, q });

  // Right-edge fade on the section chip bar while chips sit past the edge.
  const chipBarRef = useRef<HTMLDivElement | null>(null);
  const [chipFade, setChipFade] = useState(false);
  const updateChipFade = useCallback(() => {
    const el = chipBarRef.current;
    setChipFade(!!el && el.scrollWidth - el.clientWidth - el.scrollLeft > 16);
  }, []);
  useEffect(() => {
    updateChipFade();
    window.addEventListener("resize", updateChipFade);
    return () => window.removeEventListener("resize", updateChipFade);
  }, [updateChipFade, chips, page]);

  // The active tab's badge is its loaded list; the other tab's is the count.
  const tabCount = (tab: Scope) => (tab === view.tab && resp ? resp.games.length : counts[tab][view.date]);
  const ready = !!resp?.pivotReady;
  const total = games?.length ?? 0;

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Only the title, tabs and date strip stay pinned; the California
          filters scroll with the list. */}
      <header ref={headerRef} className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-950/90 backdrop-blur">
        <div className={"mx-auto px-4 pt-4 " + (page === "games" ? "max-w-3xl" : "max-w-5xl pb-3")}>
          {/* flex-wrap only as a safety net for a wider system font: at 320
              px and up the row fits on one line (see PageTabs). */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 sm:gap-3">
              <h1 className="text-lg font-black tracking-tight min-[360px]:text-xl">
                hs<span className="text-amber-400">/</span>slate
              </h1>
              <PageTabs page={page} onChange={goTo} />
            </div>
            {page === "games" && (
              <div className="ml-auto flex items-center gap-3 text-xs text-zinc-500">
                {/* A phone has room for one of the two: Today wins while it
                    shows. Under 390px the date stands alone. */}
                {updatedAt && (
                  <span className={"whitespace-nowrap " + (view.date !== today ? "hidden sm:inline" : "")}>
                    <span className="hidden min-[390px]:inline">updated </span>
                    {updatedAt}
                  </span>
                )}
                {view.date !== today && (
                  <button
                    type="button"
                    onClick={() => update({ date: today })}
                    className="rounded-md border border-zinc-700 px-2 py-0.5 font-medium text-zinc-300 hover:border-zinc-500"
                  >
                    Today
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="mt-3 flex gap-1.5" role="group" aria-label="Game list" hidden={page !== "games"}>
            {(["ca", "natl"] as Scope[]).map((tab) => {
              const name = tab === "ca" ? "California" : "National";
              const n = tabCount(tab);
              return (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={view.tab === tab}
                  aria-label={n != null ? `${name}, ${n} ${n === 1 ? "game" : "games"}` : name}
                  onClick={() => update({ tab })}
                  className={
                    "flex-1 rounded-lg border py-1.5 text-sm font-bold " +
                    (view.tab === tab
                      ? "border-amber-400 bg-amber-400 text-zinc-950"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-600")
                  }
                >
                  {name}
                  <span className="ml-1.5 font-semibold opacity-70 tabular-nums">{n ?? "·"}</span>
                </button>
              );
            })}
          </div>

          <div
            className="no-scrollbar -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 py-3"
            hidden={page !== "games"}
          >
            <button
              type="button"
              onClick={() => update({ date: addDays(view.date, -7) })}
              aria-label="Back one week"
              className="shrink-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-3 text-zinc-400 hover:border-zinc-600"
            >
              &#8249;
            </button>
            {stripDates.map((d) => (
              <DateChip
                key={d}
                date={d}
                count={counts[view.tab][d]}
                selected={d === view.date}
                onClick={() => update({ date: d })}
              />
            ))}
            <button
              type="button"
              onClick={() => update({ date: addDays(view.date, 7) })}
              aria-label="Forward one week"
              className="shrink-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-3 text-zinc-400 hover:border-zinc-600"
            >
              &#8250;
            </button>
          </div>
        </div>
      </header>

      {/* The board stays mounted under the Prompts tab, hidden, so switching
          back keeps its lists and filters. */}
      {promptsOpened && (
        <PromptsPage
          hidden={page !== "prompts"}
          board={board}
          today={today}
          selection={preview}
          onPick={pickGame}
        />
      )}
      {logosOpened && (
        <LogosPage
          hidden={page !== "logos"}
          selected={selectedLogo}
          missing={missingLogo}
          stickyTop={headerH}
          onOpen={openLogo}
          onClose={closeLogo}
        />
      )}

      <main className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-4" hidden={page !== "games"}>
        {view.tab === "ca" && ready && total > 0 && (
          <div className="flex flex-col gap-2">
            <div className="relative -mx-4">
              <div
                ref={chipBarRef}
                onScroll={updateChipFade}
                className="chip-scroll flex flex-nowrap gap-1.5 overflow-x-auto px-4 pb-1"
              >
                <Chip
                  label={`All ${total}`}
                  ariaLabel={`All sections, ${total} ${total === 1 ? "game" : "games"}`}
                  on={view.section === ALL}
                  shown={page === "games"}
                  onClick={() => update({ section: ALL, division: ALL, league: ALL })}
                />
                {chips.map((c) => (
                  <Chip
                    key={c.slug}
                    label={`${c.label} ${c.n}`}
                    ariaLabel={`${c.label}, ${c.n} ${c.n === 1 ? "game" : "games"}`}
                    on={view.section === c.slug}
                    shown={page === "games"}
                    onClick={() =>
                      update({ section: view.section === c.slug ? ALL : c.slug, division: ALL, league: ALL })
                    }
                  />
                ))}
              </div>
              {chipFade && (
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-zinc-950 to-transparent"
                />
              )}
            </div>
            <input
              type="search"
              value={view.q}
              placeholder="Search team"
              aria-label="Search team"
              onChange={(e) => update({ q: e.target.value })}
              className={`${FIELD} w-full placeholder:text-zinc-500`}
            />
            {view.section !== ALL && (
              <div className="flex gap-1.5">
                <Select
                  label="Division"
                  value={view.division}
                  options={scoped.divisions}
                  onChange={(division) => update({ division })}
                />
                <Select
                  label="League"
                  value={view.league}
                  options={scoped.leagues}
                  onChange={(league) => update({ league })}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-red-900 bg-red-950/40 p-4 text-sm text-red-300">
            {resp ? "Could not refresh the board" : "Could not load the board"} ({error}).{" "}
            <button type="button" onClick={() => void load(view.tab, view.date)} className="font-semibold underline">
              Retry
            </button>
          </div>
        )}

        {!error && !resp && (
          <>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-28 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900" />
            ))}
          </>
        )}

        {resp && (resp.runId === null || resp.pivotReady === false) && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center text-sm text-zinc-400">
            {resp.runId === null
              ? "No completed refresh yet. The board fills in after the first scrape run finishes."
              : "The California-first board fills in after its first sweep finishes."}
          </div>
        )}

        {ready && total === 0 && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center text-sm text-zinc-400">
            {view.tab === "ca" ? "No California games on this date." : "No national top games on this date."}
          </div>
        )}

        {ready && total > 0 && visible.length === 0 && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center text-sm text-zinc-400">
            No games match these filters.{" "}
            <button
              type="button"
              onClick={() => update({ section: ALL, division: ALL, league: ALL, q: "" })}
              className="font-semibold text-amber-300 underline"
            >
              Clear filters
            </button>
          </div>
        )}

        {ready && view.tab === "ca" && visible.length > 0 && (
          <>
            <h2 className="text-[11px] font-extrabold uppercase tracking-wider text-zinc-500">
              {featuredHeading(visible.length, anyFilter)}
            </h2>
            {visible.slice(0, FEATURED).map((g) => (
              <GameCard
                key={g.contestId}
                g={g}
                scope="ca"
                hitAway={nameHit(g.away, query)}
                hitHome={nameHit(g.home, query)}
                onPreview={openPreview}
              />
            ))}
            {visible.length > FEATURED && (
              <>
                {/* Sticky under the header, so the key to the rows' bare
                    boxes stays in view down a Friday's ~400 rows. */}
                <h2
                  style={{ top: headerH }}
                  className="sticky z-[5] -mx-4 mt-2 flex items-baseline justify-between gap-2 bg-zinc-950/90 px-4 py-1.5 text-[11px] font-extrabold uppercase tracking-wider text-zinc-500 backdrop-blur"
                >
                  Everything else, {visible.length - FEATURED} games
                  <MarkKey className="font-semibold" />
                </h2>
                <div className="flex flex-col">
                  {visible.slice(FEATURED).map((g) => (
                    <GameRow
                      key={g.contestId}
                      g={g}
                      hitAway={nameHit(g.away, query)}
                      hitHome={nameHit(g.home, query)}
                      onPreview={openPreview}
                    />
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {ready && view.tab === "natl" && visible.length > 0 && (
          <>
            <h2 className="text-[11px] font-extrabold uppercase tracking-wider text-zinc-500">
              Top games{resp?.cut ? `, up to ${resp.cut}` : ""}
            </h2>
            {visible.map((g, i) => (
              <GameCard
                key={g.contestId}
                g={g}
                scope="natl"
                hitAway={false}
                hitHome={false}
                index={i + 1}
                onPreview={openPreview}
              />
            ))}
          </>
        )}
      </main>

      <footer className="px-4 pb-8 pt-2 text-center text-xs text-zinc-600" hidden={page !== "games"}>
        {view.tab === "ca"
          ? "Sorted by the average of both teams' ratings (the California team's own when the opponent has no fresh rating). "
          : "Sorted by the weaker team's rating: a matchup is only as good as its weaker side. "}
        Kickoffs in Pacific time. Data from MaxPreps, private use only.
      </footer>
      <MarkErrorToast />
    </div>
  );
}
