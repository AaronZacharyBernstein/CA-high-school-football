// Queue engine. A full run is seeded with page 1 of every state rankings
// list plus the national pages; every tick (cron minute or /admin/run call)
// drains one batch with a small fetch pool, writes idempotent upserts via
// chunked DB.batch, and advances the run state machine: seeding -> active
// (rankings -> scopes and schedules -> enrichment -> rating pages) -> done,
// failed or tripped. The California-first stages are described above
// advance().
//
// Concurrency model: cron ticks fire every minute and a tick can outlive a
// minute, so ticks overlap. Safety comes from: an atomic run-id claim on
// seed (claimRunId: the live-run check, MAX+1 and the insert are one
// statement, so a second seeder of the same run type gets no id), a fetch
// budget that keeps a tick inside the stale-claim window, claim
// timestamps in the payload JSON so only stale working rows get reset,
// idempotent enqueue inserts, and attempts capping every item at
// MAX_ATTEMPTS claims. Failed runs keep the board on the last good run; the
// California-scope and national-pool floors stop payload drift from
// publishing a gutted board.

import {
  NATL_LIST_SIZE,
  NATL_PAGES,
  NO_CACHE_HEADERS,
  PAGE_SIZE,
  STATE_SLUGS,
  buildIdSourceUrl,
  extractBuildId,
  isEightManProgram,
  isFullListSlug,
  natlPoolSize,
  natlRankingsUrl,
  pagesForTotal,
  parseNatlPage,
  parseNatlRankings,
  parseRankingsList,
  parseSchedule,
  scheduleUrl,
  seasonWindow,
  seedQueueItems,
  stateRankingsUrl,
  type StateRankRow,
  type TeamContext,
} from "./scrape";
import { NATL_ORDER_SQL, natlCut } from "./board";
import { finalsDrift, harvestItem, uncachedSince } from "./finals";
import { addDays, todayEt } from "./util";

export interface Env {
  DB: D1Database;
  FETCHER: DurableObjectNamespace;
  ADMIN_KEY?: string;
  // Discord webhook for failure alerts (src/alerts.ts), a wrangler secret.
  // Unset, alerts are only logged.
  ALERT_WEBHOOK_URL?: string;
}

const BATCH_LIMIT = 250;
const CONCURRENCY = 6;
const MAX_ATTEMPTS = 3;
const SQL_CHUNK = 40;
// A cron tick only seeds when the newest viable run is older than this, so a
// run finishing early in a two-hour cron window does not trigger a re-scrape
// storm. Admin ticks seed whenever no run is active.
const CRON_RESEED_MS = 6 * 60 * 60 * 1000;
// Working rows whose claim is older than this are considered abandoned by a
// crashed tick and go back to pending. Live ticks finish a batch well within
// this window, so overlapping ticks do not steal each other's rows.
const STALE_WORKING_MS = 5 * 60 * 1000;
// A tick stops starting fetches this long after its claim and hands the
// unstarted rows back, so its settles land inside STALE_WORKING_MS even when
// MaxPreps is slow (in-flight fetches are bounded at 25 s). Without it a
// slow but working upstream made every batch outlive the window; its rows
// were reclaimed three times, retired as failed although every fetch
// succeeded, and the failed-schedule guard then failed the run.
const FETCH_BUDGET_MS = 3 * 60 * 1000;
// Runs stuck in seeding (crash mid-seed) or active (unforeseen wedge) get
// failed by these timeouts so the pipeline can always start a fresh run.
const SEED_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 24 * 60 * 60 * 1000;
// Circuit breaker. MaxPreps refuses a blocked client with 403 (as it did
// every cron-colo fetch on 2026-08-11/12) or 429. Retrying against a server
// that is refusing us only burns requests, so once one batch has seen this
// many such responses the rest of the batch is not fetched, the run closes
// as 'tripped' ('patch_tripped' for patches), and cron ticks of BOTH run
// types stay idle for the cooldown, which outlasts any two-hour cron
// window. The board stays on the last done run, as with any failed run.
// Admin ticks ignore the cooldown: a person asking for a run decides. The
// finals check and the Fetch final button (src/finals.ts) trip the same
// breaker and wait out the same cooldown (see breakerCooldown).
export const BREAKER_THRESHOLD = 5;
export const BREAKER_COOLDOWN_MS = 2 * 60 * 60 * 1000;

// Daily record patch runs: a second, lightweight run type. A patch fetches
// the schedule pages of the teams in displayed games (both sides, every
// California game and the national list's top N, plus a margin on
// look-ahead days): the last two ET days to
// refresh records, and the next three for the look-ahead ghost sweep (see
// patchTick for the skip rules). It also fetches the 4 national pages,
// because MaxPreps publishes the editorial Top 100 on Mondays, after the
// Monday sweep (see applyNatlStatements). It writes only teams.record,
// teams.schedule_at and updated_at (recordWrite, shared with full runs),
// natl_rank and natl_run of existing teams rows (all four pages or
// nothing), the ghost sweep's hidden_at, and the final scores its payloads
// carry (game_finals through finalsHarvest, src/finals.ts: score data only,
// never games). Two invariants protect board visibility, which keys on the
// latest run with status 'done' (api.ts serving) and on last_seen_run >=
// joins:
//   1. A patch run row must NEVER reach status 'done'. It would become the
//      board's serving run and every game not re-seen by it would vanish.
//   2. A patch must NEVER insert games rows or update their scrape-derived
//      columns. Half-updated games under the previous run's visibility
//      would serve mixed states. The single sanctioned exception is the
//      ghost sweep: stamping games.hidden_at (and nothing else) on a
//      contest whose fetched payload marks it dead (deleted, see deadReason
//      in src/scrape.ts) while its row is still board-visible. Hiding only
//      ever REMOVES a confirmed-dead game from the board, and a patch never
//      clears hidden_at, so a patch cannot add to or alter what the serving
//      run displays. game_finals is not games: a stored final changes the
//      score a game shows, never whether or where it shows.
// Patch lifecycle: patch_seeding -> patch_active -> patch_done or
// patch_failed. tick() and patchTick() each match their own status strings
// exactly, so the two state machines never adopt each other's runs.
export const PATCH_CRON = "* 14-15 * * *";
// A patch is at most about 1,100 pages (a heavy week's Friday look-ahead,
// report E.3), about 5 ticks, and drains well within its two-hour window;
// anything older is wedged. Kept well under the ~22h gap to the
// next window so a wedged patch is failed before the next seed attempt.
const PATCH_TIMEOUT_MS = 3 * 60 * 60 * 1000;

interface RunRow {
  run_id: number;
  started_at: string;
  status: string;
  build_id: string;
  schedules_enqueued: number;
  // 'ca-first' for runs (full or patch) this engine seeded; NULL for runs
  // the pre-pivot engine seeded. See migrations/0003.
  engine?: string | null;
}

// The runs.engine mark of the runs this engine seeds (the API reads it to
// tell a California-first serving run from a pre-pivot one).
export const ENGINE = "ca-first";

// The lowest run id that started at or after ?1, found through
// idx_runs_started without walking older runs. Run ids and start times rise
// together, so this is MIN(run_id) over the window.
export const FIRST_RUN_SINCE_SQL = "SELECT run_id AS id FROM runs WHERE started_at >= ?1 ORDER BY started_at LIMIT 1";

interface QueueRow {
  id: number;
  kind: string;
  url: string;
  payload: string | null;
  attempts: number;
}

export interface TickReport {
  state: "idle" | "seeded" | "working" | "done" | "failed";
  runId: number | null;
  processed?: number;
  failed?: number;
  notFound?: number;
  deadSkips?: number;
  dateSkips?: number;
  placeholderSkips?: number;
  // Undated contests (see ParsedSchedule.tbaSkips and tbdSkips). Raw
  // per-payload diagnostics like the other skip counts: a contest both
  // tracked teams list counts twice.
  tbaSkips?: number;
  tbdSkips?: number;
  // Ghost sweep, patch ticks only: board-visible contests this tick hid
  // because their payload marked them dead (deleted).
  hidden?: number;
  queue?: Record<string, number>;
  note?: string;
}

// Every MaxPreps request goes through the geo-pinned Fetcher DO (see
// fetcher.ts): cron invocations run in colos whose egress MaxPreps 403s,
// so nothing here may call fetch() against MaxPreps directly. The name
// encodes the location hint; changing hints must use a fresh name so a new
// object is placed accordingly (hints only apply on first creation). The
// finals check and the Fetch final button (src/finals.ts) use it too.
const FETCHER_NAME = "maxpreps-enam-1";

export function proxied(env: Env, url: string, headers?: Record<string, string>): Promise<Response> {
  const stub = env.FETCHER.get(env.FETCHER.idFromName(FETCHER_NAME), { locationHint: "enam" });
  // The DO bounds its upstream fetch at 20s; this outer bound covers the DO
  // hop itself so no tick can stall on a single page indefinitely.
  return stub.fetch(`https://fetcher.internal/?url=${encodeURIComponent(url)}`, {
    headers,
    signal: AbortSignal.timeout(25_000),
  });
}

async function fetchText(env: Env, url: string, headers?: Record<string, string>): Promise<string> {
  const res = await proxied(env, url, headers);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// Every buildId lookup (full and patch seeds, cron or admin, the mid-run
// recovery in maybeRecoverBuildId, and the finals fetches' re-resolve on a
// 404) goes through here, so all of them bypass stale CDN edges; see
// buildIdSourceUrl.
export async function resolveBuildId(env: Env): Promise<string> {
  const html = await fetchText(env, buildIdSourceUrl(Date.now()), NO_CACHE_HEADERS);
  const bid = extractBuildId(html);
  if (!bid) throw new Error("buildId not found in source page");
  return bid;
}

// A statement for runBatch, or a function that builds one (or null, nothing
// to run) just before its chunk is sent: the finals harvest stamps a stored
// final with the time it is written, not the time its tick started (see
// finalsHarvest in src/finals.ts).
export type BatchItem = D1PreparedStatement | (() => D1PreparedStatement | null);

export async function runBatch(db: D1Database, statements: readonly BatchItem[]): Promise<void> {
  for (let i = 0; i < statements.length; i += SQL_CHUNK) {
    const chunk: D1PreparedStatement[] = [];
    for (const s of statements.slice(i, i + SQL_CHUNK)) {
      const built = typeof s === "function" ? s() : s;
      if (built) chunk.push(built);
    }
    if (chunk.length > 0) await db.batch(chunk);
  }
}

async function activeRun(db: D1Database): Promise<RunRow | null> {
  return db
    .prepare("SELECT * FROM runs WHERE status='active' ORDER BY run_id DESC LIMIT 1")
    .first<RunRow>();
}

// Queue hygiene at seed time: drop rows belonging to finished runs only.
// Full and patch seeders must ignore each other's live runs, so rows of any
// run still seeding or active (either type) survive; an unguarded sweep
// would strand a mid-flight run with an empty queue.
const QUEUE_HYGIENE_SQL = `DELETE FROM scrape_queue
   WHERE run_id <> ?1 AND run_id NOT IN
     (SELECT run_id FROM runs
      WHERE status IN ('seeding','active','patch_seeding','patch_active'))`;

// Fenced on the run still being live, so a straggler tick holding a stale
// view of a run another tick finished cannot flip its outcome.
async function failRun(db: D1Database, runId: number, note: string): Promise<void> {
  await db
    .prepare("UPDATE runs SET status='failed', finished_at=?1, notes=?2 WHERE run_id=?3 AND status IN ('seeding','active')")
    .bind(new Date().toISOString(), note, runId)
    .run();
}

// Claim the next run id in ONE statement: the live-run check, the MAX+1 and
// the insert are atomic, so two seeders (Cloudflare delivered one cron
// minute twice, 19 ms apart, on run 68) can never both go live under
// distinct ids. The id sits in a scalar subquery because a top-level
// aggregate would return a row even when the WHERE is false. Returns null
// when a live run of this type exists or another seeder won.
async function claimRunId(
  db: D1Database,
  startedAt: string,
  buildId: string,
  status: "seeding" | "patch_seeding",
  live: string[],
  engine: string | null,
): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO runs (run_id, started_at, status, build_id, engine)
       SELECT (SELECT COALESCE(MAX(run_id), 0) + 1 FROM runs), ?1, ?2, ?3, ?4
       WHERE NOT EXISTS (SELECT 1 FROM runs WHERE status IN (${live.map((l) => `'${l}'`).join(", ")}))
       RETURNING run_id`,
    )
    .bind(startedAt, status, buildId, engine)
    .first<{ run_id: number }>();
  return row?.run_id ?? null;
}

// Seed a new run: claim its id with claimRunId, insert queue rows while
// status='seeding', then flip to active. A crash mid-seed leaves a seeding
// row that the timeout sweep fails; it is never picked up as a partial
// active run.
async function seedRun(env: Env): Promise<RunRow | null> {
  const db = env.DB;
  const buildId = await resolveBuildId(env);
  const startedAt = new Date().toISOString();
  const runId = await claimRunId(db, startedAt, buildId, "seeding", ["seeding", "active"], ENGINE);
  if (runId === null) return null; // a live run exists, or another seeder won
  await db.prepare(QUEUE_HYGIENE_SQL).bind(runId).run();
  await runBatch(
    db,
    seedQueueItems(buildId).map((i) =>
      db
        .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (?1, ?2, ?3, ?4)")
        .bind(runId, i.kind, i.url, JSON.stringify({ slug: i.slug, page: i.page })),
    ),
  );
  await db.prepare("UPDATE runs SET status='active' WHERE run_id=?1 AND status='seeding'").bind(runId).run();
  return {
    run_id: runId,
    started_at: startedAt,
    status: "active",
    build_id: buildId,
    schedules_enqueued: 0,
    engine: ENGINE,
  };
}

// Claim one batch for a run: reclaim rows whose claim timestamp went stale
// (their tick crashed or outlived STALE_WORKING_MS; live overlapping ticks
// keep theirs), retire rows that exhausted their attempts, then take up to
// BATCH_LIMIT pending rows stamped with this tick's claim timestamp. Rows
// with fewer attempts go first, so a short upstream blip costs many rows one
// attempt each instead of burning one batch's three attempts in three
// consecutive minutes.
// Attempts are bumped at claim time, so any row is claimed at most
// MAX_ATTEMPTS times. Shared by full and patch ticks.
async function claimBatch(
  db: D1Database,
  runId: number,
  nowMs: number,
  nowIso: string,
): Promise<QueueRow[]> {
  const staleIso = new Date(nowMs - STALE_WORKING_MS).toISOString();
  await db
    .prepare(
      `UPDATE scrape_queue SET status='pending'
       WHERE run_id=?1 AND status='working'
         AND COALESCE(json_extract(payload, '$.ts'), '') < ?2`,
    )
    .bind(runId, staleIso)
    .run();
  await db
    .prepare(
      "UPDATE scrape_queue SET status='failed' WHERE run_id=?1 AND status='pending' AND attempts>=?2",
    )
    .bind(runId, MAX_ATTEMPTS)
    .run();
  const claimed = await db
    .prepare(
      `UPDATE scrape_queue
       SET status='working', attempts=attempts+1,
           payload=json_set(COALESCE(payload, '{}'), '$.ts', ?4)
       WHERE id IN (SELECT id FROM scrape_queue
                    WHERE run_id=?1 AND status='pending' AND attempts<?2
                    ORDER BY attempts, id LIMIT ?3)
       RETURNING id, kind, url, payload, attempts`,
    )
    .bind(runId, MAX_ATTEMPTS, BATCH_LIMIT, nowIso)
    .all<QueueRow>();
  return claimed.results;
}

// Outcome writes are fenced on still owning the claim: a tick that outlived
// STALE_WORKING_MS has had its rows handed to another tick, and its late
// status updates must not flip rows that tick (or a finished phase) already
// settled. Ownership = status still 'working' with our claim timestamp in
// the payload.
function settleDone(db: D1Database, item: QueueRow, nowIso: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE scrape_queue SET status='done'
       WHERE id=?1 AND status='working' AND json_extract(payload, '$.ts') = ?2`,
    )
    .bind(item.id, nowIso);
}

function settleFailure(db: D1Database, item: QueueRow, nowIso: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE scrape_queue
       SET status = CASE WHEN attempts >= ?2 THEN 'failed' ELSE 'pending' END
       WHERE id = ?1 AND status='working' AND json_extract(payload, '$.ts') = ?3`,
    )
    .bind(item.id, MAX_ATTEMPTS, nowIso);
}

// buildId rotation recovery: 404s on data routes mean MaxPreps deployed
// mid-run. Trigger on 3+, or on any 404 when the whole (small tail) batch
// 404'd. Rewrite pending URLs and refund their attempts once per rotation.
async function maybeRecoverBuildId(
  env: Env,
  run: RunRow,
  notFound: number,
  outcomeCount: number,
): Promise<void> {
  if (notFound >= 3 || (notFound > 0 && notFound === outcomeCount)) {
    try {
      const fresh = await resolveBuildId(env);
      if (fresh !== run.build_id) {
        await env.DB.batch([
          env.DB
            .prepare(
              "UPDATE scrape_queue SET url=replace(url, ?1, ?2), attempts=0 WHERE run_id=?3 AND status='pending'",
            )
            .bind(run.build_id, fresh, run.run_id),
          env.DB.prepare("UPDATE runs SET build_id=?1 WHERE run_id=?2").bind(fresh, run.run_id),
        ]);
        run.build_id = fresh;
      }
    } catch (err) {
      console.log(`buildId re-resolve failed: ${String(err)}`);
    }
  }
}

type FetchOutcome =
  | { item: QueueRow; kind: "ok"; payload: unknown }
  | { item: QueueRow; kind: "retry" }
  | { item: QueueRow; kind: "retry404" }
  | { item: QueueRow; kind: "blocked"; status: 403 | 429 };

interface PoolResult {
  outcomes: FetchOutcome[];
  // 403 and 429 responses seen by this batch; see BREAKER_THRESHOLD.
  blocked403: number;
  blocked429: number;
}

// Items left unfetched after the breaker trips stay 'working' under a run
// that is being closed, so no tick claims them again.
// Every data route is fetched on the run's CURRENT buildId, whatever id its
// stored url carries: maybeRecoverBuildId rewrites only rows that are
// pending when it runs, so a row another tick held at that moment (or one
// enqueued by a tick that read the run before the recovery) would otherwise
// keep 404ing on the retired id until it failed for good.
const DATA_ROUTE_ID = /\/_next\/data\/[^/]+\//;

function onBuildId(url: string, buildId: string): string {
  return url.replace(DATA_ROUTE_ID, `/_next/data/${buildId}/`);
}

// Read after claimBatch: recovery rewrites the pending rows and the runs row
// in one atomic batch, so an id read after the claim is at least as new as
// any rewrite of the rows just claimed.
async function refreshBuildId(db: D1Database, run: RunRow): Promise<void> {
  const row = await db
    .prepare("SELECT build_id FROM runs WHERE run_id=?1")
    .bind(run.run_id)
    .first<{ build_id: string }>();
  if (row?.build_id) run.build_id = row.build_id;
}

async function fetchPool(
  env: Env,
  items: QueueRow[],
  buildId: string,
  deadlineMs: number,
): Promise<PoolResult> {
  const result: PoolResult = { outcomes: [], blocked403: 0, blocked429: 0 };
  let next = 0;
  const worker = async () => {
    while (
      next < items.length &&
      result.blocked403 + result.blocked429 < BREAKER_THRESHOLD &&
      Date.now() < deadlineMs
    ) {
      const item = items[next++];
      try {
        const res = await proxied(env, onBuildId(item.url, buildId));
        if (res.status === 404) {
          result.outcomes.push({ item, kind: "retry404" });
        } else if (res.status === 403 || res.status === 429) {
          if (res.status === 403) result.blocked403++;
          else result.blocked429++;
          result.outcomes.push({ item, kind: "blocked", status: res.status });
        } else if (!res.ok) {
          result.outcomes.push({ item, kind: "retry" });
        } else {
          result.outcomes.push({ item, kind: "ok", payload: await res.json() });
        }
      } catch {
        result.outcomes.push({ item, kind: "retry" });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return result;
}

const EMPTY_POOL: PoolResult = { outcomes: [], blocked403: 0, blocked429: 0 };

// Rows this tick claimed but never started (the fetch budget ran out) go
// back to pending with their claim's attempt refunded, fenced on still
// owning the claim. After a breaker trip they stay 'working' under the
// closed run instead, as designed.
function releaseUnstarted(
  db: D1Database,
  items: QueueRow[],
  pool: PoolResult,
  nowIso: string,
): D1PreparedStatement[] {
  if (breakerTripped(pool)) return [];
  const started = new Set(pool.outcomes.map((o) => o.item.id));
  return items
    .filter((i) => !started.has(i.id))
    .map((i) =>
      db
        .prepare(
          `UPDATE scrape_queue SET status='pending', attempts=MAX(attempts - 1, 0)
           WHERE id=?1 AND status='working' AND json_extract(payload, '$.ts') = ?2`,
        )
        .bind(i.id, nowIso),
    );
}

function breakerTripped(pool: PoolResult): boolean {
  return pool.blocked403 + pool.blocked429 >= BREAKER_THRESHOLD;
}

// Close a run whose batch tripped the breaker. Fenced on the live status so
// a run another tick already finished keeps its outcome.
async function tripRun(
  db: D1Database,
  run: RunRow,
  pool: PoolResult,
  live: "active" | "patch_active",
): Promise<TickReport> {
  const note = `circuit breaker: ${pool.blocked403} x 403, ${pool.blocked429} x 429 in one batch; ` +
    `cron ticks idle for ${BREAKER_COOLDOWN_MS / 3600000}h`;
  // A tripped patch applied no national ranks; its notes say so.
  const natl = live === "patch_active" ? ` || '; ' || ${natlUnfinishedNote("?4")}` : "";
  await db
    .prepare(
      `UPDATE runs SET status=?1, finished_at=?2, notes=COALESCE(notes || '; ', '') || ?3${natl}
       WHERE run_id=?4 AND status=?5`,
    )
    .bind(live === "active" ? "tripped" : "patch_tripped", new Date().toISOString(), note, run.run_id, live)
    .run();
  console.log(`run ${run.run_id} ${note}`);
  return { state: "failed", runId: run.run_id, note };
}

// A finals check or Fetch final press finishes within a few minutes of its
// start (src/finals.ts), so a trip still cooling down started no earlier
// than this before now; the bound lets the lookup seek
// idx_finals_log_started instead of reading the whole log.
const FINALS_TRIP_LOOKBACK_MS = BREAKER_COOLDOWN_MS + 10 * 60 * 1000;

// The cooldown after the latest trip, if one is still on: of a full or
// patch run (runs status tripped or patch_tripped), or of a finals check or
// press (finals_log status 'tripped'), each counted from when it finished.
// Cron seeding of either run type, the hourly finals check and the Fetch
// final button all wait it out. A database without migration 0006 has no
// finals_log, which is no finals trip.
export async function breakerCooldown(
  db: D1Database,
  nowMs: number,
): Promise<{ note: string; untilMs: number } | null> {
  const trips: { what: string; at: string }[] = [];
  const last = await db
    .prepare(
      "SELECT run_id, finished_at FROM runs WHERE status IN ('tripped','patch_tripped') ORDER BY run_id DESC LIMIT 1",
    )
    .first<{ run_id: number; finished_at: string | null }>();
  if (last?.finished_at) trips.push({ what: `run ${last.run_id}`, at: last.finished_at });
  try {
    const fin = await db
      .prepare(
        `SELECT id, kind, finished_at FROM finals_log
         WHERE kind IN ('check', 'fetch') AND started_at >= ?1 AND status = 'tripped' AND finished_at IS NOT NULL
         ORDER BY finished_at DESC LIMIT 1`,
      )
      .bind(new Date(nowMs - FINALS_TRIP_LOOKBACK_MS).toISOString())
      .first<{ id: number; kind: string; finished_at: string }>();
    if (fin) trips.push({ what: `finals ${fin.kind === "check" ? "check" : "fetch"} ${fin.id}`, at: fin.finished_at });
  } catch (err) {
    if (!/no such table: finals_log/.test(String(err))) throw err;
  }
  let cooling: { note: string; untilMs: number } | null = null;
  for (const t of trips) {
    const at = Date.parse(t.at);
    if (!(nowMs - at < BREAKER_COOLDOWN_MS)) continue;
    if (cooling === null || at + BREAKER_COOLDOWN_MS > cooling.untilMs) {
      cooling = { note: `circuit breaker tripped by ${t.what} at ${t.at}; cooling down`, untilMs: at + BREAKER_COOLDOWN_MS };
    }
  }
  return cooling;
}

// Cron seeding of either run type waits out the cooldown after any trip.
async function breakerCooldownNote(db: D1Database, nowMs: number): Promise<string | null> {
  return (await breakerCooldown(db, nowMs))?.note ?? null;
}

// An active or patch_active run counts as live only while its ticks work
// it: one of them claimed a queue row (claimBatch stamps $.ts) this
// recently. Inside a window a tick claims a batch every minute; a run left
// active when its window closed (seeded late, say after a breaker
// cooldown) is not worked until its next window, days away.
const WORKED_MS = 10 * 60 * 1000;

// The live full or patch run, if any: seeding, active, patch_seeding or
// patch_active, newer than the latest done run and inside its timeout, and
// an active one only while it is being worked (WORKED_MS). The health
// sweeps of tick() and patchTick() fail a run past its timeout at their
// next tick, which for a wedged full run can be days away (the next
// full-run window), so a run they will fail does not count as live. The
// hourly finals check (src/finals.ts) idles while one is live, since those
// runs store the finals they parse themselves; a run nothing ticks stores
// none, so it does not hold the check.
export async function liveRun(db: D1Database, nowMs: number): Promise<{ run_id: number; status: string } | null> {
  const before = (ms: number) => new Date(nowMs - ms).toISOString();
  return db
    .prepare(
      `SELECT run_id, status FROM runs
       WHERE ((status IN ('seeding', 'patch_seeding') AND started_at >= ?1)
           OR (status = 'active' AND started_at >= ?2)
           OR (status = 'patch_active' AND started_at >= ?3))
         AND run_id > (SELECT COALESCE(MAX(run_id), 0) FROM runs WHERE status = 'done')
         AND (status IN ('seeding', 'patch_seeding')
              OR EXISTS (SELECT 1 FROM scrape_queue q
                         WHERE q.run_id = runs.run_id AND json_extract(q.payload, '$.ts') >= ?4))
       ORDER BY run_id DESC LIMIT 1`,
    )
    .bind(before(SEED_TIMEOUT_MS), before(RUN_TIMEOUT_MS), before(PATCH_TIMEOUT_MS), before(WORKED_MS))
    .first<{ run_id: number; status: string }>();
}

// Whether a table exists, for code that must keep working when it runs
// ahead of the migration that adds the table.
export async function hasTable(db: D1Database, name: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?1")
    .bind(name)
    .first<{ x: number }>();
  return row !== null;
}

// ---------------------------------------------------------------------------
// California-first full run (docs/ca-focus-report.md, G Phase 3).
//
// Stages. Each is entered only when the run's queue has nothing pending or
// working; advance() is the planner:
//   1. Rankings. Page 1 of every state list plus the 4 national pages. Page 1
//      of each full list (CA, NV) enqueues the rest of that list from its
//      totalCount. Then adaptive rounds add the next page of any other list
//      whose last fetched row still rates at or above the provisional Nth
//      non-California rating, until no list does.
//   2. Scopes. First, any stage-1 rankings page that failed for good fails
//      the run: the pool would silently refill from weaker lists. California
//      scope is every listed school whose physical state is CA (from any
//      list, so the NIAA four count). The national pool is the top N
//      non-California teams by rating. The floors are checked BEFORE
//      anything is written; then the picks are stamped as ca_run and
//      pool_run (engine-only columns) and one schedule fetch is enqueued
//      per picked team.
//   3. Enrichment. Opponents of California-scope teams that are in neither
//      scope: out-of-state ones in games from a week before the run onward
//      (each at most every 6 days), and unlisted California schools (once a
//      season: the 8-man crossover check). One schedule fetch each.
//   4. Rating pages. For each enriched opponent with an 11-man state rank,
//      the rankings page holding that rank, unless this run read it.
//   5. Finalize, once a planning pass adds nothing, in one atomic batch:
//      guards (floors, failed schedules), then publishing the picks as
//      tracked_run and natl_pool_run, then the scores. The API reads only
//      published columns, so a run that fails or is still in flight never
//      changes the served board.
// Every enqueue is insert-if-missing (by url, or by list and page for
// rankings pages), so ticks that plan at the same moment add each item
// once, and a stage that yields nothing falls through to the next.

// Floors and pool size, read on every call. Tests shrink them for small
// synthetic worlds; production code never writes them.
export const LIMITS: {
  caFloor: number;
  poolFloorShare: number;
  poolSize: number | null;
  schedFailShare: number;
} = {
  // The California scope held 1,056 schools (1,052 plus the NIAA four) in
  // September and 1,032 from mid-October as MaxPreps pruned the list. A trip
  // keeps the old board, so bracket games would stop appearing, and alerts
  // are log-only without a webhook: 1,000 was too close (2026-11-05).
  caFloor: 900,
  // Share of N the national pool must reach.
  poolFloorShare: 0.9,
  // null: natlPoolSize() of the run's ET start date (350, or 500 Nov-Jan).
  poolSize: null,
  // Share of the run's schedule fetches allowed to fail for good. Healthy
  // runs lose 0 or 1 of about 1,400; more means an outage the board should
  // not publish (every game only a failed payload carried would drop off).
  schedFailShare: 0.02,
};

// Enrichment cadence (report B.2): an out-of-state opponent at most every 6
// days, for California games dated from a week before the run onward.
const ENRICH_EVERY_MS = 6 * 24 * 60 * 60 * 1000;
const ENRICH_LOOKBACK_DAYS = 7;
// A record from the team's own payload outranks a rankings row's record for
// this long, because the lists' records lag by days.
const PAYLOAD_RECORD_WINS_MS = 7 * 24 * 60 * 60 * 1000;
// A rating counts as fresh (for avg_score) when the run that last listed
// the team started within this long. Enriched opponents are refetched only
// every 6 days, so equality with this run would be too strict.
const RATING_FRESH_MS = 7 * 24 * 60 * 60 * 1000;

function poolSizeFor(run: RunRow): number {
  return LIMITS.poolSize ?? natlPoolSize(todayEt(Date.parse(run.started_at)));
}

function poolFloor(n: number): number {
  return Math.ceil(n * LIMITS.poolFloorShare);
}

// A contest tuple's state is physical. Blanks ("  " on stand-ins) become
// NULL so they never block a later real value.
function physicalState(state: string | null): string | null {
  return state && state.trim() ? state.trim().toUpperCase() : null;
}

// Every row of a fetched rankings page. tracked_run is NOT set here: scope
// marking picks ca_run and pool_run once the pool is chosen, and only the
// finalize batch publishes them as tracked_run, because most listed rows
// (page 1 of every state, the rest of Nevada, enrichment rating pages) are
// never tracked. ranked_run stamps that this run refreshed the rank and rating. A
// missing stateCode never wipes a known home_state. The record keeps a
// value from the team's own payload under PAYLOAD_RECORD_WINS_MS old
// (schedule_at), since the lists lag. updated_at never goes backwards.
function rankingsUpsert(db: D1Database, runId: number, nowIso: string, payloadWinsIso: string) {
  return (r: StateRankRow) =>
    db
      .prepare(
        `INSERT INTO teams (school_id, name, city, state, home_state, state_rank, team_size, rating, record,
                            team_url, mascot_url, ranked_run, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(school_id) DO UPDATE SET
           name=excluded.name, city=excluded.city, state=excluded.state,
           home_state=COALESCE(excluded.home_state, teams.home_state),
           state_rank=excluded.state_rank,
           team_size=COALESCE(excluded.team_size, teams.team_size),
           rating=excluded.rating,
           record=CASE WHEN teams.schedule_at IS NOT NULL AND teams.schedule_at > ?14
                       THEN teams.record ELSE excluded.record END,
           team_url=excluded.team_url, mascot_url=excluded.mascot_url,
           ranked_run=excluded.ranked_run,
           updated_at=CASE WHEN teams.updated_at IS NOT NULL AND teams.updated_at > excluded.updated_at
                           THEN teams.updated_at ELSE excluded.updated_at END`,
      )
      .bind(
        r.schoolId, r.name, r.city, r.state, r.homeState, r.stateRank, r.teamSize, r.rating, r.record,
        r.teamLink, r.mascotUrl, runId, nowIso, payloadWinsIso,
      );
}

// The team's record from its own schedule payload, with schedule_at stamped
// in the same statement (full, enrichment and patch paths). Guarded on
// schedule_at, not updated_at: every payload listing a team as an opponent
// bumps updated_at, so an overlapping tick with a later clock used to make
// an updated_at guard silently drop this write. A write that loses to a
// fresher stamp changes nothing, and the fresher one already holds.
function recordWrite(db: D1Database, schoolId: string, record: string, nowIso: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE teams SET record=?2, schedule_at=?3,
         updated_at=CASE WHEN updated_at IS NOT NULL AND updated_at > ?3 THEN updated_at ELSE ?3 END
       WHERE school_id=?1 AND (schedule_at IS NULL OR schedule_at <= ?3)`,
    )
    .bind(schoolId, record, nowIso);
}

// Section, divisions, league, size and physical state from the team's own
// payload. The payload is authoritative for the filter fields, so they are
// overwritten, blanks included; home_state and team_size only fill in.
function contextWrite(db: D1Database, schoolId: string, ctx: TeamContext): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE teams SET home_state=COALESCE(?2, home_state), team_size=COALESCE(?3, team_size),
         section=?4, section_division=?5, league=?6
       WHERE school_id=?1`,
    )
    .bind(schoolId, ctx.homeState, ctx.teamSize, ctx.section, ctx.sectionDivision, ctx.league);
}

// An opponent in neither scope, fetched by enrichment or the crossover
// check. Its payload's 11-man state rank and list replace the stored ones
// (NULL when it has none now), which picks the rating page and keeps an old
// run's rank from showing. eight_man is the crossover verdict. Both stamps
// record the check, so the caller writes this only when the payload carried
// the school's own teamContext: a payload without one leaves the school
// unchecked, and the next run retries it.
function enrichWrite(
  db: D1Database,
  schoolId: string,
  ctx: TeamContext,
  nowIso: string,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE teams SET state=COALESCE(?2, state), state_rank=?3, eight_man=?4,
         enriched_at=?5, size_checked_at=?5
       WHERE school_id=?1`,
    )
    .bind(schoolId, ctx.stateRankList, ctx.stateRank, isEightManProgram(ctx) ? 1 : 0, nowIso);
}

// Insert a rankings page unless this run already has that list and page
// (by list and page, not url, so a mid-run buildId rotation cannot repeat
// a page).
function enqueueStatePage(
  db: D1Database,
  run: RunRow,
  slug: string,
  page: number,
  rate: boolean,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO scrape_queue (run_id, kind, url, payload)
       SELECT ?1, 'state', ?2, ?3
       WHERE NOT EXISTS (SELECT 1 FROM scrape_queue
                         WHERE run_id=?1 AND kind='state'
                           AND json_extract(payload, '$.slug')=?4 AND json_extract(payload, '$.page')=?5)
         AND EXISTS (SELECT 1 FROM runs WHERE run_id=?1 AND status='active')`,
    )
    .bind(
      run.run_id,
      stateRankingsUrl(run.build_id, slug, page),
      JSON.stringify(rate ? { slug, page, rate: true } : { slug, page }),
      slug,
      page,
    );
}

function enqueueSchedule(
  db: D1Database,
  run: RunRow,
  kind: "sched" | "enrich",
  t: { school_id: string; name: string; team_url: string },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO scrape_queue (run_id, kind, url, payload)
       SELECT ?1, ?2, ?3, ?4
       WHERE NOT EXISTS (SELECT 1 FROM scrape_queue WHERE run_id=?1 AND url=?3)
         AND EXISTS (SELECT 1 FROM runs WHERE run_id=?1 AND status='active')`,
    )
    .bind(run.run_id, kind, scheduleUrl(run.build_id, t.team_url), JSON.stringify({ schoolId: t.school_id, name: t.name }));
}

async function openItems(db: D1Database, runId: number): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 AND status IN ('pending','working')")
    .bind(runId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// What a tick's planning pass did.
interface Step {
  finalized: boolean;
  failed?: string;
  note?: string;
}

// The planner: runs only when the queue is idle, and does the first stage
// that has work. See the stage list above.
async function advance(db: D1Database, run: RunRow, nowMs: number): Promise<Step> {
  if ((await openItems(db, run.run_id)) > 0) return { finalized: false };
  // A tick that outlived its run (another tick finalized, failed or
  // tripped it meanwhile) must not plan it: it would report a failure for a
  // run that is serving, or leave orphan queue rows under a finished run.
  const live = await db.prepare("SELECT status FROM runs WHERE run_id=?1").bind(run.run_id).first<{ status: string }>();
  if (live?.status !== "active") return { finalized: false, note: `run ${run.run_id} already ${live?.status ?? "gone"}` };
  if (!run.schedules_enqueued) {
    // claimBatch retires rows that used every attempt before this runs, so
    // any stage-1 page that failed for good shows here.
    const lost = await lostRankingsPages(db, run.run_id);
    if (lost.length > 0) {
      const note = `rankings pages failed: ${lost.join(", ")}; board kept on previous run`;
      await failRun(db, run.run_id, note);
      return { finalized: false, failed: note };
    }
    const added = await enqueueAdaptivePages(db, run);
    if ((await openItems(db, run.run_id)) > 0) {
      return { finalized: false, note: `adaptive round: ${added.join(", ")}` };
    }
    return markScopes(db, run);
  }
  const enriching = await enqueueEnrichment(db, run, nowMs);
  if ((await openItems(db, run.run_id)) > 0) {
    return { finalized: false, note: `enrichment: ${enriching} opponents` };
  }
  const pages = await enqueueRatingPages(db, run, nowMs);
  if ((await openItems(db, run.run_id)) > 0) {
    return { finalized: false, note: `rating pages: ${pages.join(", ")}` };
  }
  return finalize(db, run, nowMs);
}

// Stage-1 rankings pages (not rating pages) that used every attempt. A lost
// page would silently drop its list's teams from the pool or the California
// scope while the counts still pass the floors, and a lost national page
// would let finalize null those teams' national ranks.
async function lostRankingsPages(db: D1Database, runId: number): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT kind, json_extract(payload, '$.slug') AS slug, json_extract(payload, '$.page') AS page
       FROM scrape_queue
       WHERE run_id=?1 AND status='failed'
         AND (kind='natl' OR (kind='state' AND json_extract(payload, '$.rate') IS NULL))
       ORDER BY id`,
    )
    .bind(runId)
    .all<{ kind: string; slug: string | null; page: number }>();
  return rows.results.map((r) => `${r.kind === "natl" ? "natl" : r.slug} p${r.page}`);
}

// Stage 1's adaptive round. The provisional Nth rating over the rows fetched
// so far is a lower bound on the final one (more rows can only raise it),
// so a list whose last fetched row rates below it cannot hold a pool team
// further down, and a list whose last row rates at or above it might.
// Ratings follow ranks within a list (0 violations over 1,760 tracked teams
// on 2026-09-25), so a list's lowest fetched rating is its last row's.
async function enqueueAdaptivePages(db: D1Database, run: RunRow): Promise<string[]> {
  const n = poolSizeFor(run);
  const nth = await db
    .prepare(
      `SELECT rating FROM teams
       WHERE ranked_run=?1 AND COALESCE(home_state, '') <> 'CA' AND rating IS NOT NULL
       ORDER BY rating DESC, school_id LIMIT 1 OFFSET ?2`,
    )
    .bind(run.run_id, n - 1)
    .first<{ rating: number }>();
  // Fewer than N rated rows so far: every list with more pages continues.
  const threshold = nth?.rating ?? Number.NEGATIVE_INFINITY;
  const pages = await db
    .prepare(
      `SELECT json_extract(payload, '$.slug') AS slug, json_extract(payload, '$.page') AS page,
              json_extract(payload, '$.total') AS total, status
       FROM scrape_queue
       WHERE run_id=?1 AND kind='state' AND json_extract(payload, '$.rate') IS NULL`,
    )
    .bind(run.run_id)
    .all<{ slug: string; page: number; total: number | null; status: string }>();
  const lows = await db
    .prepare("SELECT state, MIN(rating) AS low FROM teams WHERE ranked_run=?1 AND rating IS NOT NULL GROUP BY state")
    .bind(run.run_id)
    .all<{ state: string; low: number }>();
  const lowByList = new Map(lows.results.map((r) => [r.state, r.low]));

  const bySlug = new Map<string, { page: number; total: number | null; status: string }[]>();
  for (const p of pages.results) {
    if (!bySlug.has(p.slug)) bySlug.set(p.slug, []);
    bySlug.get(p.slug)!.push(p);
  }
  const next: { slug: string; page: number }[] = [];
  for (const [slug, rows] of bySlug) {
    if (isFullListSlug(slug)) continue;
    const deepest = rows.reduce((a, b) => (b.page > a.page ? b : a));
    // A page that failed for good ends that list's descent.
    if (deepest.status !== "done") continue;
    const total = Math.max(...rows.map((r) => r.total ?? 0));
    if (deepest.page * PAGE_SIZE >= total) continue;
    const low = lowByList.get(slug.toUpperCase());
    if (low === undefined || low < threshold) continue;
    next.push({ slug, page: deepest.page + 1 });
  }
  if (next.length > 0) await runBatch(db, next.map((p) => enqueueStatePage(db, run, p.slug, p.page, false)));
  return next.map((p) => `${p.slug} p${p.page}`);
}

// Stage 2: check the floors and the picks' urls, then mark both scopes
// (ca_run, pool_run) and enqueue the schedules. Safe to run twice
// (overlapping ticks): the updates are deterministic (ties in rating break
// on school_id), fenced on the run being live, and the inserts idempotent.
const POOL_PICK = `SELECT school_id FROM teams
  WHERE ranked_run=?1 AND COALESCE(home_state, '') <> 'CA' AND rating IS NOT NULL
  ORDER BY rating DESC, school_id LIMIT ?2`;

async function markScopes(db: D1Database, run: RunRow): Promise<Step> {
  const n = poolSizeFor(run);
  // Count and check the floors before writing anything, so a failing run
  // leaves no trace on any team.
  const counts = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM teams WHERE ranked_run=?1 AND home_state='CA') AS ca,
              COUNT(*) AS pool, MIN(rating) AS cut
       FROM (SELECT rating FROM teams
             WHERE ranked_run=?1 AND COALESCE(home_state, '') <> 'CA' AND rating IS NOT NULL
             ORDER BY rating DESC, school_id LIMIT ?2)`,
    )
    .bind(run.run_id, n)
    .first<{ ca: number; pool: number; cut: number | null }>();
  const ca = counts?.ca ?? 0;
  const pool = counts?.pool ?? 0;
  const published = await db
    .prepare(
      `SELECT json_extract(payload, '$.updated') AS updated FROM scrape_queue
       WHERE run_id=?1 AND kind='state' AND json_extract(payload, '$.slug')='ca'
         AND json_extract(payload, '$.page')=1`,
    )
    .bind(run.run_id)
    .first<{ updated: string | null }>();
  // The California list's publish stamp shows which weekly publish the run
  // read (the THU 19 UTC window expects that day's, stamped about 09:30
  // Pacific; report E.7).
  const scopeNote =
    `pool ${pool} of ${n} (cut rating ${counts?.cut == null ? "none" : counts.cut.toFixed(2)}); CA scope ${ca}; ` +
    `CA list updated ${published?.updated ?? "unknown"}`;
  if (ca < LIMITS.caFloor || pool < poolFloor(n)) {
    const note = `${scopeNote}; below the floors (CA ${LIMITS.caFloor}, pool ${poolFloor(n)}); board kept on previous run`;
    await failRun(db, run.run_id, note);
    return { finalized: false, failed: note };
  }
  // A pick whose team_url cannot become a schedule url gets no schedule
  // row, so the failed-schedule guard would never count it, and with none
  // usable the run would sit in stage 1 until the 24-hour timeout. Hold such
  // picks to the same share, before anything is written.
  const picks = await db
    .prepare(
      `SELECT team_url FROM teams WHERE ranked_run=?1 AND home_state='CA'
       UNION ALL SELECT team_url FROM teams WHERE school_id IN (${POOL_PICK})`,
    )
    .bind(run.run_id, n)
    .all<{ team_url: string | null }>();
  const unusable = picks.results.filter((t) => {
    try {
      return !t.team_url || !scheduleUrl(run.build_id, t.team_url);
    } catch {
      return true;
    }
  }).length;
  if (unusable > 0 && (unusable === picks.results.length || unusable > picks.results.length * LIMITS.schedFailShare)) {
    const note = `${scopeNote}; ${unusable} of ${picks.results.length} picked teams have no usable team_url; board kept on previous run`;
    await failRun(db, run.run_id, note);
    return { finalized: false, failed: note };
  }
  const live = "EXISTS (SELECT 1 FROM runs WHERE run_id=?1 AND status='active')";
  await db.batch([
    db.prepare(`UPDATE teams SET ca_run=?1 WHERE ranked_run=?1 AND home_state='CA' AND ${live}`).bind(run.run_id),
    db.prepare(`UPDATE teams SET pool_run=?1 WHERE school_id IN (${POOL_PICK}) AND ${live}`).bind(run.run_id, n),
  ]);
  const tracked = await db
    .prepare("SELECT school_id, name, team_url FROM teams WHERE (ca_run=?1 OR pool_run=?1) AND team_url IS NOT NULL")
    .bind(run.run_id)
    .all<{ school_id: string; name: string; team_url: string }>();
  const inserts: D1PreparedStatement[] = [];
  for (const t of tracked.results) {
    try {
      inserts.push(enqueueSchedule(db, run, "sched", t));
    } catch (err) {
      console.log(`run ${run.run_id}: bad team_url for ${t.school_id}: ${String(err)}`);
    }
  }
  await runBatch(db, inserts);
  const schedCount = await db
    .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 AND kind='sched'")
    .bind(run.run_id)
    .first<{ n: number }>();
  run.schedules_enqueued = schedCount?.n ?? 0;
  await db
    .prepare("UPDATE runs SET schedules_enqueued=?1, notes=?2 WHERE run_id=?3 AND status='active'")
    .bind(run.schedules_enqueued, scopeNote, run.run_id)
    .run();
  console.log(`run ${run.run_id} scopes: ${scopeNote}; ${run.schedules_enqueued} schedules`);
  return { finalized: false, note: `scopes: ${scopeNote}; ${run.schedules_enqueued} schedules` };
}

// The lowest run id whose rankings still count as fresh (RATING_FRESH_MS),
// never above this run.
async function freshRunFor(db: D1Database, run: RunRow, nowMs: number): Promise<number> {
  const fresh = await db
    .prepare(FIRST_RUN_SINCE_SQL)
    .bind(new Date(nowMs - RATING_FRESH_MS).toISOString())
    .first<{ id: number | null }>();
  return Math.min(fresh?.id ?? run.run_id, run.run_id);
}

function seasonStartIso(run: RunRow): string {
  return `${seasonWindow(todayEt(Date.parse(run.started_at))).start}T00:00:00.000Z`;
}

// Stage 3. Opponents of California-scope teams in neither scope. The
// crossover check targets unlisted California schools once per season; the
// enrichment targets out-of-state ones in games from a week back onward,
// at most every 6 days. Both use one 'enrich' schedule fetch.
async function enqueueEnrichment(db: D1Database, run: RunRow, nowMs: number): Promise<number> {
  const from = addDays(todayEt(Date.parse(run.started_at)), -ENRICH_LOOKBACK_DAYS);
  const staleIso = new Date(nowMs - ENRICH_EVERY_MS).toISOString();
  const targets = await db
    .prepare(
      `SELECT DISTINCT o.school_id, o.name, o.team_url FROM games g
       JOIN teams c ON c.school_id IN (g.home_id, g.away_id) AND c.ca_run=?1
       JOIN teams o ON o.school_id IN (g.home_id, g.away_id) AND o.school_id <> c.school_id
       WHERE g.last_seen_run=?1 AND o.team_url IS NOT NULL
         AND COALESCE(o.ca_run, 0) <> ?1 AND COALESCE(o.pool_run, 0) <> ?1
         AND ((COALESCE(o.home_state, '') <> 'CA' AND g.date_local >= ?2
               AND (o.enriched_at IS NULL OR o.enriched_at < ?3))
           OR (o.home_state = 'CA' AND (o.size_checked_at IS NULL OR o.size_checked_at < ?4)))`,
    )
    .bind(run.run_id, from, staleIso, seasonStartIso(run))
    .all<{ school_id: string; name: string; team_url: string }>();
  const inserts: D1PreparedStatement[] = [];
  for (const t of targets.results) {
    try {
      inserts.push(enqueueSchedule(db, run, "enrich", t));
    } catch (err) {
      console.log(`run ${run.run_id}: bad team_url for ${t.school_id}: ${String(err)}`);
    }
  }
  await runBatch(db, inserts);
  return targets.results.length;
}

// Stage 4. The rankings page holding an enriched opponent's 11-man state
// rank, for its rating: for every opponent this run enriched, and for any
// opponent enriched within the cadence whose rating has gone stale (its page
// failed on an earlier run, which re-enrichment would not retry for 6 days).
// Pages this run already read are skipped by list and page, which covers
// every California and Nevada page.
async function enqueueRatingPages(db: D1Database, run: RunRow, nowMs: number): Promise<string[]> {
  const freshRun = await freshRunFor(db, run, nowMs);
  const rows = await db
    .prepare(
      `SELECT DISTINCT lower(state) AS slug, (state_rank + ${PAGE_SIZE - 1}) / ${PAGE_SIZE} AS page FROM teams
       WHERE enriched_at >= ?3 AND state_rank IS NOT NULL AND state_rank > 0 AND state IS NOT NULL
         AND (ranked_run IS NULL
              OR (ranked_run <> ?1 AND (enriched_at >= ?2 OR ranked_run < ?4)))`,
    )
    .bind(run.run_id, run.started_at, new Date(nowMs - ENRICH_EVERY_MS).toISOString(), freshRun)
    .all<{ slug: string; page: number }>();
  const pages = rows.results.filter((r) => (STATE_SLUGS as readonly string[]).includes(r.slug));
  if (pages.length > 0) await runBatch(db, pages.map((p) => enqueueStatePage(db, run, p.slug, p.page, true)));
  return pages.map((p) => `${p.slug} p${p.page}`);
}

// Stage 5, one atomic batch. Every statement is fenced on the run still
// being active, and the first two fail the run instead of publishing:
//   - the floors, counted on the run's own picks (ca_run, pool_run), which
//     a run the pre-pivot worker seeded never has;
//   - more than LIMITS.schedFailShare of its schedule fetches failed for
//     good (every game only a failed payload carried would drop off).
// Then the picks are published as tracked_run and natl_pool_run, which the
// score statements below read. is_ca and avg_score skip rows whose value
// does not change, sparing the index writes of a no-op rewrite.
const IS_CA_EXPR = `CASE
  WHEN EXISTS (SELECT 1 FROM teams t WHERE t.school_id IN (games.home_id, games.away_id) AND t.ca_run=?1)
   AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.school_id IN (games.home_id, games.away_id)
                     AND t.home_state='CA' AND COALESCE(t.ca_run, 0) <> ?1
                     AND t.eight_man=1 AND t.size_checked_at >= ?2)
  THEN 1 ELSE 0 END`;

// The average of both ratings when both are fresh; otherwise the
// California-scope side's own rating (report B.4 fallback).
// Ratings carry 2 decimals, so their average needs 3; ROUND drops the binary
// float residue ((40 + 19.23) / 2 is 29.615000000000002), which would
// otherwise order tied games by noise instead of by kickoff.
const AVG_EXPR = `(SELECT CASE
    WHEN hf AND af THEN ROUND((hr + ar) / 2.0, 3)
    WHEN hca AND hf THEN hr
    WHEN aca AND af THEN ar
  END
  FROM (SELECT th.rating AS hr, ta.rating AS ar,
               (th.rating IS NOT NULL AND th.ranked_run >= ?2) AS hf,
               (ta.rating IS NOT NULL AND ta.ranked_run >= ?2) AS af,
               (COALESCE(th.ca_run, 0) = ?1) AS hca,
               (COALESCE(ta.ca_run, 0) = ?1) AS aca
        FROM teams th, teams ta
        WHERE th.school_id = games.home_id AND ta.school_id = games.away_id))`;

async function finalize(db: D1Database, run: RunRow, _nowMs: number): Promise<Step> {
  const n = poolSizeFor(run);
  // The rating freshness floor is taken at the instant stamped as the run's
  // finished_at, which is where the API anchors its own floor, so the list
  // never sorts by a rating it hides.
  const finishedIso = new Date().toISOString();
  const freshRun = await freshRunFor(db, run, Date.parse(finishedIso));
  const failedCount = await db
    .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 AND status='failed'")
    .bind(run.run_id)
    .first<{ n: number }>();
  const live = "EXISTS (SELECT 1 FROM runs WHERE run_id=?1 AND status='active')";
  await db.batch([
    db
      .prepare(
        `UPDATE runs SET status='failed', finished_at=?2,
           notes=COALESCE(notes || '; ', '') || 'finalize guard: pool or CA scope below the floors; board kept on previous run'
         WHERE run_id=?1 AND status='active'
           AND ((SELECT COUNT(*) FROM teams WHERE pool_run=?1) < ?3
             OR (SELECT COUNT(*) FROM teams WHERE ca_run=?1) < ?4)`,
      )
      .bind(run.run_id, finishedIso, poolFloor(n), LIMITS.caFloor),
    db
      .prepare(
        `UPDATE runs SET status='failed', finished_at=?2,
           notes=COALESCE(notes || '; ', '') || 'finalize guard: ' ||
             (SELECT COUNT(*) FROM scrape_queue WHERE run_id=?1 AND kind='sched' AND status='failed') ||
             ' of ' || schedules_enqueued || ' schedules failed; board kept on previous run'
         WHERE run_id=?1 AND status='active'
           AND (SELECT COUNT(*) FROM scrape_queue WHERE run_id=?1 AND kind='sched' AND status='failed')
               > schedules_enqueued * ?3`,
      )
      .bind(run.run_id, finishedIso, LIMITS.schedFailShare),
    // Publish the picks. Nothing before this statement reached the API.
    db
      .prepare(`UPDATE teams SET tracked_run=?1 WHERE (ca_run=?1 OR pool_run=?1) AND ${live}`)
      .bind(run.run_id),
    db
      .prepare(`UPDATE teams SET natl_pool_run=?1 WHERE pool_run=?1 AND ${live}`)
      .bind(run.run_id),
    // MIN of two tracked teams' ratings: the national list's sort key, and
    // what the pre-pivot API sorts by until the Phase 4 API ships.
    db
      .prepare(
        `UPDATE games SET matchup_score = (
           SELECT MIN(th.rating, ta.rating) FROM teams th, teams ta
           WHERE th.school_id = games.home_id AND ta.school_id = games.away_id
             AND th.tracked_run = ?1 AND ta.tracked_run = ?1
         ) WHERE last_seen_run = ?1 AND ${live}`,
      )
      .bind(run.run_id),
    // A California-scope team on either side, unless the other side is an
    // unlisted California school this season's check found to be 8-man.
    db
      .prepare(
        `UPDATE games SET is_ca = (${IS_CA_EXPR})
         WHERE last_seen_run = ?1 AND is_ca IS NOT (${IS_CA_EXPR}) AND ${live}`,
      )
      .bind(run.run_id, seasonStartIso(run)),
    db
      .prepare(
        `UPDATE games SET avg_score = ${AVG_EXPR}
         WHERE last_seen_run = ?1 AND is_ca = 1 AND avg_score IS NOT ${AVG_EXPR} AND ${live}`,
      )
      .bind(run.run_id, freshRun),
    // Rows already NULL are skipped: without the guard every team with a
    // stale natl_run is rewritten each sweep (about 7,700 wasted writes).
    db
      .prepare(
        `UPDATE teams SET natl_rank=NULL
         WHERE natl_rank IS NOT NULL AND (natl_run IS NULL OR natl_run <> ?1) AND ${live}`,
      )
      .bind(run.run_id),
    // Ghost-sweep reversal: contests a daily patch hid that this sweep
    // re-saw alive (the parser drops dead ones, so only live contests get
    // re-stamped to this run) return to the board. Still-dead rows keep
    // their stale last_seen_run, stay hidden, and age off the board as they
    // always did. This is the ONLY place hidden_at is cleared; patch runs
    // never un-hide. The fence makes a duplicate finalize a no-op: a stale
    // tick that outlived the claim window re-runs this whole batch after
    // another tick already finalized the run, and without it this would
    // wipe any hide a patch stamped in between.
    db
      .prepare(
        `UPDATE games SET hidden_at=NULL
         WHERE last_seen_run=?1 AND hidden_at IS NOT NULL AND ${live}`,
      )
      .bind(run.run_id),
    // The status fence keeps a duplicate finalize from re-stamping
    // finished_at, pages or notes.
    db
      .prepare(
        `UPDATE runs SET status='done', finished_at=?2,
           pages=(SELECT COUNT(*) FROM scrape_queue WHERE run_id=?1 AND status='done'),
           notes=COALESCE(notes || '; ', '') || 'failed items: ' || ?3 || '; undated CA contests: ' ||
                 (SELECT COUNT(*) FROM undated_contests WHERE last_seen_run >= ?1)
         WHERE run_id=?1 AND status='active'`,
      )
      // A string: a JS number binds as REAL and would print as 0.0.
      .bind(run.run_id, finishedIso, String(failedCount?.n ?? 0)),
  ]);
  const status = await db
    .prepare("SELECT status, notes FROM runs WHERE run_id=?1")
    .bind(run.run_id)
    .first<{ status: string; notes: string | null }>();
  if (status?.status === "failed") return { finalized: false, failed: status.notes ?? "finalize guard" };
  return { finalized: status?.status === "done" };
}

export async function tick(env: Env, trigger: "cron" | "admin"): Promise<TickReport> {
  const db = env.DB;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Health sweeps: fail abandoned seeds and wedged runs so seeding is never
  // blocked forever. ISO strings compare lexicographically.
  await db
    .prepare("UPDATE runs SET status='failed', notes='abandoned seed' WHERE status='seeding' AND started_at < ?1")
    .bind(new Date(nowMs - SEED_TIMEOUT_MS).toISOString())
    .run();
  await db
    .prepare("UPDATE runs SET status='failed', notes='run timed out' WHERE status='active' AND started_at < ?1")
    .bind(new Date(nowMs - RUN_TIMEOUT_MS).toISOString())
    .run();
  // Backstop: a live run older than a newer done run would re-stamp
  // last_seen_run (and, at its finalize, tracked_run) BELOW the serving run
  // and empty the board, whose joins are >= the latest done run. The atomic
  // claim stops two seeders from both going live, but a leftover of the
  // pre-pivot engine's non-atomic claim could still be one: fail it before
  // it can be adopted.
  await db
    .prepare(
      `UPDATE runs SET status='failed', notes='superseded by a newer completed run'
       WHERE status IN ('seeding','active')
         AND run_id < (SELECT COALESCE(MAX(run_id), 0) FROM runs WHERE status='done')`,
    )
    .run();

  let run = await activeRun(db);
  let seeded = false;

  if (!run) {
    const seeding = await db
      .prepare("SELECT run_id FROM runs WHERE status='seeding' ORDER BY run_id DESC LIMIT 1")
      .first<{ run_id: number }>();
    if (seeding) return { state: "idle", runId: seeding.run_id, note: "seed in progress" };
    if (trigger === "cron") {
      const cooling = await breakerCooldownNote(db, nowMs);
      if (cooling) return { state: "idle", runId: null, note: cooling };
      const latest = await db
        .prepare("SELECT started_at FROM runs WHERE status='done' ORDER BY run_id DESC LIMIT 1")
        .first<{ started_at: string }>();
      if (latest && nowMs - Date.parse(latest.started_at) < CRON_RESEED_MS) {
        return { state: "idle", runId: null, note: "recent run exists; not reseeding" };
      }
    }
    run = await seedRun(env);
    if (!run) return { state: "idle", runId: null, note: "lost seed race" };
    seeded = true;
  } else if (run.engine !== ENGINE) {
    // A live run the pre-pivot worker seeded (it left runs.engine NULL): its
    // rankings pass followed the old cutoffs, so none of it can serve this
    // engine's board. Fail it rather than spend its queue.
    const note = "seeded by the pre-pivot engine; not adopted, board kept on previous run";
    await failRun(db, run.run_id, note);
    return { state: "failed", runId: run.run_id, note };
  }

  const items = await claimBatch(db, run.run_id, nowMs, nowIso);
  await refreshBuildId(db, run);
  const pool =
    items.length > 0 ? await fetchPool(env, items, run.build_id, nowMs + FETCH_BUDGET_MS) : EMPTY_POOL;
  const outcomes = pool.outcomes;
  const statements: BatchItem[] = releaseUnstarted(db, items, pool, nowIso);
  const anomalies: string[] = [];
  const audit: string[] = [];
  let processed = 0;
  let notFound = 0;
  let deadSkips = 0;
  let dateSkips = 0;
  let placeholderSkips = 0;
  let tbaSkips = 0;
  let tbdSkips = 0;
  // Keyed on the run's start so every tick of a run filters identically.
  const season = seasonWindow(todayEt(Date.parse(run.started_at)));
  const payloadWinsIso = new Date(nowMs - PAYLOAD_RECORD_WINS_MS).toISOString();
  // Final scores are stored only once migration 0006 is in: checked once per
  // tick, so a deploy that ran ahead of the migration cannot fail a tick.
  const finalsReady = outcomes.some((o) => o.kind === "ok") && (await hasTable(db, "game_finals"));
  // What this tick's pages can tell about a final: as of the tick's start,
  // less the edge cache's age, since a sweep reads without a cache buster.
  const finalsSince = uncachedSince(nowMs);

  for (const o of outcomes) {
    if (o.kind !== "ok") {
      if (o.kind === "retry404") notFound++;
      statements.push(settleFailure(db, o.item, nowIso));
      continue;
    }
    try {
      const meta = JSON.parse(o.item.payload ?? "{}") as {
        slug?: string;
        page?: number;
        rate?: boolean;
        schoolId?: string;
      };
      if (o.item.kind === "state") {
        const slug = meta.slug as string;
        const { rows, totalCount, lastUpdated } = parseRankingsList(o.payload, slug);
        statements.push(...rows.map(rankingsUpsert(db, run.run_id, nowIso, payloadWinsIso)));
        // The list size (for the adaptive round) and publish stamp (for the
        // run's notes).
        statements.push(
          db
            .prepare("UPDATE scrape_queue SET payload=json_set(payload, '$.total', ?2, '$.updated', ?3) WHERE id=?1")
            .bind(o.item.id, totalCount, lastUpdated),
        );
        if (isFullListSlug(slug) && meta.page === 1 && !meta.rate) {
          for (let page = 2; page <= pagesForTotal(totalCount); page++) {
            statements.push(enqueueStatePage(db, run, slug, page, false));
          }
        }
      } else if (o.item.kind === "natl") {
        for (const r of parseNatlRankings(o.payload)) {
          statements.push(
            db
              .prepare(
                `INSERT INTO teams (school_id, natl_rank, natl_run) VALUES (?1, ?2, ?3)
                 ON CONFLICT(school_id) DO UPDATE SET
                   natl_rank=excluded.natl_rank, natl_run=excluded.natl_run`,
              )
              .bind(r.schoolId, r.natlRank, run.run_id),
          );
        }
      } else {
        const parsed = parseSchedule(o.payload, season);
        const owner = meta.schoolId;
        // A payload whose teamContext names another school is not the
        // queued team's: nothing from its team block is written for it.
        const mismatch = !!parsed.owner?.schoolId && parsed.owner.schoolId !== owner;
        if (mismatch) {
          anomalies.push(`owner mismatch on ${o.item.url}: queued ${owner}, payload ${parsed.owner?.schoolId}`);
        }
        const ctx = parsed.owner && !mismatch ? parsed.owner : null;
        // The schedule page carries the owning team's CURRENT record; the
        // rankings' overall field lags days behind.
        if (owner && parsed.ownerRecord && !mismatch) {
          statements.push(recordWrite(db, owner, parsed.ownerRecord, nowIso));
        }
        if (owner && ctx) statements.push(contextWrite(db, owner, ctx));

        if (o.item.kind === "enrich") {
          // An opponent in neither scope: rank, record, league and the 8-man
          // verdict only. Its games and opponents are not this board's (its
          // finals below still land on games this board stored).
          if (owner && ctx) statements.push(enrichWrite(db, owner, ctx, nowIso));
          if (ctx?.homeState === "CA" && !isEightManProgram(ctx)) {
            audit.push(
              `${ctx.name ?? owner} (${ctx.section ?? "no section"}, ${ctx.sectionDivision ?? "no division"}, ` +
                `${ctx.league ?? "no league"})`,
            );
          }
          anomalies.push(...finalsDrift(parsed.anomalies));
        } else {
          anomalies.push(...parsed.anomalies);
          deadSkips += parsed.deadSkips.length;
          dateSkips += parsed.dateSkips.length;
          placeholderSkips += parsed.placeholderSkips.length;
          tbaSkips += parsed.tbaSkips.length;
          tbdSkips += parsed.tbdSkips.length;
          for (const t of parsed.teamsSeen) {
            // Fill only missing identity fields: ranking rows are
            // authoritative and must not be clobbered by schedule-tuple data
            // (a border school keeps its ranking list's state). The tuple's
            // state is physical, so it also fills home_state.
            statements.push(
              db
                .prepare(
                  `INSERT INTO teams (school_id, name, city, state, home_state, team_url, mascot_url, updated_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                   ON CONFLICT(school_id) DO UPDATE SET
                     name=COALESCE(name, excluded.name),
                     city=COALESCE(city, excluded.city),
                     state=COALESCE(state, excluded.state),
                     home_state=COALESCE(home_state, excluded.home_state),
                     team_url=COALESCE(team_url, excluded.team_url),
                     mascot_url=COALESCE(mascot_url, excluded.mascot_url),
                     updated_at=CASE WHEN updated_at IS NOT NULL AND updated_at > excluded.updated_at
                                     THEN updated_at ELSE excluded.updated_at END`,
                )
                .bind(
                  t.schoolId, t.name || null, t.city, t.state, physicalState(t.state),
                  t.teamLink, t.mascotUrl, nowIso,
                ),
            );
          }
          for (const g of parsed.games) {
            statements.push(
              db
                .prepare(
                  `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id,
                                      away_id, neutral, venue_city, venue_state, box_url, status, last_seen_run)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                   ON CONFLICT(contest_id) DO UPDATE SET
                     date_local=excluded.date_local, kickoff_local=excluded.kickoff_local,
                     kickoff_est=excluded.kickoff_est, home_id=excluded.home_id,
                     away_id=excluded.away_id, neutral=excluded.neutral,
                     venue_city=excluded.venue_city, venue_state=excluded.venue_state,
                     box_url=excluded.box_url, status=excluded.status,
                     last_seen_run=excluded.last_seen_run`,
                )
                .bind(
                  g.contestId, g.dateLocal, g.kickoffLocal, g.kickoffEt, g.homeId,
                  g.awayId, g.neutral ? 1 : 0, g.venueCity, g.venueState, g.boxUrl,
                  g.status, run.run_id,
                ),
            );
          }
          // California contests MaxPreps has not dated, once per contest.
          if (ctx?.homeState === "CA") {
            const undated = [
              ...parsed.tbaSkips.map((id) => ({ id, form: "tba" })),
              ...parsed.tbdSkips.map((id) => ({ id, form: "null" })),
            ];
            for (const u of undated) {
              statements.push(
                db
                  .prepare(
                    `INSERT INTO undated_contests (contest_id, form, first_seen_at, last_seen_run)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(contest_id) DO UPDATE SET form=excluded.form,
                       last_seen_run=MAX(undated_contests.last_seen_run, excluded.last_seen_run)`,
                  )
                  .bind(u.id, u.form, nowIso, run.run_id),
              );
            }
          }
        }
        // The finals this payload carries (src/finals.ts), after its games
        // and teams writes so a game it just stored takes its final in the
        // same batch: one statement, writing game_finals only and only for
        // contests in games, built when its chunk is sent so a final is
        // stamped when it is written. It never writes for a game without a
        // final.
        if (finalsReady) statements.push(harvestItem(db, parsed.results, finalsSince));
      }
      statements.push(settleDone(db, o.item, nowIso));
      processed++;
    } catch (err) {
      anomalies.push(`parse failed for ${o.item.url}: ${String(err)}`);
      statements.push(settleFailure(db, o.item, nowIso));
    }
  }

  await runBatch(db, statements);
  // Dead-contest skips are routine (most schedules carry at least one), so
  // they are logged as a count and must not consume the bounded anomaly
  // window below, which exists to surface payload drift.
  if (deadSkips > 0) console.log(`run ${run.run_id} dead-contest skips: ${deadSkips}`);
  if (dateSkips + placeholderSkips > 0) {
    console.log(
      `run ${run.run_id} junk-date skips: ${dateSkips}, placeholder-opponent skips: ${placeholderSkips}`,
    );
  }
  if (tbaSkips + tbdSkips > 0) {
    console.log(`run ${run.run_id} undated skips: ${tbaSkips} date-TBA, ${tbdSkips} null-kickoff`);
  }
  // The continuous missing-program audit (report B.5): an unlisted
  // California school whose own payload shows no 8-man league or division.
  if (audit.length > 0) console.log(`run ${run.run_id} unlisted CA schools not 8-man:`, audit.slice(0, 20));
  // Drift (finalsDrift: the parser's result lines and dead signals that
  // disagree) gets its own line ahead of the rest: a tick of 250 pages also
  // carries a routine "neutral ..." line for every neutral-site game, which
  // would otherwise fill the 20-line window and hide it.
  const drift = finalsDrift(anomalies);
  const driftSet = new Set(drift);
  const routine = anomalies.filter((a) => !driftSet.has(a));
  if (drift.length > 0) console.log(`run ${run.run_id} drift:`, drift.slice(0, 20));
  if (routine.length > 0) console.log(`run ${run.run_id} anomalies:`, routine.slice(0, 20));

  if (breakerTripped(pool)) return tripRun(db, run, pool, "active");

  await maybeRecoverBuildId(env, run, notFound, outcomes.length);
  // Another tick may have recovered meanwhile; the planner enqueues on the
  // current id (fetches substitute it anyway).
  await refreshBuildId(db, run);

  const step = await advance(db, run, nowMs);
  if (step.failed) return { state: "failed", runId: run.run_id, note: step.failed };

  const queue = await queueCounts(db, run.run_id);
  return {
    state: step.finalized ? "done" : seeded ? "seeded" : "working",
    runId: run.run_id,
    processed,
    failed: outcomes.length - processed,
    notFound,
    deadSkips,
    dateSkips,
    placeholderSkips,
    tbaSkips,
    tbdSkips,
    queue,
    ...(step.note ? { note: step.note } : {}),
  };
}

interface PatchTeam {
  school_id: string;
  team_url: string;
}

// The national list's margin on look-ahead and explicit days: the patch
// checks the top N plus this many, so a ghost the sweep hides is replaced
// on the board by a game that was checked too.
const PATCH_NATL_MARGIN = 10;
// A look-ahead team is skipped when the serving run fetched its schedule and
// started within this long: that sweep re-saw the team's contests hours ago,
// so a fresh fetch would rarely find a new ghost (the risk report E.3
// accepts). Only the serving (latest done) run counts. A failed or
// still-active sweep published nothing, so the ghosts it saw may still be on
// the board.
const PATCH_SWEPT_MS = 6 * 60 * 60 * 1000;

type PatchKind = "record" | "ahead" | "explicit";

interface PatchCandidate extends PatchTeam {
  kind: PatchKind;
  refreshed: number;
  swept: number;
}

// One row per side of every displayed game on the requested days, with the
// two skip flags:
//   refreshed  the team's schedule_at is at or past the later of kickoff
//              plus 6 hours and 13:00 UTC the day after the game's
//              date_local, so its record includes the game. julianday() on
//              both sides, since kickoff_est carries an ET offset. The
//              13:00 UTC floor covers a T00:00:00 kickoff (time not set,
//              where a game-morning fetch would otherwise count) and keeps
//              a sweep that lands hours after a night game from counting as
//              the post-game refresh. An unparseable time counts as not
//              refreshed.
//   swept      schedule_at falls inside the serving run's started_at to
//              finished_at (?3, ?4; both NULL when that run started over
//              PATCH_SWEPT_MS ago, which leaves every flag 0).
// ?1 is a JSON array of {day, lim, kind}, one entry per distinct day, lim
// being that day's national cut plus any margin; ?2 is the serving run.
// The filters and NATL_ORDER_SQL are apiGames' own, so the national top N
// here is exactly the list the API serves. CROSS JOIN keeps the days
// outermost, so each day seeks idx_games_ca_date on (is_ca, date_local)
// instead of walking every game of the season.
export const PATCH_CANDIDATES_SQL = `
WITH d AS (
  SELECT json_extract(value, '$.day') AS day, json_extract(value, '$.lim') AS lim,
         json_extract(value, '$.kind') AS kind
  FROM json_each(?1)
),
shown AS (
  SELECT d.kind, g.date_local, g.kickoff_est, g.home_id, g.away_id
  FROM d CROSS JOIN games g
  WHERE g.date_local = d.day AND g.is_ca = 1 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
  UNION ALL
  SELECT kind, date_local, kickoff_est, home_id, away_id FROM (
    SELECT d.kind, d.lim, g.date_local, g.kickoff_est, g.home_id, g.away_id,
           ROW_NUMBER() OVER (PARTITION BY g.date_local ORDER BY ${NATL_ORDER_SQL}) AS rn
    FROM d CROSS JOIN games g
    JOIN teams th ON th.school_id = g.home_id AND th.natl_pool_run >= ?2
    JOIN teams ta ON ta.school_id = g.away_id AND ta.natl_pool_run >= ?2
    WHERE g.date_local = d.day AND g.is_ca = 0 AND g.last_seen_run >= ?2 AND g.hidden_at IS NULL
  ) WHERE rn <= lim
)
SELECT t.school_id, t.team_url, s.kind,
  COALESCE(julianday(t.schedule_at) >= MAX(julianday(s.kickoff_est, '+6 hours'),
                                           julianday(s.date_local, '+1 day', '+13 hours')), 0) AS refreshed,
  COALESCE(t.schedule_at BETWEEN ?3 AND ?4, 0) AS swept
FROM shown s JOIN teams t ON t.school_id IN (s.home_id, s.away_id)
WHERE t.team_url IS NOT NULL`;

// A team is fetched when any of its rows needs it: an explicit-date row
// always (admin patches exist to force fetches), a record row unless the
// record is already post-game, a look-ahead row unless the serving sweep
// just fetched it. The counts feed the run's notes.
function pickPatchTeams(rows: PatchCandidate[]): {
  teams: PatchTeam[];
  total: number;
  swept: number;
  refreshed: number;
} {
  const need = new Map<string, PatchTeam>();
  const ahead = new Set<string>();
  const all = new Set<string>();
  for (const r of rows) {
    all.add(r.school_id);
    if (r.kind === "ahead") ahead.add(r.school_id);
    const needed = r.kind === "explicit" || (r.kind === "record" ? r.refreshed !== 1 : r.swept !== 1);
    if (needed) need.set(r.school_id, { school_id: r.school_id, team_url: r.team_url });
  }
  let swept = 0;
  for (const id of all) if (!need.has(id) && ahead.has(id)) swept++;
  return { teams: [...need.values()], total: all.size, swept, refreshed: all.size - need.size - swept };
}

// Seed a patch run over the 4 national pages plus the given teams' schedule
// pages; its id comes from claimRunId over the patch statuses (a second
// patch seeder gets none).
async function seedPatchRun(env: Env, teams: PatchTeam[], note: string): Promise<RunRow | null> {
  const db = env.DB;
  const buildId = await resolveBuildId(env);
  const startedAt = new Date().toISOString();
  // The same atomic claim as seedRun, over the patch statuses. A full
  // seeder racing it is independent (the two state machines coexist) and
  // simply takes the next id.
  const runId = await claimRunId(db, startedAt, buildId, "patch_seeding", ["patch_seeding", "patch_active"], ENGINE);
  if (runId === null) return null;
  await db.prepare(QUEUE_HYGIENE_SQL).bind(runId).run();
  const inserts: D1PreparedStatement[] = [];
  for (let page = 1; page <= NATL_PAGES; page++) {
    inserts.push(
      db
        .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (?1, 'natl', ?2, ?3)")
        .bind(runId, natlRankingsUrl(buildId, page), JSON.stringify({ page })),
    );
  }
  for (const t of teams) {
    try {
      inserts.push(
        db
          .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (?1, 'patch', ?2, ?3)")
          .bind(runId, scheduleUrl(buildId, t.team_url), JSON.stringify({ schoolId: t.school_id })),
      );
    } catch (err) {
      console.log(`patch seed: bad team_url for ${t.school_id}: ${String(err)}`);
    }
  }
  await runBatch(db, inserts);
  await db
    .prepare("UPDATE runs SET status='patch_active', notes=?2 WHERE run_id=?1 AND status='patch_seeding'")
    .bind(runId, note)
    .run();
  return {
    run_id: runId,
    started_at: startedAt,
    status: "patch_active",
    build_id: buildId,
    schedules_enqueued: 0,
  };
}

// The patch's national refresh. MaxPreps publishes the editorial Top 100 on
// Mondays, after the Monday sweep, so without it the board showed last
// week's national ranks until the Thursday sweep. Each 'natl' page settles
// with its parsed rows and publish stamp stashed in its queue payload, and
// the patch's finalize batch applies them all or nothing: only when every
// page was fetched and the four together list NATL_LIST_SIZE distinct
// schools. Then, as a full sweep does, the listed teams get natl_rank with
// natl_run = this patch's id, and finalize's own reset clears every other
// rank. Only existing teams rows are written: a team without one is in no
// displayed game (the API joins both sides' rows), and an insert would be
// the patch's first teams row. Old ranks stay, with the reason in the run
// notes, when a page failed or came back short, when the pages' publish
// stamps are over NATL_STAMP_SPREAD_MS apart (pages of two publishes, from a
// retry across a publish or a stale cache), and while natlFree is false. A
// patch that ends without its finalize (trip, timeout, supersede) applies
// nothing and notes that too (natlUnfinishedNote).
function settleNatl(
  db: D1Database,
  item: QueueRow,
  nowIso: string,
  page: ReturnType<typeof parseNatlPage>,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE scrape_queue SET status='done', payload=json_set(payload, '$.rows', json(?3), '$.updated', ?4)
       WHERE id=?1 AND status='working' AND json_extract(payload, '$.ts') = ?2`,
    )
    .bind(
      item.id,
      nowIso,
      JSON.stringify(page.rows.map((r) => ({ id: r.schoolId, rank: r.natlRank }))),
      page.lastUpdated,
    );
}

// True while the patch's list may replace the national ranks; ${p} is the
// patch's run id placeholder. Not while a full run is live (its national
// writes land as it fetches its pages, and its finalize nulls every rank
// not stamped with its own id, the patch's included), nor once a newer run
// is done or has written national ranks (a full run that wrote them and
// then failed or tripped keeps them): those were fetched after the patch's.
const natlFree = (p: string) =>
  `NOT EXISTS (SELECT 1 FROM runs WHERE status IN ('seeding','active') OR (status='done' AND run_id > ${p}))
   AND NOT EXISTS (SELECT 1 FROM teams WHERE natl_run > ${p})`;

// Live pages' stamps differ by about a second; pages of two weekly
// publishes differ by days.
const NATL_STAMP_SPREAD_MS = 60 * 60 * 1000;

// The stamp carries no zone (UTC); parse it as UTC either way.
const stampMs = (s: string) => Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : `${s}Z`);

// The notes of a patch that ends without its finalize batch: nothing was
// applied, and the stamp is the latest of the pages that settled. ${id} is
// the run id expression.
const natlUnfinishedNote = (id: string) =>
  `'national ranks kept (patch did not finish); national list updated ' ||
   COALESCE((SELECT MAX(json_extract(payload, '$.updated')) FROM scrape_queue
             WHERE run_id=${id} AND kind='natl' AND status='done'), 'unknown')`;

// Rank changes the list would make, for the notes. ?1 is the list's JSON.
const NATL_DIFF_SQL = `
WITH l AS (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.rank') AS rank FROM json_each(?1))
SELECT
  (SELECT COUNT(*) FROM l JOIN teams t ON t.school_id = l.id
    WHERE t.natl_rank IS NOT NULL AND t.natl_rank <> l.rank) AS moved,
  (SELECT COUNT(*) FROM l JOIN teams t ON t.school_id = l.id WHERE t.natl_rank IS NULL) AS added,
  (SELECT COUNT(*) FROM teams t WHERE t.natl_rank IS NOT NULL AND t.school_id NOT IN (SELECT id FROM l)) AS dropped,
  (SELECT COUNT(*) FROM l WHERE l.id NOT IN (SELECT school_id FROM teams)) AS missing`;

// The finalize batch's national statements (none when the pages are not
// usable) and the two possible notes: the batch's runs update picks one
// with natlFree, in the same transaction as the writes it describes.
async function applyNatlStatements(
  db: D1Database,
  runId: number,
): Promise<{ statements: D1PreparedStatement[]; applied: string; kept: string }> {
  const pages = await db
    .prepare(
      `SELECT json_extract(payload, '$.page') AS page, status, json_extract(payload, '$.rows') AS rows,
              json_extract(payload, '$.updated') AS updated
       FROM scrape_queue WHERE run_id=?1 AND kind='natl' ORDER BY page`,
    )
    .bind(runId)
    .all<{ page: number; status: string; rows: string | null; updated: string | null }>();
  // The pages' stamps differ by a second or so; the latest is the publish.
  const stamps = pages.results.map((p) => p.updated).filter((u): u is string => !!u).sort();
  const stamp = `national list updated ${stamps.at(-1) ?? "unknown"}`;
  const keep = (why: string) => {
    const note = `national ranks kept (${why}); ${stamp}`;
    return { statements: [], applied: note, kept: note };
  };
  const expected = Array.from({ length: NATL_PAGES }, (_, i) => i + 1).join(",");
  if (pages.results.map((p) => p.page).join(",") !== expected) {
    return keep(`national pages queued: ${pages.results.map((p) => p.page).join(",") || "none"}`);
  }
  const lost = pages.results.filter((p) => p.status !== "done").map((p) => `natl p${p.page}`);
  if (lost.length > 0) return keep(`${lost.join(", ")} failed`);
  const times = stamps.map(stampMs).filter((t) => !Number.isNaN(t));
  if (times.length > 1 && Math.max(...times) - Math.min(...times) > NATL_STAMP_SPREAD_MS) {
    return keep(`page stamps from ${stamps[0]} to ${stamps.at(-1)}, over an hour apart`);
  }
  const list = pages.results.flatMap((p) => JSON.parse(p.rows ?? "[]") as { id: string; rank: number }[]);
  const schools = new Set(list.map((r) => r.id)).size;
  if (list.length !== NATL_LIST_SIZE || schools !== NATL_LIST_SIZE) {
    return keep(`${list.length} entries for ${schools} schools, expected ${NATL_LIST_SIZE}`);
  }
  const listJson = JSON.stringify(list);
  const diff = await db
    .prepare(NATL_DIFF_SQL)
    .bind(listJson)
    .first<{ moved: number; added: number; dropped: number; missing: number }>();
  const guard = (p: string) =>
    `EXISTS (SELECT 1 FROM runs WHERE run_id=${p} AND status='patch_active') AND ${natlFree(p)}`;
  return {
    statements: [
      db
        .prepare(
          `UPDATE teams SET natl_run=?2,
             natl_rank=(SELECT json_extract(value, '$.rank') FROM json_each(?1)
                        WHERE json_extract(value, '$.id') = teams.school_id)
           WHERE school_id IN (SELECT json_extract(value, '$.id') FROM json_each(?1)) AND ${guard("?2")}`,
        )
        .bind(listJson, runId),
      // Finalize's reset, with this patch's id.
      db
        .prepare(
          `UPDATE teams SET natl_rank=NULL
           WHERE natl_rank IS NOT NULL AND (natl_run IS NULL OR natl_run <> ?1) AND ${guard("?1")}`,
        )
        .bind(runId),
    ],
    applied:
      `national ranks applied (${diff?.moved ?? 0} moved, ${diff?.added ?? 0} newly ranked, ` +
      `${diff?.dropped ?? 0} dropped out${diff?.missing ? `, ${diff.missing} not in teams` : ""}); ${stamp}`,
    kept: `national ranks kept (a full run is live, or a newer run finished or wrote national ranks); ${stamp}`,
  };
}

// One patch tick: seed if eligible, drain one batch, finalize when drained.
// See the PATCH_CRON block comment for the two invariants this path must
// hold (no games writes beyond the hidden_at ghost sweep, never status
// 'done'). Default seeding takes both teams of every displayed game
// (PATCH_CANDIDATES_SQL) in two windows:
//   records     ET-yesterday and the day before, national top N, skipping
//               a team whose record was already refreshed after its game;
//   look-ahead  ET-today through the day after tomorrow, national top N
//               plus PATCH_NATL_MARGIN, skipping a team the serving sweep
//               fetched within PATCH_SWEPT_MS. Those payloads reveal
//               contests MaxPreps soft-deleted since the serving run
//               adopted them, up to about 2 days before the next full
//               sweep would.
// seedDates lets the admin patch explicit days instead (top N plus the
// margin, no skips), e.g. forcing a same-day ghost check or patching
// tonight's games before the ET day rolls over. The ghost sweep runs on
// whatever payloads get fetched either way. The windows stay ET: at 14 UTC
// the ET and Pacific dates are the same day. Every patch run also fetches
// the 4 national pages (applyNatlStatements), so a window with no team to
// fetch still seeds one.
export async function patchTick(
  env: Env,
  trigger: "cron" | "admin",
  seedDates?: string[],
): Promise<TickReport> {
  const db = env.DB;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Health sweeps, patch statuses only: the full-run sweeps in tick() do
  // not see these rows and vice versa.
  // Each ending notes that the national ranks were kept (natlUnfinishedNote).
  await db
    .prepare(
      `UPDATE runs SET status='patch_failed', notes='abandoned seed; ' || ${natlUnfinishedNote("runs.run_id")}
       WHERE status='patch_seeding' AND started_at < ?1`,
    )
    .bind(new Date(nowMs - SEED_TIMEOUT_MS).toISOString())
    .run();
  await db
    .prepare(
      `UPDATE runs SET status='patch_failed',
         notes=COALESCE(notes || '; ', '') || 'patch timed out; ' || ${natlUnfinishedNote("runs.run_id")}
       WHERE status='patch_active' AND started_at < ?1`,
    )
    .bind(new Date(nowMs - PATCH_TIMEOUT_MS).toISOString())
    .run();
  // Mirror of tick()'s superseded-run sweep: a patch outlived by a newer
  // DONE full run is moot (the full run re-harvested every record it could
  // write) and, like a raced full run, must never be adopted afterwards.
  await db
    .prepare(
      `UPDATE runs SET status='patch_failed',
         notes=COALESCE(notes || '; ', '') || 'superseded by a newer completed run; ' || ${natlUnfinishedNote("runs.run_id")}
       WHERE status IN ('patch_seeding','patch_active')
         AND run_id < (SELECT COALESCE(MAX(run_id), 0) FROM runs WHERE status='done')`,
    )
    .run();

  let run = await db
    .prepare("SELECT * FROM runs WHERE status='patch_active' ORDER BY run_id DESC LIMIT 1")
    .first<RunRow>();
  let seeded = false;

  if (!run) {
    const seeding = await db
      .prepare("SELECT run_id FROM runs WHERE status='patch_seeding' ORDER BY run_id DESC LIMIT 1")
      .first<{ run_id: number }>();
    if (seeding) {
      return {
        state: "idle",
        runId: seeding.run_id,
        note: seedDates ? "patch seed in progress; seed dates ignored" : "patch seed in progress",
      };
    }
    if (trigger === "cron") {
      const cooling = await breakerCooldownNote(db, nowMs);
      if (cooling) return { state: "idle", runId: null, note: cooling };
      const latest = await db
        .prepare("SELECT started_at FROM runs WHERE status='patch_done' ORDER BY run_id DESC LIMIT 1")
        .first<{ started_at: string }>();
      if (latest && nowMs - Date.parse(latest.started_at) < CRON_RESEED_MS) {
        return { state: "idle", runId: null, note: "recent patch exists; not reseeding" };
      }
    }
    // Records only exist relative to a served board: the patch fetches the
    // teams of the games the serving (latest done) run displays, both
    // sides, with no per-team tracked_run test (enriched out-of-state
    // opponents are never tracked). Only a full run's finalize writes
    // is_ca, the pool marks and the scores, so nothing in flight changes
    // this set. It is all decided with a few cheap queries BEFORE any
    // network, so empty ticks exit fast.
    const base = await db
      .prepare(
        "SELECT run_id, started_at, finished_at, engine FROM runs WHERE status='done' ORDER BY run_id DESC LIMIT 1",
      )
      .first<{ run_id: number; started_at: string; finished_at: string | null; engine: string | null }>();
    if (!base) return { state: "idle", runId: null, note: "no completed full run to patch" };
    // A pre-pivot serving run wrote no is_ca, so it displays nothing this
    // path can select; patches resume with the first California-first run.
    if (base.engine !== ENGINE) {
      return { state: "idle", runId: null, note: "waiting for the first California-first sweep" };
    }
    const today = todayEt(nowMs);
    const days: { day: string; lim: number; kind: PatchKind }[] = seedDates
      ? [...new Set(seedDates)].map((day) => ({ day, lim: natlCut(day) + PATCH_NATL_MARGIN, kind: "explicit" }))
      : [
          ...[addDays(today, -1), addDays(today, -2)].map((day) => ({
            day,
            lim: natlCut(day),
            kind: "record" as const,
          })),
          ...[today, addDays(today, 1), addDays(today, 2)].map((day) => ({
            day,
            lim: natlCut(day) + PATCH_NATL_MARGIN,
            kind: "ahead" as const,
          })),
        ];
    const windowNote = days.map((d) => d.day).join(" or ");
    let sweptRecently = !!base.finished_at && nowMs - Date.parse(base.started_at) < PATCH_SWEPT_MS;
    if (sweptRecently) {
      // A patch that ran while the serving run was active stamped
      // schedule_at inside its window, and those stamps are not the serving
      // run's fetches (a cron schedule never overlaps the two; admin runs
      // can). Bounded on the patch's start: a patch writes nothing after
      // PATCH_TIMEOUT_MS plus one tick, and failed patch rows keep no
      // finished_at.
      const overlap = await db
        .prepare("SELECT 1 AS x FROM runs WHERE status LIKE 'patch%' AND started_at > ?1 AND started_at <= ?2 LIMIT 1")
        .bind(
          new Date(Date.parse(base.started_at) - PATCH_TIMEOUT_MS - FETCH_BUDGET_MS - STALE_WORKING_MS).toISOString(),
          base.finished_at,
        )
        .first();
      if (overlap) sweptRecently = false;
    }
    const candidates = await db
      .prepare(PATCH_CANDIDATES_SQL)
      .bind(
        JSON.stringify(days),
        base.run_id,
        sweptRecently ? base.started_at : null,
        sweptRecently ? base.finished_at : null,
      )
      .all<PatchCandidate>();
    const pick = pickPatchTeams(candidates.results);
    // With no displayed game, or every displayed team fresh, the run holds
    // only the national pages; its notes still carry the skip counts.
    const seedNote =
      pick.total === 0
        ? `no displayed games on ${windowNote}`
        : seedDates
          ? `${pick.teams.length} teams on ${windowNote}, explicit dates (no skips)`
          : `${pick.teams.length} of ${pick.total} teams; skipped ${pick.swept} fetched by run ${base.run_id} ` +
            `within 6h and ${pick.refreshed} refreshed after their games`;
    run = await seedPatchRun(env, pick.teams, seedNote);
    if (!run) return { state: "idle", runId: null, note: "lost seed race" };
    seeded = true;
  }

  const items = await claimBatch(db, run.run_id, nowMs, nowIso);
  await refreshBuildId(db, run);
  const pool =
    items.length > 0 ? await fetchPool(env, items, run.build_id, nowMs + FETCH_BUDGET_MS) : EMPTY_POOL;
  const outcomes = pool.outcomes;
  const statements: BatchItem[] = releaseUnstarted(db, items, pool, nowIso);
  const anomalies: string[] = [];
  let processed = 0;
  let notFound = 0;
  let deadCandidates = 0;
  // Only the record, the dead skips and the finals are read here; dead skips
  // and finals are collected before the season filter, so the window cannot
  // hide a ghost or a final.
  const season = seasonWindow(todayEt(Date.parse(run.started_at)));
  // As in tick(): finals are stored only once migration 0006 is in, and a
  // patch reads without a cache buster too.
  const finalsReady = outcomes.some((o) => o.kind === "ok") && (await hasTable(db, "game_finals"));
  const finalsSince = uncachedSince(nowMs);

  // The ghost sweep keys board visibility off the latest done full run.
  // The hide guard below uses last_seen_run >= serving because that is the
  // board's own join: an in-flight full run stamps rows ABOVE the serving
  // id and those rows still display, so = would leak exactly them.
  const serving =
    outcomes.length > 0
      ? await db
          .prepare("SELECT run_id FROM runs WHERE status='done' ORDER BY run_id DESC LIMIT 1")
          .first<{ run_id: number }>()
      : null;

  for (const o of outcomes) {
    if (o.kind !== "ok") {
      if (o.kind === "retry404") notFound++;
      statements.push(settleFailure(db, o.item, nowIso));
      continue;
    }
    try {
      if (o.item.kind === "natl") {
        // Nothing is written to teams until the finalize batch, which
        // applies all four pages or none (applyNatlStatements).
        statements.push(settleNatl(db, o.item, nowIso, parseNatlPage(o.payload)));
        processed++;
        continue;
      }
      const parsed = parseSchedule(o.payload, season);
      // Beyond the ghost sweep and the finals below and the national ranks
      // at finalize, the patch path writes exactly one thing: the owning
      // team's record, with its schedule_at and a monotonic updated_at
      // (recordWrite, shared with the full path). games upserts, teamsSeen
      // identity fills, and every other full-path side effect are
      // intentionally absent; see the PATCH_CRON block comment.
      const owner = JSON.parse(o.item.payload ?? "{}").schoolId as string | undefined;
      // As on the full path, a payload whose teamContext names another
      // school writes nothing for the queued team: recordWrite stamps
      // schedule_at, so a foreign record would otherwise stick for a week.
      const mismatch = !!parsed.owner?.schoolId && parsed.owner.schoolId !== owner;
      if (mismatch) {
        anomalies.push(`owner mismatch on ${o.item.url}: queued ${owner}, payload ${parsed.owner?.schoolId}`);
      } else if (owner && parsed.ownerRecord) {
        statements.push(recordWrite(db, owner, parsed.ownerRecord, nowIso));
      } else {
        anomalies.push(`no record harvested from ${o.item.url}`);
      }
      // Ghost sweep: hide contests this payload marks dead (deleted, see
      // deadReason in src/scrape.ts) while their games row is still
      // board-visible. Rows that are absent from games or already off the
      // board fall through the WHERE and stay untouched, and hidden_at IS
      // NULL keeps the first hide timestamp. Nothing in the patch path ever
      // clears hidden_at; the next full sweep's finalize un-hides contests
      // it re-saw alive.
      if (serving) {
        for (const dead of parsed.deadSkips) {
          deadCandidates++;
          statements.push(
            db
              .prepare(
                `UPDATE games SET hidden_at=?2
                 WHERE contest_id=?1 AND last_seen_run >= ?3 AND hidden_at IS NULL`,
              )
              .bind(dead.contestId, nowIso, serving.run_id),
          );
        }
      }
      // The finals this payload carries, exactly as on the full path
      // (src/finals.ts): game_finals only, score data only, never games.
      // The patch logs no other parser drift, so the finals' drift is
      // logged here or it would go unseen.
      if (finalsReady) statements.push(harvestItem(db, parsed.results, finalsSince));
      anomalies.push(...finalsDrift(parsed.anomalies));
      statements.push(settleDone(db, o.item, nowIso));
      processed++;
    } catch (err) {
      anomalies.push(`parse failed for ${o.item.url}: ${String(err)}`);
      statements.push(settleFailure(db, o.item, nowIso));
    }
  }

  await runBatch(db, statements);
  if (anomalies.length > 0) console.log(`patch run ${run.run_id} anomalies:`, anomalies.slice(0, 20));
  // Only rows the hide guard actually transitioned carry this tick's
  // timestamp, so the count (and log line) reflects real board removals,
  // not the routine dead entries every schedule payload lists.
  let hidden = 0;
  if (deadCandidates > 0) {
    const hid = await db
      .prepare("SELECT contest_id FROM games WHERE hidden_at=?1")
      .bind(nowIso)
      .all<{ contest_id: string }>();
    hidden = hid.results.length;
    if (hidden > 0) {
      console.log(
        `patch run ${run.run_id} hid ${hidden} dead contest(s):`,
        hid.results.slice(0, 20).map((r) => r.contest_id),
      );
    }
  }
  if (breakerTripped(pool)) return tripRun(db, run, pool, "patch_active");

  await maybeRecoverBuildId(env, run, notFound, outcomes.length);

  let finalized = false;
  const left = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 AND status IN ('pending','working')",
    )
    .bind(run.run_id)
    .first<{ n: number }>();
  if (left && left.n === 0) {
    const failedCount = await db
      .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 AND status='failed'")
      .bind(run.run_id)
      .first<{ n: number }>();
    // Finalize as patch_done, never 'done': the board must keep serving the
    // latest full run (invariant 1 in the PATCH_CRON block comment). The
    // status guard keeps a stale overlapping tick, whose run another tick
    // already finalized (and whose queue rows a later seed may have swept),
    // from re-finalizing and rewriting pages/notes; the national statements
    // carry the same fence, so they run first.
    const natl = await applyNatlStatements(db, run.run_id);
    await db.batch([
      ...natl.statements,
      db
        .prepare(
          `UPDATE runs SET status='patch_done', finished_at=?1,
             pages=(SELECT COUNT(*) FROM scrape_queue WHERE run_id=?2 AND status='done'),
             notes='record patch; ' || COALESCE(notes || '; ', '') || ?3 || '; ' ||
                   CASE WHEN ${natlFree("?2")} THEN ?4 ELSE ?5 END
           WHERE run_id=?2 AND status='patch_active'`,
        )
        .bind(new Date().toISOString(), run.run_id, `failed items: ${failedCount?.n ?? 0}`, natl.applied, natl.kept),
    ]);
    finalized = true;
  }

  const queue = await queueCounts(db, run.run_id);
  return {
    state: finalized ? "done" : seeded ? "seeded" : "working",
    runId: run.run_id,
    processed,
    failed: outcomes.length - processed,
    notFound,
    hidden,
    queue,
    // An adopted (not seeded) run means explicit admin dates had no effect.
    ...(seedDates && !seeded ? { note: "seed dates ignored; patch run was already active" } : {}),
  };
}

export async function queueCounts(db: D1Database, runId: number): Promise<Record<string, number>> {
  const rows = await db
    .prepare("SELECT status, COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 GROUP BY status")
    .bind(runId)
    .all<{ status: string; n: number }>();
  return Object.fromEntries(rows.results.map((r) => [r.status, r.n]));
}
