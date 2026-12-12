import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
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
  finalText,
  forfeitTeam,
  gameLine,
  hasStarted,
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
import { DupNote, HideToast, useHides } from "./Hides";
import LogosPage from "./LogosPage";
import MaxPrepsIcon from "./MaxPrepsIcon";
import {
  FetchFinalButton,
  FinalsAnnouncer,
  MarkBox,
  MarkErrorToast,
  MarkKey,
  ScoreChangedBadge,
  finalMarks,
  finals,
  listReader,
  useFinal,
  useFinalHandoff,
  useWatchMarks,
} from "./MarkBox";
import { DEFAULT_PROMPT, PROMPTS, PROMPT_IDS } from "./promptRegistry";
import {
  addPromptParams,
  boardQuery,
  promptHref,
  readPrompt,
  readSelection,
  type Selections,
} from "./promptRoute";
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

// A game with a final: opens the Final Score prompt filled from it, the way
// PreviewLink opens Game Preview (a real link to its deep link; a plain click
// stays in the page and adds a history entry). linkRef takes the focus a
// Fetch final button had when this final came back (useFinalHandoff).
function FinalLink({
  g,
  onFinal,
  tight,
  linkRef,
}: {
  g: Game;
  onFinal: (g: Game) => void;
  tight?: boolean;
  linkRef?: Ref<HTMLAnchorElement>;
}) {
  return (
    <a
      ref={linkRef}
      href={finalHref(g)}
      aria-label={`Final Score, ${matchupName(g)}`}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        onFinal(g);
      }}
      className={`rounded ${tight ? "px-1" : "px-1.5"} py-1 text-xs text-zinc-500 hover:text-amber-300`}
    >
      Final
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

// started: the game has kicked off (App's clock), so without a final it
// offers Fetch final. The final itself comes from the finals store, which
// also holds the ones a press brought back.
const GameCard = memo(function GameCard({
  g,
  scope,
  hitAway,
  hitHome,
  index,
  started,
  onPreview,
  onFinal,
}: {
  g: Game;
  scope: Scope;
  hitAway: boolean;
  hitHome: boolean;
  index?: number;
  started: boolean;
  onPreview: (g: Game) => void;
  onFinal: (g: Game) => void;
}) {
  const hint = scope === "natl" ? localHint(g) : null;
  const sections = scope === "ca" ? [...new Set([sectionKey(g.away), sectionKey(g.home)].filter(Boolean))] : [];
  const url = maxprepsUrl(g);
  const final = useFinal(g);
  const forfeit = forfeitTeam(g, final);
  const { linkRef, onLanded } = useFinalHandoff<HTMLAnchorElement>(final);
  const name = matchupName(g);
  return (
    <article className="rounded-xl border border-zinc-800 bg-zinc-900 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 pt-0.5 text-sm font-medium text-zinc-300">
          {index != null && <span className="w-5 shrink-0 font-black text-amber-400 tabular-nums">{index}</span>}
          {/* A final takes the kickoff's place (spec 2026-11-07). */}
          <span className="truncate">
            {final ? (
              <>
                <span className="font-bold text-white tabular-nums">{finalText(final)}</span>
                {forfeit && <span className="text-zinc-500"> · Forfeit by {forfeit.name}</span>}
              </>
            ) : (
              <>
                {kickoffPt(g)}
                {hint && <span className="text-zinc-500"> ({hint})</span>}
              </>
            )}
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
      <DupNote g={g} />
      {/* On a narrow card a long venue keeps its line and the actions wrap
          under it, so the section stays readable. */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-zinc-800/60 pt-2 text-xs text-zinc-500">
        <span className="min-w-0 truncate">
          {g.venueCity ?? "?"}, {g.venueState ?? "?"}
          {sections.length > 0 && ` · ${sections.map((s) => shortSection(s as string)).join(" / ")}`}
        </span>
        {/* The actions wrap among themselves on the narrowest phones (under
            about 350 px, or with a final's box and link), never past the
            card's edge. */}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
          {/* A 32 px tall tap area in the line's 24 px. */}
          <MarkBox id={g.contestId} name={name} className="-my-1 px-1.5 py-2 text-xs" />
          {final && <MarkBox kind="final" id={g.contestId} name={name} score={final} className="-my-1 px-1.5 py-2 text-xs" />}
          {final && <ScoreChangedBadge id={g.contestId} />}
          <CopyButton g={g} />
          <PreviewLink g={g} onPreview={onPreview} />
          {final && <FinalLink g={g} onFinal={onFinal} linkRef={linkRef} />}
          {!final && started && <FetchFinalButton g={g} onLanded={onLanded} />}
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
  started,
  onPreview,
  onFinal,
}: {
  g: Game;
  hitAway: boolean;
  hitHome: boolean;
  started: boolean;
  onPreview: (g: Game) => void;
  onFinal: (g: Game) => void;
}) {
  const final = useFinal(g);
  const { linkRef, onLanded } = useFinalHandoff<HTMLAnchorElement>(final);
  const name = matchupName(g);
  // The row reaches into the page's left and right padding (its separator
  // does not), so the boxes' and the MaxPreps arrow's tap areas can too:
  // content-visibility on .lazy-row clips painting and taps to the row's
  // own box.
  return (
    <div className="lazy-row relative -mx-4 grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-0.5 py-1.5 pr-4 after:pointer-events-none after:absolute after:inset-x-4 after:bottom-0 after:border-b after:border-zinc-800/70">
      {/* The "Preview made" box: 14 px, with a tap area that runs the row's
          full height, from the page's left padding across the empty gap
          beside it (pr-1 -mr-2 keeps the column 26 px), away from Copy and
          Preview. A game with a final also has a "Final made" box: then the
          column splits, Preview made beside the away team (the row's top
          half, from its top edge to the middle of the gap between the team
          lines) and Final made beside the home team (the bottom half), each
          padded back to its team line so the box sits level with it. The
          sticky heading above the rows explains them. */}
      {final ? (
        <>
          <MarkBox
            id={g.contestId}
            name={name}
            compact
            className="col-start-1 row-start-1 -mt-1.5 -mb-px -mr-2 self-stretch pt-1.5 pb-px pl-4 pr-1"
          />
          <MarkBox
            kind="final"
            id={g.contestId}
            name={name}
            score={final}
            compact
            className="col-start-1 row-start-2 -mt-px -mb-1.5 -mr-2 self-stretch pt-px pb-1.5 pl-4 pr-1"
          />
        </>
      ) : (
        <MarkBox id={g.contestId} name={name} compact className="row-span-2 -my-1.5 -mr-2 self-stretch pl-4 pr-1" />
      )}
      <RowTeam team={g.away} hit={hitAway} />
      {/* The kickoff sits beside the score and Copy, Preview and the
          MaxPreps arrow share the line under it; a third line would make
          every row taller. That line now sets the column's width, 100 px;
          before the arrow the wider line set it, at 84 to 95 px (measured
          2026-10-02 at 390 px: 7 to 10 more names truncated a Friday). A
          final takes the kickoff's place, and Final takes Preview's (spec
          2026-11-08, option B; cards keep both), which narrows the column
          to 84 to 87 px; a game that has started without one shows Fetch
          final in the kickoff's place, 106 to 114 px. Measured 2026-11-08 on
          the Nov 6 slate's 332 rows (664 names) with every final stored:
          truncated names at 390, 375, 360 and 320 px went from 13, 29, 78
          and 407 before finals to 9, 16, 34 and 234; Final beside Preview
          instead (133 px) had cut 80, 148, 304 and 659. */}
      <div className="row-span-2 flex flex-col items-end gap-0.5">
        <span className="flex items-center gap-1 text-[11px] text-zinc-400">
          {final ? (
            <>
              <span className="whitespace-nowrap font-semibold text-zinc-100 tabular-nums">{finalText(final)}</span>
              <ScoreChangedBadge id={g.contestId} compact />
            </>
          ) : started ? (
            <FetchFinalButton g={g} tight onLanded={onLanded} />
          ) : (
            kickoffPt(g).replace(/^\w+ /, "").replace(" PT", "")
          )}
          <ScoreBadge g={g} scope="ca" />
        </span>
        <span className="flex items-center">
          <CopyButton g={g} tight />
          {final ? (
            <FinalLink g={g} onFinal={onFinal} tight linkRef={linkRef} />
          ) : (
            <PreviewLink g={g} onPreview={onPreview} tight />
          )}
          <MaxPrepsIcon g={g} />
        </span>
      </div>
      <RowTeam team={g.home} prefix={g.neutral ? "vs" : "at"} hit={hitHome} />
      <DupNote g={g} compact />
    </div>
  );
});

// Whether any of the games shows a final (a press's or its list's).
function useAnyFinal(games: readonly Game[]): boolean {
  return useSyncExternalStore(finals.subscribe, () => games.some((g) => finals.finalOf(g) !== null));
}

// The compact rows' key in their sticky heading: Preview made, and Final
// made once a row shows that box (a game with a final), each in its box's
// color. With both, the labels shorten below 390 px: at their full length
// the heading wrapped to two lines on a 360 px phone (measured 2026-11-07,
// 30 px tall became 46).
function RowKeys({ games }: { games: readonly Game[] }) {
  const anyFinal = useAnyFinal(games);
  return (
    <span className="flex shrink-0 flex-wrap items-baseline justify-end gap-x-2">
      <MarkKey short={anyFinal} className="font-semibold" />
      {anyFinal && <MarkKey kind="final" short className="font-semibold" />}
    </span>
  );
}

// The heading's words, "Everything else, 336 games". Beside both keys
// "Everything else," goes below 360 px: with it the heading still wrapped
// to two lines on a 320 px phone (measured 2026-11-07, 46 px tall).
function RowsTitle({ games }: { games: readonly Game[] }) {
  const anyFinal = useAnyFinal(games);
  return (
    <span>
      <span className={anyFinal ? "hidden min-[360px]:inline" : ""}>Everything else, </span>
      {games.length} games
    </span>
  );
}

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

// The prompt the Prompts page's selector shows (see promptRoute.ts): null
// off the Prompts page.
const readPromptId = (): string | null => readPrompt(window.location.search, PROMPT_IDS);

// The two prompts filled from a game, each with its deep link:
// ?page=prompts&prompt=game-preview&date=YYYY-MM-DD&game=<contest id> (spec
// 2026-09-30) and the same with prompt=final-score (spec 2026-11-07). The
// date is the game's list date, which the board shares (a Preview or Final
// tap comes from that date's list, and a pick in a picker moves the board
// there).
const PREVIEW_PROMPT = "game-preview";
const FINAL_PROMPT = "final-score";
type GamePrompt = typeof PREVIEW_PROMPT | typeof FINAL_PROMPT;

const gameHref = (prompt: GamePrompt, g: Game) =>
  promptHref(prompt, { [prompt]: { date: g.dateLocal, game: g.contestId } });
const previewHref = (g: Game) => gameHref(PREVIEW_PROMPT, g);
const finalHref = (g: Game) => gameHref(FINAL_PROMPT, g);

const readPreview = () => readSelection(window.location.search, PREVIEW_PROMPT);
const readFinal = () => readSelection(window.location.search, FINAL_PROMPT);

// Both prompts' selections, as promptRoute.ts takes them.
const selectionsOf = (preview: Selection | null, final: Selection | null): Selections => ({
  [PREVIEW_PROMPT]: preview,
  [FINAL_PROMPT]: final,
});

// board: whether the board's view was changed here; until then the URL
// keeps base, the board state the app opened with (so a bare "/" stays
// undated, even after a Preview put a date on the Prompts URL). On Prompts,
// the shown prompt rides along with its own selection (Game Preview's or
// Final Score's game), on Logos the open logo's link; the Games page drops
// them all.
function viewUrl(
  v: View,
  page: Page,
  board: boolean,
  prompt: string,
  sels: Selections,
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
  if (page === "prompts") addPromptParams(p, prompt, sels);
  if (page === "logos" && logo) p.set("logo", logo);
  const qs = p.toString();
  return qs ? `?${qs}` : window.location.pathname;
}

// Rewrites the current history entry, keeping its state (the board's
// scroll spot saved for Back). Every entry written also keeps the board's
// own date there (boardDate): a Game Preview or Final Score entry's URL
// holds its game's date in the board's place, so Back or Forward to it
// takes the board's date from its state instead (see onPop).
function writeView(
  v: View,
  page: Page,
  board: boolean,
  prompt: string,
  sels: Selections,
  base: string,
  logo: string | null,
): void {
  window.history.replaceState(
    { ...window.history.state, boardDate: v.date },
    "",
    viewUrl(v, page, board, prompt, sels, base, logo),
  );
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

// The Prompts page's selector (spec 2026-11-07): one prompt shows at a
// time, so none has to be scrolled to. Each option is a real link (the
// prompt's deep link, Game Preview's and Final Score's with their game), so
// a new tab or a long press works too; a plain click stays in the page and
// adds a history entry, so Back returns to the prompt before. Below 360 px
// the labels step down a size, as the title does: at 14 px "Game Preview"
// wrapped in its third of a 320 px phone (measured 2026-11-07: 94 px of
// text in 90 px). Larger text can still wrap it, so every label sits
// centered in a box as tall as the tallest. In forced colors (Windows high
// contrast) the amber fill is dropped, so the current option takes the
// system's highlight.
function PromptTabs({
  shown,
  sels,
  hidden,
  onSelect,
}: {
  shown: string;
  sels: Selections;
  hidden: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <nav aria-label="Prompt" className="mt-3 flex gap-1.5" hidden={hidden}>
      {PROMPTS.map((def) => (
        <a
          key={def.id}
          href={promptHref(def.id, sels)}
          aria-current={def.id === shown ? "page" : undefined}
          onClick={(e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onSelect(def.id);
          }}
          className={
            "flex flex-1 items-center justify-center rounded-lg border py-1.5 text-center text-xs font-bold min-[360px]:text-sm " +
            (def.id === shown
              ? "border-amber-400 bg-amber-400 text-zinc-950 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:forced-color-adjust-none"
              : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-600")
          }
        >
          {def.tab ?? def.title}
        </a>
      ))}
    </nav>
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
  // The prompt the Prompts page shows. Other pages' URLs do not name one,
  // so it stays the last one shown (a page tab, Back to the board).
  const [promptId, setPromptId] = useState<string>(() => readPromptId() ?? DEFAULT_PROMPT);
  // The game the Game Preview form was last filled from, and the one the
  // Final Score form was (see Selection).
  const [preview, setPreview] = useState<Selection | null>(() => {
    const r = readPreview();
    return r ? { ...r, nonce: 1 } : null;
  });
  const [finalSel, setFinalSel] = useState<Selection | null>(() => {
    const r = readFinal();
    return r ? { ...r, nonce: 1 } : null;
  });
  const sels = useMemo(() => selectionsOf(preview, finalSel), [preview, finalSel]);
  const [today, setToday] = useState(todayPt);
  // One clock for the page (spec 2026-11-07): a game offers Fetch final from
  // its kickoff on, so the time is read again at the start of every minute,
  // and when the page shows again (a hidden tab's timers are throttled). The
  // board hands each game only whether it has started, so a tick redraws
  // just the games that kicked off in that minute.
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    let t = 0;
    const tick = () => {
      const now = Date.now();
      setNowMs(now);
      t = window.setTimeout(tick, 60_000 - (now % 60_000));
    };
    t = window.setTimeout(tick, 60_000 - (Date.now() % 60_000));
    return () => window.clearTimeout(t);
  }, []);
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
  // The browser scrolls a control that takes keyboard focus into view only
  // when it is off screen, so one under the pinned header stayed hidden
  // there (on Prompts the selector makes the header about 105 px tall, room
  // for two fields; measured 2026-11-07). Scroll padding of the header's
  // height tells the browser that strip is out of view.
  useEffect(() => {
    document.documentElement.style.scrollPaddingTop = `${headerH}px`;
  }, [headerH]);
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
        writeView(view, page, touched.current, promptId, sels, openedWith.current, logoLink);
      } catch {
        // Rate limited: the next change writes the URL again.
      }
    }, 250);
    return () => window.clearTimeout(t);
  }, [view, page, promptId, sels, logoLink]);

  // The Games tab's Preview and Final actions: Game Preview or Final Score
  // filled from the game, as a new history entry (Back returns to the board
  // at the same spot).
  const latest = useRef({ view, page, promptId, preview, finalSel, sels, logoLink });
  latest.current = { view, page, promptId, preview, finalSel, sels, logoLink };
  const openWith = useCallback((prompt: GamePrompt, g: Game) => {
    const { view: v, page: from, promptId: shown, preview: prev, finalSel: prevFinal, sels: cur, logoLink: logo } =
      latest.current;
    const before = prompt === PREVIEW_PROMPT ? prev : prevFinal;
    const next: Selection = { date: g.dateLocal, game: g.contestId, nonce: (before?.nonce ?? 0) + 1 };
    try {
      // This entry first gets the board's current URL (a debounced write may
      // still be pending), its scroll spot and the board's date.
      window.history.replaceState(
        { ...window.history.state, scrollY: window.scrollY, boardDate: v.date },
        "",
        viewUrl(v, from, touched.current, shown, cur, openedWith.current, logo),
      );
      window.history.pushState(
        { boardDate: v.date },
        "",
        viewUrl(v, "prompts", touched.current, prompt, { ...cur, [prompt]: next }, openedWith.current),
      );
    } catch {
      // Rate limited: the page still opens; the URL catches up on the next write.
    }
    pageTouched.current = true;
    if (prompt === PREVIEW_PROMPT) setPreview(next);
    else setFinalSel(next);
    setPromptId(prompt);
    setPage("prompts");
    setPromptsOpened(true);
    window.scrollTo({ top: 0 });
    // The tapped link is hidden now: keyboard focus goes to the card it filled.
    requestAnimationFrame(() => document.getElementById(`${prompt}-title`)?.focus({ preventScroll: true }));
  }, []);
  const openPreview = useCallback((g: Game) => openWith(PREVIEW_PROMPT, g), [openWith]);
  const openFinal = useCallback((g: Game) => openWith(FINAL_PROMPT, g), [openWith]);

  // A pick in Game Preview's or Final Score's picker: fill from that game,
  // and move the board to its date so the URL's one date stays true for
  // both pages. The URL is written at once, not debounced, so a quick Back
  // keeps the pick.
  const pickWith = useCallback((prompt: GamePrompt, g: Game) => {
    const { view: v, promptId: shown, preview: prev, finalSel: prevFinal, sels: cur } = latest.current;
    const before = prompt === PREVIEW_PROMPT ? prev : prevFinal;
    const next: Selection = { date: g.dateLocal, game: g.contestId, nonce: (before?.nonce ?? 0) + 1 };
    const moved = v.date === g.dateLocal ? v : { ...v, date: g.dateLocal };
    touched.current = true;
    try {
      writeView(moved, "prompts", true, shown, { ...cur, [prompt]: next }, openedWith.current, null);
    } catch {
      // Rate limited: the debounced write catches up.
    }
    setView(moved);
    if (prompt === PREVIEW_PROMPT) setPreview(next);
    else setFinalSel(next);
  }, []);
  const pickGame = useCallback((g: Game) => pickWith(PREVIEW_PROMPT, g), [pickWith]);
  const pickFinal = useCallback((g: Game) => pickWith(FINAL_PROMPT, g), [pickWith]);

  // The Prompts page's selector: another prompt, as a new history entry
  // (Back returns to the one before, at the same spot). The prompt already
  // shown only goes back to the top, as a page tab does.
  const selectPrompt = useCallback((id: string) => {
    const { view: v, page: from, promptId: shown, sels: cur, logoLink: logo } = latest.current;
    if (id !== shown) {
      try {
        // This entry first gets its current URL (a debounced write may still
        // be pending), its scroll spot and the board's date.
        window.history.replaceState(
          { ...window.history.state, scrollY: window.scrollY, boardDate: v.date },
          "",
          viewUrl(v, from, touched.current, shown, cur, openedWith.current, logo),
        );
        window.history.pushState(
          { boardDate: v.date },
          "",
          viewUrl(v, "prompts", touched.current, id, cur, openedWith.current),
        );
      } catch {
        // Rate limited: the prompt still shows; the URL catches up on the next write.
      }
      pageTouched.current = true;
      setPromptId(id);
    }
    window.scrollTo({ top: 0 });
  }, []);

  // A Logos tile: the logo opens as a new history entry, so Back (or the
  // dialog's Close) returns to the grid at the same spot.
  const backPending = useRef(false);
  const openLogo = useCallback((logo: Logo) => {
    const { view: v, page: from, promptId: shown, sels: prev, logoLink: cur } = latest.current;
    try {
      // This entry first gets its current URL (a debounced write may still
      // be pending), its scroll spot and the board's date.
      window.history.replaceState(
        { ...window.history.state, scrollY: window.scrollY, boardDate: v.date },
        "",
        viewUrl(v, from, touched.current, shown, prev, openedWith.current, cur),
      );
      const seq = ++logoSeq.current;
      window.history.pushState(
        { hsLogo: logo.link, hsLoad: LOAD_ID, hsSeq: seq, boardDate: v.date },
        "",
        viewUrl(v, "logos", touched.current, shown, prev, openedWith.current, logo.link),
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
    const { view: v, promptId: shown, sels: prev, logoLink: cur } = latest.current;
    const st = window.history.state as { hsLogo?: unknown; hsLoad?: unknown; hsSeq?: unknown } | null;
    if (cur && st?.hsLogo === cur && st.hsLoad === LOAD_ID && st.hsSeq === gridBehind.current) {
      // Until popstate lands, a second Escape must not go Back again.
      backPending.current = true;
      window.history.back();
      return;
    }
    try {
      window.history.replaceState(
        { ...window.history.state, boardDate: v.date },
        "",
        viewUrl(v, "logos", touched.current, shown, prev, openedWith.current, null),
      );
    } catch {
      // Rate limited: the debounced write catches up.
    }
    setLogoParam(null);
  }, []);

  // Back and Forward: the page, the board, the prompt, the selections and
  // the open logo follow the entry's URL (another page's entry names no
  // prompt, so the last one shown stays). On a Game Preview or Final Score
  // entry the URL's date is the game's, so the board's comes from the
  // entry's state (see writeView). A selection that is already applied is
  // kept (the form keeps what was typed); a different one refills the form.
  const restoreY = useRef<number | null>(null);
  const focusTitle = useRef<string | null>(null);
  useEffect(() => {
    // Keeps the selection when the entry names the same game, else a new one.
    const follow = (r: { date: string; game: string }) => (prev: Selection | null) =>
      prev && prev.date === r.date && prev.game === r.game ? prev : { ...r, nonce: (prev?.nonce ?? 0) + 1 };
    const onPop = (e: PopStateEvent) => {
      backPending.current = false;
      const st = e.state as { scrollY?: unknown; boardDate?: unknown } | null;
      const p = readPage();
      setPage(p);
      if (p === "prompts") setPromptsOpened(true);
      if (p === "logos") setLogosOpened(true);
      setLogoParam(readLogo());
      // At most one of the two: a selection rides only with its own prompt.
      const r = readPreview();
      const f = readFinal();
      const v = readView();
      const boardDate = st?.boardDate;
      setView((r || f) && typeof boardDate === "string" && isRealDate(boardDate) ? { ...v, date: boardDate } : v);
      const id = readPromptId();
      if (id) setPromptId(id);
      // Another prompt's card is about to hide the one holding focus: the
      // shown card's title takes it, as after a Preview tap. Focus on the
      // selector, which stays in view, is left alone.
      const card = document.activeElement?.closest('article[id$="-card"]');
      focusTitle.current = card && id && card.id !== `${id}-card` ? `${id}-title` : null;
      if (r) setPreview(follow(r));
      if (f) setFinalSel(follow(f));
      const y = st?.scrollY;
      restoreY.current = typeof y === "number" ? y : null;
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // After the entry's page has rendered, back to where the board was; a
  // title that takes focus (see onPop) leaves that spot as it is.
  useLayoutEffect(() => {
    const title = focusTitle.current;
    focusTitle.current = null;
    if (title) document.getElementById(title)?.focus({ preventScroll: true });
    if (restoreY.current === null) return;
    const y = restoreY.current;
    restoreY.current = null;
    window.scrollTo({ top: y });
  });

  const shownPrompt = PROMPTS.find((def) => def.id === promptId);
  useEffect(() => {
    document.title =
      page === "prompts"
        ? `${shownPrompt ? `${shownPrompt.title} · ` : ""}Prompts · hs-slate`
        : page === "logos"
          ? `${selectedLogo ? `${selectedLogo.name} · ` : ""}Logos · hs-slate`
          : "hs-slate";
  }, [page, shownPrompt, selectedLogo]);

  const stripDates = useMemo(() => Array.from({ length: 14 }, (_, i) => addDays(view.date, i - 3)), [view.date]);

  const inflight = useRef(new Set<string>());
  const fetchedAt = useRef<Record<string, number>>({});
  const load = useCallback(async (tab: Scope, date: string) => {
    const k = `${tab}|${date}`;
    if (inflight.current.has(k)) return;
    inflight.current.add(k);
    setErrors((e) => ({ ...e, [k]: "" }));
    try {
      // The list's marks (Preview made, Final made) and finals rank against
      // each store's other reads and writes by when this request started.
      const ingest = listReader();
      const res = await fetch(`/api/games?date=${date}&scope=${tab}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as GamesResponse;
      fetchedAt.current[k] = Date.now();
      ingest(body.games ?? []);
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

  // A final corrected after its "Final made" box was checked: a Final made
  // poll (or a write's answer) flags the game before any list carries the
  // new score, and the badge asks for the graphic to be made again, so every
  // list on hand that shows the game loads again at once, stale or not. The
  // cards, rows and picker and an untouched Final Score form then take the
  // corrected final (the finals store and nextFill).
  const dataNow = useRef(data);
  dataNow.current = data;
  useEffect(
    () =>
      finalMarks.onChanged((ids) => {
        for (const [k, list] of Object.entries(dataNow.current)) {
          if (!list.games?.some((g) => ids.includes(g.contestId))) continue;
          const [tab, date] = k.split("|");
          void load(tab as Scope, date);
        }
      }),
    [load],
  );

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
      setNowMs(Date.now());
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

  // The shown date's "Preview made" and "Final made" marks stay polled while
  // the board is up.
  useWatchMarks(view.date, page === "games");
  useWatchMarks(view.date, page === "games", "final");

  // Games hidden on this page since the list loaded drop out at once (the
  // next load leaves them out on the worker's side).
  const { hidden } = useHides();
  const games = useMemo(
    () => (resp?.games ? resp.games.filter((g) => !hidden.has(g.contestId)) : null),
    [resp, hidden],
  );
  // The list cache, shared with the prompt pickers and deep links.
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
  // The California list's compact rows: every game after the top 10 cards.
  const rows = useMemo(() => (view.tab === "ca" ? visible.slice(FEATURED) : []), [visible, view.tab]);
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
  const tabCount = (tab: Scope) => (tab === view.tab && games ? games.length : counts[tab][view.date]);
  const ready = !!resp?.pivotReady;
  const total = games?.length ?? 0;

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Only the title, tabs, date strip and prompt selector stay pinned;
          the California filters scroll with the list. */}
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

          <PromptTabs shown={promptId} sels={sels} hidden={page !== "prompts"} onSelect={selectPrompt} />
        </div>
      </header>

      {/* The board stays mounted under the Prompts tab, hidden, so switching
          back keeps its lists and filters. */}
      {promptsOpened && (
        <PromptsPage
          hidden={page !== "prompts"}
          prompt={promptId}
          board={board}
          today={today}
          selection={preview}
          onPick={pickGame}
          finalSelection={finalSel}
          onPickFinal={pickFinal}
          nowMs={nowMs}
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
                started={hasStarted(g, nowMs)}
                onPreview={openPreview}
                onFinal={openFinal}
              />
            ))}
            {rows.length > 0 && (
              <>
                {/* Sticky under the header, so the key to the rows' bare
                    boxes stays in view down a Friday's ~400 rows. */}
                <h2
                  style={{ top: headerH }}
                  className="sticky z-[5] -mx-4 mt-2 flex items-baseline justify-between gap-2 bg-zinc-950/90 px-4 py-1.5 text-[11px] font-extrabold uppercase tracking-wider text-zinc-500 backdrop-blur"
                >
                  <RowsTitle games={rows} />
                  <RowKeys games={rows} />
                </h2>
                <div className="flex flex-col">
                  {rows.map((g) => (
                    <GameRow
                      key={g.contestId}
                      g={g}
                      hitAway={nameHit(g.away, query)}
                      hitHome={nameHit(g.home, query)}
                      started={hasStarted(g, nowMs)}
                      onPreview={openPreview}
                      onFinal={openFinal}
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
                started={hasStarted(g, nowMs)}
                onPreview={openPreview}
                onFinal={openFinal}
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
      <HideToast />
      <FinalsAnnouncer />
    </div>
  );
}
