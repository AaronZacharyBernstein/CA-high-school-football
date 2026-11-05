# hs-slate: California-first sizing report

Prepared 2026-09-25. Discovery only: no code, schema, deploy, or remote write
changes were made. D1 was read with remote SELECTs only, and MaxPreps was hit
with 93 live GETs (ledger in the appendix).

Plan corrections were folded in on 2026-09-25 as implementation began (the
headline table, sections A.1, B.5, E and G, and the appendix), and section
H holds dated follow-ups.

## Contents

- [Sources, definitions, verification](#sources-definitions-verification)
- [Decisions captured](#decisions-captured)
- [Headline numbers](#headline-numbers)
- [A. Baseline (current config)](#a-baseline-current-config)
- [B. Proposed config](#b-proposed-config)
- [C. Non-CA candidate pool analysis](#c-non-ca-candidate-pool-analysis)
- [D. Delta table](#d-delta-table)
- [E. Operational impact](#e-operational-impact)
- [F. Frontend implications (options only)](#f-frontend-implications-options-only)
- [G. Phased implementation plan](#g-phased-implementation-plan)
- [H. Dated follow-ups](#h-dated-follow-ups)
- [Appendix](#appendix)

## Sources, definitions, verification

**D1 snapshot.** Remote SELECT exports taken 2026-09-25 at about 19:15 UTC.
Serving run 67 (full sweep, started 2026-09-25 03:01 UTC); latest run 68 (daily
patch, 706 pages). Tables: teams 7,845 rows, games 18,195 rows (12,962 live,
157 hidden, none of the hidden ones currently board-visible), runs 68,
scrape_queue 706. Database size 11.6 MB.

**Live MaxPreps data.** 93 sequential GETs on 2026-09-25 between 19:20 and
19:44 UTC, at least 1.1 s apart, using the production User-Agent (buildId
f9f02208-6222a4aa):

- all 43 pages of the California 11-man rankings list;
- all 4 pages of the Nevada list;
- 9 California scoreboard pages;
- 28 team schedule payloads (an 18-team stratified CA sample plus targeted checks);
- 6 game pages, used only to discover team links;
- 1 HTML page for the buildId;
- 2 failed attempts at 8-man division lists.

**Definitions.**

- **Board-visible** means the `src/api.ts` join: `last_seen_run >= serving
  run`, `hidden_at IS NULL`, and both teams `tracked_run >= serving run`.
- **Season** means `date_local` from 2026-08-01 through 2027-01-31. That
  excludes 24 live junk-dated rows (1900-01-01 placeholders, 2025
  prior-season contests, one 2026-06-25 row); 13 of them are board-visible
  today.
- **A California school** is one whose MaxPreps URL or rankings `stateCode`
  is CA. `teams.state` is not enough, because it stores the ranking list's
  state: Truckee, a CA school, is stored as NV.
- **Friday** means the weekday of `date_local`. In-season Fridays are the 11
  Fridays from 2026-08-21 through 2026-10-30.
- **Medians** are true medians: the average of the middle pair for even
  counts.

**Independent verification.** Four separate agents rebuilt sections A, B, C
and E from the raw exports with their own code, not reusing the analysis
scripts, and a fifth agent critiqued completeness against the brief. What
their corrections changed:

- Even-count medians were fixed.
- One dropped scoreboard tile was restored, so 2,601 unique contests, not
  2,600.
- The CA sample mean is 10.00 games per team, not 10.06: a 1900-01-01
  placeholder had been counted.
- The CA volume estimate was corrected upward, because the scoreboard gap had
  been counted twice (B.3).
- Per-sweep D1 writes were recounted to include queue and finalize writes.
- The "top 40/50 per state" labels were clarified (C.2).
- The definition gaps they raised were taken to Q&A and resolved: the
  NIAA schools, crossovers, placeholder opponents, the time zone, the
  national rank, and the patch redundancy.

**What is measured versus estimated.**

- Measured: section A, all of section C, the California list facts, and the
  crawl-shape counts in B.2.
- Estimated: the proposed CA game volume, taken from the MaxPreps scoreboard
  calendar and independently from per-team schedule counts (they agree
  within about 3%); and the proposed patch sizes, from a re-implementation
  of the patch seeding rule that reproduces run 68 exactly (706 of 706
  teams).
- Not yet measurable: CIF playoffs. No 2026 playoff contest exists in any
  payload yet.

## Decisions captured

Answers to the questions asked during this discovery pass.

| Topic | Decision |
|---|---|
| Non-CA pool | Fixed-size top 350 non-CA teams by rating, recomputed every sweep; widened to 500 from November 1 |
| Days with fewer than N national games | Show whatever qualifies, labelled "Top games", no filler |
| CA sort order | Average of the two teams' ratings (the national list keeps MIN) |
| CA sub-filters | CIF section chips, division filter, league filter, team search |
| Out-of-state opponents of CA teams | Fetch their state rank, record and rating |
| 11-man vs 8-man crossover games | Exclude only when the unlisted CA opponent is confirmed 8-man by its own payload (one cached check per school per season) |
| CA schools in Nevada's association | Treat as California |
| Layout | Tabs: California and National |
| Daily patch record refresh | Only teams in displayed games (all CA games plus the displayed national list) |
| Patch items fetched by a full sweep within 6 hours | Skip them |
| Record refresh for a team already refreshed after its game | Skip it (refreshed later than kickoff plus about 6 hours) |
| Default date and kickoff display | Pacific time (game dates stay venue-local `date_local`) |
| Placeholder opponents ("Tournament Opponent", "Varsity Opponent", empty) | Hide |
| National rank shown | Keep the editorial MaxPreps Top 100. The schedule payloads' computer national rank was offered and declined; it appears only in 8-man payloads (`teamContext.rankingsData` rankingType 0, "National", MaxPreps' 8-man national list, e.g. Florin #1612 in fixtures/schedule-ca-florin.json, and Delta #1696 in its live payload during discovery), never in 11-man payloads |
| California list layout (asked 2026-09-26 with mockups of the real 2026-10-30 slate) | Top 10 by average as full cards, then compact two-line rows; one flat list sorted by average (section chips filter, no section headers); every row rendered with off-screen rows lazily painted (content-visibility), no "show more" |
| Friday sweep window (approved 2026-09-26) | FRI 12-13 UTC (Friday 5-6 AM PDT, 4-5 AM PST), moved from FRI 3-4 UTC per the G Phase 3 cron review; ships with the Phase 7 deploy |
| Thursday sweep window (approved 2026-10-08) | THU 19-20 UTC (Thursday 12 PM PDT, 11 AM PST), moved from THU 11-12 UTC: MaxPreps' rankings stamps are Pacific, and the 11 UTC sweep read the previous week's California list on 2026-10-01 and 2026-10-08 (E.7). Chosen over the first proposal, 18-19 UTC, for at least 1.5 hours of margin after the publish on both sides of DST |
| Smaller F options (2026-09-26) | Yes: a local-kickoff hint on national cards, and a copy-game-line button for Instagram posts. No: stacked both-tab counts on date chips (counts follow the active tab), the national-tab explainer line |

## Headline numbers

| Metric | Current | Proposed | Change |
|---|---|---|---|
| Tracked teams | 1,760 | 1,406 (1,556 from Nov 1) | -354 (-20%) |
| Requests per full sweep | 1,872 | about 1,535 (about 1,690 from Nov 1) | about -337 (-18%) |
| MaxPreps requests per in-season week | about 11,000 (measured 10,240 to 11,337) | about 7,000 to 7,900 since the THU sweep moved after the Thursday patch on 2026-10-08 (6,200 to 6,900 before that move; 6,900 to 7,900 before the approved FRI 12 UTC sweep) | about -32% (-40% before the THU move) |
| Board games per regular season | 3,554 | about 5,600 (about 5,250 CA + 340 national) | about +57% |
| Board games per in-season Friday (mean) | 254.9 | about 408 (388 CA + 20 national) | about +60% |
| Peak Friday | 334 | about 455 | about +36% |
| Largest daily patch | 1,608 | about 1,065 (Thursday, since 2026-10-08; Wednesday about 1,020; Friday's 1,070 before the approved FRI 12 UTC sweep) | about -34% |
| Thursday 14 UTC patch | median 693.5, max 862 | about 760 to 1,065, its whole look-ahead set: since 2026-10-08 the THU sweep runs after it (near zero while the THU 11 UTC sweep fetched nearly all of it about 3 hours earlier) | about +10% to +54% (-99% before the THU move) |

**The CA-first pivot needs fewer requests than today.** Pulling every
California team (+955 schedules) costs less than the non-CA pool saves by
shrinking from 1,659 teams to 350 (-1,309 schedules). Three patch decisions cut
about another 2,000 to 2,500 requests a week (about 750 to 1,050 fewer since
2026-10-08, when the THU sweep moved after the Thursday patch).

**Friday national top 20.** A fixed top 350 by rating reproduces all 11
in-season Friday lists exactly, and those lists are provably complete even
against teams nobody tracks.

**Thursday and Saturday top 10.** No lean pool can reproduce these. Even
today's 1,659-team pool cannot prove them complete. The chosen pool keeps
34% of those slots, so those days show a short "Top games" list.

**California is roughly 390 games on a typical Friday.** No rated 11-man CA
program appears to be missing from the 1,052-team list. One program is
mis-tagged: it is marked 8-man but plays an 11-man schedule (Central West,
Fresno). The chosen crossover rule keeps its games and checks unlisted
schools automatically from now on.

**Required code changes found along the way:**

- **Tracked floor.** Today's `TRACKED_FLOOR` (1,500) would fail every
  proposed sweep.
- **CA cutoff.** The CA rankings cutoff is hard-coded at 100.
- **Visibility join.** The board and patch queries require both teams to be
  tracked, which would hide every CA game against an untracked out-of-state
  opponent.
- **Stale ranks.** 765 teams keep stale ranks after dropping out, so
  opponents' ranks need a freshness guard.

## A. Baseline (current config)

### A.1 Crawl shape

| Metric | Value | Source |
|---|---|---|
| Tracked teams | 1,760 (CA/TX/FL/GA top 100, DC top 10, 45 other states top 30; Alaska excluded) | teams, run 67 |
| Ranking pages per sweep | 111 (107 state pages + 4 national) | src/scrape.ts |
| Schedule fetches per sweep | 1,760 | runs.schedules_enqueued |
| Requests per full sweep | 1,872 (1,871 queue items + 1 buildId HTML fetch), plus 2 extra attempts per failed item and a buildId re-resolve on 404 bursts | runs.pages |
| Full sweeps per week | 3 (MON 3-4 UTC, THU 9-10 UTC, FRI 3-4 UTC); the THU window moved to 11-12 UTC in 868d569, after these measurements, and to 19-20 UTC on 2026-10-08 | wrangler.jsonc, runs |
| Daily patches per week | 7 (14-15 UTC) | wrangler.jsonc, runs |
| Full sweep drain time | mean 7.71 min, max 8.16 min (runs 15 to 67); 9 cron ticks (1 rankings tick + 7 x 250 + 10) | runs |

### A.2 Daily patch sizes

These are the actual patch runs since the look-ahead ghost sweep shipped (runs
14 to 68, n = 38, pages per run).

| Statistic | Pages |
|---|---|
| Median | 675 |
| p90 (nearest rank) | 1,508 |
| Max | 1,608 (Saturday 2026-09-12, run 49) |
| Min | 21 |

| Start day (UTC = ET day at 14 UTC) | n | Median | Max |
|---|---|---|---|
| Saturday | 5 | 1,536 | 1,608 |
| Sunday | 5 | 1,379 | 1,508 |
| Friday | 6 | 748 | 943 |
| Thursday | 6 | 693.5 | 862 |
| Wednesday | 6 | 654 | 834 |
| Monday | 5 | 72 | 117 |
| Tuesday | 5 | 63 | 127 |

Saturday and Sunday are the peaks because their record window covers the
Thursday and Friday slates.

### A.3 Weekly request volume (measured, full Mon-Sun weeks)

| Week of | Patch pages | Total requests (3 x 1,872 + patch pages + 7 patch buildIds) |
|---|---|---|
| 2026-08-24 | 4,617 | 10,240 |
| 2026-08-31 | 5,714 | 11,337 |
| 2026-09-07 | 5,686 | 11,309 |
| 2026-09-14 | 5,334 | 10,957 |

That is a mean of 10,961 requests a week. The README's "~5,600 per week" and
"~3 req/s" predate the daily patch and are stale. Run 68 shows two
overlapping cron invocations (fired 19 ms apart) draining 456 items in 27.6
s. That is about 16.5 req/s at the burst peak, although traffic is idle for
most of each minute.

### A.4 Board games

Current board, season dates only:

| Slice | Dates with games | Games | Mean per date | Median | Max |
|---|---|---|---|---|---|
| Whole season | 56 | 3,554 | 63.5 | | |
| Fridays | 16 | 2,910 | 181.9 | 245 | 334 (2026-09-04) |
| In-season Fridays | 11 | 2,804 | 254.9 | 264 | 334 |
| Non-Fridays | 40 | 644 | 16.1 | 16 | 56 (Thu 2026-09-10) |
| Thursdays | 15 | 315 | 21.0 | | |
| Saturdays | 15 | 307 | 20.5 | | |
| Mon/Tue/Wed | 10 | 22 | 2.2 | | |

Caveats on these counts:

- **Zero-game dates are excluded from the means.** Over every non-Friday
  calendar day from Aug 7 to Nov 26, the mean is 6.7 games per day.
- **3,554 is a lower bound.** November only has the regular-season games
  already scheduled (Nov 6: 73, Nov 13: 14, Nov 20: 1), and playoff contests
  do not exist yet.
- **Past dates use today's tracked set.** They are recomputed against the
  teams tracked now, not the teams tracked on those dates.

## B. Proposed config

### B.1 Definition used for sizing

- **California list.** Every game where at least one team is a California
  11-man school, with contests deduplicated by contest_id.
  - California schools: the 1,052 teams on the CA 11-man rankings list (all
    teamSize 11, all rated, ratings -22.24 to 101.98), plus the 4 CA schools
    ranked in Nevada's list (Truckee NV #18, Needles NV #62, North Tahoe NV
    #76, and South Tahoe, whose NV-list rank is bogus; see B.5).
  - Out-of-state opponents are included.
  - Games against confirmed 8-man CA schools are excluded.
  - Games against placeholder opponents are hidden.
  - The list is sorted by the average of the two ratings.
- **National list.** Games where neither team is a California school and both
  teams are in the national pool: the top 350 non-CA teams by rating,
  recomputed every sweep (floor 66.02 today), rising to 500 from November 1
  (floor 62.15 today). The list is sorted by MIN rating. It shows the top 20
  on Fridays and the top 10 on other days, or fewer when fewer qualify.
- **Display.** State rank and national (editorial Top 100) rank stay on both
  lists, with a dash when absent. The default date and kickoff times are
  Pacific. The day a game belongs to stays its venue-local `date_local`.

### B.2 Crawl shape

| Metric | Value | Notes |
|---|---|---|
| Tracked teams | 1,406 | 1,052 CA list + 4 NIAA CA schools + 350 national pool; 1,556 from Nov 1 |
| Ranking pages per sweep | 102 (105 from Nov 1) | see breakdown below. Rehearsal (G Phase 7): 102 or 103, since OH page 2 is fetched when its page 1 ends within the provisional cut; 108 from Nov 1 |
| Schedule fetches per sweep | 1,406 (1,556 from Nov 1) | |
| Out-of-state enrichment per sweep | about 5 to 55, typically about 25 | see below |
| Crossover checks | about 20 to 40 per season in total, cached per school | about 0 to 5 per sweep; the first California-first run pays the whole season's backlog at once (39 in the rehearsal) |
| Requests per full sweep | about 1,535 (range 1,514 to 1,564); about 1,690 from Nov 1 | 1 buildId + ranking pages + schedules + enrichment. Rehearsal: 1,541 plus the one-time 39-check backlog (1,580); about 1,665 to 1,669 from Nov 1 |
| Full sweeps per week | 3 | unchanged |
| Daily patches per week | 7 | unchanged |

The 102 ranking pages break down as follows:

- 43 CA pages;
- 52 non-CA pages: page 1 for 49 slugs, plus page 2 for TX, FL and GA, which
  have 46, 39 and 36 teams above today's 350th rating;
- 4 national pages;
- NV pages 2 to 4, for the NIAA schools' and NV opponents' ratings.

At 500, TX and FL need a third page and OH a second (its #30,
Austintown-Fitch at 62.61, is above the 62.15 floor), which is where the
three extra November pages come from. (The rehearsal simulated November
with the 2026-09-24 ratings: 108 pages, with page 2 for FL, GA, IL, NC, OH,
PA and TX and page 3 for TX and FL.)

**Out-of-state enrichment** means one schedule fetch per out-of-state
opponent that is in neither scope, plus one ranking page per (state, page)
needed for its rating. Each opponent is refreshed at most weekly, for CA
games from ET-today minus 7 days onward. Enrichment is busiest in August and
tapers through October rather than reaching zero: the rehearsal projects
about 19 opponents plus 5 rating pages on Oct 8, falling to about 3 plus 1
by Nov 5, mostly the NIAA four's Nevada league opponents.

Daily patches, weekly volume and drain times are in section E; the totals are
in section D.

### B.3 California board games per season and per Friday

**Method.** The CA scoreboard page embeds a season calendar with a
`data-contest-count` per date. That calendar is the complete count of unique
CA contests. The scoreboard page itself is not: on Sep 18, Sep 24 and Sep 26
the page listed exactly the calendar's count, and on Sep 18 it contained
61 of 61 CA-list games that D1 knows about. On the other sampled dates the
page falls 28 to 55 contests short, which matches the Central Section tiles
it drops.

The CA volume is the calendar count times the qualifying share (games with
at least one CA-list team):

- **Fridays:** 0.934, measured on 7 Fridays with 2,542 listed contests. The
  Central Section's lower 0.852 share (it has more 8-man teams) is weighted
  in for its missing tiles.
- **Other days:** between 0.71 (measured on Thu Sep 24 and Sat Sep 26, only
  59 contests) and 0.91 (implied by the per-team method below).

**Independent per-team method.** Every sampled CA team plays exactly 10 dated
regular-season games: 18 of 18 in the stratified sample, and a 10.0 average
for the tracked top 100. So 1,052 x 10 team-games plus about 135 games
against an unlisted or out-of-state opponent, halved, gives about 5,330.

**Estimates, deduped by contest_id:**

| Slice | Estimated CA games |
|---|---|
| Regular season (Aug 13 to Nov 7) | about 5,250 (range 5,100 to 5,400): 5,110 to 5,300 by calendar, 5,330 per team |
| All Fridays | about 4,430 (84%) |
| In-season Friday (mean) | about 388 |
| Peak Friday (Oct 23) | about 435 (rehearsal: Oct 23 429; the season's peak is Aug 28 at 439) |
| Lightest in-season Friday (Aug 21) | about 256 (rehearsal 266) |
| In-season Thursday (mean) | about 40 to 51 (rehearsal 50.3) |
| In-season Saturday (mean) | about 19 to 24 (rehearsal 18.4) |
| All non-Friday dates | about 680 to 870 |
| CIF playoffs (mid-November to mid-December) | not measurable yet. A rough bracket-size estimate is 450 to 750 more games; re-measure from the scoreboard calendar once brackets post. |

What the 9 sampled scoreboard dates listed, with counts from the page and
ratios over the page's contests:

| Date | Unique contests on page | Calendar count | Qualifying | Both teams listed | vs out-of-state | Listed vs unlisted CA | Neither listed (8-man) |
|---|---|---|---|---|---|---|---|
| Fri Aug 21 | 232 | 274 | 225 | 211 | 13 | 1 | 7 |
| Fri Aug 28 | 407 | 456 | 391 | 368 | 22 | 1 | 16 |
| Fri Sep 4 | 365 | 409 | 347 | 329 | 18 | 0 | 18 |
| Fri Sep 11 | 392 | 436 | 368 | 357 | 9 | 2 | 24 |
| Fri Sep 18 | 419 | 419 | 392 | 379 | 8 | 5 | 27 |
| Thu Sep 24 | 26 | 26 | 20 | 19 | 0 | 1 | 6 |
| Fri Sep 25 (today) | 321 | 349 | 296 | 290 | 3 | 3 | 25 |
| Sat Sep 26 | 33 | 33 | 22 | 20 | 1 | 1 | 11 |
| Fri Oct 30 | 406 | 461 | 377 | 372 | 1 | 4 | 29 |
| **Total** | **2,601** | **2,863** | **2,438** | **2,345** | **75** | **18** | **163** |

### B.4 Out-of-state opponents

**How many.** On the 9 sampled dates, 75 of 2,438 qualifying CA games (3.1%)
were against out-of-state teams. They cluster in the non-league weeks: 22 on
Aug 28, 18 on Sep 4, then 1 to 3 per week in league play. Combining the
scoreboards with the full-season schedules in D1:

- **Games:** at least 95 in the season, best estimate 100 to 110, about 2% of
  CA games. The rehearsal counted 113 (2.2%) for CIF schools, plus 34
  involving the NIAA four, which the CA scoreboard sampled here omits: 147
  in all.
- **Distinct opponents:** at least 76, best estimate 80 to 90. The rehearsal
  counted 86 for CIF schools, 103 with the NIAA four's opponents.

They also cluster by program:

- The tracked top 100 play 4.4% of their games out of state (44 of 1,000
  team-games), mostly against national powers.
- The 18-team sample from ranks 110 to 1046 played none (0 of 180).
- Lower-ranked CA teams' opponents are mostly small border schools (Galena,
  Wooster, CIVICA, Ashland, Mazama, Yuma Catholic, Westwood).

**Who.** Of the 75 games on the sampled dates, the opponents' states were NV
35, AZ 11, HI 6, UT 6, OR 5, TX 4, FL 2, ID 2, AK 1, NM 1, PA 1 and CO 1.
Today's national config tracks 40 of the 63 distinct opponents seen. Under
the proposal:

- Only 15 are in the top-350 national pool: Bishop Gorman, Mountain Ridge,
  Chandler, Basha, Centennial AZ, Pinnacle, Valor Christian, American Fork,
  West UT, Mililani, Argyle, Westlake TX, Central FL, Jones FL and Roman
  Catholic.
- The remaining roughly 65 to 75 opponents a season need enrichment.

**Display data for an out-of-state opponent.**

| Source | Fields | Cost |
|---|---|---|
| The CA team's own schedule payload | name, city, state, mascot, team link, home or away | free (already fetched) |
| The opponent's own schedule payload | state rank (rankingsData type 1), record, league, division, association | 1 request per opponent |
| The opponent's state rankings page, page ceil(rank / 25) | rating (for the average sort) | 1 request per (state, page); Nevada's whole list is 4 pages and is fetched anyway |
| National Top 100 pages (already fetched) | national rank | free |

Example: North Valleys (Reno, NV) is untracked today. Its payload gives NV
#57, record 1-4, and league "4A Northern", and the NV list gives rating
19.21. With enrichment (the chosen option), every CA game gets two ratings
for the average sort.

**Fallback.** If an enrichment fetch fails, sort by the CA team's own rating
and show a dash for the opponent's rank and record.

**Stale-data hazard.** 765 teams in D1 still carry the `state_rank` and
`rating` from the last run that tracked them. Today these never display,
because both teams must be tracked. For example, Galena (NV) shows rank 15
from run 27, and Newman (LA) shows 28 from run 47. Once untracked opponents
appear on the CA list, the API must show their rank only when it was
refreshed by the serving run or a recent enrichment (G, Phase 4).

### B.5 Are any CA 11-man programs missing from the rankings list?

No rated 11-man program appears to be missing, but one program is
mis-tagged, and coverage of unlisted schools is partial.

1. **D1 sweep.** D1 has seen 394 California-located schools as opponents of
   the 1,760 tracked teams nationwide. All but 4 are in the 1,052-team list.
   Those 4 (Truckee, North Tahoe, South Tahoe, Needles) belong to Nevada's
   association (NIAA). The Nevada list carries them with stateCode CA and
   teamSize 11, and the "treat as California" decision covers them.
2. **Scoreboard sweep (9 dates, 2,601 contests).**
   - 163 contests had neither team in the list. They involve about 105
     distinct unlisted CA-located schools, the CA 8-man field (Branson,
     Laguna Blanca, Hayfork, Trona, Calistoga, Tulelake and others).
   - 18 contests paired a listed team with an unlisted CA school (0.7% of
     qualifying games). The listed side is usually bottom-tier (most ranked
     790 or lower), with exceptions such as Kerman #130 and McFarland #602.
3. **Payload checks of unlisted CA schools.**
   - 8 of the 9 checked are teamSize 8 and play in 8-man leagues or
     divisions: Sierra (Tollhouse), Delta (Clarksburg), Florin, Foresthill,
     Mira Loma, Encina, Valley (Sacramento), Elsie Allen. Most carry a rank
     on MaxPreps' separate 8-man lists (Florin is #83 in California's
     `?teamsize=8` list), but not all: Sierra ("8-Man Freelance") had an
     empty rankingsData on 2026-09-25.
   - The ninth is the exception. **Central West (Fresno)** is tagged teamSize
     8, has no league and no ranking, and sits in Central Section
     **Division V**, an 11-man division. It plays an 11-man schedule: Dos
     Palos, Washington Union, Roosevelt, Caruthers, Kerman, Madera South,
     Sanger West, Fresno.
   - So a school can be missing from the 11-man list because MaxPreps tags
     it 8-man, not because it is unrated. The chosen crossover rule keeps its
     roughly 9 games. It excludes a game only when the opponent's payload
     shows an 8-man league or division.
4. **Coverage limit.** Only 9 of the roughly 105 unlisted CA schools were
   checked. Crossover games only arise with schools that play listed teams.
   On the sampled dates, 11 such schools remain unchecked: East Valley, New
   Designs University Park, Sherman Oaks CES, TEACH Tech Charter, Valley
   Oaks Charter, Julian, Maricopa, Borrego Springs, River Springs Charter,
   Pinewood and South Fork. Most are known 8-man programs.
   - In production the crossover check turns this into a continuous audit.
     Every unlisted CA opponent of a listed team is checked once per season,
     and any one sitting in an 11-man division is logged.
   - Games between two unlisted schools are 8-man in every case checked. A
     pair of mis-tagged 11-man schools playing each other would still be
     invisible, and nothing short of crawling unlisted schools would find it.
5. **Rank quirk.** South Tahoe appears in Nevada's 79-team list at rank #597.
   The California list's ranks run 1 to 1,053 with exactly one gap, at 597.
   MaxPreps ranks South Tahoe inside the California ordering but lists it
   under Nevada. Displaying list ranks blindly would show "NV #597". Guard:
   show a dash when a school from another state carries a rank above the
   list's totalCount. The guard must not apply to home-state rows: because
   of the gap, California's last team (Shandon) is legitimately #1,053 of
   1,052 (corrected 2026-09-25 in Phase 1; the first draft of this guard
   would have blanked it).
6. **Cannot be checked cheaply.** The per-section 8-man ranking pages linked
   from the CA payload return 404 on both the data route and the HTML page.
7. **Undated games are invisible.** MaxPreps gives a contest whose date is
   not set the kickoff 1900-01-01 with c[28] "Date is TBA.", and
   `parseSchedule` skips it (counted as `tbaSkips` since Phase 1). Some are
   stale leftovers of a game dated in a separate contest (Vista del Lago's
   is). A null kickoff would be skipped the same way (`tbdSkips`), but no
   payload has shown one. Such a game cannot be bucketed by date and appears
   only once MaxPreps sets a date. This matters most for newly added and
   playoff games. Contests with a known date but a T00:00:00 time are stored
   and shown. (Corrected 2026-09-25 in Phase 1: this item first described
   the null form only.)

### B.6 Other CA data facts relevant to the build

- **Filter fields come free with every CA schedule fetch**
  (`pageProps.teamContext.data`). In the 18-team sample:
  - `sectionName`: 18 of 18 teams, with 7 of the 10 CIF sections
    represented (the rankings footer and the scoreboard list all 10);
  - `sectionDivisionName`: 13 of 18 (blank for four Central Coast Section
    teams and one Southern Section team so far this season);
  - `leagueName`: 18 of 18;
  - `teamSize`: 18 of 18.
- **Scheduling mix.** Friday carries about 81% to 86% of CA team-games,
  Thursday about 10% to 14%, and Saturday most of the rest.
- **The scoreboard is not a safe primary data source.** It drops most
  Central Section games on most dates. Its calendar is a good one-request
  completeness check per date.

## C. Non-CA candidate pool analysis

### C.1 Method

**Truth list.** For each of the 56 season dates with non-CA board games
(3,262 games), the truth list is the current board's non-CA games, sorted by
matchup_score (MIN) descending, then kickoff_est, then contest_id, and cut at
20 on Fridays and 10 on other days. That makes 552 truth slots. 20 dates have
fewer games than N, including 4 Fridays: Aug 7, Aug 14, Nov 13 and Nov 20.
Stored matchup_score equals MIN of the two ratings on every row, and no ties
straddle a cutoff.

**Exactness test.** A pool reproduces a date exactly when every truth game has
both teams in the pool. Filtering by pool keeps the order, so the pool's top
N then equals the truth list. Slot recall is the share of truth games whose
teams are both in the pool.

### C.2 Accuracy versus pool size

| Pool | Non-CA teams | Ranking pages | Exact dates (of 56) | Fridays (of 16) | In-season Fridays (of 11) | Thu+Sat (of 30) | Slot recall |
|---|---|---|---|---|---|---|---|
| Top 5 per state | 245 | 53 | 2 | 0 | 0 | 1 | 21.6% |
| Top 10 per state | 490 | 53 | 3 | 0 | 0 | 1 | 47.8% |
| Top 15 per state | 730 | 53 | 3 | 0 | 0 | 1 | 63.6% |
| Top 20 per state | 969 | 53 | 9 | 2 | 1 | 3 | 74.6% |
| Top 30 per state | 1,449 | 101 | 28 | 9 | 5 | 12 | 90.4% |
| Top 30, but TX/FL/GA top 50 (*) | 1,509 | 101 | 41 | 16 | 11 | 16 | 95.7% |
| Today's pool (top 30, TX/FL/GA top 100) | 1,659 | 107 | 56 | 16 | 11 | 30 | 100% |
| National editorial Top 100 only | 89 | 4 | 1 | 0 | 0 | 0 | 13.4% |
| Rating >= 75 | 159 | 53 | 0 | 0 | 0 | 0 | 27.9% |
| Rating >= 70 | 280 | 56 | 7 | 6 | 6 | 0 | 53.1% |
| Top 300 by rating (floor 69.66) | 300 | 56 | 11 | 9 | 9 | 0 | 55.6% |
| Rating >= 68 | 334 | 56 | 13 | 11 | 11 | 0 | 58.9% |
| **Top 350 by rating (floor 66.02)** | **350** | **56** | **13** | **11** | **11** | **0** | **59.6%** |
| Rating >= 65 | 392 | 56 | 13 | 11 | 11 | 0 | 62.9% |
| Top 400 by rating (floor 64.65) | 400 | 56 | 14 | 11 | 11 | 1 | 63.4% |
| Top 450 by rating (floor 63.54) | 450 | 56 | 16 | 11 | 11 | 1 | 67.4% |
| **Top 500 by rating (floor 62.15)** | **500+** | **59** | **19** | **12** | **11** | **3** | **71.4%** |
| Rating >= 60 | 542+ | 60 | 19 | 12 | 11 | 3 | 73.4% |
| Rating >= 55 | 847+ | 74+ | 29 | 12 | 11 | 13 | 84.4% |
| Rating >= 50 | 1,176+ | 88+ | 39 | 12 | 11 | 21 | 92.0% |
| Top 5 per state or rating >= 65 | 486 | | 15 | 11 | 11 | 1 | 66.1% |
| Top 10 per state or rating >= 60 | 762+ | | 25 | 12 | 11 | 8 | 78.8% |
| Oracle, all dates (hindsight lower bound) | 543 | | 56 | 16 | 11 | 30 | 100% |
| Oracle, Fridays only | 302 | | 17 | 16 | 11 | 0 | 61.1% |

Notes on the table:

- **Ranking pages** include the 4 national pages.
- **"+" marks a lower bound.** At floors below about 62.6, some states' counts
  run past today's cutoffs (OH first, then IL, TX and 18 more), so the true
  pool is larger. Every pool at 65 or above is exact, because no non-CA
  state's cutoff team is rated 65 or higher.
- **(*) "Top 40/50 per state" is not a true per-state cut.** Today's data only
  goes past #30 in TX, FL and GA, so that row really means "TX/FL/GA deeper,
  others 30". A literal top 50 in every state would be about 2,409 non-CA
  teams, and a literal top 100 about 4,809.
- **The national Top 100 fails** because it is an editorial list of 89 non-CA
  powers. They rarely play each other midweek, and it covers only 20.5% of
  in-season Friday slots.

### C.3 Why Fridays are easy and Thursdays and Saturdays are not

- **Fridays.** The 20th-best in-season Friday game scores between 69.37 and
  72.91. The highest rating any untracked non-CA team can have is 62.61 (OH
  #30, Austintown-Fitch), because ranks follow ratings with 0 violations
  across all 1,760 tracked teams. So on in-season Fridays, no game involving
  an untracked team can reach the top 20. The truth lists are complete
  against the whole country, not just the current pool, and the Friday
  oracle needs only 302 teams. Nov 6, a 66-game Friday, is also provably
  complete (its 20th is 62.88).
- **Thursdays and Saturdays.** The 10th-best score is at or below 62.61 on 22
  of 30 dates, and 6 more dates have fewer than 10 games. Even today's
  1,659-team pool therefore cannot prove its Thursday or Saturday list is the
  national top 10, because unranked teams could beat it. Reproducing those
  lists needs the whole current pool, and a truly exact list would need
  depth past today's cutoffs.
- **Sun to Wed.** These days have 0 to 8 non-CA board games even today.

The proof has limits. It relies on ranks following ratings below each cutoff,
it cannot bound Alaska (not scraped) or schools in no state list, and it
holds for today's ratings only.

### C.4 Recommendation: top 350 non-CA teams by rating, 500 from November 1

This was chosen during Q&A.

- **Reproduces every in-season Friday top 20 exactly**, 11 of 11, with 0 of
  220 games missed, and those lists are provably complete. The weakest team
  in any in-season Friday top 20 is rated 69.37 (Archer GA, Sep 25). Today's
  350th team is at 66.02, a 3.35-point margin. Live ratings also have a
  natural gap between about 67.2 and 69.1, so the cut is not sitting on a
  crowded band.
- **A fixed size rather than a fixed floor.** Ratings drift week to week.
  Stale August values still in D1 show teams rated 81 to 86 (Liberty Center
  OH 86.3, Kirtland OH 83.5, Byron IL 81.1) that now rank outside their
  state's top 30, so they are rated at most 62.6 today. A fixed count keeps
  the fetch cost constant as the scale moves. Log the implied floor each
  sweep so drift is visible.
- **Cost.** 350 schedules plus 52 non-CA ranking pages, against 1,659
  schedules and 103 non-CA ranking pages today.
- **What it gives up.** Thursday and Saturday lists keep 89 of 259 truth
  slots (34%). In-season they show 0 to 7 games (the rehearsal has none on
  Thursday Oct 22), which becomes the "Top
  games" list. At 500 this rises to 53% of slots.
- **November.** Widening to 500 (floor 62.15 today) makes Nov 6 exact, for
  about +150 schedules and +3 ranking pages per sweep. 450 would not be
  enough: Bentonville West (63.0) and Holy Cross (62.9) sit below its 63.54
  floor.

### C.5 Top-20 Friday games the recommended pool misses

**In-season Fridays (Aug 21 to Oct 30).** None.

**Fridays outside that window, at 350:**

- **Aug 7** (2-game truth list). Misses both. Hawaii opened early:
  Campbell at Waipahu (HI #6, 63.0); Farrington (HI #19) at Kamehameha
  Kapalama (HI #5, 63.5).
- **Aug 14** (14-game truth list). Misses 10. These are Utah, Nevada and
  Hawaii openers involving teams rated 38.7 to 65.9, for example Arbor View
  (NV #3, 65.9) at West (UT #13), and Ridgeline (UT #16) at Morgan (UT #17).
- **Nov 6** (66 games). Misses 9 of 20 (slots 12 to 20). Each involves one
  team rated 62.9 to 65.5:
  - Conway at Bryant (AR #4, 65.5);
  - North Cobb at Marietta (GA #38, 65.5);
  - Williams Field (AZ #16, 65.3) at Mesa;
  - Peachtree Ridge (GA #41, 64.5) at Brookwood;
  - Parkview (GA #42, 64.5) at North Gwinnett;
  - Higley (AZ #17, 63.8) at Brophy;
  - Mount St. Joseph (MD #8, 63.6) at Calvert Hall;
  - Bentonville West (AR #5, 63.0) at Bentonville;
  - Holy Cross (LA #17, 62.9) at Brother Martin.

  The November widening to 500 recovers all nine.
- **Nov 13** (14 games). Misses 13, even at 500: CT and DE regular-season
  finales between teams rated 28 to 60.
- **Nov 20** (1 game). Misses Pomperaug (CT #29) at Notre Dame Prep (CT #22).

**What the thin November Fridays mean.** They are thin because playoff
contests are not scheduled yet. Once brackets post, playoff games between
strong teams should dominate those lists. That cannot be verified until
November.

**For comparison: today's shape without TX/FL/GA depth.** Top 30 per state
misses 9 in-season Friday games, every one involving a TX, FL or GA team
ranked 31 to 39:

- Hawthorne (FL #34) at Bishop Moore (FL #35), Aug 21;
- Cedar Park (TX #31) at Midway (TX #32), Sep 11;
- Lone Star at Melissa (TX #35), Sep 25;
- Carrollton at Archer (GA #34), Sep 25;
- Lovejoy (TX #33) at Argyle, Oct 9;
- North Shore at Summer Creek (TX #34), Oct 9;
- DeLand at Mainland (FL #36), Oct 23;
- Pleasant Grove (TX #39) at Carthage, Oct 23;
- St. Augustine (FL #32) at Mandarin, Oct 30.

That is why a rating-based pool beats a per-state cut.

## D. Delta table

Current values are measured. Proposed values use every decision above, for a
regular in-season week; November adds about +150 schedules and +3 pages per
sweep. The per-date board rows use the calendar method (5,206 CA games),
which is the low side of the season range; the season row uses the midpoint
of both methods.

| Metric | Current | Proposed | Absolute | Percent |
|---|---|---|---|---|
| Tracked teams | 1,760 | 1,406 | -354 | -20.1% |
| Ranking pages per sweep | 111 | 102 (103 when OH page 2 is fetched, as in the rehearsal) | -9 | -8.1% |
| Schedule fetches per sweep | 1,760 | 1,406 | -354 | -20.1% |
| Out-of-state enrichment per sweep | 0 | about 25 (5 to 55) | about +25 | new |
| Requests per full sweep | 1,872 | about 1,535 | about -337 | about -18.0% |
| Full sweep drain | 9 ticks, 7.7 min | about 10 ticks (6.3 min of fetching plus added phases), about 9 to 10 min; the rehearsal took 11 (9 with nothing to enrich) | about +1 tick | about +5% to +30% |
| Full sweeps per week | 3 | 3 | 0 | 0% |
| Daily patches per week | 7 | 7 | 0 | 0% |
| Median daily patch | 675 | about 100 (Wed, Thu and Sat are large, at about 700 to 1,065; Friday is about 40 to 125 with the approved FRI 12 UTC sweep, about 760 to 1,070 before it; 80 to 90 before the THU sweep moved after the Thursday patch on 2026-10-08) | about -575 | about -85% |
| Peak daily patch | 1,608 | about 1,065 (Thursday, since 2026-10-08; Wednesday about 1,020; Friday's 1,070 before the FRI 12 UTC sweep) | about -545 | about -34% |
| Thursday 14 UTC patch | 693.5 median, 862 max | about 760 to 1,065: no freshness skip since the THU sweep moved after it on 2026-10-08 (near zero with the skip before) | about +70 to +370 | about +10% to +54% |
| Thursday look-ahead set (before the skip) | 693.5 median | about 760 to 1,065 teams | about +70 to +370 | about +10% to +54% |
| Patch pages per week | 4,617 to 5,714 (mean 5,338) | about 2,400 to 3,300 since the THU move (1,650 to 2,260 before it; 2,300 to 3,250 before the FRI 12 UTC sweep) | about -2,490 at the midpoint | about -47% |
| Requests per week | 10,240 to 11,337 (mean 10,961) | about 7,000 to 7,900 since the THU move (6,200 to 6,900 before it; 6,900 to 7,900 before the FRI 12 UTC sweep) | about -3,510 at the midpoint | about -32% |
| Board games per regular season | 3,554 | about 5,600 (about 5,250 CA + 340 national) | about +2,040 | about +57% |
| Board games, all Fridays | 2,910 over 16 dates (mean 181.9) | about 4,680 over 14 dates (mean 334) | about +1,770 | about +61% |
| Board games, in-season Friday mean | 254.9 | about 408 | about +153 | about +60% |
| Board games, peak Friday | 334 | about 455 | about +121 | about +36% |
| Board games, non-Fridays | 644 over 40 dates (mean 16.1) | about 870 over 34 dates (mean 25.6) | about +225 | about +35% |
| Thursday mean (dates with games) | 21.0 | about 40 (in-season about 49; rehearsal 50.3 for California alone, 53.6 with the national list) | about +19 | about +90% |
| Saturday mean (dates with games) | 20.5 | about 24 (in-season about 26) | about +3 | about +15% |
| National-scope games per season | 3,554 (the whole board) | 340 (246 on Fridays, 94 on other days) | about -3,210 | about -90% |
| D1 teams rows | 7,845 | about 8,550 (8,609 after the rehearsal's first run) | about +700 | about +9% |
| D1 games rows (end of regular season) | 18,195 | about 22,600 | about +4,400 | about +24% |
| D1 size | 11.6 MB | about 13.7 MB (about 14.7 MB per the rehearsal, +3 MB after one run) | about +2.1 MB | about +18% |
| D1 rows written per full sweep (base rows, excluding index rows) | about 66,600 | about 55,000 | about -11,600 | about -18% |

## E. Operational impact

### E.1 Throughput model

Every tick claims at most 250 queue items (`BATCH_LIMIT`) and fetches them
through the Fetcher DO with 6 workers. Run 68 shows a 250-item batch settling
in under about 28 s, even with a second overlapping invocation. Throughput is
therefore bounded by cron cadence (one tick per minute, so about 243 to 250
items per minute observed), not by the DO or MaxPreps latency. Each two-hour
window has about 120 ticks, or about 30,000 items of capacity.

Cron jitter is real: recent patches start at 14:01 to 14:03 UTC, and run 68
had two invocations 19 ms apart. The claim-ownership fences in `engine.ts`
already handle that overlap.

### E.2 Can each window drain?

| Window (UTC) | Current load | Proposed load | Ticks needed (proposed) | Ticks spare of about 120 |
|---|---|---|---|---|
| MON 3-4 (Sun night ET) | 1,872 | about 1,535 (1,690 in November) | about 10 (7 fetch ticks plus about 3 phase boundaries) | about 110 |
| THU 19-20 (Thu 12 PM PDT, 11 AM PST; 11-12 from 868d569 to 2026-10-08, 9-10 before) | 1,872 | same | same | about 110 |
| FRI 12-13 (Fri about 8am ET, 5am PT; 3-4 UTC, Thu 11pm ET, until the Phase 7 deploy) | 1,872 | same | same | about 110 |
| Daily 14-15 | 21 to 1,608 | near 0 to about 1,065 (Thursday's whole look-ahead since the THU sweep moved after it on 2026-10-08; 1,070 before the FRI 12 UTC sweep); worst case about 1,270 if the skip rules are ever disabled | at most 6 | about 114 |

Every window drains with more than 100 ticks to spare, and none needs a batch
size change.

The new run phases each cost a tick boundary: adaptive ranking pages,
out-of-state enrichment, and rating pages for enriched opponents. So a full
sweep takes about 10 ticks instead of 9. The THU 19-20 sweep finishes by about
19:12, three hours after the daily window closes and about 7 hours before
Thursday-night kickoffs in California (7 PM PDT is 02:00 UTC Friday). From
2026-10-01 to 2026-10-08 it ran at 11-12 UTC and finished by about 11:12, before
the 14 UTC patch.

### E.3 Daily patch look-ahead with all CA teams playing Friday

**How it was simulated.** The patch seeding rule in `engine.ts` was
re-implemented; the rebuild reproduces run 68 exactly. It then ran against
the proposed board:

- every CA game is visible;
- the national list shows its displayed top N;
- CA team sets for the week of Sep 21 come from the actual scoreboards;
- the heavy week uses Oct 22 to 24 volumes (Thu about 46, Fri about 435, Sat
  about 22 CA games).

Figures are pages (teams). "Lean" means records only for displayed
games, "6h skip" means skipping teams a full sweep fetched within 6 hours, and
"record skip" means skipping a record refresh when the team was already
refreshed after its game (kickoff plus about 6 hours).

| Patch day | Light week, all decisions | Heavy week, all decisions | Heavy week, lean + 6h skip only | Heavy week, current rule | Current median |
|---|---|---|---|---|---|
| Monday | about 10 | about 10 | about 50 | about 60 | 72 |
| Tuesday | about 45 | about 90 | about 90 | about 90 | 63 |
| Wednesday | about 705 | about 1,020 | about 1,020 | about 1,010 | 654 |
| **Thursday** | **about 10 (look-ahead set about 760)** | **about 10 (look-ahead set about 1,065)** | **about 10** | **about 1,065** | **693.5** |
| Friday | about 760 (about 40 to 125 after the approved FRI 12 UTC sweep) | about 1,070 (about 40 to 125 after it) | about 1,070 | about 1,080 | 748 |
| Saturday | about 720 | about 960 | about 1,050 | about 1,270 | 1,536 |
| Sunday | about 80 | about 90 | about 960 | about 1,170 | 1,379 |
| Week | about 2,330 (about 1,650 after the FRI 12 UTC sweep) | about 3,250 (about 2,260 after it) | about 4,250 | about 5,745 | 5,338 (mean) |

**Thursday 14 UTC.** With all CA teams playing Friday, the look-ahead covers
ET Thursday, Friday and Saturday. In a heavy week that is about 1,000 CA-side
teams (every CA team with a game those days plus their out-of-state
opponents) and about 66 national teams: about 1,065 in total, against 693.5
median and 862 max today. The THU 11 UTC full sweep fetched all of them
about 3 hours earlier, so the 6-hour freshness skip leaves only a handful: new
opponents, anything that sweep failed on, and a structural residue of
unlisted CA opponents no sweep refetches and enriched out-of-state opponents
between their 6-day refreshes (1 to 8 teams in the rehearsal's dry run). If the Thursday sweep ever fails,
the skip does not apply and the patch fetches the full 1,065. That drains in
about 5 ticks, so the window has room for this fallback.

**Changed 2026-10-08:** the THU sweep moved to 19-20 UTC (E.7), after this
patch, so the fallback above is now every Thursday: the patch fetches its
whole look-ahead set, about 760 (light week) to 1,065 (heavy week) pages in
about 5 ticks. On 2026-10-08 that set was 1,024 teams (run 91 skipped 1,020
of them, fetched by the 11 UTC sweep); the Wednesday patch before it, run 89,
fetched 956 pages in 3.5 minutes. The Thursday column above becomes about 760
and about 1,065, and the Week row about 2,400 (light) and about 3,300 (heavy)
after the FRI 12 UTC sweep. The Thursday patch is not wasted: it refreshes
Wednesday's records and hides ghosts about 5 hours before the sweep would.

**Where the remaining patch volume sits.**

- **Wednesday and Friday** carry the look-ahead ghost check for every CA
  Friday game. Wednesday is the first check after the Monday sweep, and
  Friday re-checks on game day.
- **Saturday** is the first record refresh for Friday players.
- **Sunday and Monday** nearly vanish: Friday and Saturday players were
  already refreshed after their games.
- **Record-skip threshold.** The threshold must be about kickoff plus 6
  hours, not 12 (the figure first floated in Q&A). A 7:30 PM PT Friday
  kickoff is 02:30 UTC Saturday, and the Saturday patch runs at about 14:01
  UTC, 11.5 hours later. A 12-hour rule would never skip those teams on
  Sunday.
- **Late score corrections** made after the Saturday refresh wait for the
  MON 3 UTC sweep.

### E.4 D1 growth

**Rows.**

- **Games.** About +4,400 rows for the rest of this season: CA contests not
  yet stored, since D1 already holds the roughly 1,000 involving CA-list
  teams. Playoffs will add several hundred more. The table ends the regular
  season at about 22,600 rows.
- **Teams.** About +700 rows: 662 CA list schools not yet in D1, plus about
  25 to 40 unlisted and out-of-state opponents. That makes about 8,550. The
  rehearsal's first run added 764 (662, 49 new opponents and 53 rows seen
  only on rankings lists), making 8,609.
- **No cleanup needed.** The board filters by run, so no pruning is
  required. Rows of non-CA teams that leave the pool simply stop advancing
  last_seen_run.
- **Queue.** The queue peaks at about 1,550 rows during a sweep, against
  1,871 today.

**Size.** At a measured 421 bytes per games row and 364 bytes per teams row
(indexes included), the database grows about +2.1 MB, to about 13.7 MB (the
rehearsal measured about +3 MB packed after one run, about 14.7 MB). The
D1 limit is 10 GB per database, and 5 GB of account storage is included on
Workers Paid.

**Writes per sweep, counted from today's data:**

| Write | Rows today |
|---|---|
| Game upserts (9.4 per payload) | 16,529 |
| Team-seen upserts (10.4 per payload) | 18,217 |
| Record updates | 1,760 |
| Ranking upserts | 1,860 |
| Queue writes (4 per item) | 7,484 |
| Finalize matchup_score updates | 12,962 |
| natl_rank resets | 7,745 |
| **Total (base rows)** | **about 66,600** |

That is about 107,000 counting index rows. The proposal comes to about
55,000 base rows (about 89,000 with indexes), about -18%. The resets touched
every team with an old natl_run, even ones already NULL; the `WHERE natl_rank
IS NOT NULL` guard, shipped in b1c9fe7, saves about 7,700 writes per sweep.

Monthly totals sit far inside Workers Paid's included 50 million rows written
and 25 billion rows read. D1 reported 113,804 rows written and 3.9 million
read in the last 24 hours.

### E.5 Platform limits

Checked against Cloudflare's docs on 2026-09-25:

| Limit | Value | Proposed use per tick |
|---|---|---|
| Subrequests per invocation (Workers Paid default) | 10,000 | about 250 DO fetches plus about 140 D1 batch calls |
| CPU time per invocation | 30 s by default; configurable up to 5 min, and up to 15 min for Cron Trigger invocations | small: the work is I/O-bound (a batch takes under 30 s of wall time), mostly JSON parsing of about 250 payloads |
| Durable Object soft limit | about 1,000 requests/s | about 9 to 17 requests/s at the burst peak |
| D1 database size | 10 GB | about 14 MB |

None of these binds. The batch size stays at 250, so per-tick work is
unchanged. Only the number of ticks per window changes, and every window has
more than 100 spare.

### E.6 MaxPreps blocking risk

- **Volume goes down.** The proposal makes about 32% fewer requests a week
  and about 18% fewer per sweep.
- **Burst shape is unchanged.** It is still 6 concurrent fetches per tick,
  with occasional overlapping ticks. The observed burst peak was about 16.5
  req/s for under 30 s.
- **Routes are the same.** Rankings data routes, team schedule data routes,
  and buildId HTML are all in use today. The scoreboard, game pages and the
  8-man division pages used for this report are not needed in production.
- **The new traffic pattern is concentrated CA fetching.** About 700 to
  1,070 CA schedule fetches go out on Wednesday, Friday and Saturday
  mornings, plus the three sweeps. Each is a few minutes of 250-per-minute
  bursts.
- **Residual risk: one egress location.** Every request leaves from a single
  Fetcher DO pinned with `locationHint: "enam"`. MaxPreps already 403s other
  Cloudflare egress (2026-08-11/12). If it ever rate-limits that location,
  the whole crawl fails together.
- **Residual risk: no backoff on 403/429.** Failed items simply retry up to 3
  times, which burns requests against a server that is refusing them. G,
  Phase 3, adds a circuit breaker.
- **Mitigations that already exist:** failed runs keep the previous board,
  and buildId recovery handles MaxPreps deploys.

### E.7 Ranking freshness on Thursdays

**Revised 2026-10-08: the THU window now runs 19-20 UTC.** 868d569's move to
11-12 UTC rested on the stamps being UTC, and they are Pacific. Both THU
11 UTC sweeps read the previous publish, and only the Friday sweep read
Thursday's:

| Run | Started (UTC) | CA list it read |
|---|---|---|
| 80 (THU) | 2026-10-01 11:00 | 2026-09-27T09:17:49 |
| 82 (FRI) | 2026-10-02 12:01 | 2026-10-01T09:09:43 |
| 90 (THU) | 2026-10-08 11:01 | 2026-10-04T09:31:42 |
| 92 (manual) | 2026-10-08 17:09 | 2026-10-08T09:29:37 |

Read as UTC, run 80 and run 90 would have seen the 09:09 and 09:29 stamps
about 1.5 to 2 hours after they were written. Read as Pacific, both publishes
landed at about 16:10 to 16:30 UTC, after those sweeps, and run 92 read
the 2026-10-08 list about 40 minutes after its stamp. The five in-season
stamps (Sundays 2026-09-27 and 2026-10-04, Thursdays 2026-09-24, 2026-10-01
and 2026-10-08) fall between 09:09 and 09:32 Pacific. THU 19 UTC is 12:00
PDT and, from November 1, 11:00 PST, so the sweep reads an on-time publish
with about 2.5 hours of margin now and about 1.5 hours in the winter. 18-19
UTC was proposed first and rejected: from November 1 its margin would be
about 30 minutes, against an unmeasured delay between a stamp and the list
being served (run 92's first look found it within about 40 minutes). A
late publish, like the preseason 2026-08-06 one, is still read only by the
FRI 12-13 UTC sweep. The sweep now runs after the day's 14 UTC patch (E.3)
and still finishes about 7 hours before Thursday-night kickoffs.

**Resolved in 868d569 (superseded above):** the THU window ran 11-12 UTC
from then until 2026-10-08. The analysis below is kept as the reason.

The THU 9-10 UTC sweep reads rankings before MaxPreps' Thursday publish. The
live CA list's lastUpdated reads 2026-09-24T09:16. Run 65 (Thursday 09:01
UTC) stored four CA teams that the FRI 3 UTC run 67 then dropped past #100:

| Team | Rank in run 65 | Rank today |
|---|---|---|
| Villa Park | #77 | #101 |
| Simi Valley | #86 | #109 |
| Carson | #99 | #123 |
| Laguna Beach | #95 | #107 |

The cron comment already expects the Friday sweep to catch "Thursday's
rankings rerun". The consequence for the CA list is small: Thursday-night
games sort by the previous publish's ratings for about 18 hours. The options
at the time were to start the THU window later or to accept the lag, and
868d569 moved it to 11-12 UTC rather than 10. On 2026-09-24 the publish
landed between 09:16 and 09:29 UTC (the rankings fixtures' lastUpdated), so
there is margin even if it lands an hour later in UTC after DST ends on
November 1. 11 UTC is about 7am ET and 4am PT now, 6am ET and 3am PT after
November 1. Whether the FRI 3-4 UTC sweep's "rankings rerun" role still
holds is G, Phase 3 item 10.

## F. Frontend implications (options only)

Chosen baseline: **two tabs, California and National**, with California as
the default.

**Tab bar and date strip**

1. Date strip counts follow the active tab. Alternative: show both counts
   stacked, as "CA 388 / N 20".
2. "Today" is the Pacific date, and kickoffs display in PT, as "Fri 7:00 PM
   PT". A national game in the East then reads "Fri 4:00 PM PT". Consider a
   small local-time hint on national cards.
3. Persist the active tab, date and filters in the URL
   (`?tab=ca&date=2026-10-23&section=southern`) so a slate can be shared.

**California tab (about 390 games on a typical Friday, 40 to 50 on Thursday,
about 25 on Saturday)**

1. **Density.**
   - (a) Today's card layout: about 110 px each, which is a long scroll at
     400 cards.
   - (b) Compact two-line rows: away/home names, records, ranks, kickoff and
     average badge. About 3 times denser.
   - (c) A featured block of the top 10 by average in cards, then compact
     rows for the rest.
2. **Grouping.** (a) One flat list sorted by average rating. (b) Section
   headers when "All sections" is selected, sorted by average within each.
   (c) Group by kickoff hour.
3. **Filters (all chosen).**
   - Section chips replace today's state chips: 10 CIF sections plus
     "NIAA", with counts.
   - A division select scoped to the chosen section. Division is blank for
     some teams early in the season (all Central Coast Section teams in the
     sample), so include an "Unassigned" bucket.
   - A league select scoped to the section.
   - A type-ahead team search that matches either side and jumps to or
     highlights the game.
   - Everything filters client side. At most about 460 rows per date with
     joined team fields is a small payload.
4. **Badges.**
   - An "OOS" tag on out-of-state opponents, with their state rank shown as
     "#57 NV".
   - An "NIAA" tag for the four Nevada-association schools.
   - The average rating as the sort badge, with the MIN available on hover
     or in a detail view.
5. **Rendering.** Render the first 60 to 100 rows and add "show more", or use
   `content-visibility: auto` on rows. Mascot images are already lazy-loaded.
6. **Empty states.** Distinguish "no CA games on this date" from "filters hid
   everything".

**National tab (20 or fewer)**

1. A numbered list, 1 to 20, labelled "Top games". Mon-Wed and most Thursday
   or Saturday dates show 0 to 7 entries. Consider a one-line note such as
   "Only games between the nation's top 350 rated teams outside California
   qualify."
2. State chips are not needed for 20 rows. A small state tag on each card is
   enough.
3. The MIN matchup score badge stays as today.

**Shared**

1. Keep the "state rank / national rank" line with a dash when absent.
   Guard stale and bogus ranks (B.4 stale data, B.5 item 5).
2. Optional helpers for the Instagram workflow, out of scope unless wanted:
   copy a game line as text, or export the day's top N as an image.

## G. Phased implementation plan

Every remote step is gated: nothing is deployed, migrated, or written remotely
without explicit approval, and remote D1 changes are shown as exact SQL with a
SELECT preview first. The decisions are captured above (the F layout
choices were settled on 2026-09-26 from local mockups). The Friday sweep
move the Phase 3 cron review (item 10) recommended, FRI 3-4 UTC to FRI
12-13 UTC, was approved on 2026-09-26 and ships with the Phase 7 deploy.
The H.1 playoff follow-ups are still open.

**Phase 1: parsers and config (pure code, fixture-tested, no behavior
change).**

- Rankings rows: keep `stateCode` (physical state) and `teamSize`.
- Rankings cutoff and pages: drop `CUTOFF_OVERRIDES.ca = 100` and take every
  row of every page, with pages computed from the list's `totalCount` (1,052
  today, 43 pages).
  - Do not use a rank cutoff equal to totalCount. The list's ranks run to
    1,053 because rank 597 is missing (South Tahoe), so `rank > cutoff` would
    silently drop the last team.
- Schedule payloads: parse `teamContext.data` (sectionName,
  sectionDivisionName, stateDivisionName, leagueName, teamSize) and
  `teamContext.rankingsData` (type 1 = state rank) for enrichment and
  crossover checks.
- Filters (both shipped early, in b1c9fe7):
  - placeholder opponents: a team whose name is "Tournament Opponent",
    "Varsity Opponent" or "Non Varsity Opponent" (case and spacing aside),
    whose name is empty, or whose school id is empty or all zeros. A blank
    state does not make a team a placeholder (the stand-ins' blank "  "
    state is not what catches them; their name is);
  - kickoffs outside the season window, since `KICKOFF_RE` accepts
    1900-01-01 placeholders and 2025 contests today (since Phase 1 the
    1900-01-01 "Date is TBA" contests are counted apart as undated; see
    B.5 item 7).
- Rank sanity guard for the South Tahoe case: a rank above totalCount is not
  displayed when the school is from another state (B.5 item 5; home-state
  rows past totalCount, such as Shandon's #1,053, keep their rank).
- Timezone fallback: `tzForVenue` falls back to America/New_York for unknown
  home states (placeholder, foreign, blank). A CA-area game would then be 3
  hours off. Fall back to the CA team's own zone instead.
- Undated kickoffs: contests MaxPreps has not dated (the observed
  1900-01-01 "Date is TBA" form, or a null kickoff) stay skipped, since they
  cannot be bucketed on a day. Log a per-run count of skipped CA contests,
  so playoff games waiting on a date are visible (built as raw per-tick
  counts in Phase 1; the distinct per-run count is Phase 3 item 9; see B.5
  item 7).
- New fixtures:
  - a CA rankings page and NV page 4 (the #597 row);
  - a CA team payload with section, division and league;
  - an 8-man payload (Sierra);
  - Central West (8-man tag, 11-man division).

Phase 1 as built (2026-09-25):

- `parseRankingsList` reads every row of a page with `homeState` and
  `teamSize`; `pagesForTotal`, `FULL_LIST_SLUGS` (CA and NV) and
  `natlPoolSize` (350, or 500 from November 1 through January) are config
  for Phase 3. The engine still calls the cutoff-enforcing
  `parseStateRankings` and seeds 111 pages: dropping the CA override on its
  own would shrink today's crawl, so the override and `pagesFor` retire with
  the new seeding in Phase 3.
- `parseSchedule` returns the owner's `TeamContext` (section, divisions,
  league, size, and the type-1 rank with its list's state code) and
  `isEightManProgram` implements the crossover rule by league or division
  (Sierra and Florin true, Central West false). The rank is kept only from
  an 11-man list: a type-1 entry whose canonicalUrl carries `?teamsize=8`
  (Florin, California 8-man #83) would read as an 11-man rank and index the
  wrong rankings page, so it is dropped.
- `isForeignOrderRank` nulls `stateRank` at parse time for a row from
  another state ranked past the list's totalCount (South Tahoe, Nevada list
  #597 of 79). Home-state rows keep their rank (Shandon, California #1,053
  of 1,052), so `StateRankRow.stateRank` is `number | null`. Both rankings
  parsers apply it, but today's cutoffs (NV 30, CA 100) drop both rows
  first, so no stored rank changes until Phase 3 reads Nevada in full.
- The venue zone falls back to the owner's context when the owner hosts,
  then the away team, then the owner, then Eastern. Unlike the rest of
  Phase 1 this is live in today's sweeps: it re-times games whose home
  location is blank or unknown (10 live rows in the 2026-09-25 snapshot,
  venue_state null, "PS" or blank; none board-visible).
- Undated contests are counted per tick: `tbaSkips` for the observed
  1900-01-01 "Date is TBA" form (formerly lumped into `dateSkips`) and
  `tbdSkips` for a null kickoff. Malformed non-null kickoffs stay
  anomalies. These are raw per-payload counts; the distinct per-run count
  of undated CA contests lands in Phase 3 (item 9).
- New fixtures: rankings-ca-1, rankings-ca-43 (the list's last page,
  Shandon #1,053), rankings-nv-4 and schedule-ca-sierra, fetched with 5
  GETs. Vista del Lago and Central West were already fixtures.

**Phase 2: schema migration 0003. NEEDS APPROVAL before remote apply.**

Proposed, all additive:

- `teams`:
  - `home_state TEXT` (physical state);
  - `section TEXT`, `section_division TEXT`, `league TEXT`;
  - `team_size INTEGER`;
  - `natl_pool_run INTEGER` (top-N pool membership);
  - `enriched_at TEXT` (out-of-state rank, record and rating harvest);
  - `size_checked_at TEXT` (the per-season crossover check cache).
- `games`:
  - `is_ca INTEGER`;
  - `avg_score REAL`;
  - index `(date_local, is_ca)`.
- `runs.notes` keeps each sweep's pool size, implied floor and distinct
  count of undated CA contests.
- A small table of undated CA contests (contest id, first seen, last seen
  run) for Phase 3 item 9, so the count is distinct across ticks and across
  both teams' payloads, and H.1 can tell how long a game has waited.
- Applied locally first, then remotely only after approval. It is additive
  ALTER TABLE, CREATE TABLE (the undated-contest table) and CREATE INDEX,
  with no data rewrite.

Phase 2 as built (migrations/0003_ca_first.sql, applied to the local D1
only on 2026-09-25; each column's rules are in its SQL comment):

- Everything above, plus four additions found while walking Phases 3 to 6:
  - `teams.eight_man INTEGER`: the crossover verdict (1, 0, or NULL if
    unchecked), so finalize SQL can apply the rule;
  - `teams.ranked_run INTEGER`: the run whose rankings pages last listed
    the team, for the stale-rank guard;
  - `teams.schedule_at TEXT`: when the team's own payload last yielded a
    record. `updated_at` cannot mean that, because every payload that
    lists a team as an opponent bumps it, and the pre-pivot record write
    guarded on it can lose a record to an overlapping tick;
  - `undated_contests(contest_id, form, first_seen_at, last_seen_run)`.
- The index is `idx_games_ca_date (is_ca, date_local)`, not
  `(date_local, is_ca)`: with is_ca leading, both the California tab and
  the per-scope date strip seek, and pre-pivot rows are never visited.
- A review walked every later phase against the schema and found no
  missing column. Its code requirements are recorded under Phases 3, 4, 6
  and 7 below.
- Amended during the Phase 3 review, before any remote apply (the local D1
  got the same three columns): `teams.ca_run` and `teams.pool_run`, the
  engine-only scope picks that finalize publishes as `tracked_run` and
  `natl_pool_run`, and `runs.engine`, which marks every run (full or patch)
  this engine seeds; NULL means the pre-pivot engine seeded it.

**Phase 3: engine.**

1. **Circuit breaker, built first** (before the new seeding and fetch
   logic, so every new request path runs behind it). If a batch sees more
   than a few 403 or 429 responses, stop claiming for the rest of the
   window instead of burning retries. The failed run keeps the previous
   board, as today.
2. **Seed.** 43 CA pages (read totalCount from page 1 so growth is
   automatic), 4 NV pages, page 1 for the other 48 slugs (the 49 states and
   DC in STATE_SLUGS, less CA and NV), and 4 national pages: 99 pages before
   the adaptive round.
3. **Adaptive ranking round.** Compute the provisional Nth non-CA rating
   (N = 350, or 500 from November 1, as a config constant) and enqueue the
   next page for any state whose last fetched row is still above it. Today
   that is TX, FL and GA; in November TX and FL need a third page and OH a
   second. Repeat until stable.
4. **Scopes.**
   - CA scope: any rankings row with stateCode CA, from any list, which picks
     up the NIAA four automatically.
   - National pool: the top N non-CA by rating.
5. **Schedules.** Enqueue one per CA-scope and pool team.
6. **Enrichment phase.**
   - Out-of-state opponents of CA games dated ET-today minus 7 onward that
     are in neither scope and not enriched in the last 6 days: one schedule
     fetch each (state rank, record, league), then one ranking page per
     missing (state, page) for the rating.
   - Unlisted CA-school opponents of listed teams, not yet checked this
     season: one schedule fetch. The game is excluded only if the league or
     section division says 8 Man. Log any unlisted school sitting in an
     11-man division; this is the continuous missing-program audit.
7. **Finalize.**
   - Compute `matchup_score` (MIN, national), `avg_score` (CA), and `is_ca`
     with the crossover rule applied.
   - Null `state_rank` and `rating` for teams neither tracked nor enriched by
     this run, or gate display in the API (Phase 4).
   - Add `WHERE natl_rank IS NOT NULL` to the natl reset (shipped early, in
     b1c9fe7).
   - Keep the existing active-status fences.
8. **Replace `TRACKED_FLOOR = 1500`.** The proposed sweep tracks 1,406, so
   the first run would fail today's floor. Replace it with two floors: CA
   scope at least 1,000 and national pool at least 0.9 x N.
9. **Undated CA contests per run.** Summing the ticks' per-payload
   `tbaSkips` and `tbdSkips` would count most CA games twice (both teams'
   payloads list them) and mix in national-pool payloads. Instead, for each
   payload whose owner is California (`owner.homeState`, which covers the
   NIAA four), upsert its undated contest ids into the Phase 2 table, keeping
   the first-seen time, and write the distinct count for the run into its
   notes at finalize.
10. **Cron review (recommendation only).** Audit every window against
    Pacific time on both sides of the November 1 DST change: MON 3-4 UTC,
    THU 11-12 UTC, FRI 3-4 UTC and the daily 14-15 UTC patch. Recommend
    whether the FRI 3-4 UTC sweep is still needed now that the THU 11 UTC
    sweep reads MaxPreps' Thursday rankings publish and the daily patch
    covers ghosts and records. Do not change the cron schedule without
    approval.

Phase 3 requirements from the Phase 2 schema review:

- The rankings upsert covers every fetched row but must not set
  `tracked_run` (finalize publishes it from `ca_run` and `pool_run`, which
  scope marking sets after the pool is chosen). It sets
  `ranked_run`, fills `home_state` without letting a missing stateCode wipe
  it, and keeps a payload record under about 7 days old (`schedule_at`)
  instead of the lagging list record. Out-of-scope rows and enrichment
  rating pages would otherwise regress displayed records every sweep.
- The owner record write stamps `schedule_at` in the same UPDATE, guarded
  on `schedule_at`, not `updated_at`. This also fixes a pre-pivot race in
  which an overlapping tick's opponent upsert makes the record write match
  no row.
- `teamsSeen` fills `home_state` from the tuple, with a blank state such as
  "  " normalized to NULL first.
- The pool is ordered by rating, then school_id, so overlapping ticks
  choose the same pool.
- `is_ca` is written only in the finalize batch, skipping rows whose value
  does not change. The CA and pool floors are checked before scope marking
  writes anything, and again at finalize on the run's own picks (`ca_run =
  run`, `pool_run = run`), so a marked run that made no picks fails instead
  of publishing. A live full run without the engine mark (seeded by the
  pre-pivot worker) is failed, not adopted.
- The circuit breaker closes the run with a distinct status (`tripped`, or
  `patch_tripped` for patches), and both cron seed gates stay idle for
  about 2 hours after a trip. Plain `failed` would let the next cron minute
  reseed and trip again all window.

Phase 3 as built (2026-09-25):

- Item 1, the circuit breaker, shipped first as its own commit: 5 or more
  403/429 responses in one batch stop the batch, close the run as
  `tripped` (`patch_tripped`), and idle both cron seed gates for 2 hours.
  Admin runs ignore the cooldown.
- The seed is 54 items: page 1 of all 50 state lists plus the 4 national
  pages. Page 1 of California and Nevada enqueues the rest of each list from
  its totalCount, so list growth is automatic. The old per-state cutoffs,
  `parseStateRankings` and the 111-page seed are gone.
- A planner (`advance()` in src/engine.ts) runs whenever the run's queue is
  idle and takes the first stage with work: adaptive pages, scope marking
  and schedules, enrichment and crossover checks, rating pages, finalize.
  Every enqueue is insert-if-missing (rankings pages by list and page), so
  no stage marker column is needed and overlapping ticks converge.
- Enrichment and the crossover check share one queue kind (`enrich`): the
  opponent's own schedule payload writes its record (with `schedule_at`),
  section, division, league, 11-man state rank and list, the 8-man verdict,
  `enriched_at` and `size_checked_at`. Unlisted California schools found
  not to be 8-man are logged (the continuous missing-program audit).
- `LIMITS` in src/engine.ts holds the floors (CA 1,000; pool 90% of N) and
  an optional pool-size override; tests shrink them for small worlds.
- Tests: a synthetic world driven from seed to done covers every stage
  (California page 2 from totalCount, Truckee in scope from Nevada's list,
  one adaptive Texas page, an enriched Arizona opponent and its rating page,
  Nevada not refetched, Sierra excluded as 8-man, Central West kept with
  the fallback sort), plus both floor failures, the pre-pivot adoption
  guard, the record race fix and record precedence.

Phase 3 review (2026-09-25; six lenses, a skeptic per finding) and what
changed:

- **Scope is published only at finalize.** Scope marking stamped
  `tracked_run` and `natl_pool_run` directly, so a run that failed or was
  still in flight leaked about 950 newly scoped California teams onto the
  served board (under the pre-pivot API, as unscored CA-vs-CA cards). The
  picks now live in engine-only `ca_run` and `pool_run`, and the finalize
  batch publishes them. The floors are also checked before anything is
  written.
- **Seed claims are atomic, and ticks keep inside their claim window.** The live-run check, MAX+1 and insert were
  three calls, so two seeders 19 ms apart could both go live under distinct
  ids and the older one's rankings writes could corrupt the newer one's
  scopes. It is now one INSERT ... WHERE NOT EXISTS ... RETURNING, for both
  run types. A tick also stops starting fetches 3 minutes after its claim
  and hands the rest back, so a slow but working MaxPreps can no longer
  push a batch past the 5-minute stale window, get it retired as failed and
  trip the failed-schedule guard. The planner re-reads the run's status and
  its enqueues are fenced on the run being live, so a tick that outlived its
  run cannot plan it.
- **Fetches use the run's current buildId.** Recovery rewrote only rows
  pending at that moment, so a row another tick held kept the retired id and
  404ed until it failed, dropping its team for the run.
- **A lost stage-1 rankings page fails the run**, since the pool silently
  refilled from weaker lists while the counts still passed. **More than 2%
  failed schedules fail it at finalize** (LIMITS.schedFailShare); claims now
  take the least-attempted rows first so a short blip does not burn one
  batch's three attempts.
- **Runs carry an engine mark** (`runs.engine = 'ca-first'`); a live run
  without it is failed instead of adopted.
- **A payload whose teamContext names another school writes nothing** for
  the queued team, on the full and the patch path (it used to store the
  other school's record and mark the 8-man check done with no verdict); the
  school is retried next run. Picks whose team url cannot become a schedule
  url count against the same 2% share before anything is written.
- **Stale ratings of recently enriched opponents are refetched**, instead
  of waiting up to 6 days for re-enrichment after a failed rating page.
- **is_ca and avg_score skip unchanged rows**, and run notes record the
  California list's publish stamp ("CA list updated ...") so the THU
  window's timing can be checked from data.
- A full-scale simulation with an independent oracle (1,052 California
  schools, 50 lists, about 1,400 schedules) matched the pool, scopes,
  adaptive pages, enrichment targets and every game's is_ca and avg_score in
  September (N = 350) and November (N = 500): 1,558 and 1,680 requests,
  11 and 12 ticks, at most 250 fetches and about 160 D1 calls per tick. It
  is now test/scale-oracle.test.ts, which asserts every oracle comparison
  (matchup scores and rating pages included) and runs six seeds of
  overlapping double invocations with random mid-batch deaths.
- A second review of the redesign found no code defect in it, only test
  gaps and four fixes (the fetch budget, unusable team urls, the planner's
  live-run check, and the patch path's owner check); 21 mutation-killing
  tests were added. 197 tests in all.

Phase 3 item 10, the cron review (2026-09-25; recommendation only, nothing
changed). Pacific times on both sides of the November 1 DST change. A run
seeds on a window's first tick and drains in about 10 ticks, so each sweep
really happens in the window's first 10 to 15 minutes.

| Window (UTC) | PDT (to Oct 31) | PST (from Nov 1) | ET (EDT / EST) | Role |
|---|---|---|---|---|
| MON 3-4 | Sun 8:00-9:59 PM | Sun 7:00-8:59 PM | Sun 11 PM / 10 PM | Digests the weekend; sets up the week |
| THU 11-12 | Thu 4:00-5:59 AM | Thu 3:00-4:59 AM | Thu 7 AM / 6 AM | Reads the Thursday rankings publish; fresh schedules before Thursday games |
| FRI 3-4 | Thu 8:00-9:59 PM | Thu 7:00-8:59 PM | Thu 11 PM / 10 PM | Runs while Thursday games are being played |
| Daily 14-15 | 7:00-8:59 AM | 6:00-7:59 AM | 10 AM / 9 AM | Records for the last two days, ghost check for the next three |

Findings:

- **Every window lands at a sensible Pacific time on both sides of DST.**
  The daily patch runs after every late West Coast and Hawaii game is
  final, and at 14 UTC the ET and PT dates are the same day (the patch
  windows stay ET).
- **THU 11 UTC follows the one in-season Thursday publish sampled.** The
  stamps are UTC (a schedule payload's offset-less scheduleUpdatedOn equals
  its +00:00 dateModified). On 2026-09-24 the California and Nevada 11-man
  lists read 09:16 to 09:29 UTC, and processing ran to at least 10:14 UTC
  (California's 8-man list, which the engine does not read). If that job is
  pinned to Pacific or Eastern time, those lists land by about 10:30 UTC
  after November 1, still before 11. The other 48 lists were not sampled.
  Publishes also vary: the preseason Thursday 2026-08-06 published at 15:26
  to 15:31 UTC (the PA, TX and WI fixtures), after the THU window.
- **Corrected 2026-10-08: the rankings stamps are Pacific, not UTC.** The
  schedule payloads' match above does not carry over to the rankings
  lists' lastUpdated. Both THU 11 UTC sweeps observed since, runs 80
  (2026-10-01) and 90 (2026-10-08), read the previous publish, so the THU
  window moved to 19-20 UTC (E.7). The 2026-09-24 lists landed at about
  16:16 to 16:29 UTC, and the preseason 2026-08-06 one (stamped 15:26 to
  15:31) at about 22:30 UTC if its stamps are Pacific too.
- **The Friday sweep's rankings role is now a backstop.** It used to catch
  "Thursday's rankings rerun" while the THU window ran before the publish
  (E.7). Since 868d569 the THU sweep should read an on-time publish; the
  first THU 11 UTC run is 2026-10-01 and has not been observed. Runs now
  note the California list's publish stamp ("CA list updated ...", G Phase 7
  step 5 checks it). A late Thursday publish, like 2026-08-06's, is still
  read only by a Friday sweep.
- **What the FRI sweep still adds is schedule freshness for Friday**, the
  day with about 84% of California games. Only a full sweep adds new games
  or changes kickoff times and dates; the daily patch can only hide ghosts
  and refresh records. Without a Friday sweep, a kickoff change, an added
  game or a date move made after Thursday 4 AM PT would wait for the MON
  sweep, after the games.
- **At 8 PM PT Thursday it is also poorly timed.** It misses every change
  made overnight or Friday morning, and any Thursday publish after 03:00
  UTC. It is 11 hours before the Friday 14 UTC patch, too early for the
  patch's 6-hour skip, so that patch refetches the whole Friday look-ahead
  (about 760 to 1,070 teams, E.3) anyway.

Recommendation: **move the Friday sweep from FRI 3-4 UTC to FRI 12-13 UTC**
(Friday 5-6 AM PDT, 4-5 AM PST, 8-9 AM EDT). Keep MON 3-4, THU 11-12 and
the daily 14-15 windows as they are. **Approved 2026-09-26; ships with the
Phase 7 deploy** (wrangler.jsonc, the README and this report changed
together).

- The Friday slate then reflects every change up to Friday morning, instead
  of up to Thursday evening, and any Thursday publish up to Friday 12:00 UTC.
- The sweep finishes about 2 hours before the Friday patch, so with Phase
  6's skip that patch drops from about 760 to 1,070 pages to about 40 to
  125 (about 100 on the 2026-10-02 slate, per the Phase 7 rehearsal's dry
  run; this line first said about 10). Most of the remainder is Thursday
  games' teams, refetched on purpose (next point). That saves about 700
  to 970 requests a week, and the data is fresher. Thursday games keep their Friday 14 UTC record refresh only if
  Phase 6's record-skip threshold is the later of kickoff plus 6 hours and
  13:00 UTC the next day (Phase 6 now says so); with plain kickoff plus 6
  hours, the 12 UTC sweep would count as their last refresh.
- 12 UTC is Friday in every US time zone, so the named-day rule holds, and
  it is 25 hours after the THU sweep, well clear of the 6-hour reseed guard.
- Dropping the Friday sweep outright would save about 1,535 requests a week,
  but it loses the Friday-morning schedule changes for the biggest slate and
  the backstop for a late Thursday publish. Not recommended.
- The change, if approved, is one string in wrangler.jsonc (`"* 3-4 * * FRI"`
  to `"* 12-13 * * FRI"`) plus its comment, the README, this report's E.2
  row and G Phase 7 step 5. It needs no code change, and the patch cron
  routing is untouched.

**Phase 4: API.**

- `/api/games?date=&scope=ca|natl`:
  - CA: every `is_ca` game, sorted by `avg_score` descending then kickoff,
    with section, division, league and home_state on each team.
  - National: non-CA games with both teams in the pool, sorted by MIN
    descending, cut at 20 on Fridays and 10 otherwise.
- **Visibility join change.** The CA scope must NOT require both teams
  tracked. The current join (`th.tracked_run >= run AND ta.tracked_run >=
  run`) would silently hide every CA game against an untracked out-of-state
  opponent (5% to 6% of CA games in August). It needs one CA-scope side, the
  other side existing in teams, and the stale-rank guard on the opponent.
- `/api/dates` returns per-scope counts.
- The default date becomes today in Pacific time (`todayPt`), replacing
  `todayEt`, in both the API and the frontend. Kickoffs are formatted in
  America/Los_Angeles from the stored ET ISO time; no new column is needed.
- `last_seen_run >=` and `hidden_at` semantics stay unchanged.
- Filter with `is_ca = 1` or `is_ca = 0` (never `COALESCE(is_ca, 0)`) so
  `idx_games_ca_date` seeks, and show an opponent's rank and rating only
  when its `ranked_run` is recent (within about a week), not only when it
  equals the serving run.
- Until a pivot run finalizes, the serving run has no `is_ca` or pool data,
  so both tabs would be empty. Phase 7 handles this by ordering the deploys.

Phase 4 as built (2026-09-25):

- `/api/games?date=&scope=ca|natl` (scope defaults to `ca`, date to today
  in Pacific time) and `/api/dates` returning `{ ca, natl }` count maps,
  the national count capped at each date's cut (20 on the venue-local
  Friday, 10 otherwise). The California list is every `is_ca = 1` game,
  the other side any team, sorted by `avg_score` (NULLs last), kickoff,
  contest id; the national list is `is_ca = 0` games with both teams in the
  published pool, by `matchup_score`, cut in SQL.
- Each team carries its list state and physical state, section, section
  division and league, and guarded fields. The freshness window is the 7
  days before the serving run finished (the instant finalize took
  avg_score's own floor), so the list never sorts by a rating it hides: a
  rating needs a run in the window to have listed the team; a state rank
  also counts the team's own payload (enrichment), which is the only source
  for Alaska opponents; a record counts the serving run's tracking, the
  team's own payload, or a listing.
- `pivotReady` comes from the serving run's `runs.engine` mark, so an
  off-season California-first run that stored no game still counts.
- Each request makes two D1 round trips: one statement for the serving run,
  its mark and the fresh-run floor (through a new `idx_runs_started`,
  added to migration 0003 and the local D1), and one for the list or both
  count maps (`UNION ALL`, each arm seeking `idx_games_ca_date`).
- Reviewed with three lenses (correctness, SQL performance at production
  scale, mutation testing): the fixes above came from it, and 7 killing
  tests were added for the gaps it found.

**Phase 5: frontend.** Tabs, filters and the chosen badges as in F. Density,
grouping, rendering and the remaining F options are settled at the start of
this phase, from local mockups.

Phase 5 as built (2026-09-26), per the layout decisions above:

- web/src/App.tsx: California and National tabs (California first), the
  date strip showing the active tab's counts, today and kickoffs in Pacific
  time. California tab: section chips (CIF sections plus NIAA, counting a
  game under each of its California sides' sections), division and league
  selects scoped to the chosen section (with an Unassigned bucket), a team
  search that filters and highlights either side, OOS and NIAA tags, the
  top 10 as cards and the rest as compact rows (content-visibility), and
  distinct empty states for no games and filters that hide everything.
  National tab: numbered cards with state and national ranks, the MIN
  score badge and the venue's local kickoff. Each game has a Copy button
  for an Instagram line. The average badge's hover shows the weaker team's
  rating. Tab, date and filters persist in the URL.
- The API adds `venueTz` per game for the local kickoff hint. games stores
  no zip, so it is recovered from the stored kickoff_local and kickoff_est
  pair (the offset the scraper applied, zip3 overrides included): east
  Tennessee reads Eastern, north Idaho Pacific (no hint), El Paso Mountain.
- Review fixes (a 27-agent review with a skeptic per finding; 21
  confirmed, all fixed):
  - Only the title, tabs and date strip stay sticky (181 px at phone
    width, down from 263); the California filters scroll with the list.
    A new tab, date or filter opens its list at the top.
  - Search and selects are 16 px on touch screens (iOS zooms into smaller
    fields). The division and league selects show only once a section is
    chosen, and one side must match both.
  - Filters that do not fit the date stay visible: a section with no games
    shows as a lit chip with 0, and a division or league missing from the
    date's options still shows as selected, so each can be cleared.
    Without a section, division and league do not apply.
  - URLs use section slugs (`section=southern`, as in F item 3; a full
    name also resolves) and always carry the date once the view changes, so
    a shared slate keeps its day. A bare "/" still means today, and an
    undated board moves to the new day when the page returns to the
    foreground; the current list refetches when over 5 minutes old.
  - Loads are deduplicated per tab and date, an error clears on success,
    and a failed refresh keeps the list with a Retry banner. The URL is
    written outside React's state updater, debounced (Safari rate-limits
    history writes), and an error boundary replaces a blank page.
  - Counts show a dot while unknown instead of 0; the active tab's badge is
    its loaded list.
  - Ranks: compact rows show out-of-state and NIAA ranks with their state
    ("#5 NV"), and the OOS tag drops the state when the rank carries it.
    Cards keep the "state / national" line with a dash when absent on both
    tabs (B.1, F Shared 1); compact rows show the state rank only.
  - The copy line always carries the rank's state and any national rank
    ("St. John Bosco (4-1, #1 CA, #3 natl) at ..."), since a pasted line
    has no tab for context.
  - A game with no kickoff time (local midnight) reads "Fri TBA", with no
    local hint.
  - The California average badge is a button: a tap shows the weaker
    team's rating ("min 72.4"), since hover does not exist on touch.
  - The Copy button falls back to a hidden textarea without the Clipboard
    API (plain http) and says "Copy failed" when both fail.
  - Tabs, date chips and section chips are toggle buttons with
    aria-pressed and names that include their counts.
  - Rows are memoized and the search filters on a deferred value, so typing
    does not re-render about 450 rows per keystroke.
  - The heading says "Top 10" only when rows follow the cards ("2 matching
    games" otherwise).
- Pure logic (filters, section keys, formatting, the copy line) lives in
  web/src/lib.ts and is covered by test/web-lib.test.ts.
- Verified end to end under `wrangler dev` against a local D1 seeded from
  the discovery data (all California teams, a 350-team pool, the real
  2026-10-30 slate): headless screenshots of both tabs, a section filter,
  search, and an out-of-state opponent.

**Phase 6: patch path.**

- Look-ahead covers all CA games plus the displayed national lists, with a
  small margin below the national cutoff (top N + 10) so a hidden ghost is
  replaced by a checked game.
- The look-ahead UNION has the same both-tracked join as the API, and needs
  the same change, or games against out-of-state opponents are never
  ghost-swept.
- Records: displayed games only.
- Skip teams whose schedule a full run fetched within the last 6 hours.
  Count a `schedule_at` stamp only when the serving (latest done) run
  started within 6 hours and the stamp falls inside its started_at to
  finished_at: a failed or still-active sweep removed no ghosts, so its
  fetches must not be skipped (E.3's fallback).
- Skip a record refresh when the team's record was already refreshed after
  the game, using `teams.schedule_at` (not `updated_at`, which opponent
  upserts bump). The threshold is the later of kickoff plus about 6 hours
  and 13:00 UTC on the day after the game's `date_local`, compared through
  `julianday()` on both sides (`kickoff_est` carries an ET offset). The
  13:00 UTC floor covers a T00:00:00 kickoff (time not set, where a
  game-morning fetch would otherwise count as post-game), and keeps a
  sweep that lands a few hours after a night game (the FRI 12 UTC one)
  from counting as the last record refresh.
- Seed the record window and explicit dates from displayed games, both
  sides, with no per-team `tracked_run` test: enriched out-of-state
  opponents are never tracked.
- Admin patches with explicit dates bypass both skips; they exist to force
  fetches.
- Patch day windows can stay ET: at 14 UTC the ET and PT dates are the same
  day.
- Keep both patch invariants: never reach 'done', and only stamp hidden_at.

**Phase 6 as built (2026-09-26).**

- One query picks the patch's candidates (`PATCH_CANDIDATES_SQL` in
  engine.ts): both sides of every displayed game on the window's days. The
  national list uses the API's own filters, order and cut; `natlCut` and
  `NATL_ORDER_SQL` moved to a new src/board.ts that api.ts and engine.ts
  share. Records take the national top N; look-ahead and explicit days take
  N plus 10. A CROSS JOIN keeps the days outermost, so each day seeks
  idx_games_ca_date on (is_ca, date_local) instead of walking every game of
  the season (checked with EXPLAIN on local D1 and in a test).
- Record skip: `schedule_at` at or past the later of
  `julianday(kickoff_est, '+6 hours')` and
  `julianday(date_local, '+1 day', '+13 hours')`. SQLite applies the
  modifiers in whole milliseconds, so the edges compare exactly (no
  day-fraction arithmetic). An unparseable kickoff never counts as
  refreshed.
- 6-hour skip: look-ahead rows only. Record rows ignore it, so a sweep that
  lands between a night game and 13:00 UTC (the FRI 12 UTC one) does not
  suppress the next record refresh. It counts from the serving
  run's start, and only stamps inside its started_at to finished_at. It
  turns off when any patch started between PATCH_TIMEOUT_MS plus one tick
  before that run and its finish: such a patch stamped inside the window,
  and those stamps are not the sweep's (a cron schedule never overlaps
  them; admin runs can).
- A team is fetched when any of its rows needs it, e.g. a team with two
  record-window games refreshed after only the first.
- Explicit admin dates are deduped (a repeated date would otherwise halve
  that day's national cut), take the margin, and skip nothing.
- A serving run that predates this engine (runs.engine not 'ca-first')
  idles every patch, cron and explicit admin dates alike, with "waiting for
  the first California-first sweep": it wrote no is_ca, so none of the
  games the pre-pivot API shows can be selected. So from the G Phase 7
  step 3 engine deploy until the first pivot run is done, the old board
  gets no ghost sweep and no record refresh (the Phase 3 patch covered it
  through tracked_run), and a first run that fails its floors extends
  that until a run succeeds. Until the Phase 4 API ships, the patch seeds
  the Phase 4 lists while the old API shows every both-tracked game with
  no cut, so pool-vs-pool games past the national top N plus 10 get no
  ghost check and those past N no record refresh. Step 3 below says how
  to keep this short.
- Observability for G Phase 7 step 5: the seed counts are the run's notes
  from the seed on, e.g. "12 of 1065 teams; skipped 1040 fetched by run 71
  within 6h and 13 refreshed after their games". Finalize keeps them
  ("record patch; <seed counts>; failed items: N"), and a trip, timeout or
  supersede appends its reason instead of replacing them.
- A window with displayed games where every team is fresh is recorded as
  a zero-page `patch_done` run ("record patch; nothing to fetch on <days>:
  0 of N teams; ..."), written without any fetch or buildId lookup. The
  cron guard then idles the rest of the window, instead of re-running
  about nine statements (the candidate query reads about 10,000 rows in a
  heavy week) every minute for two hours. A window with no displayed game
  at all still creates no row.
- Review (a 10-agent adversarial pass): no SQL, D1 or invariant bug. It
  measured the query at about 8 ms and 1,680 rows for a synthetic heavy
  week (1,182 teams), confirmed the national top N matches the API's in 60
  random worlds, and ran 79 mutants. Its fixes are in: notes that survive a
  trip, timeout or supersede; the patch-overlap guard on the 6-hour skip;
  the rollout note above; and tests for the national arm's filters, its
  skip rules and kickoffs, the 6-hour boundary from both sides, ties at the
  cut, and URL-less teams.
- Checked on local D1 against the preview seed (the real 2026-10-30
  slate): the query runs under workerd's SQLite (json_each, ROW_NUMBER),
  with 812 look-ahead teams for Oct 30 and 31.
- Tests: 16 new in test/engine.test.ts (national cut per day and the API
  cross-check, ties at the cut, both arms' filters, every California game
  with untracked visitors, URL-less teams, both skip rules and their edges
  on both lists, the 6-hour boundary, the patch-overlap guard, explicit
  dates, the zero-page all-fresh run, the pre-pivot idle, notes through
  finalize, trip, supersede and timeout, the plan). The base fixture's g3
  is now a California game against untracked ut1, so both sides seed, and
  the in-flight ghost test's contest now seeds only through itself.
- Also done here: the stale "a few hundred pages at most" patch comment
  (Phase 8) now gives the E.3 peak.

**Phase 7: rehearsal and rollout.**

1. Full local run with `wrangler dev` against live MaxPreps (about 1,550
   requests). NEEDS APPROVAL, since it is a live crawl.
2. Apply migrations/0003 remotely. NEEDS APPROVAL (exact SQL and a SELECT
   preview first). The Phase 3 engine writes runs.engine, teams.ca_run and
   teams.pool_run, so without it every seed of both run types fails.
   Additive: the deployed pre-pivot worker keeps running against it.
   Applied 2026-09-26 (Phase 7 decisions below). Migration 0004 (the alerts
   table) must also be applied before the deploy: the new code reads it on
   every tick and on /admin/status. NEEDS APPROVAL the same way; it is one
   CREATE TABLE the pre-pivot worker never reads.
3. Deploy. NEEDS APPROVAL. Deploy in two steps so the board is never
   empty: first the Phase 3 engine with the current API (its
   both-tracked join keeps serving a valid board), then drive the first
   pivot run to done, then deploy the Phase 4 API and Phase 5 frontend.
   Scope is published only at finalize, so a failed or in-flight first
   pivot run adds no team to the old board and changes no matchup score.
   As with any run, listed teams' names, ranks and ratings and re-seen games
   refresh in place. And because no pre-pivot record carries schedule_at,
   old-tracked teams the pivot run lists but no longer fetches show the
   rankings list's (lagging) record until a patch refetches them.
   The Phase 6 patch idles (cron and admin) until the first pivot run is
   done, then seeds the Phase 4 lists. So do the engine deploy, the first
   pivot run and the Phase 4 API deploy in one sitting, starting just after
   a 14-15 UTC patch window. If the first run fails its floors, re-drive it
   promptly: the old board goes unpatched until a pivot run is done.
4. First production run seeded manually via `/admin/run`.
5. Compare the board against this report (for example, Friday CA count
   against the scoreboard calendar times 0.934), then watch the first
   MON 3-4 UTC (Sunday night), THU 11-12 UTC (Thursday morning, after
   MaxPreps' Thursday rankings publish), the Friday window (FRI 12-13 UTC,
   Friday 5 AM PDT / 4 AM PST, moved from FRI 3-4 UTC and approved
   2026-09-26) and daily 14-15 UTC windows. For the first
   THU 11-12 UTC run, confirm its notes read "CA list updated" with that
   Thursday's date; an earlier date means it read the previous publish.
   (Run 80, the first, read 2026-09-27T09:17:49, the previous publish, and
   run 90 did the same on 2026-10-08; the THU window moved to 19-20 UTC
   that day, E.7. The check still applies to the first THU 19-20 UTC run.)

**Phase 7 rehearsal (2026-09-26, approved; local only).**

- Setup: a local D1 rebuilt from production's 2026-09-25 export (68 runs,
  7,845 teams, 18,195 games of which 12,962 live, 706 queue rows; serving
  run 67), then migration 0003 applied to it exactly as it will run
  remotely: 19 statements, about 2.5 s including wrangler startup, data
  fingerprints identical before and after, every new column NULL. Before
  the first pivot run the new API answered "waiting for the first
  California-first sweep", the notice Option B's deploy shows.
- Run 69, driven through /admin/run under `wrangler dev` against live
  MaxPreps (from this machine, so it does not test the production Fetcher
  DO's egress): 11 ticks, 107 s back to back, 1,580 requests (1 buildId,
  105 ranking pages including 6 rating pages, 4 national pages, 1,406
  schedules, 64 enrichment fetches), 0 failures, 0 retries, 0 403 or 429.
- Matched the report: 1,406 tracked (1,052 CA list, the NIAA four
  Truckee, Needles, North Tahoe and South Tahoe, and the 350 pool); pool cut
  66.02 (Northshore, LA #13); TX, FL and GA pool depth 46, 39 and 36; 1,406
  schedules; CA list stamp 2026-09-24T09:16:39; 25 out-of-state opponents
  enriched ("typically about 25"), all 25 ending with a rating.
- Explained deviations:
  - 103 stage-1 ranking pages, not 102: the adaptive round also fetched OH
    page 2. It compares each list's last row with a provisional cut, a
    lower bound (64.52 before any page 2 loads), and OH #25 sat 0.01 above
    it. One request, no extra tick; sweeps will flip between 102 and 103.
    In November expect 108 pages (IL, NC and PA page 2 as well) and about
    1,665 to 1,669 requests, under B.2's 1,690.
  - 64 enrichment fetches = 25 out-of-state opponents plus 39 crossover
    checks, a one-time whole-season backlog (37 confirmed 8-man; Central
    of Fresno and Maricopa are not, so their games stay). The first
    production run pays it again, since the stamps exist only locally.
    That is why 1,580 requests exceed 1,514 to 1,564; without it, 1,541.
  - 11 ticks, not about 10: the CA and NV tail pages queue only after page
    1 reports totalCount. A sweep with nothing to enrich takes 9.
  - Out-of-state enrichment does not reach near zero in October: weekly
    re-enrichment, mostly the NIAA four's Nevada league opponents, runs
    about 19 opponents plus 5 rating pages on Oct 8, falling to about 3
    plus 1 by Nov 5, all on one weekly sweep.
- The board, Sep 25 to Oct 30 Fridays: 319, 379, 397, 422, 429, 418
  California games plus 20 national each. Season figures from the same
  data: peak Friday Aug 28 at 439 (B.3 expected Oct 23 at about 435; Oct 23
  has 429); Aug 21 266 (about 256); Thursday mean 50.3 (40 to 51; 53.6 with the national list); Saturday
  mean 18.4 (19 to 24); 113 out-of-state California games (2.2%) plus 34
  involving the NIAA four, 147 in all (B.4 said 100 to 110; the CA
  scoreboard it sampled omits the NIAA four); 86 distinct out-of-state
  opponents (80 to 90). National lists: every Friday exactly 20;
  Thursdays and Saturdays 0 to 7 (Thursday Oct 22 shows 0, where C.4 says
  1 to 7).
- The transition: teams +764 (E.4 about +700: 662 CA schools, 49 new
  opponents, 53 rows seen only on rankings lists); D1 about +3 MB packed
  (E.4 +2.1 MB). 38 previously tracked teams still appear on the new board
  (59 California games); their past-date records can lag, as step 3 notes.
- Patch dry runs (PATCH_CANDIDATES_SQL on the rehearsal DB, no fetching):
  the first daily patch after the first run (a Saturday, over 6 hours
  later, Friday records not yet refreshed) seeds 730 teams (E.3 Saturday
  720 to 960). A Thursday 14 UTC patch 3 hours after a sweep seeds 1 to 8,
  confirming "near zero"; the residual is structural (an unlisted CA
  opponent no sweep refetches, and enriched out-of-state opponents on
  their 6-day cadence), not only new or failed teams. A Friday 14 UTC
  patch 2 hours after the FRI 12 UTC sweep seeds about 100 (see the cron
  review correction above).
- Source data the board serves faithfully (MaxPreps keeps these contests
  live): 3 same-team, same-date doubles on the California list (Arroyo,
  Oct 16, including a leftover Mark Keppel game; Muir, Oct 30, at Layton
  Christian and a neutral game against Pasadena; Grant, Aug 28), a
  duplicated Highlands at Woodland Christian league game, and a few 7:00
  AM kickoffs that look like AM/PM entry errors. Also 684 avg_score values
  carry floating-point residue, which reorders 8 tied pairs.
- Rollback hazard found: the deployed pre-pivot engine adopts any active
  run and times runs out only after 24 hours. Rolled back while the first
  pivot run is still active, the next pre-pivot full tick within 24 hours
  (the THU 11 UTC cron after a Wednesday deploy, or any manual full-mode
  /admin/run) would finalize it with no tracked teams and empty the
  restored board. A Monday or Tuesday 16 UTC deploy is safe from the cron
  path (THU 11 UTC is 67 or 43 hours later), and the abort steps close the
  orphan run explicitly anyway. Cron triggers are not part of Worker versions, so
  `wrangler rollback` keeps the FRI 12-13 trigger (the old code runs it as
  an ordinary full sweep); restoring FRI 3-4 takes `wrangler triggers
  deploy`.
- No cron advances a run at the 16 UTC deploy slot, so the first
  production run is driven by /admin/run, paced about one call a minute
  like cron (the rehearsal's back-to-back calls sustained about 15 req/s
  for 90 s, more than production's cron cadence ever sends).

**Phase 7 decisions (Aaron, 2026-09-26).**

- Rehearsal approved and run (block above).
- Migration 0003 applied remotely on 2026-09-26 at 14:18 UTC (d1_migrations), after
  that day's patch run 72 finished: the read-only preview matched
  (personal account 53707670fa34619d593a16e116692aff; only
  0003_ca_first.sql pending; teams, games and runs at 13, 14 and 8 columns;
  no live run), `npx wrangler d1 migrations apply hs-slate --remote` ran 20
  commands in 73 ms, and the post-check showed 26, 16 and 9 columns, row
  counts unchanged (7,845 teams, 18,196 games, 72 runs), every new column
  NULL, and the live board still serving run 71. The pre-pivot worker runs
  on this schema until the deploy.
- Deploy: Option B, one deploy, Monday 2026-09-28 at 16:00 UTC (moved on
  2026-09-27 from Tuesday 2026-09-29), clear of every sweep and patch
  window, scheduled in the working session (preflight from 15:40 UTC). Not
  Wednesday because of the rollback hazard in the rehearsal block. Not
  Sunday 2026-09-27 for the same reason: when Aaron asked, at 03:27 UTC,
  the MON 03 UTC sweep was 23.5 hours away, and the pre-pivot engine times
  out an active run only 24 hours after its started_at, so that sweep could
  adopt a Sunday run left active by a rollback, with the stuck-run close as
  the only guard. The earliest slot with more than 24 hours of margin was
  Monday 05:00 UTC, once the Monday sweep had finished; Aaron chose 16:00
  UTC.
- Discord alerts skipped for now (2026-09-27): ALERT_WEBHOOK_URL stays
  unset, so alerts only log. The runbook's /admin/alert-test and "alerts
  armed" checks are skipped until it is set.
- Unattended deploy (2026-09-27): Aaron may be away during the deploy, so
  every runbook step is one fixed command, and each command that changes
  production or the repository goes through `scripts/hs-admin.mjs` (see
  the runbook). Exact allow rules for those commands in
  `.claude/settings.local.json` keep auto mode from blocking or prompting.
- Abort criteria: the first production run not finalized within 30
  minutes of the first /admin/run call, or a circuit-breaker trip. Then,
  in order:
  1. Stop driving: no further /admin/run call until step 3 is done (the
     pre-pivot worker would adopt the orphaned run).
  2. `npx wrangler rollback` with the version id recorded in preflight and
     `--message "abort CA-first deploy"`. Never without the id: without
     one, wrangler rolls back to the newest deployment but one, and after
     any later secret change that is the pivot deploy itself. If a secret
     changed since that version, wrangler asks to confirm (it
     auto-accepts outside a terminal).
  3. Pre-approved: log the orphan with a read-only
     `SELECT run_id, status, engine, started_at, notes FROM runs WHERE
     status IN ('seeding','active')`, then run, with that run's id,
     `UPDATE runs SET status='failed', finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
     notes=COALESCE(notes || '; ', '') || 'deploy aborted and rolled back; board kept on the previous run'
     WHERE run_id = (that id) AND status IN ('seeding','active') AND engine='ca-first'`
     through `npx wrangler d1 execute hs-slate --remote --command`.
  4. Bring master in sync with production: push a branch ca-first-pivot at
     the current tip, `git revert` the pivot commits on master back to
     5600935's code (no history rewrite), push, and run `npx wrangler
     triggers deploy` so the live crons match master (FRI 3-4 UTC) again,
     since a rollback does not revert triggers.
  5. Check /api/meta and /api/games serve the previous board, and report.
- Friday sweep moved to FRI 12-13 UTC, shipping with the deploy.
- Failure alerts: Discord webhook, built before the deploy (below).
  Migration 0004 applied remotely on 2026-09-27 at 02:22 UTC (22:22 EDT on
  the 26th; d1_migrations), outside every cron window, after a
  matching read-only preview (only 0004_alerts.sql pending, no alerts
  table, no live run): 2 commands in 2 ms; the post-check showed the
  alerts table with 4 columns and 0 rows, row counts unchanged (7,845
  teams, 18,196 games, 72 runs), nothing pending, and the live board
  answering 200.
- avg_score rounded to 3 decimals at finalize (ratings carry 2), so float
  residue no longer reorders tied games.
- Deployed on Monday 2026-09-28, unattended, with no abort. Preflight
  passed from 15:40 to 15:42 UTC: the Monday 03 UTC sweep, run 74, was done
  (03:01 to 03:08 UTC, 1,871 pages), the 14 UTC patch, run 75, was
  patch_done (103 pages), nothing was live, bf31ead3 was active, and no
  migration was pending. At 16:00 UTC `wrangler deploy` published worker
  version ace995ef-01cd-4ead-a901-90d67534a1d1 with the MON 3-4, THU 11-12,
  FRI 12-13 and daily 14-15 UTC crons; /admin/status answered 200 with an
  empty alerts array (alert-test skipped, webhook unset). The first
  California-first run, run 76, started at 16:00:46 UTC and was done at
  16:10:47 UTC, 10 minutes after the first /admin/run call: 11 admin ticks
  about a minute apart, 1,577 pages, 0 failed, 0 not found; national pool
  350 of 350 (cut rating 69.77), California scope 1,056 teams (CA list
  updated 2026-09-27T09:17:49), 1,406 schedules, 63 enriched out-of-state
  opponents, 2 undated California contests. The board for Fri Oct 2 serves
  run 76 with pivotReady true: 379 California games and 20 national,
  matching the rehearsal. No abort criterion was hit, so nothing was
  rolled back and master stays on the pivot.

**Deploy runbook (Monday 2026-09-28).**

`node scripts/hs-admin.mjs <step>` runs the steps that need the admin key
or change production, with every value pinned in the script: `status`,
`runs-check`, `wait-until`, `deploy`, `drive`, `board`, and the abort steps
`rollback`, `close-orphan` and `sync-master`. It reads the key from
ADMIN_KEY.txt and never prints it. Wrangler runs through its JS entry point
without a shell, so the SQL reaches D1 exactly as written.

(Changed 2026-10-01: `rollback` no longer pins bf31ead3. It reads
`wrangler deployments list` at run time and targets the version deployed
just before the live one; `rollback` alone prints that version and
changes nothing, and `rollback <version id>` rolls back only when the id
is exactly it. `runs-check`, `close-orphan` and `sync-master` still fit
only this Monday deploy.)

1. Preflight from 15:40 UTC; any failure stops the deploy:
   - `npx wrangler whoami` shows the personal account
     (53707670fa34619d593a16e116692aff) and nothing else;
   - `git status` clean, and after `git fetch`, `git rev-parse master`
     equals `git rev-parse origin/master`;
   - `npx vitest run`, `npx tsc --noEmit -p .`, and for web/ `npm
     --prefix web run typecheck` then `npm --prefix web run build` (the
     same `tsc --noEmit` and `vite build`, run in web/; web/dist is
     gitignored, so it must be built from the verified checkout, last,
     right before step 2);
   - `npx wrangler deployments list`: the active version must be
     bf31ead3-8b6a-4333-8933-564c61de9dd2, the rollback target pinned in
     scripts/hs-admin.mjs. If it is not, stop;
   - `runs-check 2026-09-28`: the Monday 03 UTC sweep's run finished
     `done` and no run of either type is seeding or active. If not, stop
     and report instead of deploying. It also prints the 14 UTC patch,
     which must have finished; `status` shows the latest run (the
     pre-pivot /admin/status has no alerts field; that is expected);
   - `npx wrangler d1 migrations list hs-slate --remote` shows nothing
     pending: 0003 and 0004 both applied. If 0004 is pending, stop.
2. `wait-until 2026-09-28T16:00:00Z` (it fails once the slot is over 10
   minutes past, so a session that slept through it never deploys at an
   unplanned time), then `deploy` (`wrangler deploy`:
   code, frontend and the new cron). The board then shows "waiting for the
   first California-first sweep". Right after: `status` must return 200
   with an `alerts` array. If the webhook secret is set (it is not, as of
   2026-09-27), /admin/alert-test must return
   `{"configured":true,"sent":true,"status":204}` with the message arriving
   in Discord.
3. `drive` calls /admin/run about once a minute (no cron fires at 16 UTC)
   and stops on done or failed; a trip reports failed with a note starting
   "circuit breaker:". Never call it again after it ends: an admin tick
   would seed a second run. It exits 0 on done and non-zero on every abort
   criterion: 2 failed or tripped, 3 an unexpected state, 4 five request
   errors in a row, 5 not done 30 minutes after the first call, 6 key
   refused.
4. On success, `board 2026-10-02` checks the board against the rehearsal
   (about 379 California games and 20 national on Fri Oct 2); take phone
   screenshots and report. Then watch the Tuesday 14 UTC patch (the first
   on the new engine; the rehearsal's 700 to 1,000 page estimate was for a
   Wednesday patch, whose look-ahead reaches Friday), the Thursday 11 UTC
   sweep (its notes should read that Thursday's CA list date), the Thursday
   14 UTC patch (1 to 8), and the Friday 12 UTC sweep and 14 UTC patch
   (about 100).
5. On an abort, the numbered steps in the decisions above: step 2 is
   `rollback`, step 3 is `close-orphan` (it updates only when exactly one
   seeding or active run exists and its engine is ca-first; anything else
   is left for Aaron), step 4 is `sync-master` (it also runs `wrangler
   triggers deploy`, and it deletes the helper, since the helper is part
   of the reverted commits), and step 5 is `curl -s` on /api/meta and
   /api/games.
6. Once the webhook is set, the next cron tick posts the one-time "alerts
   armed" message; if it does not arrive, cron egress to Discord is refused
   and alerts need another route.

**Failure alerts as built (2026-09-26).**

- src/alerts.ts: every tick, cron or admin, ends with `alertSweep` (wired
  in index.ts after the tick settles; it never throws). It posts to the
  Discord webhook in the `ALERT_WEBHOOK_URL` secret, and only logs when it
  is unset.
- Triggers (chosen by Aaron): a California-first full run ending `failed`
  (finalize guard, abandoned seed, timeout, superseded) or `tripped`, a
  `patch_tripped` patch, a full run still seeding or active 3 hours after
  it started, a dead man (no full run finished in 4 days, once per UTC
  day), and, at low priority once per finished run, California teams with
  two games on one upcoming Pacific date (the rehearsal found Arroyo on Oct
  16 and Muir on Oct 30; teams carry their city, at most 15 lines, with the
  total in the header). Patch timeouts do not alert. Once ever, the first
  cron tick with a webhook posts "alerts armed", proving the cron egress
  path real alerts use (MaxPreps once refused every cron-context request).
- The dead man runs inside ticks, so it sees the full-run crons stopping or
  every seed failing, not total silence (every trigger gone, the account
  suspended, a Worker that throws at startup). A failed Friday sweep can go
  unreported until Tuesday (Thursday to Monday is 3.6 days).
- Texts name the board truthfully: "The board keeps serving run N" only when
  N is California-first; before the first one finishes they say the board
  is empty ("waiting for the first California-first sweep").
- Delivery: an outbox in the new `alerts` table (migration 0004, one
  CREATE TABLE). Each alert is claimed once by key (`run:73:failed`,
  `run:73:stuck`, `deadman:2026-10-05`, `doubles:73`); a failed post
  deletes the claim so the next tick retries, and a claim whose post never
  finished is retaken after 10 minutes. A finished run with no double
  bookings records its key without posting, so the check does not repeat;
  without a webhook the check does not run at all. A post the invocation
  dies after, before sent_at is written, goes out again 10 minutes later
  (at least once; Discord webhooks take no idempotency key). At most 4
  posts per sweep; texts are cut to Discord's limit. Runs started over 7
  days ago and pre-pivot runs never alert, so history does not replay on
  the first deploy or when the secret is set late.
- The webhook URL is the credential: it is validated before any fetch (a
  quoted or non-https value is refused), and no log line contains it; a
  refused post logs its HTTP status and retry-after.
- /admin/alert-test posts one unrecorded test message and returns
  `{ configured, sent, status }`; it exists only once this code is deployed
  (the pre-pivot worker answers the path with its plain-text banner and
  posts nothing). /admin/status lists the 5 newest alerts, and still
  answers if the alerts table is missing.
- Tests: 15 in test/engine.test.ts (each trigger, dedupe, retry after a
  failed post, retaking a stale claim, lookback and pre-pivot exclusions,
  the empty-board wording, the armed message, no webhook, the post and
  list caps, truncation, URL redaction and refused-post logging, never
  throwing, a missing alerts table, and the wiring into admin ticks, cron
  ticks, /admin/status and /admin/alert-test).
- Setup (Aaron): create a webhook in a Discord server (Server Settings,
  Integrations, Webhooks, New Webhook, Copy Webhook URL). Then add it in the
  Cloudflare dashboard (Workers & Pages, hs-slate, Settings, Variables and
  Secrets, Add, type Secret, name ALERT_WEBHOOK_URL, paste, Deploy), or with
  `npx wrangler secret put ALERT_WEBHOOK_URL` in your own terminal, so the
  URL never passes through a chat. Setting a secret deploys a new version of
  the currently live code, which ignores it. Set it only after the deploy:
  a secret change before it would make a new active version, and the
  preflight stops when the active version is not the pinned rollback
  target.

**Phase 8: docs.**

- README: correct the stale "~5,600 per week", "~3 req/s" and "~1,750
  teams", and document the two scopes, the pool size and the patch rules.
- engine.ts: correct the stale "a few hundred pages at most" patch comment
  (patches reach 1,608 today). Done in Phase 6.
- RECON addendum, covering the facts found here:
  - teamSize and stateCode on rankings rows;
  - the teamContext filter fields;
  - the NV #597 and CA rank-597 gap;
  - the scoreboard's Central Section gap and its complete calendar;
  - the 8-man division pages that return 404;
  - Central West's tagging.

## H. Dated follow-ups

**H.1 CIF playoff brackets. Revisit on 2026-11-08,** the first Sunday after
the regular season ends (B.3 dates it Aug 13 to Nov 7), when section
brackets should be posted, and again as each round posts through the
December state bowl games.

Measured early on 2026-11-05, from live payloads and last season's
(`.../football/25-26/schedule/.json`):

- Bracket contests carry c[12] (bracket id), c[13] (tournament id), c[34]=1
  and c[40]=true; `pageProps.tournaments` names the tournament and bracket.
  The parser stores none of this. c[2] is a creation stamp in Pacific time.
- An undecided slot is one real team, a tuple with a null id and name, a real
  date and c[28] "Game has multi teams or invalid dual teams." The placeholder
  filter hides it. A slot can also carry the 1900-01-01 TBA date. Whether a
  slot fills in place under the same contest id is not yet observed.
- 2025 next-round contests are stamped about 21:16 Pacific on Friday, in the
  same minute across teams, and bowl pairings about 13:30 on Sunday.
- Patches never insert games, so `* 16-17 * 11-12 TUE` and
  `* 16-17 * 11-12 SAT` sweeps were added for November and December.
- Both teams with T_IS_AWAY=2 means no home side is set, which is common on
  hosted bracket games, so the Neutral tag is unreliable there. Aaron chose to
  leave it as is.

- **Volume.** Re-measure playoff games from the CA scoreboard calendar
  (`data-contest-count` per date, one request per date) against B.3's rough
  450 to 750 estimate. Check that full sweeps and the Wednesday, Friday and
  Saturday patches still drain with the spare ticks E.2 assumes, and
  re-check D1 growth (E.4).
- **Undated newly posted bracket games.** `parseSchedule` skips a
  contest until MaxPreps dates it (B.5 item 7), so bracket games can stay
  off the board for days after they post. Check which form new bracket
  games take: the 1900-01-01 "Date is TBA" sentinel seen so far, a null
  kickoff, or a real date with a T00:00:00 time (which is stored and
  shown). Then read the distinct undated CA contests and their first-seen
  times (G, Phase 3 item 9) to see how many are waiting and for how long,
  and decide whether undated playoff games need a display path. The raw
  per-tick `tbaSkips` and `tbdSkips` log counts are per payload and count
  a CA-vs-CA contest twice.
- **Bracket opponents.** Check how not-yet-decided opponents appear in the
  payloads. If they arrive as "Tournament Opponent" style stand-ins, the
  placeholder filter hides those games until the opponent is known, which
  is the intended behavior but should be confirmed. A stand-in slot that
  is also undated counts as undated, not as a placeholder, because the date
  checks run first; it is hidden either way.

## Appendix

### Data quality findings (current production data)

A snapshot from the 2026-09-25 19:15 UTC D1 export. The junk-date and
placeholder-opponent filters and the natl_rank reset guard shipped
afterwards in b1c9fe7; the remaining items are independent of the pivot
and worth fixing anyway.

- **Junk-dated rows (fixed in b1c9fe7).** 13 board-visible rows sat on junk
  dates and the API served them if asked for those dates:
  - 1900-01-01: Green Valley at Foothill, NV;
  - 12 rows dated 2025: Shanley and Oak Grove Lutheran ND, and Poultney VT.
  - Across all live rows there are 24 such rows.
- **Placeholder opponents (fixed in b1c9fe7).** 16 live rows have an empty
  home or away id, and placeholder teams ("Tournament Opponent" and
  similar) exist in teams. They never reach today's board because they are
  untracked. A one-side-tracked CA rule would have let them through without
  the b1c9fe7 filter.
- **Missing team rows.** 20 games rows reference a school_id with no teams
  row.
- **Time-TBD kickoffs.** 5 board games have a known date but a T00:00:00
  kickoff time; they are stored and shown (unlike undated contests, B.5
  item 7).
- **Possible duplicate bookings.** Same-team same-date double bookings exist
  in NH: Gilford and Monadnock on Oct 10, Somersworth on Oct 30.
- **`games.status` never reads Final.** Past games read "Unknown" and future
  games "Pregame", so status cannot separate played from upcoming games.
- **Stale ranks.** 765 untracked teams keep a stale `state_rank` and
  `rating`. Finalize nulls `natl_rank` but never these.
- **Hidden rows.** None of the 157 hidden rows is on the current board. The
  ghost sweep is working and nothing is waiting on a full sweep to age off.
- **No retention.** 5,233 of 18,195 games rows are no longer re-seen by the
  serving run, including 2,841 future-dated ones: moved, deleted, or from
  teams that left the tracked set. They never display, but nothing prunes
  them. Harmless at this size; pruning would be a remote DELETE needing
  approval.
- **Wasted finalize writes (fixed in b1c9fe7).** The finalize natl_rank
  reset rewrote about 7,700 rows per sweep that were already NULL.

### Live request ledger (2026-09-25, 19:20:58 to 19:44:48 UTC, minimum gap 1.1 s)

| Purpose | Requests | Status |
|---|---|---|
| CA rankings HTML (buildId) | 1 | 200 |
| CA rankings data pages 1 to 43 | 43 | 200 |
| CA scoreboard HTML (Aug 21, Aug 28, Sep 4, Sep 11, Sep 18, Sep 24, Sep 25, Sep 26, Oct 30) | 9 | 200 |
| 8-man division rankings (data route, then HTML) | 2 | 404 |
| Game pages, used only to find team links | 6 | 200 |
| Team schedule payloads: 18-team stratified CA sample, 9 unlisted CA schools, 1 NV opponent | 28 | 200 |
| NV rankings data pages 1 to 4 | 4 | 200 |
| **Total** | **93** | |
