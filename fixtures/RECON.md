# Phase 1 recon notes (fetched 2026-08-09)

Fixtures in this directory were fetched live from MaxPreps on 2026-08-09 with
buildId `54856773-f793413a`, 9 total requests at 1 request per second.
Verification was exhaustive: every row of every rankings file and every contest
tuple of both schedules was checked mechanically.

## Spec confirmations

- Data route pattern works exactly as documented, including the trailing
  `/.json` form for both rankings and schedules.
- Rankings payloads: all 12 documented fields present on all 75 rows.
  totalCounts exact: PA 567, national 100, DC 0 (empty array), TX 1224.
  Ranks are 1 to 25 consecutive per page. Sanity anchors match: PA #1
  St. Joseph's Prep rating 102.78 id e6ce254d-240b-4081-a66e-26e1ced9a095,
  national editorial #1 St. John Bosco (CA).
- Schedule contest tuples: 41 slots, constant. Team tuples: 32 slots,
  constant. All documented indices verified on every contest and team entry:
  c[0], c[1], c[11], c[18], c[21], c[28], c[29], t[1], t[11], t[13] through
  t[20]. No positional shifts. Parser constants from the spec stand.
- Home/away: t[11] (1 = away, 0 = home) agreed with the c[29] description
  sentence in 18 of 18 contests that had a description, across both schedules.
- t[4] warning confirmed and strengthened: t[4] is the 1-based listing
  position inside c[0] (always 1 then 2). It is never a home/away flag, and
  listing order does not encode home/away either (Father Judge at
  St. Joseph's Prep 2026-10-17 lists the away team first; 5 of 11 Duncanville
  contests list the home team second). Use t[11] only.

## Drift from the spec (build accordingly)

1. buildId regex. The spec regex `"buildId":"([^"]+)"` now over-captures a
   JSON-escaped newline: it returns `54856773-f793413a\n` (19 chars, literal
   backslash n). Use `"buildId":"([a-zA-Z0-9._-]+)` instead. Verified against
   the saved HTML fixture buildid-page.html.
2. Deleted contests. Schedules contain tuples whose c[28] is
   "ContestState is Deleted." (2 in the PA fixture, 1 in TX). They keep full
   team data and a kickoff (sometimes machine-generated, with non-zero
   seconds), but have empty c[29] and null c[18]. The parser must skip them
   or the board shows ghost games. Decision: skip contests whose c[28]
   contains "Deleted"; store the extracted state word (Pregame etc.) in
   games.status for everything else.
3. schoolFormattedName is not always "(City, ST)". 23 of 75 ranking rows use
   a state-only parenthetical, e.g. "Duncanville (TX)", when the school name
   equals the city. City parsing must handle the one-token case. Decision:
   when no city is present in the parenthetical, leave city as the school
   name (observed to match in all such rows) or fall back to the teamLink
   city segment.
4. National (editorial) rankings rows carry rating null, strength null,
   movement "--", and ties-format records like "0-0-0". Parser must tolerate
   nulls there; national pages are only used for natl_rank.
5. Extra fields exist and are harmless: rankings rows also carry
   schoolNameAcronym and teamSize; contest tuples have 41 slots of which
   c[5] is a venue name string (e.g. "Cotton Bowl", "Franklin Field"),
   c[37]/c[38] are perspective-ordered team tuple copies (subject team then
   opponent). Not used, documented for the future. c[5] shows off-site
   venues that t[11] cannot reveal; no neutral-site (same t[11]) pair was
   observed in these fixtures.
6. Zip codes can be ZIP+4 strings in team tuples, e.g. "75116-3099".
   zip3 logic must slice the first 3 digits, which still works.
7. Descriptions have a double space after "@" and can name the opponent with
   a full "(City, ST)" parenthetical. Only matters for validation tooling.

## Unexercised branches (spec logic kept, but not observed in fixtures)

- Null c[11] TBD kickoffs: none present.
- Neutral-site same-t[11] pairs: none present.
- "has a home game" / "hosts" description phrasings: none present; every
  description was written from the away team's perspective.
- Non-zero records and non-preseason contest states (Final etc.): preseason
  data only.

## Fixture inventory

- buildid-page.html: PA rankings page 1 HTML, for buildId resolver tests.
- rankings-pa-1.json, rankings-natl-1.json, rankings-dc-1.json,
  rankings-tx-1.json: rankings data route payloads, page 1.
- schedule-pa1.json: St. Joseph's Prep (PA #1) schedule payload, 10 contests.
- schedule-tx.json: Duncanville (TX #1) schedule payload, 11 contests.
- schedule-bayport.json: Bay Port (Green Bay, WI) schedule payload fetched
  2026-08-10 with buildId 63448f28-5f00cc6a. 10 contests: one soft-deleted
  (Bay Port at Neenah 2026-08-13, contest
  0d11a1eb-1e90-462e-a696-1291f0947096, null box URL) and nine Pregame
  including Middleton 2026-08-20 (2aa54519-c3eb-482f-adfc-6fc9e8ac5bbb).
  Regression fixture for the deleted-contest skip.
- schedule-hi-campbell.json: Campbell (Ewa Beach, HI) schedule payload
  fetched 2026-08-12 with buildId a57f9b82-484365df. 9 contests including
  the played Aug 7 Waipahu game (empty c[28] on a completed contest) and
  the Aug 21 Moanalua matchup. Fixture for the owner-record harvest:
  standingsData reads 0-1 while lastYearStandingsData reads 9-3.
- schedule-ar-greenwood.json: Greenwood (AR) schedule payload fetched
  2026-08-18 with buildId 0571aa62-26b06c49. 12 contests: ten live plus two
  soft-deleted, including the Aug 18 Greenwood at Fayetteville contest
  fff4c53f-f869-487b-9e98-02347162f406 that ghosted the production board
  (adopted alive by run 11 on 2026-08-17, soft-deleted upstream after).
  Fixture for the daily patch's ghost sweep: the patch must stamp
  games.hidden_at on it while its row is board-visible.
- schedule-ca-vista-del-lago.json, schedule-ca-central-west.json,
  schedule-ca-florin.json: California schedule payloads fetched 2026-09-25
  with buildId f9f02208-6222a4aa during the CA sizing pass (see
  docs/ca-focus-report.md). Each carries one junk contest the parser used to
  store as a game: Vista del Lago's 8700fc5f-8641-4bdc-a586-449d17ebe665 is
  dated 1900-01-01 with c[28] "Date is TBA." (the real Oct 2 game at
  Liberty is listed separately); Central West's
  c3c1351e-ed2a-4420-aeec-642323123d31 is against "Varsity Opponent"
  (school 23bae8a4-95f3-4f43-99bb-9c0a28566b66, state "  "); Florin's
  f2a4f47c-af4e-4166-afd8-5a38bec20949 has an opponent tuple whose identity
  fields (school id, link, name, city, state, zip, mascot) are all null
  while t[11] still says away (c[28] "Game has multi teams or invalid dual
  teams."); the old parser stored it with away_id ''.
  Fixtures for the junk-date and placeholder-opponent filters. Since the
  California-first Phase 1 parser, Vista del Lago's 1900-01-01 contest is
  counted as undated (tbaSkips) rather than junk-dated; the 1900-01-01
  kickoff plus "Date is TBA." is how MaxPreps marks an unset date.
- rankings-ca-1.json, rankings-ca-43.json, rankings-nv-4.json,
  schedule-ca-sierra.json: fetched 2026-09-25 23:07 UTC with buildId
  a4e854e7-33dacbb4 (5 GETs including the buildId page) for the
  California-first parsers. CA page 1 carries totalCount 1052; page 43 is
  the list's last page, 2 rows, ending with Shandon at rank 1053 because
  California's ranks skip 597. NV page 4 holds North Tahoe (#76) and South
  Tahoe (#597, its California-ordering rank) with stateCode CA among
  Nevada's 79 teams. Sierra (Tollhouse) is an 8-man program: teamSize 8,
  "Division 8 Man", league "8-Man Freelance (8 Man)", empty rankingsData,
  and a Sep 18 home game against listed 11-man McFarland (a crossover).
- meta.json: fetch timestamp, buildId, chosen teams.

## Addendum (2026-08-12): current-season records in schedule payloads

The rankings lists' overall field lags several days behind the team pages
(Hawaii teams still 0-0 on the lists despite games played Aug 7-8). The
schedule payload carries the live record at
`pageProps.teamContext.standingsData.overallStanding.overallWinLossTies`
("0-1" for Campbell, "1-0" for Moanalua, both verified live 2026-08-12).
Sharp edge: `pageProps.teamContext.lastYearStandingsData` has the exact
same `overallStanding.overallWinLossTies` leaf holding the PRIOR season
("9-3" for Campbell), and a sibling `year` field distinguishes them
(standingsData.year "26-27" vs lastYearStandingsData.year "25-26"). The
parser anchors on the standingsData path; never key-search for the leaf.
Also observed: a completed contest (Campbell vs Waipahu Aug 7) carries an
EMPTY c[28], parsing to status "Unknown"; it is not dead and keeps its row.

## Addendum (2026-08-10)

Live re-verification after ghost games surfaced on the production board:

- Drift item 1 reproduced on the rotated buildId: the raw HTML value is now
  "63448f28-5f00cc6a\n" (literal backslash n). The constrained regex stays
  mandatory.
- Drift item 2 extended: contests adopted while Pregame can be soft deleted
  later, and Canceled is another dead state. The parser now skips any c[28]
  containing Deleted or Canceled (case insensitive, raw-string match) and
  returns the skips separately from anomalies; the engine logs their count
  per tick. Rows adopted before deletion age off the board when the next run
  finalizes, because their last_seen_run stops advancing.

## Addendum (2026-11-07): final scores and the dead check

Validated against 57 MaxPreps game pages and about 1,850 distinct contests
by the 2026-11-07 research pass, then checked against a capture of all
1,532 tracked schedules (18:45:07 to 18:50:40 UTC, buildId
6166ab4b-a899f4ec, which did not rotate): 11,016 distinct contests.

Slot names come from a payload's featuredGameData block, a named copy of
one contest:

- c[15] contestState: 1 Deleted, 2 Pregame, 3 In progress, 4 Final, 5
  kickoff passed with no score reported. The capture holds 1,032, 417, 9,
  9,554 and 4 of them, and no other value. MaxPreps has no canceled or
  postponed state: a canceled game becomes a deleted contest, a rescheduled
  one a deleted contest plus a new contest id.
- c[3] isDeleted: true on exactly the state 1 contests (all 1,032).
- c[4] hasResult: true on every final, and on 70 dead contests that kept a
  stale or junk result (Ayala 60 at St. John Bosco 59, which never
  happened; 1584-0 on 07610490).
- c[23] overtime periods, c[29] the description sentence: not read.
- c[28] is reasonWhyCannotEnterScores, not a status. Finals and in-progress
  games carry "", a state-restriction sentence (games hosted in AZ, UT, CO
  or FL) or "Contest is bound to a tournament.", so games.status still
  reads Unknown on them, as it always has.
- Team tuples: t[5] result letter W, L or T; t[6] integer points (0 is a
  real shutout; 96 is the capture's highest); t[8] isForfeit, on the
  forfeiting team, always the L; t[11] homeAwayType, 2 on both teams at a
  neutral site, where MaxPreps' own pages put c[0][0] at home.
- Forfeits post nominal points (2-0, 1-0, 7-0, 21-0, even 0-0) or keep an
  overturned on-field score where the winner has fewer points, so the
  winner is the W, never the bigger number. Some forfeits carry no flag
  anywhere, MaxPreps' game page included, and read as a plain 2-0: 7 of the
  46 the research pass found, and 9 unflagged 2-0 or 1-0 finals in the
  capture against 134 flagged forfeits.

### Parser changes

- Dead check: c[3] === true or c[15] === 1 first, the Phase 1 c[28] text
  match kept as the fallback. A contest dead on one primary signal without
  the other, or on the text alone, is still skipped but logged as "state"
  drift; none in the capture is. On the capture this adds 24 dead
  contests to the 1,008 the text match found, every one of them already
  skipped for another reason: 19 deleted bye weeks and open slots whose
  c[28] reads "Game has multi teams or invalid dual teams."
  (placeholderSkips before, 18 of them with a null-identity opponent, one
  with an all-zero id) and 5 deleted leftovers dated 1900-01-01 whose
  c[28] reads "Date is TBA." (tbaSkips before, so they were recorded in
  undated_contests). Stored games, team rows and the 9,950 board-visible
  games are unchanged (test/dead-proof.test.ts). No live contest in the
  capture is dated 1900-01-01, so tbaSkips is empty on current data.
- ParsedSchedule.results: one entry per Game contest with its state and,
  on a valid final (state 4, hasResult, letters W/L or T/T, integer points
  0 to 199 on both teams), the two scores keyed by school id with the games
  row's home and away, the winner and the forfeiting team. Anything else
  with result data is logged as drift and yields no final. The capture
  yields 9,554 finals and no drift.

### Fixture inventory (2026-11-07, buildId 6166ab4b-a899f4ec)

Copied byte for byte from the capture and the research pass, not
refetched. Like every schedule fixture before them they are verbatim
payloads, so they keep MaxPreps' own non-ASCII text (a U+2013 dash in a
ticketing blurb).

- schedule-ca-mater-dei.json (137,914 bytes, capture 18:46 UTC): the
  one-point finals St. John Bosco 35 at Mater Dei 36 (465916c3, Oct 30) and
  Centennial 9 at Mater Dei 10 (603cf5d1); Mater Dei 32 at Orem (UT) 26
  (0812d6d2) under the state-restriction c[28] sentence; two deleted
  Middlesboro rows; the Nov 13 playoff game, Pregame.
- schedule-ca-st-john-bosco.json (134,091 bytes, capture 18:45 UTC): the
  deleted 51091a64 with its phantom Ayala W 60, St. John Bosco L 59 and
  hasResult true; its own copy of 465916c3, identical to Mater Dei's.
- schedule-ca-pasadena.json (118,360 bytes): Pasadena is not a tracked
  team, so this is the research copy fetched 17:16 UTC. Seven forfeits,
  all flagged on Pasadena: Burroughs 2 at Pasadena 0 (92e945b5), the
  neutral Muir 1 vs Pasadena 0 at the Rose Bowl (8bf6af58), and South
  Pasadena 2 at Pasadena 0 (d6b02663) with the time TBA (T00:00:00). Its
  deleted duplicate 147f5fca keeps W 2 / L 0 without the flag; 818f5b7a is
  a deleted South Pasadena at Pasadena dated 1900-01-01 under "Date is
  TBA.". Also the shutout Pasadena 0 at Kennedy 44 (e1ebe527).
- schedule-ca-buchanan.json (126,452 bytes, capture 18:46 UTC): Golden
  West W 27 at Buchanan L 63 (12acffc3), a forfeit by Buchanan applied
  after play, so the winner has fewer points; the overtime one-pointer
  Buchanan 35 at Sanger 34 (4c0ef4eb, c[23] 1); the shutout Clovis North 0
  at Buchanan 52 (ab20d3e8); a deleted twin of the Clovis game.
- schedule-ca-gahr.json (125,334 bytes, capture 18:49 UTC): the tie Valley
  Christian (Cerritos) T 35 at Gahr T 35 (dfd05fc0); record 6-4-1.
- schedule-ca-san-lorenzo.json (119,644 bytes, capture 18:49 UTC): Newark
  Memorial at San Lorenzo (78e53868, Nov 6 15:30), state 5, still without a
  score a day later; two deleted rows.
- schedule-ca-james-lick.json (110,029 bytes, capture 18:50 UTC): 0-8, all
  2-0 forfeit losses. Four are flagged (ff20e1b9, ad0eacc7, 0338b889,
  ed201bce) and four carry no flag (595e9d5f, b953492b, 8adc28f3,
  4fc1d7fa); four deleted rows, among them b953492b's twin 12735039.
- schedule-ca-rancho-dominguez.json (124,979 bytes, capture 18:45 UTC): the
  deleted bye week f22f9add (c[5] "Bye Week ", null-identity opponent,
  t[11] 2 on both teams, c[28] "Game has multi teams or invalid dual
  teams."); three deleted copies of a canceled Sep 3 Verbum Dei Jesuit game
  with no live twin; the neutral final Westchester 18 vs Rancho Dominguez
  12 (b649c3f6).
- schedule-pa-william-penn-charter.json (119,251 bytes, research live watch
  17:42 UTC): Malvern Prep at William Penn Charter (ac8e3b30), kicked off
  12:00 ET and in progress (state 3): no letters, no points, hasResult
  false, c[28] "".

## Addendum (2026-12-12): schedule pages moved to RSC

Between 2026-12-09 14:00 UTC (patch run 190, the last good schedule read)
and 2026-12-10 12:30 UTC (finals check 136, the first failure) MaxPreps
moved team schedule pages to the Next.js App Router. Measured 2026-12-12:

- `/_next/data/<buildId>/<team>/schedule/.json` answers 200 text/html, the
  full page (about 540 KB), whatever the buildId. Rankings data routes still
  answer JSON.
- `<team>/schedule/?_rsc` with the header `RSC: 1` answers text/x-component
  (about 200 to 260 KB). Any `_rsc=<value>` gets a 307 to a bare `_rsc`; a
  `cb=<ms>` placed before it survives and misses every cache tier. Without
  the header the same url answers the HTML page. A team that does not exist
  answers 404. The page's `x-mp-caching-rules` says edge 10 minutes, as
  before, and the CDN varies only on Accept-Encoding and Origin: a request
  with a browser's router headers (Next-Router-State-Tree, or
  Next-Router-Prefetch) answers 307 to `?_rsc&_rsc=<hash>`, that 307 is then
  served from cache (X-Cache HIT) to a plain `RSC: 1` request on the bare
  `?_rsc`, and following it loops. A unique `cb` misses the cache and
  answers 200, so every schedule read carries one.
- 40 tracked teams sampled from D1 (20 CA, 20 elsewhere) all read through
  the adapter: owner matched, record present, 483 games, 480 finals; the
  only anomalies were the usual neutral-site notes.
- One row (`12:` on the 6 pages measured) is the client component
  `["$","$L37",null,{pageProps,pageConfig,resolvedTrackingData,children}]`.
  Its pageProps has the data route's keys less teamAdConfig and
  isBsnDarkReleaseEnabled, and the same positional contest tuples: 9 of
  Mater Dei's 13 contests are byte-identical to its 2026-11-07 capture (the
  other 4 are playoff games that changed since). It holds two references,
  `$12:props:pageProps:teamContext:teamSeasonPickerData:0`, on
  mostRecentAdminGenderSportSeasonLevel and
  mostRecentPublicGenderSportSeasonLevel.
- Hint rows have no id (`:HL[...]`), and text rows (`<id>:T<hex bytes>,`)
  hold raw newlines, so rows are read by byte length, not by line.

Fixture: schedule-ca-valley-center.rsc (the RSC payload as served
2026-12-12 02:18 UTC, buildId de868864-8772fe1b): Valley Center's season,
with its CIF bowl game against King's Academy (23d7d2ef, Dec 11) final,
King's Academy 35, Valley Center 14, a neutral site (isAway 2 on both).
Kept byte for byte by `fixtures/*.rsc -text` in .gitattributes.
