# hs-slate

Private pregame discovery board for US high school varsity football. A
Cloudflare Worker scrapes MaxPreps three times weekly, stores rankings and
schedules in D1, and serves a one-page React board of upcoming games where
BOTH teams are ranked inside their state's cutoff.

Live at: https://hs-slate.aaronbernstein2005.workers.dev

## What qualifies for the board

- Tracked teams: top 30 per state, except top 100 for CA, TX, FL, GA and
  top 10 for DC. Alaska is excluded. That is 50 ranking slugs, ~1,750 teams.
- A game appears only when both teams are tracked. Each day's slate sorts by
  `matchup_score = MIN(home rating, away rating)` descending: a matchup is
  only as good as its weaker team.
- Games bucket by venue-local date; kickoff displays in ET.

## Endpoints

| Route | Description |
|---|---|
| `GET /` | The board (React SPA served as worker static assets) |
| `GET /api/games?date=YYYY-MM-DD` | Qualifying games for a date (default today ET), joined with both teams, sorted by matchup_score DESC NULLs last, then kickoff |
| `GET /api/dates?from=&to=` | Per-date qualifying game counts for the date strip |
| `GET /api/meta` | Recent runs |
| `GET /admin/run?key=ADMIN_KEY` | Seed a full run if none is active, then drain one batch (~250 fetches). Hit repeatedly (~10x) for a full manual refresh |
| `GET /admin/run?key=ADMIN_KEY&mode=patch` | Seed and drain a daily patch: record refresh plus ghost sweep (see Refresh mechanics). Optional `dates=YYYY-MM-DD[,YYYY-MM-DD]` overrides the seed window, e.g. `dates=<today>` to force a same-day ghost check, or to patch tonight's records before the ET day rolls over |
| `GET /admin/status?key=ADMIN_KEY` | Latest run and queue counts |

`ADMIN_KEY` is a wrangler secret. Local dev reads it from `.dev.vars`
(gitignored).

## Refresh mechanics

- Crons (UTC), three windows aligned to MaxPreps' Sunday/Thursday ranking
  processing: `* 3-4 * * MON` (Sun ~11pm ET, digests the weekend),
    `* 11-12 * * THU` (Thu ~7am ET, after MaxPreps' Thursday rankings publish with DST margin; schedule freshness before the Thursday
  slate), and `* 3-4 * * FRI` (Thu ~11pm ET, catches Thursday's rankings
  rerun before Friday). Cloudflare cron weekdays are 1=Sunday..7=Saturday,
  not standard cron's 0=Sunday; the original numeric days fired a day early,
  so the days are spelled as names. Every minute-tick inside a window drains
  one batch; the first tick of a window seeds a run (guarded so a finished
  run is not re-seeded for 6 hours).
- All MaxPreps fetches go through a stateless Durable Object (`Fetcher`)
  created with a North America location hint. Cron invocations run in
  arbitrary colos and MaxPreps 403s that egress (observed 2026-08-11/12:
  every cron-context fetch failed while manual /admin/run refreshes
  succeeded); the DO pins egress to a location that works.
- A run: resolve the Next.js buildId, enqueue 111 ranking pages (107 state
  pages plus 4 national), drain them, enqueue ~1,750 schedule pages for all
  tracked teams, drain those, finalize (compute matchup scores, null stale
  national ranks, mark run done).
- Run state machine: `seeding -> active -> done | failed`. Seeding claims an
  explicit run_id (concurrent seeders lose on the primary key, and re-check
  for a live run after the buildId network hop so racing seeders cannot
  claim distinct ids), queue rows are inserted before the run flips to
  active, and timeouts fail abandoned seeds (10 min) and wedged runs (24 h)
  so the pipeline can always restart. A live run superseded by a newer
  completed one (only reachable through a raced double seed) is failed
  before any tick can adopt it; adopting it would re-stamp
  tracked_run/last_seen_run below the serving run and empty the board.
- Queue items carry a claim timestamp; only rows stale by 5+ minutes are
  reclaimed, so overlapping minute-ticks do not steal each other's work.
  Every item gets at most 3 attempts, then is marked failed; a run always
  drains.
- buildId rotates on every MaxPreps deploy. On 3+ data-route 404s in a batch
  (or a fully-404 tail batch), the worker re-resolves it, rewrites pending
  URLs, and refunds their attempts. Every lookup (seeds and that recovery,
  cron or admin) fetches the source page with a unique `?cb=` query plus
  no-cache headers: MaxPreps' CDN caches that HTML per edge, and on
  2026-09-25 the Fetcher DO's edge kept serving the retired buildId for
  about 20 minutes, so both a seed and the recovery re-read the dead id.
- Daily patch: a fourth cron window, `* 14-15 * * *` (~10am ET, after West
  Coast and Hawaii scores post overnight), runs a lightweight patch run
  instead of a full scrape (`scheduled()` routes on the exact `event.cron`
  string; the expression in wrangler.jsonc and `PATCH_CRON` in src/engine.ts
  must stay identical). It seeds the schedule pages of two windows, deduped:
  tracked teams that played ET-yesterday or the day before (record refresh)
  plus both teams of every board-visible game for ET-today through the day
  after tomorrow (look-ahead ghost sweep). If neither window qualifies any
  team, no run row is created and ticks exit immediately. Records: the
  patch writes ONLY `teams.record` and `updated_at`. Ghost sweep: a fetched
  payload whose contest is marked Deleted or Canceled while its games row
  is still board-visible gets `games.hidden_at` stamped, removing it from
  the read API immediately (MaxPreps soft-deletes between the three weekly
  sweeps used to leave ghosts on the board for up to ~2 days). Patch
  lifecycle: `patch_seeding -> patch_active -> patch_done | patch_failed`.
  Invariants, regression-tested in test/engine.test.ts: a patch run never
  reaches status `done` (board visibility keys on the latest done run); the
  patch path's only games write is stamping hidden_at; it hides only
  contests whose row is board-visible (`last_seen_run >=` the serving run,
  the board's own join semantics) and never clears hidden_at. Only a
  full-run finalize un-hides, and only contests that sweep re-saw alive.
  Full and patch state machines match their own status strings only and
  ignore each other; seed-time queue hygiene spares rows of any live run of
  the other type.
- Board visibility: the API serves the latest run with status done, with
  joins on `tracked_run >= run` and `last_seen_run >= run` so the board
  stays populated while a newer run is mid-flight and flips atomically when
  it finalizes. A failed run never becomes the serving run.
- Safety floor: if a rankings pass tracks fewer than 1,500 teams (expected
  ~1,750), the run is marked failed instead of publishing a gutted board.
  Check `/api/meta` if the board looks stale.
- Circuit breaker: when one batch gets 5 or more 403 or 429 responses
  (MaxPreps refusing us), the batch stops fetching and the run closes as
  `tripped` (`patch_tripped` for a patch) with the counts in its notes.
  Cron ticks of both run types then stay idle for 2 hours, which outlasts
  any cron window, instead of burning retries; the board stays on the last
  done run. `/admin/run` ignores the cooldown, so a manual run is the way to
  test whether MaxPreps is answering again.
- Records: the rankings lists' overall field lags days behind the team
  pages, so during schedule parsing each tracked team's record is
  overwritten from its schedule payload
  (`pageProps.teamContext.standingsData.overallStanding.overallWinLossTies`,
  the current-season block; `lastYearStandingsData` carries the same leaf
  for the prior season and must not be read). Teams whose schedule fetch
  failed keep the rankings-page record.
- Politeness: concurrency 6 (~3 req/s), browser User-Agent, ~1,870 requests
  per refresh (~5,600 per week across the three windows), scraping only
  during runs. Do not add endpoints or widen the crawl.

## Caveats and sharp edges

- Two ranking systems: state rankings carry the computer `rating`
  (nationally comparable float). The national Top 100 is EDITORIAL, a
  different system; it only supplies `natl_rank`, and its rows have null
  rating. Outside the top 100, natl_rank is NULL and renders as a dash.
- DC preseason: the DC rankings page has totalCount 0 until MaxPreps seeds
  it; it self-heals on later runs.
- Cross-state listings: border schools can be ranked in a neighboring
  state's list (Truckee CA holds an NV rank; Rabun Gap-Nacoochee GA holds an
  NC rank). Teams display the ranking list's state. A school inside two
  states' cutoffs would keep whichever list was processed last.
- Timezones: kickoffs are naive venue-local strings. The venue zone comes
  from the HOME team's state with zip3 overrides for split-county areas
  (El Paso, FL panhandle, east TN, west KY, NW/SW IN, west SD/ND, NE
  panhandle, north ID). Arizona has no DST. Hawaii night games land in the
  small hours ET while staying bucketed on their venue-local date.
- Neutral sites: flagged only when both teams carry the same isAway value in
  the feed; the first-listed team supplies the venue and timezone. Off-site
  venues that MaxPreps assigns a home team (e.g. Cotton Bowl) are NOT
  flagged neutral.
- Skipped contests: contests whose ContestState contains Deleted or
  Canceled, matched case-insensitively on the raw string (soft-removed ghost
  games keep team data and a kickoff but their game pages 404). Skips are
  routine (most schedules carry at least one), so each tick logs their
  aggregate count and reports it as deadSkips in the tick report; the
  bounded anomaly log window stays reserved for payload drift, which
  includes non-Game contest types. Undated contests are counted the same way: tbaSkips for
  MaxPreps' 1900-01-01 "Date is TBA" kickoff and tbdSkips for a null one
  (not yet observed). They cannot be bucketed on a day, so a game appears
  once MaxPreps dates it. A non-null kickoff that fails the format check is
  still logged as an anomaly.
- Unknown venue locations: when the home team's state and zip are blank or
  foreign, the venue timezone falls back to the schedule owner's own zone
  if it hosts, then the away team's, then the owner's, and Eastern only
  when none is known.
- Junk contests: kickoffs dated outside the season window (August 1 through
  January 31, keyed on the run's ET start date and rolling to the upcoming
  season each February 1) are skipped as dateSkips. That covers
  prior-season contests that a few team pages still serve and stray summer
  dates (1900-01-01 "Date is TBA" contests are counted as tbaSkips
  instead). Contests against a stand-in opponent
  ("Tournament Opponent", "Varsity Opponent", "Non Varsity Opponent") or an
  empty one (no id, an all-zero id, or no name) are skipped as
  placeholderSkips, and the stand-in gets no teams row. Both counts sit next
  to deadSkips in the tick report and the per-tick log. Junk rows stored
  before the filters existed stay in games but age off the board at the next
  full finalize, because their last_seen_run stops advancing.
- Ghost-game aging: a contest adopted while Pregame and soft-deleted later
  keeps its games row, but the row's last_seen_run stops advancing, so it
  drops off the board as soon as the next full run finalizes. The daily
  patch's look-ahead ghost sweep usually removes it sooner by stamping
  hidden_at (board games for ET-today through the day after tomorrow are
  checked every day); a later full sweep clears hidden_at if the contest
  comes back alive upstream.
- Known permanent 404: Fargo Shanley's co-op schedule page. Its qualifying
  games still arrive via opponents' schedules.
- Cron DST drift: the cron windows are UTC, so after DST ends they land one
  hour earlier ET. Accepted.
- MaxPreps drift: positional tuple indices were validated 2026-08-09 (see
  fixtures/RECON.md). t[4] looks like a home/away flag and is NOT; t[11] is
  the reliable one. The buildId regex must stay character-class constrained.

## Development

```
npm install          # worker deps
npm test             # fixture tests (vitest)
npm run typecheck
npx wrangler d1 migrations apply hs-slate --local
npx wrangler dev     # serves API + built frontend on :8787
cd web && npm install && npm run build   # rebuild the SPA into web/dist
npx wrangler deploy
```

A full local refresh: hit `http://127.0.0.1:8787/admin/run?key=<dev key>`
until `state` is `done` (the dev key lives in `.dev.vars`).

## Auth

None by choice. The board is readable by anyone who knows the URL; the
admin endpoints are gated by the ADMIN_KEY secret. If site auth is ever
wanted, Cloudflare Access supports workers.dev hostnames directly
(Workers & Pages -> hs-slate -> Settings -> Domains & Routes -> Enable
Cloudflare Access, then edit the generated policy).
