import { useCallback, useEffect, useMemo, useRef, useState } from "react";

interface TeamInfo {
  schoolId: string;
  name: string;
  city: string | null;
  state: string | null;
  stateRank: number | null;
  natlRank: number | null;
  rating: number | null;
  record: string | null;
  mascotUrl: string | null;
}

interface Game {
  contestId: string;
  dateLocal: string;
  kickoffLocal: string;
  kickoffEt: string;
  neutral: boolean;
  venueCity: string | null;
  venueState: string | null;
  boxUrl: string | null;
  status: string;
  matchupScore: number | null;
  home: TeamInfo;
  away: TeamInfo;
}

interface GamesResponse {
  date: string;
  runId: number | null;
  games: Game[];
  note?: string;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function todayEt(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function dateParts(date: string): { weekday: string; day: number; month: string } {
  const [y, m, d] = date.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return { weekday: WEEKDAYS[wd], day: d, month: MONTHS[m - 1] };
}

// "2026-08-28T20:30:00-04:00" -> "Fri 8:30 PM ET"
function fmtKickoffEt(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return iso;
  const { weekday } = dateParts(`${m[1]}-${m[2]}-${m[3]}`);
  const h = Number(m[4]);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${weekday} ${h12}:${m[5]} ${h < 12 ? "AM" : "PM"} ET`;
}

function rankLine(t: TeamInfo): string {
  const st = t.stateRank != null && t.state ? `#${t.stateRank} ${t.state}` : (t.state ?? "");
  const natl = t.natlRank != null ? `#${t.natlRank} natl` : "- natl";
  return `${st} / ${natl}`;
}

function TeamRow({ team, prefix }: { team: TeamInfo; prefix?: string }) {
  const [imgOk, setImgOk] = useState(true);
  return (
    <div className="flex items-center gap-2 min-w-0">
      {prefix ? (
        <span className="w-5 shrink-0 text-right text-xs text-zinc-500">{prefix}</span>
      ) : (
        <span className="w-5 shrink-0" />
      )}
      {team.mascotUrl && imgOk ? (
        <img
          src={team.mascotUrl}
          alt=""
          loading="lazy"
          onError={() => setImgOk(false)}
          className="size-6 shrink-0 rounded-full bg-zinc-800 object-contain"
        />
      ) : (
        <span className="size-6 shrink-0 rounded-full bg-zinc-800" />
      )}
      <span className="truncate font-semibold">{team.name}</span>
      <span className="shrink-0 text-sm text-zinc-400 tabular-nums">{team.record ?? ""}</span>
      <span className="ml-auto shrink-0 pl-2 text-xs text-zinc-400 tabular-nums">
        {rankLine(team)}
      </span>
    </div>
  );
}

function GameCard({ game }: { game: Game }) {
  return (
    <article className="rounded-xl border border-zinc-800 bg-zinc-900 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium text-zinc-300">
          {fmtKickoffEt(game.kickoffEt)}
          {game.neutral && (
            <span className="rounded bg-sky-900/60 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-300">
              Neutral
            </span>
          )}
        </div>
        <span className="rounded-md border border-amber-400/20 bg-amber-400/10 px-2 py-0.5 text-sm font-bold text-amber-300 tabular-nums">
          {game.matchupScore != null ? game.matchupScore.toFixed(1) : "-"}
        </span>
      </div>
      <div className="mt-2 flex flex-col gap-1.5">
        <TeamRow team={game.away} />
        <TeamRow team={game.home} prefix={game.neutral ? "vs" : "at"} />
      </div>
      <div className="mt-2 flex items-center justify-between border-t border-zinc-800/60 pt-2 text-xs text-zinc-500">
        <span>
          {game.venueCity ?? "?"}, {game.venueState ?? "?"}
        </span>
        {game.boxUrl && (
          <a
            href={game.boxUrl}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-amber-400/90 hover:text-amber-300"
          >
            MaxPreps &#8599;
          </a>
        )}
      </div>
    </article>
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
      onClick={onClick}
      className={
        "flex min-w-[3.4rem] shrink-0 flex-col items-center rounded-lg border px-2 py-1.5 transition-colors " +
        (selected
          ? "border-amber-400 bg-amber-400 text-zinc-950"
          : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-600")
      }
    >
      <span className="text-[10px] font-medium uppercase">{weekday}</span>
      <span className="text-base font-bold leading-tight tabular-nums">
        {day === 1 || selected ? `${month} ${day}` : day}
      </span>
      <span
        className={
          "mt-0.5 rounded-full px-1.5 text-[10px] font-semibold tabular-nums " +
          (selected ? "bg-zinc-950/15 text-zinc-900" : count ? "bg-zinc-800 text-zinc-300" : "text-zinc-600")
        }
      >
        {count ?? 0}
      </span>
    </button>
  );
}

export default function App() {
  const [selected, setSelected] = useState(todayEt);
  const [games, setGames] = useState<Game[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<string | null>(null);

  const stripDates = useMemo(
    () => Array.from({ length: 14 }, (_, i) => addDays(selected, i - 3)),
    [selected],
  );

  const loadGames = useCallback(async (date: string) => {
    setGames(null);
    setError(null);
    try {
      const res = await fetch(`/api/games?date=${date}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as GamesResponse;
      setGames(data.games);
      setNote(data.note ?? null);
    } catch (err) {
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    void loadGames(selected);
    setStateFilter(null);
  }, [selected, loadGames]);

  useEffect(() => {
    const from = stripDates[0];
    const to = stripDates[stripDates.length - 1];
    fetch(`/api/dates?from=${from}&to=${to}`)
      .then((r) => r.json())
      .then((d: { dates: Record<string, number> }) => setCounts((c) => ({ ...c, ...d.dates })))
      .catch(() => undefined);
  }, [stripDates]);

  useEffect(() => {
    fetch("/api/meta")
      .then((r) => r.json())
      .then((d: { runs: { status: string; finished_at: string | null }[] }) => {
        const done = d.runs.find((r) => r.status === "done");
        if (done?.finished_at) setUpdatedAt(done.finished_at.slice(0, 10));
      })
      .catch(() => undefined);
  }, []);

  const states = useMemo(() => {
    const s = new Map<string, number>();
    for (const g of games ?? []) {
      for (const st of new Set([g.home.state, g.away.state])) {
        if (st) s.set(st, (s.get(st) ?? 0) + 1);
      }
    }
    return [...s.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [games]);

  const visible = useMemo(
    () =>
      (games ?? []).filter(
        (g) => !stateFilter || g.home.state === stateFilter || g.away.state === stateFilter,
      ),
    [games, stateFilter],
  );

  // Right-edge fade on the state chip bar: shown only while more chips sit
  // past the visible edge, so it reads as "scroll for more" and disappears
  // at the end of the row.
  const chipBarRef = useRef<HTMLDivElement | null>(null);
  const [chipFade, setChipFade] = useState(false);
  const updateChipFade = useCallback(() => {
    const el = chipBarRef.current;
    // 16 is the row's own px-4 trailing padding, which counts toward
    // scrollWidth; below that only padding is left to scroll, so every chip
    // is already fully visible and the fade must not show.
    if (el) setChipFade(el.scrollWidth - el.clientWidth - el.scrollLeft > 16);
  }, []);
  useEffect(() => {
    updateChipFade();
    window.addEventListener("resize", updateChipFade);
    return () => window.removeEventListener("resize", updateChipFade);
  }, [updateChipFade, states]);

  const today = todayEt();

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-950/85 backdrop-blur">
        <div className="mx-auto max-w-3xl px-4 pt-4">
          <div className="flex items-baseline justify-between">
            <h1 className="text-xl font-black tracking-tight">
              hs<span className="text-amber-400">/</span>slate
            </h1>
            <div className="flex items-center gap-3 text-xs text-zinc-500">
              {updatedAt && <span>updated {updatedAt}</span>}
              {selected !== today && (
                <button
                  onClick={() => setSelected(today)}
                  className="rounded-md border border-zinc-700 px-2 py-0.5 font-medium text-zinc-300 hover:border-zinc-500"
                >
                  Today
                </button>
              )}
            </div>
          </div>
          <div className="no-scrollbar -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 py-3">
            <button
              onClick={() => setSelected((d) => addDays(d, -7))}
              aria-label="Back one week"
              className="shrink-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-3 text-zinc-400 hover:border-zinc-600"
            >
              &#8249;
            </button>
            {stripDates.map((d) => (
              <DateChip
                key={d}
                date={d}
                count={counts[d]}
                selected={d === selected}
                onClick={() => setSelected(d)}
              />
            ))}
            <button
              onClick={() => setSelected((d) => addDays(d, 7))}
              aria-label="Forward one week"
              className="shrink-0 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-3 text-zinc-400 hover:border-zinc-600"
            >
              &#8250;
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-4">
        {states.length > 1 && (
          <div className="relative -mx-4">
            <div
              ref={chipBarRef}
              onScroll={updateChipFade}
              className="chip-scroll flex flex-nowrap gap-1.5 overflow-x-auto px-4 pb-1.5"
            >
              <button
                onClick={() => setStateFilter(null)}
                className={
                  "shrink-0 rounded-full border px-3 py-1 text-xs font-medium " +
                  (stateFilter === null
                    ? "border-amber-400/60 bg-amber-400/10 text-amber-300"
                    : "border-zinc-800 bg-zinc-900 text-zinc-400")
                }
              >
                All {games?.length ?? 0}
              </button>
              {states.map(([st, n]) => (
                <button
                  key={st}
                  onClick={() => setStateFilter((cur) => (cur === st ? null : st))}
                  className={
                    "shrink-0 rounded-full border px-3 py-1 text-xs font-medium " +
                    (stateFilter === st
                      ? "border-amber-400/60 bg-amber-400/10 text-amber-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400")
                  }
                >
                  {st} {n}
                </button>
              ))}
            </div>
            {chipFade && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-zinc-950 to-transparent"
              />
            )}
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-red-900 bg-red-950/40 p-4 text-sm text-red-300">
            Could not load the board ({error}).{" "}
            <button onClick={() => void loadGames(selected)} className="font-semibold underline">
              Retry
            </button>
          </div>
        )}

        {!error && games === null && (
          <>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-32 animate-pulse rounded-xl border border-zinc-800 bg-zinc-900" />
            ))}
          </>
        )}

        {!error && games !== null && note && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center text-sm text-zinc-400">
            No completed refresh yet. The board fills in after the first scrape run finishes.
          </div>
        )}

        {!error && games !== null && !note && visible.length === 0 && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6 text-center text-sm text-zinc-400">
            No qualifying games on this date.
          </div>
        )}

        {visible.map((g) => (
          <GameCard key={g.contestId} game={g} />
        ))}
      </main>

      <footer className="pb-8 pt-2 text-center text-xs text-zinc-600">
        Matchup score is the weaker team's rating. Data from MaxPreps, private use only.
      </footer>
    </div>
  );
}
