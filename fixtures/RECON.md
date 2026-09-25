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
