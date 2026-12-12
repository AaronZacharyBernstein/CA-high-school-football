# hs-slate

Private pregame discovery board for US high school varsity football. A
Cloudflare Worker scrapes MaxPreps three times weekly, stores rankings and
schedules in D1, and serves a one-page React board of upcoming games in two
lists: every California game, and the day's top games between the nation's
best non-California teams (California-first, see docs/ca-focus-report.md).
Once a game is played, the board shows its final score, read from the same
MaxPreps schedule payloads (see Final scores).

Live at: https://hs-slate.aaronbernstein2005.workers.dev

## What qualifies for the board

- Tracked teams (California-first, docs/ca-focus-report.md): every school
  on California's 11-man rankings list plus the California schools on
  Nevada's list (~1,056, the California scope), and the national pool: the
  top 350 non-California teams by rating (500 from November 1 through
  January). Alaska is excluded. About 1,406 teams (1,556 from November).
- California list (`scope=ca`): every game with a California-scope team on
  either side, whoever the opponent is (out-of-state opponents included),
  except games against an unlisted California school whose own payload
  shows an 8-man league or division. Sorted by `avg_score`, the average of
  both ratings (the California team's own rating when the opponent has no
  fresh one).
- National list (`scope=natl`): games between two national-pool teams,
  sorted by `matchup_score = MIN(home rating, away rating)` (a matchup is
  only as good as its weaker team), cut to the top 20 on Fridays and the
  top 10 on other days, or fewer when fewer qualify.
- Games bucket by venue-local date. The default day is today in Pacific
  time. Kickoffs come back as ET ISO strings with an offset (`kickoffEt`),
  which the frontend formats.
- Freshness, judged over the 7 days before the serving run finished (the
  instant avg_score was computed, so the list never sorts by a hidden
  rating): an opponent's rating shows only when a run in that window listed
  it; its state rank also when its own payload gave it (enrichment; Alaska
  has no rankings page to read); its record when the serving run tracked
  it, its own payload refreshed it, or a run in the window listed it.
  Otherwise the field is null (a dash in the UI).

## Endpoints

| Route | Description |
|---|---|
| `GET /` | The site (React SPA served as worker static assets), three top-level tabs: Games (the default), Prompts (`?page=prompts`, see Prompts below) and Logos (`?page=logos`, see Logos below); links without `page` open Games. Games is the board: California and National tabs, a date strip with the active tab's counts, and on the California tab section chips, division and league selects scoped to the chosen section, and a team search. The top 10 California games show as cards, the rest as compact rows (all rendered, off-screen rows lazily painted); national cards add the venue's local kickoff. Each game has a Copy button for an Instagram-ready line, a Preview link that opens the Game Preview prompt filled from it, a shared "Preview made" checkbox (see Preview made marks below), and a link to its MaxPreps page in a new tab: "MaxPreps" on cards, an arrow on compact rows (a 32 px tap area reaching into the page's right padding), and nothing when the game has no http(s) URL. Once a game has a final, its score takes the kickoff's place ("51-14 F", away first; "2-0 FFT" on a forfeit, whose card adds "Forfeit by" the team), with a shared "Final made" checkbox (see Final made marks) and a Final link that opens the Final Score prompt filled from it (on a compact row, Final takes Preview's place, so the row keeps room for the names; cards keep both); a game that has kicked off without one offers Fetch final (see Final scores). Tab, date and filters live in the URL (`?tab=natl&date=2026-10-30`, `?date=2026-10-30&section=southern`), always dated once the view changes, so a shared slate keeps its day |
| `GET /api/games?date=YYYY-MM-DD&scope=ca\|natl` | One list for a date (default today PT, scope `ca`), joined with both teams (list and physical state, section, division, league, guarded rank, rating and record). `ca` sorts by avg_score, `natl` by matchup_score with the day's cut (`cut` in the response). `pivotReady: false` while the serving run predates the California-first engine (read from runs.engine). Each game carries its `made` flag (Preview made marks), `startsAt` (the effective kickoff as a UTC instant: 7:00 PM venue local on its date for a game whose time is not set), `final` (`{ away, home, winner, forfeit, at }`: the points of the board's own away and home teams, matched to the stored final by school id in either order; `winner` and `forfeit` are `"away"`, `"home"` or null, `at` is when the final was read; null without a final, or when the stored final's two teams are not exactly the game's), `finalMade` and `finalChanged` (see Final made marks) |
| `GET /api/dates?from=&to=` | Per-date counts for the date strip, one map per list: `{ ca: {...}, natl: {...} }`, the national count capped at the day's cut |
| `GET /api/meta` | Recent runs, and `finals`: the 10 newest `finals_log` rows (finals checks and Fetch final presses, newest first) plus any started in the last 10 minutes and still running, `[]` before migration 0006. The deploy gates read both (of `finals`, only running checks) |
| `GET /api/marks?date=YYYY-MM-DD` | The date's Preview made marks for the site's poll: `{ date, made: [contest ids], unmade: [contest ids] }` (unmade: checked once, cleared since; a game never marked is in neither). `cache-control: no-store` |
| `PUT /api/marks` | Sets one game's Preview made mark to an explicit state, never a toggle: JSON body `{"contestId": "...", "made": true\|false}`, answering `{ contestId, made, updatedAt }`. Open to anyone, like the board. 404 for a contest not in games, 400 for anything but a string id and a boolean `made`, 413 over 1 KB, 415 without `content-type: application/json`, 405 for other methods |
| `GET /api/final-marks?date=YYYY-MM-DD` | The date's Final made marks for the site's poll: `{ date, made, unmade, changed }`, each a list of contest ids; `changed` (a subset of `made`) lists the checked games whose stored final changed after the box was checked. `cache-control: no-store`; 400 for a bad date |
| `PUT /api/final-marks` | Sets one game's Final made mark to an explicit state, like `PUT /api/marks` (the same body, 400, 404, 413, 415 and 405), answering `{ contestId, made, updatedAt, changed }`. `updatedAt` moves only when `made` changes: a repeat of the same state keeps it, so only unchecking and checking again clears `changed`. A checking write may add `shown: { away, home }`, the score the page showed (whole points, the board's own teams; anything else is a 400): when it is not the stored final, the box counts as checked one second before that final was stored, so the answer says `changed: true` at once |
| `GET /api/finals/latest` | `{ date }`: the latest date on or before today (Pacific) of a board-visible game (the serving run's California list, or a national game between two pool teams) with a stored final on its own two teams, or null. The Final Score picker opens on it. `no-store` |
| `POST /api/finals/fetch` | The Fetch final button (see Final scores): JSON body `{"contestId": "..."}`, `content-type: application/json`, at most 1 KB. Answers `200 { contestId, state: "final", final }` (a stored final is answered without a fetch and without using the limits), `200 { contestId, state: "pending", final: null, gameState }` (`gameState` is `pregame`, `in progress`, `no result` or `missing`), `200 { contestId, state: "deleted", final: null }` (MaxPreps deleted the contest; its scheduled checks stop), `409 { error, startsAt }` before kickoff, `429 { error, retryAt, limit: "game"\|"all" }` past a limit, `503 { error, retryAt }` during the circuit breaker's cooldown, `503 { error }` when MaxPreps refused the read, `502 { error }` when MaxPreps could not be reached, 404 for a contest not in games, and 400, 413, 415 and 405 as the marks do. Always `no-store` |
| `GET /admin/run?key=ADMIN_KEY` | Seed a full run if none is active, then drain one batch (~250 fetches). Hit repeatedly (~10x) for a full manual refresh |
| `GET /admin/run?key=ADMIN_KEY&mode=patch` | Seed and drain a daily patch: record refresh plus ghost sweep (see Refresh mechanics). Optional `dates=YYYY-MM-DD[,YYYY-MM-DD]` overrides the seed window (every displayed team on those days, neither skip rule), e.g. `dates=<today>` to force a same-day ghost check, or to patch tonight's records before the ET day rolls over |
| `GET /admin/status?key=ADMIN_KEY` | Latest run, queue counts and the 5 most recent alerts |
| `GET /admin/finals?key=ADMIN_KEY` | Runs one finals check now (the hourly check's work, see Refresh mechanics, ignoring the circuit breaker's cooldown as admin runs do) and returns its report |
| `GET /admin/alert-test?key=ADMIN_KEY` | Posts one test message to the alert webhook (`ALERT_WEBHOOK_URL`) and returns `{ configured, sent }`; not recorded as an alert |

`ADMIN_KEY` is a wrangler secret. Local dev reads it from `.dev.vars`
(gitignored).

## Refresh mechanics

- Crons (UTC), three windows aligned to MaxPreps' Sunday/Thursday ranking
  processing: `* 3-4 * * MON` (Sun ~11pm ET, digests the weekend),
  `* 19-20 * * THU` (Thu 12 PM PDT, 11 AM PST: after MaxPreps' Thursday
  rankings publish, whose lists are stamped about 9:10-9:30 AM Pacific, with
  at least 1.5 hours of margin on both sides of DST, and fresh schedules
  before Thursday-night games; moved from THU 11-12 UTC on
  2026-10-08 because the stamps are Pacific, not UTC, and the 11 UTC sweep
  read the previous week's list on 2026-10-01 and 2026-10-08; it runs after
  that day's daily patch, so Thursday's patch fetches its whole look-ahead,
  about 1,000 pages), and `* 12-13 * * FRI` (Fri 5-6 AM PDT, 4-5 AM PST:
  the Friday slate's schedules as of Friday morning, and a backstop for a late
  Thursday publish; moved from FRI 3-4 UTC on 2026-09-26 per the report's
  Phase 3 cron review, and the daily patch 2 hours later skips what it
  fetched). In November and December two more sweeps run for the CIF playoffs,
  `* 16-17 * 11-12 TUE` and `* 16-17 * 11-12 SAT` (8-9 AM PST): patches never
  insert games, so a posted bracket game reaches the board only through a
  sweep, and Saturday's gets Friday's winners on about 35 hours before the MON
  sweep. Cloudflare cron weekdays are 1=Sunday..7=Saturday,
  not standard cron's 0=Sunday; the original numeric days fired a day early,
  so the days are spelled as names. Every minute-tick inside a window drains
  one batch; the first tick of a window seeds a run (guarded so a finished
  run is not re-seeded for 6 hours). A seventh cron, `30 * * * *`, is not a
  window: it runs the hourly finals check (below) once at minute 30 of every
  hour.
- All MaxPreps fetches go through a stateless Durable Object (`Fetcher`)
  created with a North America location hint. Cron invocations run in
  arbitrary colos and MaxPreps 403s that egress (observed 2026-08-11/12:
  every cron-context fetch failed while manual /admin/run refreshes
  succeeded); the DO pins egress to a location that works.
- A run (src/engine.ts, the stage list above `advance()`): resolve the
  Next.js buildId and seed page 1 of all 50 state lists plus the 4 national
  pages (54 items). Page 1 of California and Nevada enqueues the rest of
  those lists from its totalCount (~42 and 3 pages today), and adaptive
  rounds add the next page of any other state whose last row still rates
  above the provisional 350th non-California rating (TX, FL and GA page 2
  today). Then the floors are checked (before anything is written), the
  scopes are picked, and one schedule page per picked team is enqueued. Once those drain, out-of-state opponents of
  California teams are enriched (their own schedule page for rank, record
  and league, then their rankings page for the rating) and unlisted
  California opponents get a once-a-season 8-man check. Finalize computes
  `is_ca` (with the 8-man crossover rule), `avg_score` for the California
  list, `matchup_score`, nulls stale national ranks, and marks the run done.
- Run state machine: `seeding -> active -> done | failed | tripped`.
  Seeding claims the next run id in one atomic `INSERT ... WHERE NOT EXISTS
  ... RETURNING` (a seeder that finds a live run of its type gets no id and
  reports "lost seed race"), queue rows are inserted before the run flips
  to active, and timeouts fail abandoned seeds (10 min) and wedged runs
  (24 h) so the pipeline can always restart. A live run older than the
  latest done run is failed before any tick can adopt it (a backstop: only
  a leftover of the pre-pivot engine's non-atomic claim could be one);
  adopting it would re-stamp last_seen_run below the serving run and empty
  the board.
- Queue items carry a claim timestamp; only rows stale by 5+ minutes are
  reclaimed, so overlapping minute-ticks do not steal each other's work. A
  tick stops starting fetches 3 minutes after its claim and hands the rest
  back (attempt refunded), so even a slow MaxPreps cannot push a batch past
  the stale window. Every item gets at most 3 attempts, then is marked
  failed; a run always drains.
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
  must stay identical). It seeds the schedule pages of both teams in every
  displayed game (every California game, and the national list's top N by
  the API's own filters, order and cut, shared in src/board.ts), with no
  per-team tracked_run test (enriched out-of-state opponents are never
  tracked), over two windows, deduped:
  - Records: ET-yesterday and the day before, skipping a team whose
    `schedule_at` is already at or past the later of kickoff plus 6 hours
    and 13:00 UTC the day after the game (the floor covers kickoffs with no
    time set, and keeps a sweep that lands a few hours after a night game
    from counting as the post-game refresh).
  - Look-ahead ghost sweep: ET-today through the day after tomorrow, with
    the national list taken 10 games past its cut so a hidden ghost's
    replacement was checked too, skipping a team the serving run fetched
    when that run started within the last 6 hours (a `schedule_at` inside
    its started_at to finished_at; a failed or active sweep published
    nothing, so its fetches never count).
  - National Top 100: the 4 national pages, every patch run. MaxPreps
    publishes the editorial list on Mondays, after the MON 3-4 UTC sweep
    (2026-09-28 at 19:33 UTC), so without this the board kept last week's
    national ranks until the Thursday sweep. The finalize batch applies the
    list all or nothing: only when all 4 pages were fetched, together list
    100 entries for 100 distinct schools, and carry publish stamps within an
    hour of each other (not two weekly publishes stitched together), and
    only while no full run is live and no newer run is done or has written
    national ranks (a full sweep writes its own national ranks as it fetches
    them, keeps them if it then fails, and its finalize nulls every rank it
    did not stamp). Then, as a full sweep does, the listed teams get
    `natl_rank` with `natl_run` = the patch's run id and every other rank is
    cleared. Only existing teams rows are written (a school with none is in
    no displayed game). Otherwise the old ranks stay and the notes say why;
    a patch that trips, times out or is superseded applies nothing and says
    so too. Every patch's notes record the list's `lastUpdated` stamp, e.g.
    "national ranks applied (73 moved, 4 newly ranked, 4 dropped out);
    national list updated 2026-09-28T19:33:01".

  Admin `dates=` patches take every displayed team on those days, with the
  margin, and skip nothing. The run's notes record the seed counts, e.g.
  "12 of 1065 teams; skipped 1040 fetched by run 71 within 6h and 13
  refreshed after their games"; a trip, timeout or supersede appends to
  them. A window with no displayed game, or with every displayed team
  fresh, still seeds a run of just the national pages (its notes keep the
  counts), and cron idles the rest of the window after it. A patch that
  ran while the serving run was active turns the 6-hour skip off, since its stamps are not that run's fetches. While the
  serving run predates the California-first engine (no is_ca yet), every
  patch idles, cron and admin alike. Records: the
  patch writes only `teams.record`, `teams.schedule_at` and `updated_at`,
  and nothing at all for a payload whose teamContext names another school. Ghost sweep: a fetched
  payload whose contest is dead (MaxPreps' deleted state code or flag, or
  Deleted or Canceled in its text; see Skipped contests) while its games row
  is still board-visible gets `games.hidden_at` stamped, removing it from
  the read API immediately (MaxPreps soft-deletes between the three weekly
  sweeps used to leave ghosts on the board for up to ~2 days). Patch
  lifecycle: `patch_seeding -> patch_active -> patch_done | patch_failed |
  patch_tripped`. Besides the ghost sweep, a patch writes only
  `teams.record`, `teams.schedule_at` and `updated_at` (the same
  recordWrite full runs use), `natl_rank` and `natl_run` from the
  national pages, and the finals its payloads carry (`game_finals`, score
  data only; see the harvest below).
  Invariants, regression-tested in test/engine.test.ts: a patch run never
  reaches status `done` (board visibility keys on the latest done run); the
  patch path's only games write is stamping hidden_at; it hides only
  contests whose row is board-visible (`last_seen_run >=` the serving run,
  the board's own join semantics) and never clears hidden_at. Only a
  full-run finalize un-hides, and only contests that sweep re-saw alive.
  Full and patch state machines match their own status strings only and
  ignore each other; seed-time queue hygiene spares rows of any live run of
  the other type.
- Final harvest (spec 2026-11-07, `finalsHarvest` in src/finals.ts): every
  schedule payload a full sweep (its schedule and enrichment pages), a
  daily patch, a finals check or a Fetch final press parses stores the
  finals it carries, for every contest in games, on the board or not (one
  statement per payload, after that payload's own writes, so a game the
  payload just stored takes its final). A stored final is replaced only by
  a different final read from MaxPreps (a correction: other points for a
  school, another winner or forfeiting team; the same points with home and
  away swapped is no change); nothing ever replaces a final with nothing (a
  later payload without one, a deleted contest, the game leaving the
  board, a sweep, patch, finalize or check), and no code deletes a
  `game_finals` row. See Final scores.
- Hourly finals check (`30 * * * *`, `finalsTick` in src/finals.ts;
  `scheduled()` routes on the exact `event.cron`, so the expression in
  wrangler.jsonc and `FINALS_CRON` must stay identical): one short tick,
  without the alert sweep. It looks at the board's games (the California
  list and the national list's displayed games, by the API's own filters
  and cut) dated today and the 4 days before, Pacific, that have no final.
  Each is first due 12 hours after its effective kickoff (7:00 PM venue
  local on its date when the time is not set; an undated game never), then
  every 6 hours, 9 checks at most (the last about 60 hours after kickoff),
  then its checks stop (`exhausted`); a retry counts as due 5 minutes
  early, since each check stamps the next from its own start and the
  cron's start drifts by seconds. A deleted contest stops its checks
  (`deleted`), and a game never checked inside that window (older games
  when this shipped) is not scheduled at all; the harvest and the button
  still cover both. The due games' teams are read as a set cover (one page
  answers every due game it lists), at most 100 pages a check, 6 at a
  time, starting none after 2 minutes (a cold start's Friday slate takes
  about 4 checks; in steady state the 14 UTC patch has harvested most
  finals first), through the Fetcher DO with a `?cb=` query (MaxPreps' CDN
  caches the schedule data routes about 10 minutes at the edge despite
  no-store) and one buildId re-resolve on a 404; a page that still 404s
  (the school's page moved) has its games read from the other team's
  page, and a game whose every team page is gone counts as a check without
  a final. It idles while a full or patch run is live (seeding,
  patch_seeding, or active and patch_active while a tick claimed a batch in
  the last 10 minutes: those runs store the finals they parse themselves;
  a run left active when its window closed stores none), during the
  circuit breaker's cooldown, and while another check holds the lease
  (its `finals_log` row, for 10 minutes). Every hourly tick, idle or not,
  marks rows still running after 10 minutes failed and prunes
  `finals_log` rows older than 30 days. It writes
  only `game_finals` and `finals_log`, never games or their visibility.
  `/admin/finals` runs one now.
- Board visibility: the API serves the latest run with status done, with
  joins on `tracked_run >= run` and `last_seen_run >= run` so the board
  stays populated while a newer run is mid-flight and flips atomically when
  it finalizes. A failed run never becomes the serving run. A run's scope
  picks (`ca_run`, `pool_run`) stay engine-only until its finalize batch
  publishes them as `tracked_run` and `natl_pool_run`, so a run that fails
  or is still in flight never changes which teams the API serves.
- Run claims: a seeder claims its run id in one atomic statement (live-run
  check, MAX+1 and insert together), so two seeders can never both go live.
  Every data route is fetched on the run's current buildId, whatever id its
  stored url carries. A live run without this engine's mark (runs.engine
  'ca-first', i.e. seeded by the pre-pivot engine) is failed, not adopted.
- Safety floors: a run fails instead of publishing a gutted board when any
  stage-1 rankings page failed for good (the pool would silently refill
  from weaker lists), when scope marking finds fewer than 1,000
  California-scope schools or a national pool under 90% of its size (checked
  before anything is written), or when more than 2% of its schedule fetches
  failed for good (checked in the finalize batch, with the floors again).
  Claims take rows with the fewest attempts first, so a short upstream blip
  costs many rows one attempt each instead of failing one batch outright.
  Check `/api/meta` if the board looks stale.
- Circuit breaker: when one batch gets 5 or more 403 or 429 responses
  (MaxPreps refusing us), the batch stops fetching and the run closes as
  `tripped` (`patch_tripped` for a patch) with the counts in its notes.
  Cron ticks of both run types then stay idle for 2 hours, which outlasts
  any cron window, instead of burning retries; the board stays on the last
  done run. `/admin/run` ignores the cooldown, so a manual run is the way to
  test whether MaxPreps is answering again. The hourly finals check and the
  Fetch final button trip the same breaker (5 refused reads in one check, or
  5 refused presses within 10 minutes, recorded as `tripped` in
  `finals_log`) and wait out the same cooldown, counted from the latest trip
  of any kind, so a finals trip also holds the sweeps' and patches' cron
  seeding; a press meanwhile answers 503 with `retryAt`, and
  `/admin/finals` ignores it.
- Failure alerts (src/alerts.ts): every tick, cron or admin, ends with an
  alert sweep that posts to a Discord webhook (the `ALERT_WEBHOOK_URL`
  secret; unset, alerts are only logged). It reports a California-first
  full run that ends `failed` or `tripped`, a tripped patch, a full run
  still seeding or active 3 hours after it started, a dead man (no full run
  finished in 4 days, once per UTC day; it runs inside ticks, so it sees
  the full-run crons stopping or every seed failing, but not total
  silence), at low priority once per finished run the California teams
  with two games on one upcoming date (with city, at most 15 listed), and
  once ever, from the first cron tick with a webhook, an "alerts armed"
  message proving the cron egress path. Each alert is claimed once by key
  in the `alerts` table (migration 0004), so overlapping ticks cannot
  double-send; a failed post releases its claim for the next tick, and a
  claim whose post never finished is retaken after 10 minutes (so a post
  can, rarely, arrive twice). Runs started over 7 days ago and pre-pivot
  runs never alert. At most 4 posts per sweep. Refused posts log their
  HTTP status; nothing logged ever contains the webhook URL (it is the
  credential). The sweep never throws into a tick. Set the secret in the
  Cloudflare dashboard (Workers & Pages, hs-slate, Settings, Variables and
  Secrets) or with `npx wrangler secret put ALERT_WEBHOOK_URL` in your own
  terminal, then check it with `/admin/alert-test`, which exists only
  once this code is deployed (the pre-pivot worker answers that path with
  its plain-text banner and posts nothing).
- Records: the rankings lists' overall field lags days behind the team
  pages, so during schedule parsing each tracked team's record is
  overwritten from its schedule payload
  (`pageProps.teamContext.standingsData.overallStanding.overallWinLossTies`,
  the current-season block; `lastYearStandingsData` carries the same leaf
  for the prior season and must not be read). A record from the team's own
  payload (stamped `schedule_at`) outranks a rankings row's record for 7
  days; after that, or for a team never fetched, the rankings record stands.
  Out-of-state opponents of California teams get their record, rank and
  league from their own payload through enrichment.
- Politeness: concurrency 6 per batch, browser User-Agent, about 1,535
  requests per full sweep (about 1,690 from November), scraping only during
  runs, the hourly finals check (at most 100 pages, and only while games
  are due) and Fetch final presses (at most 30 per 10 minutes, one per game
  per 5 minutes, usually one page each). The full request budget, patches included, is in
  docs/ca-focus-report.md (D). Do not add endpoints or widen the crawl.

## Caveats and sharp edges

- Two ranking systems: state rankings carry the computer `rating`
  (nationally comparable float). The national Top 100 is EDITORIAL, a
  different system; it only supplies `natl_rank`, and its rows have null
  rating. Outside the top 100, natl_rank is NULL and renders as a dash.
- DC preseason: the DC rankings page has totalCount 0 until MaxPreps seeds
  it; it self-heals on later runs.
- Cross-state listings: border schools can be ranked in a neighboring
  state's list (Truckee CA holds an NV rank; Rabun Gap-Nacoochee GA holds an
  NC rank). Teams display the ranking list's state. A school listed on two
  states' lists keeps whichever list was processed last.
- Timezones: kickoffs are naive venue-local strings. The venue zone comes
  from the HOME team's state with zip3 overrides for split-county areas
  (El Paso, FL panhandle, east TN, west KY, NW/SW IN, west SD/ND, NE
  panhandle, north ID). Arizona has no DST. Hawaii night games land in the
  small hours ET while staying bucketed on their venue-local date.
- Neutral sites: flagged only when both teams carry the same isAway value in
  the feed; the first-listed team supplies the venue and timezone. Off-site
  venues that MaxPreps assigns a home team (e.g. Cotton Bowl) are NOT
  flagged neutral.
- Skipped contests: dead contests, soft-removed ghosts that keep team data
  and a kickoff (sometimes a junk result too, a 60-59 for a game that never
  happened) while their game pages 404; MaxPreps cancels a game this way
  too, and a rescheduled game becomes the old id deleted plus a new id.
  Since 2026-11-07 the primary signal is the contest state code 1 (c[15])
  or the deleted flag (c[3]), which agreed on all 1,032 dead contests of a
  capture of every tracked team's schedule (1,532 payloads). The original
  rule, Deleted or Canceled in the c[28] text (case-insensitive, raw
  string), stays as a fallback in case those slots drift. Any one signal
  makes a contest dead, but one primary signal without the other, or the
  text without either, is drift and is logged ("state <id>: dead signals
  disagree ..."); no contest of that capture raised it. The text alone
  missed 24 dead contests of that capture ("Date is TBA." deleted
  leftovers dated 1900-01-01, which it counted as tbaSkips, and "Game has
  multi teams or invalid dual teams." deleted bye weeks, counted as
  placeholderSkips); none was a stored game, and the switch changed no
  board-visible game, games row or teams row on that data
  (`test/dead-proof.test.ts` over the capture, given `HS_PAYLOADS` and
  `HS_BOARD`; `test/dead-detection.test.ts` over every schedule fixture
  against a frozen copy of the old rule). A contest is checked for death
  before anything else is read, and a dead one's result is never read. Skips are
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
  hidden_at (displayed games for ET-today through the day after tomorrow
  are checked every day, except teams the serving sweep fetched in the
  last 6 hours); a later full sweep clears hidden_at if the contest comes
  back alive upstream.
- Known permanent 404: Fargo Shanley's co-op schedule page. Its qualifying
  games still arrive via opponents' schedules.
- Cron DST drift: the cron windows are UTC, so after DST ends they land one
  hour earlier ET. Accepted.
- MaxPreps drift: positional tuple indices were validated 2026-08-09 (see
  fixtures/RECON.md), the result slots on 2026-11-07 (c[15] contest state,
  c[3] deleted, c[4] hasResult, a team's t[5] W/L/T, t[6] points and t[8]
  isForfeit; c[28] is never a status). t[4] looks like a home/away flag and
  is NOT; t[11] is the reliable one. The buildId regex must stay
  character-class constrained. Result drift (a state outside 1 to 5, a
  state 4 contest that fails the final checks, result data in another
  state) is logged and yields no final.
- Schedule pages are RSC payloads since about 2026-12-10: MaxPreps moved team
  schedule pages to the Next.js App Router, and their data routes
  (`/_next/data/<buildId>/<team>/schedule/.json`) answer 200 with the HTML
  page, so every schedule read failed from 2026-12-10 12:30 UTC (board held
  on run 189). The Fetcher DO now answers a schedule data route from the
  page's RSC payload (`<team>/schedule/?cb=<ms>&_rsc` with `RSC: 1`; every
  read is cache-busted, sweeps and patches too, because the CDN caches a
  browser navigation's 307 under the bare `?_rsc` and following it loops):
  src/rsc.ts reads the flight rows, finds the element
  whose props carry `pageProps` and resolves its references, so callers,
  queue rows and parseSchedule are unchanged. The buildId no longer matters
  for schedules (rankings data routes still answer JSON and still use it). A
  200 without schedule data answers 502 with the reason. See
  fixtures/RECON.md.

## Development

```
npm install          # worker deps
npm test             # fixture tests (vitest)
npm run typecheck
npx wrangler d1 migrations apply hs-slate --local
npx wrangler dev     # serves API + built frontend on :8787
cd web && npm install && npm run build   # rebuild the SPA into web/dist
npm run deploy       # builds web/ again, checks the logos, wrangler deploy
```

`npm run deploy` is `node scripts/hs-admin.mjs deploy`: it refuses inside
a cron window or the 5 minutes before one, while a run is seeding or
active, and while a finals check is running (the same gates as
deploy:logos, below; a window's refusal prints the next safe time), then
builds `web/`, checks every logo in `web/dist` byte for byte, and
deploys with the version message `commit` plus the full HEAD sha (and
`dirty` when the tree has any change), which is how `npm run deploy:logos`
knows what code is live (see Logos). It takes no options and keeps
wrangler's prompts; a dry run is `npx wrangler deploy --dry-run`.

Rollback and crons: `wrangler rollback` (which `node scripts/hs-admin.mjs
rollback` runs) changes the code, never the cron triggers. Code from
before the finals check sends every cron except the daily patch's to the
full sweep's `tick()`, so after rolling back past it (to 277b4a1b, commit
f45f601, or earlier), run `npx wrangler triggers deploy` from a checkout of
that commit right away; otherwise `30 * * * *` seeds a full sweep at
minute 30 whenever the last one is over 6 hours old. `hs-admin rollback`
prints this as a NOTE, before rolling back and after. Migration 0006 can
stay: older code never names its tables.

A full local refresh: hit `http://127.0.0.1:8787/admin/run?key=<dev key>`
until `state` is `done` (the dev key lives in `.dev.vars`).

## Prompts

The Prompts tab (`?page=prompts`) builds ChatGPT image prompts for the
ca_HSFB graphics. It reads the board's existing API; the only things it
writes are the shared Preview made and Final made marks and Fetch final
presses (below). No cron involvement.

- One file per prompt in `web/src/prompts/` (the file name is its id), with
  its title, reference image, field groups, template and checklist;
  `web/src/promptRegistry.ts` picks every file up, so a new prompt is one
  new file (plus its reference image in `web/public/prompts/`). The
  template's `{NAME}` placeholders map to fields through `slots`; a line
  whose placeholder reads only optional fields that are all empty (and have
  no fallback) is dropped with one adjacent blank line.
  `test/prompts.test.ts` validates every prompt file, and checks that each
  has its bullet here.
- The selector (spec 2026-11-07; `web/src/promptRoute.ts`, `PromptTabs` in
  `App.tsx`): Game Preview | Final Score | Top 10 under the title shows one
  prompt at a time (any other prompt file follows them, by file name). Each
  has its own deep link, `?page=prompts&prompt=<id>`; a bare
  `?page=prompts` or an unknown id shows Game Preview. Choosing one adds a
  history entry, so Back returns to the prompt before, at the same spot,
  and the shown card's title takes focus if the hidden one held it. Every
  card stays mounted, so each keeps its form while another shows; one not
  shown yet loads nothing (its reference image, the share file, the
  picker's dates and lists). Game Preview's and Final Score's links carry
  the game each was last filled from, whose `date` takes the place of the
  board's, so their history entries keep the board's own date in their
  state for Back and Forward.
- Top 10 California (`top10-california.ts`, reference
  `/prompts/top10-reference.jpg`): week, teams 1-10 and the photo credit
  are required (Copy stays disabled and the missing ones are listed); the
  three teams to watch are optional, joined with ", ", and the whole
  "(Small text...)" line is dropped when all three are empty.
- Game Preview (`game-preview.ts`, reference
  `/prompts/game-preview-reference.png`): Aaron's master prompt, restored
  from the blank copy in GamePreviewPrompt.pdf (its text layer had lost
  every line break) with the words unchanged; `test/game-preview.test.ts`
  checks it word for word against `fixtures/game-preview-pdf.json`. Three
  approved edits: "Images 1-5" in FINAL COMMAND, a Team Colors line after
  Team 2's block, and "-" for the PDF's two long dashes in the team
  headings. Values go inside the template's brackets
  (`**Record:** [4-0]`, `#[2]`). Required: both names, records, states and
  state rankings, the date and the time. National rankings are optional
  and print `#[-]` when blank. Any "#" typed into a ranking is dropped (the
  template prints its own).
- Game Preview prefill (`web/src/gamePrefill.ts`, `GamePicker.tsx`): the
  card's Select a game lists a date's games from both the California and
  National lists, with a team search; it opens on today when today has
  games, else on the next date that has any. The Games tab's Preview action
  (every card and row) opens
  `?page=prompts&prompt=game-preview&date=YYYY-MM-DD&game=<contest id>` as
  a new history entry, so Back returns to the board at the same spot and a
  refresh fills the form again. Team 1 (LEFT) is the away team, the one the
  board lists first (also on a neutral site); Team 2 is home; Swap teams
  flips them. Values are what the board shows: name, record, state rank and
  national rank (blank where the board shows a dash), State as the full
  name of the state whose list ranks the team (Truckee, in Nevada's NIAA:
  Nevada), Game Date ("October 2") and Game Time ("7:00 PM PT") from the
  Pacific kickoff, the time blank when TBA. Every field stays editable. A
  pick in the picker also moves the board to the game's date, so the URL's
  one `date` holds for both pages.
- Final Score (`final-score.ts`, reference
  `/prompts/final-score-reference.png`): Aaron's FinalScorePrompt.txt word
  for word (bullets, numbering, tabs and blank lines as he wrote them). The
  only change is the fill-in section at the end, where each empty `[]`
  holds its value (`TEAM 1 NAME:` then `[Corner Canyon]`).
  `test/final-score.test.ts` checks the template against
  `fixtures/final-score-prompt.txt`, a byte copy of the source pinned by
  its SHA-256 (a new version of the prompt is a deliberate fixture edit;
  `.gitattributes` keeps git from rewriting its line endings), and the
  reference PNG byte for byte. All four fields are required, each team's
  name and score. A score is a whole number (0 for a shutout; leading
  zeros drop): its box keeps one number's digits, and text holding two
  ("W 51-14", "5.5") stays as it is and counts as missing. Swap teams
  trades the two sides. The checklist lists the four images in order:
  reference photo, photo of the winner, Team 1 (left) logo, Team 2 (right)
  logo.
- Final Score prefill (spec 2026-11-07; `finalValues`, `finalPrefill` and
  `nextFill` in `web/src/gamePrefill.ts`, the picker's `final` mode in
  `GamePicker.tsx`): the card's Select a game lists a date's California and
  National games, opening on the latest date with finals
  (`GET /api/finals/latest`, else today). Each row shows the game's final
  (with its score changed badge), Fetch final when it has started without
  one, or its kickoff, and its Final made box once it has a final. The
  Games tab's Final action (every card and row with a final) opens
  `?page=prompts&prompt=final-score&date=YYYY-MM-DD&game=<contest id>` as a
  new history entry, with focus on the card's title, as Preview does. Team
  1 (LEFT) is the away team and its points, Team 2 (RIGHT) the home team
  and its own (a neutral site in the listed order); names exactly as the
  board shows them, points as posted (a forfeit's nominal ones too); Swap
  teams flips them. A pick without a final fills the names and leaves the
  scores blank; when the picked game's final comes in (a Fetch final
  press, here or on the board, or a later list) or is corrected, the form
  fills again ("Filled in the final, 21-14."), but only while it still
  holds exactly what the pick put there. Under Clear the selected game's
  Final made box shows, with its score changed badge, and under the
  status line a one-line note on a forfeit ("MaxPreps lists this game as a
  forfeit by El Cerrito (posted 0-2).") or a tie ("MaxPreps lists this
  game as a 35-35 tie."). `test/final-prefill.test.ts` checks the fill
  against real finals.
- Actions: Copy prompt (always the whole prompt, wherever the preview box
  is scrolled); Download reference image; on phones (coarse pointer)
  Save/Share image through the Web Share API, on desktops Copy image (the
  image redrawn as a PNG on a canvas); each hides where the browser lacks
  support. The preview box has a fixed max height and scrolls inside, so
  the page does not grow with the prompt.
- Nothing is saved (decided 2026-09-30): forms start blank on every visit
  and live in memory only, so switching between Games and Prompts keeps
  what was typed; Clear, and a prefill that replaces typed values, offer an
  in-memory Undo. On load the
  app deletes the `hs-slate.prompt.*` localStorage keys the tab used to
  keep (the old drafts and the Top 10 week-to-week list, both removed).
- `npm run ui-check` (after `npm --prefix web run build`) drives headless
  Chrome at 390 px (touch) and 1280 px against `web/dist`, with `/api` GETs
  forwarded read-only to the live board and test games found in its data.
  Its header lists what it checks: storage cleanup, the selector (deep
  links, history, the board's date and focus across Back and Forward,
  nothing loaded for hidden cards, high contrast), Final Score (against
  the fixture), the picker and prefill (against an independent oracle),
  Swap, "#" stripping, gating, the preview boxes with Copy from a scrolled
  box read back from the clipboard, focus never under the pinned header,
  Clear/Undo, the Games round trip, Preview on every California
  card and row and every National card, the MaxPreps link on every card
  and row (the game's own URL, a new tab, the rows' 32 px tap area
  hit-tested and clicked) and nothing in its place for games served
  without a URL, Back/Forward/refresh, and deep links. A check whose kind
  of game the board lacks (off season) is a SKIP.
  Final scores (spec 2026-11-07) are checked with real finals:
  `scripts/ui-finals.mjs` plays the worker's part, so nothing is ever
  written to the live board. Given `--payloads <dir>` (a folder of saved
  MaxPreps schedule payloads, one per team), it reads every final there
  with the repo's own parser; without it, it keeps the finals the live
  lists carry. It maps them onto each list's games with the worker's own
  functions (`finalJson`, `effectiveKickoffMs`), with in-memory Final made
  marks, `/api/finals/latest` and scripted Fetch final answers. The checks:
  every card's and row's score on the latest date with finals, a real
  forfeit's card and a real tie (planted, and said so, when the board has
  none), Fetch final only on games that started without a final (none on
  a future date) and every answer it can show ("Try at <Pacific time>"
  included), a fetched final replacing the button with focus handed to
  Final, the Final link and Back to the same spot, the National tab, the
  Final Score picker (its opening date, rows, a pick, Swap, the forfeit's
  and tie's notes, Fetch final there), the Final made boxes everywhere,
  in two sessions and on a failed write, and score changed until the box
  is unchecked and checked again. `UI_CHECK_ONLY=prompts` or `=finals`
  runs one half.
  Screenshots go to a temp folder (or the folder given as its first
  argument). Needs Chrome at the default Windows path or `CHROME_PATH`.

## Preview made marks

A shared "Preview made" checkbox on every game (spec 2026-10-01), so
whoever makes a game's preview graphic can tick it for everyone. No
attribution: a game is checked or not.

- Storage: `preview_marks` (migration 0005), one row per game keyed by
  contest id, `made` 1 or 0 (unchecking keeps the row with 0) and
  `updated_at`. Written only by `PUT /api/marks`, which writes nothing
  unless the contest is in games (one `INSERT ... SELECT ... WHERE EXISTS
  ... ON CONFLICT DO UPDATE ... RETURNING`). Sweeps, patches and finalize
  never read, change or delete it: `src/engine.ts` never names the table,
  and `test/engine.test.ts` runs a full sweep, a patch that hides a marked
  game and a second sweep with write-logging triggers on the table (no
  write) and again with the table renamed away (every item still done).
  Games rows are never deleted, so a mark always has its game.
- Deploy order: apply 0005 before deploying code that reads it. If the
  code runs first, `/api/games` falls back to its lists without marks
  (every game unchecked) and only the marks endpoints fail; an older
  worker ignores the table, so a rollback after the migration is safe.
- The site (`web/src/marks.ts`, one store for the whole page, and
  `web/src/MarkBox.tsx`): a checkbox on every California card and compact
  row, every National card, every Game Preview picker row and the selected
  game in the Game Preview card, all reading one store, so a tick shows
  everywhere at once. Cards and the selected game show the label; compact
  rows and picker rows show a 14 px box under a sticky heading key, with
  the tap area the row's full height (compact rows: from the board's left
  padding, the screen edge on a phone, across the gap beside the box; its
  top half on a row with a final, which also has a Final made box). Writes are optimistic: the box
  flips at once, and a failed write (an error, a 404, or no answer in 15
  s) puts it back and shows a short error. A game has one write in flight
  at a time; a click meanwhile is sent when it lands, so the server ends
  on the last click. Each `/api/games` list brings its games' marks; while
  the page is visible the store polls `GET /api/marks` for each date on
  screen every 20 s, at once when the page shows again or regains focus
  (replacing a poll still out), and never while it is hidden. A read that
  started before a write landed never undoes it.
- The Copy line and the prompts never include the mark (tested in
  `test/web-lib.test.ts` and `test/game-preview.test.ts`).
- `npm run marks-check -- <outDir> <base>` (after `npm --prefix web run
  build`, with `npx wrangler dev` over the local D1 as `<base>`, default
  `http://127.0.0.1:8787`) drives two separate headless Chrome sessions at
  390 px and 1280 px: a check in one shows in the other after a poll and
  back, a held write flips at once, a failed one reverts with the error,
  polling stops while hidden, the tap areas are hit-tested, and more (its
  header lists every check). It writes marks, so it refuses a workers.dev
  base without `--allow-prod`, and it puts back every mark it touched.

## Final scores

Each played game's final score (spec 2026-11-07), read from the same
MaxPreps schedule payloads the sweeps use, shown on the board and filled
into the Final Score prompt.

- Storage: `game_finals` (migration 0006, whose comments define it), one
  row per game keyed by contest id: `final` 1 with both teams' points and
  the school ids they belong to (`away_id` and `home_id` as the payload's
  isAway said when it was read), `winner_id` (the team with the W, null on
  a tie), `forfeit_id` (the team MaxPreps marks isForfeit) and
  `fetched_at`; or `final` 0 with only the check schedule (`attempts`,
  `next_check_at`, `stop_reason` `deleted` or `exhausted`). `finals_log`
  records every finals check that had work and every Fetch final press
  that passed the limits: it holds the presses' limits, the check's lease,
  the deploy gate's view (`/api/meta`), the breaker's trips and a buildId
  a finals fetch had to re-resolve.
- Reading a final (`results` of `parseSchedule` in src/scrape.ts): a dead
  contest is never read (see Skipped contests); a live one is a final only
  with contest state 4, hasResult, the letters W and L (or T and T) and
  whole points from 0 to 199 on both teams. A state 4 contest that fails
  any of it, or result data in another state, is drift: logged, no final.
  The winner is the team with the W, never the one with more points:
  forfeits post nominal points (2-0, 1-0, 7-0, even 0-0) or keep an
  overturned on-field score the winner lost (Golden West W 27 at Buchanan
  L 63). About 15% of forfeits carry no flag and show as a plain 2-0, as
  MaxPreps' own pages do. Home and away come from the role assignment the
  games rows use (t[11]; on a neutral site the first-listed team is home),
  so a final's ids are its games row's.
- Writers, all in src/finals.ts and all writing only `game_finals` and
  `finals_log`: the harvest and the hourly finals check (see Refresh
  mechanics) and the Fetch final button. A stored final is never replaced
  by nothing and survives the game leaving the board; a different final
  read from MaxPreps replaces it (a correction, which also restamps
  `fetched_at` and so flags a checked Final made box as score changed),
  but only a read newer than the stored final: `fetched_at` is when a
  final is written (not when its sweep tick or check started, so a box
  checked while the read was in flight still flags), and a read replaces
  only a final written before it began, or for a sweep or patch, which
  read without a cache buster, more than 10 minutes before (MaxPreps'
  edge copy can be that old).
- On the board: each list game carries its final on the board's own away
  and home teams (`final` in `/api/games`). A card shows it in the
  kickoff's place ("51-14 F"; "0-2 FFT" and "Forfeit by El Cerrito" on a
  forfeit; "35-35 F" on a tie), a compact row in the kickoff's place too,
  with Final added after Copy and Preview, which opens Final Score filled
  from the game. National cards show theirs the same way.
- Fetch final: every game that has kicked off (`startsAt`; the page reads
  its clock again each minute) and has no final shows it, on cards, rows
  and the Final Score picker. Anyone can press it; the worker reads one
  team's schedule page right away (the home team's, then the away team's
  if that page does not list the contest), stores every final in it, and
  answers with the game's final, MaxPreps' state (no final yet), or that
  MaxPreps deleted the contest, which stops its scheduled checks. Limits:
  one press per game per 5 minutes and 30 presses per 10 minutes overall,
  claimed atomically with the press's `finals_log` row; a stored final is
  answered without a fetch and without using the limits, a press before
  kickoff is refused, the breaker's cooldown applies, and 5 presses
  MaxPreps refuses (403 or 429) within 10 minutes trip the breaker. The
  button shows Fetching..., then for 4 seconds the outcome: "No final
  yet", "Try at 7:42 PM" (Pacific, rounded up to the minute, for either
  limit and the breaker; its tooltip says which), "Starts 7:30 PM" (the
  worker's 409: a kickoff MaxPreps moved later, or a fast device clock) or
  "Fetch failed" (with a tooltip when MaxPreps refused the read); "Deleted
  on MaxPreps" ("Deleted" on compact and picker rows) stays until the next
  press. A final replaces the button with the score everywhere
  the game shows (`web/src/finals.ts`, one store for the page), and a
  button that had keyboard focus hands it to the game's Final link; one
  polite live region says each outcome to screen readers.
- Deploy order: applying 0006 first is preferred, but either order is
  safe. Older code never names the new tables. New code before the
  migration skips the harvest, the check idles, `/api/games` drops the
  finals fields, `/api/finals/latest` answers null, `/api/meta`'s finals
  list is `[]`, the button answers 503, and only the final marks
  endpoints fail. A rollback needs the cron step under Development.
- Tests: `test/finals-parse.test.ts` (finals read off real completed games,
  forfeits, ties, drift), `test/finals.test.ts` (the harvest from sweeps and
  patches, the check's schedule of 12 h then every 6 h for 2 days then
  stop, the TBA time, canceled and undated games never checked, when it
  idles, its lease, finals never wiped), `test/finals-api.test.ts` (Fetch
  final and its limits, the final marks, the list fields, latest, meta,
  routing), `test/engine.test.ts` (finals and Final made marks survive
  every run), `test/finals-client.test.ts`, `test/marks.test.ts`,
  `test/web-lib.test.ts` and `test/final-prefill.test.ts` (the site),
  `test/finals-contract.test.ts` (the site's own readers and stores fed the
  worker's own answers, nothing in between, so the two sides agree on the
  contract), and the deploy gates ignoring the short cron
  (`test/deploy-logos.test.mjs`, `test/hs-admin.test.mjs`).
  `npm run ui-check -- <outDir> https://hs-slate.aaronbernstein2005.workers.dev
  --payloads <dir>` checks the finals UI with real finals (see Prompts).

## Final made marks

A shared "Final made" checkbox on every game with a final (spec
2026-11-07), so whoever makes a game's final score graphic can tick it for
everyone. It works exactly like Preview made (above): open to anyone, an
explicit state and never a toggle, optimistic with the box put back on a
failed write ('Could not save "Final made"'), polled every 20 s for the
dates on screen while the page is visible, one store for the page
(`finalMarks` in `web/src/MarkBox.tsx`, the same `Marks` class as Preview
made with the `FINAL_MARKS` setup).

- Storage: `final_marks` (migration 0006), the same shape and rules as
  `preview_marks`, written only by `PUT /api/final-marks` for a contest in
  games. Sweeps, patches, finalize and the finals check never read, change
  or delete it: only src/api.ts names the table, and `test/engine.test.ts`
  runs every kind of run over marked games.
- Where: every California card and compact row and every National card
  that has a final, every Final Score picker row with a final, and the
  selected game in the Final Score card. A sky box (Preview made's is
  emerald), labeled on cards and the selected game; on a compact row with
  a final the left column splits, Preview made beside the away team (the
  row's top half) and Final made beside the home team (the bottom half),
  each tap area half the row's height from the screen edge, and the rows'
  sticky heading keys both (shortened to "Preview" and "Final" below 390
  px).
- score changed: when a game's stored final changes after its box was
  checked (a correction read from MaxPreps restamps `fetched_at` after the
  mark's `updated_at`), a small orange "score changed" badge shows on that
  game: its card, its row, its picker row and, when selected, beside the
  Final Score card's box. `updated_at` moves only when `made` changes, so
  the badge stays until the box is unchecked and checked again (a click
  clears it on the page at once; the write's answer then says what the
  server holds). It comes as `finalChanged` in `/api/games` and `changed`
  in the poll and the write's answer. A poll or an answer that turns it on
  reloads the lists that show the game, so the corrected score comes with
  the badge (the rows, cards, picker and an untouched Final Score form).
  Each check also sends the score its page showed (spec 2026-11-08): a page
  that was out of date (the final corrected after it loaded) gets the badge
  from the write's answer at once, because the server then counts the box
  as checked just before the stored final (`STALE_MARK_AT_SQL` in
  src/api.ts; no schema change). On
  a compact row below 390 px the badge is a bare "!" (its title and screen
  reader text say "score changed"), so the row keeps room for the names.
- The Copy line and the prompts never include the mark.

## Logos

The Logos tab (`?page=logos`) holds the ca_HSFB school logos that go into
the ChatGPT prompts. The source is `cahsfb-logos/` at the repo root: drop
image files in and run `npm run deploy:logos`.

- Build (`scripts/logos.mjs`, a Vite plugin in `web/vite.config.ts`): every
  png, jpg, jpeg, webp and svg file is copied into `web/dist/logos/` with
  `copyFileSync` and hashed again after the copy; a copy that differs fails
  the build. Nothing is compressed, resized or converted. The deployed name
  is the slug, the first 12 hex digits of the file's SHA-256 and the type
  (`/logos/st-john-bosco.<hash>.png`), so a replaced file gets a new URL,
  and the extension follows the bytes: a WebP saved as `.png` is served as
  `image/webp`. The manifest (the `virtual:logos` module) comes from the
  file names: the display name is the file name without its extension,
  sorted alphabetically (case-insensitive, numbers in order).
- Build warnings (`[logos] WARNING: ...`, printed by every build and by
  deploy:logos): a file over 5 MB; an unsupported type (skipped); bytes that
  are not an image (skipped); bytes that do not match the extension
  (deployed unchanged, as their real type); an SVG without
  `xmlns="http://www.w3.org/2000/svg"` (browsers will not draw it; Download
  still gives the file); names that differ only by case, punctuation or
  extension; subfolders (ignored). A file over 25 MB
  (Cloudflare's per-file limit) fails the build. `desktop.ini`,
  `Thumbs.db` and dot files are ignored. On 2026-10-01 five of the 32
  `.png` files were WebP inside (Central East, Folsom, JSerra Catholic, San
  Clemente, Servite) and Palos Verdes.png was 8.0 MB.
- `.gitattributes` marks `cahsfb-logos/**` binary: git on this machine has
  `core.autocrlf=true`, which would otherwise rewrite an SVG's line endings.
- The page (`web/src/LogosPage.tsx`): a grid with names and a search that
  ignores case, accents and punctuation (`st john bosco` finds St. John
  Bosco; `web/src/logoSearch.js`, shared with the build), and Light and
  Dark checkerboards behind the logos (Light by default, not saved).
  Tapping a logo opens it as a new history entry,
  `?page=logos&logo=St.+John+Bosco`, so Back closes it; a link also accepts
  the name in any case or without punctuation, and an unknown name shows a
  notice. The dialog fetches the file once and checks it against the
  manifest (type and size) before offering anything: Download saves the
  original file under its original name, Save/Share (phones) hands the
  original file to the Web Share API, and Copy image (desktops) puts a PNG
  on the clipboard (a PNG's own bytes, otherwise a canvas conversion, SVG
  at 2048 px on the long side). A tab opened before a deploy that replaced
  or removed the logo (the server answers 404, or the site's fallback page
  instead of the file) says "This logo changed since the page loaded."
  with Reload, instead of handing out that page; a network failure or
  timeout says "Could not load the original file." with Try again. A file
  that checks out but that the browser cannot draw keeps Download and
  Save/Share.
- Tests: `test/logos.test.ts` (sniffing, manifest, warnings, the copy, the
  real production build of `cahsfb-logos/` byte for byte,
  `.gitattributes`) and `test/logo-search.test.ts`. `npm run logos-check`
  builds the real logos and a generated sample set into temp folders and
  drives headless Chrome at 390 px (touch) and 1280 px: every logo's
  Download bytes against its source SHA-256, Copy image (what the page hands
  the clipboard), Save/Share (stubbed, and called inside the tap), search,
  deep links, Back and Forward, double clicks, the backgrounds, a stale
  logo, a failed check with Try again, an SVG the browser cannot draw, and
  the header at 320, 360 and 390 px. Screenshots go to the folder given as
  its first argument (a temp folder otherwise).

### npm run deploy:logos

One command puts the folder live (`scripts/deploy-logos.mjs`). It stops at
the first failed gate, and a refusal changes nothing:

1. `wrangler whoami` lists only the personal account.
2. On master and up to date with origin; unpushed commits touch only
   `cahsfb-logos/`; nothing outside `cahsfb-logos/` is uncommitted; every
   new or changed file in the folder becomes a logo (move or delete
   anything the build would skip).
3. Not inside a cron window or the 5 minutes before one (MON 03:00-05:00,
   THU 19:00-21:00, FRI 12:00-14:00, in November and December TUE and SAT
   16:00-18:00, and daily 14:00-16:00 UTC, read from `wrangler.jsonc`, and
   from the live commit's copy when it differs), no run seeding or active,
   and no finals check running (both from `/api/meta`). The hourly finals
   check (`30 * * * *`, listed in `SHORT_CRONS` in
   `scripts/deploy-logos.mjs`) is not a window, or deploys would be refused
   all day: instead the gate refuses while `/api/meta`'s `finals` list has a
   `running` check (kind `check`) that started under 10 minutes ago. A
   Fetch final press never counts (anyone can press, and a press whose
   invocation died would otherwise refuse deploys for 10 minutes), and an
   older `running` row is a check that died and does not count; a worker without the `finals` field counts as none running. Any
   other cron the gate does not understand still refuses every deploy. A
   window's refusal prints the next safe time in UTC and local time.
4. No code differs from what is live: the live version's message (written
   by deploy:logos and `npm run deploy`) names its commit, and nothing
   outside `cahsfb-logos/`, `docs/`, `test/`, `fixtures/` and `*.md` changed
   since. `npm run deploy:logos -- --with-code` ships code too, on purpose.
5. Build `web/` and check `web/dist/logos` byte for byte.
6. Commit only the logo paths (a subject like "Add logos: Mater Dei,
   Servite"), push, check step 3 again, check that every shipped logo is in
   HEAD byte for byte, deploy with the message `deploy:logos commit` plus
   the sha, wait until every logo URL is served with its exact bytes and
   type, and compare the board's game counts before and after.

Exit codes: 0 deployed or nothing new; 1 error; 2 refused before
deploying; 3 deployed but a post-deploy check failed (it says how to roll
back with `node scripts/hs-admin.mjs rollback`). `npm run deploy:logos --
--dry-run` runs every check and the build without committing, pushing or
deploying; npm swallows a `--dry-run` typed without the `--`, and the
script still treats that as a dry run.

## Auth

None by choice. The board is readable by anyone who knows the URL, and
anyone can set or clear a Preview made mark (decided 2026-10-01) or a
Final made mark, and press Fetch final within its limits (spec
2026-11-07); the admin endpoints are gated by the ADMIN_KEY secret. If
site auth is ever wanted, Cloudflare Access supports workers.dev hostnames directly
(Workers & Pages -> hs-slate -> Settings -> Domains & Routes -> Enable
Cloudflare Access, then edit the generated policy).
