# hs-slate

Private pregame discovery board for US high school varsity football. A
Cloudflare Worker scrapes MaxPreps three times weekly, stores rankings and
schedules in D1, and serves a one-page React board of upcoming games in two
lists: every California game, and the day's top games between the nation's
best non-California teams (California-first, see docs/ca-focus-report.md).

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
| `GET /` | The site (React SPA served as worker static assets), three top-level tabs: Games (the default), Prompts (`?page=prompts`, see Prompts below) and Logos (`?page=logos`, see Logos below); links without `page` open Games. Games is the board: California and National tabs, a date strip with the active tab's counts, and on the California tab section chips, division and league selects scoped to the chosen section, and a team search. The top 10 California games show as cards, the rest as compact rows (all rendered, off-screen rows lazily painted); national cards add the venue's local kickoff. Each game has a Copy button for an Instagram-ready line, a Preview link that opens the Game Preview prompt filled from it, a shared "Preview made" checkbox (see Preview made marks below), and a link to its MaxPreps page in a new tab: "MaxPreps" on cards, an arrow on compact rows (a 32 px tap area reaching into the page's right padding), and nothing when the game has no http(s) URL. Tab, date and filters live in the URL (`?tab=natl&date=2026-10-30`, `?date=2026-10-30&section=southern`), always dated once the view changes, so a shared slate keeps its day |
| `GET /api/games?date=YYYY-MM-DD&scope=ca\|natl` | One list for a date (default today PT, scope `ca`), joined with both teams (list and physical state, section, division, league, guarded rank, rating and record). `ca` sorts by avg_score, `natl` by matchup_score with the day's cut (`cut` in the response). `pivotReady: false` while the serving run predates the California-first engine (read from runs.engine). Each game carries its `made` flag (Preview made marks) |
| `GET /api/dates?from=&to=` | Per-date counts for the date strip, one map per list: `{ ca: {...}, natl: {...} }`, the national count capped at the day's cut |
| `GET /api/meta` | Recent runs |
| `GET /api/marks?date=YYYY-MM-DD` | The date's Preview made marks for the site's poll: `{ date, made: [contest ids], unmade: [contest ids] }` (unmade: checked once, cleared since; a game never marked is in neither). `cache-control: no-store` |
| `PUT /api/marks` | Sets one game's Preview made mark to an explicit state, never a toggle: JSON body `{"contestId": "...", "made": true\|false}`, answering `{ contestId, made, updatedAt }`. Open to anyone, like the board. 404 for a contest not in games, 400 for anything but a string id and a boolean `made`, 413 over 1 KB, 415 without `content-type: application/json`, 405 for other methods |
| `GET /admin/run?key=ADMIN_KEY` | Seed a full run if none is active, then drain one batch (~250 fetches). Hit repeatedly (~10x) for a full manual refresh |
| `GET /admin/run?key=ADMIN_KEY&mode=patch` | Seed and drain a daily patch: record refresh plus ghost sweep (see Refresh mechanics). Optional `dates=YYYY-MM-DD[,YYYY-MM-DD]` overrides the seed window (every displayed team on those days, neither skip rule), e.g. `dates=<today>` to force a same-day ghost check, or to patch tonight's records before the ET day rolls over |
| `GET /admin/status?key=ADMIN_KEY` | Latest run, queue counts and the 5 most recent alerts |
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
  run is not re-seeded for 6 hours).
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
  payload whose contest is marked Deleted or Canceled while its games row
  is still board-visible gets `games.hidden_at` stamped, removing it from
  the read API immediately (MaxPreps soft-deletes between the three weekly
  sweeps used to leave ghosts on the board for up to ~2 days). Patch
  lifecycle: `patch_seeding -> patch_active -> patch_done | patch_failed |
  patch_tripped`. Besides the ghost sweep, a patch writes only
  `teams.record`, `teams.schedule_at` and `updated_at` (the same
  recordWrite full runs use), and `natl_rank` and `natl_run` from the
  national pages.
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
  test whether MaxPreps is answering again.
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
  runs. The full request budget, patches included, is in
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
  hidden_at (displayed games for ET-today through the day after tomorrow
  are checked every day, except teams the serving sweep fetched in the
  last 6 hours); a later full sweep clears hidden_at if the contest comes
  back alive upstream.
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
npm run deploy       # builds web/ again, checks the logos, wrangler deploy
```

`npm run deploy` is `node scripts/hs-admin.mjs deploy`: it refuses inside
a cron window or the 5 minutes before one and while a run is seeding or
active (the same gates as deploy:logos, below, with the next safe time),
then builds `web/`, checks every logo in `web/dist` byte for byte, and
deploys with the version message `commit` plus the full HEAD sha (and
`dirty` when the tree has any change), which is how `npm run deploy:logos`
knows what code is live (see Logos). It takes no options and keeps
wrangler's prompts; a dry run is `npx wrangler deploy --dry-run`.

A full local refresh: hit `http://127.0.0.1:8787/admin/run?key=<dev key>`
until `state` is `done` (the dev key lives in `.dev.vars`).

## Prompts

The Prompts tab (`?page=prompts`) builds ChatGPT image prompts for the
ca_HSFB graphics. It reads the board's existing API; the only thing it
writes is the shared Preview made mark (below). No cron involvement.

- One file per prompt in `web/src/prompts/` (the file name is its id), with
  its title, reference image, field groups, template and checklist;
  `web/src/promptRegistry.ts` picks every file up, so a new prompt is one
  new file (plus its reference image in `web/public/prompts/`). The
  template's `{NAME}` placeholders map to fields through `slots`; a line
  whose placeholder reads only optional fields that are all empty (and have
  no fallback) is dropped with one adjacent blank line.
  `test/prompts.test.ts` validates every prompt file.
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
  Its header lists what it checks: storage cleanup, the picker and prefill
  (against an independent oracle), Swap, "#" stripping, gating, both
  scrolling preview boxes with Copy from a scrolled box read back from the
  clipboard, Clear/Undo, the Games round trip, Preview on every California
  card and row and every National card, the MaxPreps link on every card
  and row (the game's own URL, a new tab, the rows' 32 px tap area
  hit-tested and clicked) and nothing in its place for games served
  without a URL, Back/Forward/refresh, and deep links. A check whose kind
  of game the board lacks (off season) is a SKIP.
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
  padding, the screen edge on a phone, across the gap beside the box). Writes are optimistic: the box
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
   THU 19:00-21:00, FRI 12:00-14:00 and daily 14:00-16:00 UTC, read from
   `wrangler.jsonc`, and from the live commit's copy when it differs), and
   no run seeding or active (`/api/meta`). A refusal prints the next safe
   time in UTC and local time.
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
anyone can set or clear a Preview made mark (decided 2026-10-01); the
admin endpoints are gated by the ADMIN_KEY secret. If site auth is ever
wanted, Cloudflare Access supports workers.dev hostnames directly
(Workers & Pages -> hs-slate -> Settings -> Domains & Routes -> Enable
Cloudflare Access, then edit the generated policy).
