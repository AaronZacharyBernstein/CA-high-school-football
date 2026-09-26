// Queue engine. A run is seeded with the 111 ranking URLs; every tick
// (cron minute or /admin/run call) drains one batch with a small fetch pool,
// writes idempotent upserts via chunked DB.batch, and advances the run state
// machine: seeding -> active (rankings -> schedules) -> done or failed.
//
// Concurrency model: cron ticks fire every minute and a tick can outlive a
// minute, so ticks overlap. Safety comes from: an explicit run_id claim on
// seed (the loser of a race hits the primary key and aborts), claim
// timestamps in the payload JSON so only stale working rows get reset,
// idempotent enqueue inserts, and attempts capping every item at
// MAX_ATTEMPTS claims. Failed runs keep the board on the last good run; a
// tracked-team floor stops payload drift from publishing a gutted board.

import {
  NO_CACHE_HEADERS,
  buildIdSourceUrl,
  extractBuildId,
  parseNatlRankings,
  parseSchedule,
  parseStateRankings,
  rankingQueueItems,
  scheduleUrl,
  seasonWindow,
} from "./scrape";
import { addDays, todayEt } from "./util";

export interface Env {
  DB: D1Database;
  FETCHER: DurableObjectNamespace;
  ADMIN_KEY?: string;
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
// Runs stuck in seeding (crash mid-seed) or active (unforeseen wedge) get
// failed by these timeouts so the pipeline can always start a fresh run.
const SEED_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 24 * 60 * 60 * 1000;
// If a finished rankings pass tracked fewer teams than this, something is
// structurally wrong (payload drift, mass 404s). Fail the run and keep the
// board on the previous good one. Expected count is ~1750.
const TRACKED_FLOOR = 1500;

// Circuit breaker. MaxPreps refuses a blocked client with 403 (as it did
// every cron-colo fetch on 2026-08-11/12) or 429. Retrying against a server
// that is refusing us only burns requests, so once one batch has seen this
// many such responses the rest of the batch is not fetched, the run closes
// as 'tripped' ('patch_tripped' for patches), and cron ticks of BOTH run
// types stay idle for the cooldown, which outlasts any two-hour cron
// window. The board stays on the last done run, as with any failed run.
// Admin ticks ignore the cooldown: a person asking for a run decides.
const BREAKER_THRESHOLD = 5;
const BREAKER_COOLDOWN_MS = 2 * 60 * 60 * 1000;

// Daily record patch runs: a second, lightweight run type that refreshes
// teams.record for teams that played in the last two ET days. A patch
// enqueues only those teams' schedule pages and writes only teams.record
// plus updated_at. Two invariants protect board visibility, which keys on
// the latest run with status 'done' (api.ts latestDoneRun) and on
// last_seen_run >= joins:
//   1. A patch run row must NEVER reach status 'done'. It would become the
//      board's serving run and every game not re-seen by it would vanish.
//   2. A patch must NEVER insert games rows or update their scrape-derived
//      columns. Half-updated games under the previous run's visibility
//      would serve mixed states. The single sanctioned exception is the
//      ghost sweep: stamping games.hidden_at (and nothing else) on a
//      contest whose fetched payload marks it Deleted or Canceled while its
//      row is still board-visible. Hiding only ever REMOVES a confirmed-
//      dead game from the board, and a patch never clears hidden_at, so a
//      patch cannot add to or alter what the serving run displays.
// Patch lifecycle: patch_seeding -> patch_active -> patch_done or
// patch_failed. tick() and patchTick() each match their own status strings
// exactly, so the two state machines never adopt each other's runs.
export const PATCH_CRON = "* 14-15 * * *";
// A patch is a few hundred pages at most and drains within its two-hour
// window; anything older is wedged. Kept well under the ~22h gap to the
// next window so a wedged patch is failed before the next seed attempt.
const PATCH_TIMEOUT_MS = 3 * 60 * 60 * 1000;

interface RunRow {
  run_id: number;
  started_at: string;
  status: string;
  build_id: string;
  schedules_enqueued: number;
}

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
  // because their payload marked them Deleted or Canceled.
  hidden?: number;
  queue?: Record<string, number>;
  note?: string;
}

// Every MaxPreps request goes through the geo-pinned Fetcher DO (see
// fetcher.ts): cron invocations run in colos whose egress MaxPreps 403s,
// so nothing here may call fetch() against MaxPreps directly. The name
// encodes the location hint; changing hints must use a fresh name so a new
// object is placed accordingly (hints only apply on first creation).
const FETCHER_NAME = "maxpreps-enam-1";

function proxied(env: Env, url: string, headers?: Record<string, string>): Promise<Response> {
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

// Every buildId lookup (full and patch seeds, cron or admin, and the
// mid-run recovery in maybeRecoverBuildId) goes through here, so all of
// them bypass stale CDN edges; see buildIdSourceUrl.
async function resolveBuildId(env: Env): Promise<string> {
  const html = await fetchText(env, buildIdSourceUrl(Date.now()), NO_CACHE_HEADERS);
  const bid = extractBuildId(html);
  if (!bid) throw new Error("buildId not found in source page");
  return bid;
}

async function runBatch(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += SQL_CHUNK) {
    await db.batch(statements.slice(i, i + SQL_CHUNK));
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

async function failRun(db: D1Database, runId: number, note: string): Promise<void> {
  await db
    .prepare("UPDATE runs SET status='failed', finished_at=?1, notes=?2 WHERE run_id=?3")
    .bind(new Date().toISOString(), note, runId)
    .run();
}

// Seed a new run: claim an explicit run_id (a concurrent seeder loses on the
// primary key and returns null), insert queue rows while status='seeding',
// then flip to active. A crash mid-seed leaves a seeding row that the
// timeout sweep fails; it is never picked up as a partial active run.
async function seedRun(env: Env): Promise<RunRow | null> {
  const db = env.DB;
  const buildId = await resolveBuildId(env);
  // resolveBuildId is a seconds-long network hop, so re-check for a run that
  // seeded meanwhile: two seeders that both passed the caller's checks would
  // otherwise claim DISTINCT run_ids (the primary key only catches same-id
  // races) and both go active. The superseded-run sweep in tick() is the
  // backstop if a race still slips through.
  const raced = await db
    .prepare("SELECT run_id FROM runs WHERE status IN ('seeding','active') LIMIT 1")
    .first<{ run_id: number }>();
  if (raced) return null;
  const startedAt = new Date().toISOString();
  const next = await db
    .prepare("SELECT COALESCE(MAX(run_id), 0) + 1 AS id FROM runs")
    .first<{ id: number }>();
  const runId = next!.id;
  try {
    await db
      .prepare("INSERT INTO runs (run_id, started_at, status, build_id) VALUES (?1, ?2, 'seeding', ?3)")
      .bind(runId, startedAt, buildId)
      .run();
  } catch {
    return null; // lost the seed race
  }
  await db.prepare(QUEUE_HYGIENE_SQL).bind(runId).run();
  await runBatch(
    db,
    rankingQueueItems(buildId).map((i) =>
      db
        .prepare("INSERT INTO scrape_queue (run_id, kind, url, payload) VALUES (?1, ?2, ?3, ?4)")
        .bind(runId, i.kind, i.url, JSON.stringify({ slug: i.slug, page: i.page })),
    ),
  );
  await db.prepare("UPDATE runs SET status='active' WHERE run_id=?1").bind(runId).run();
  return { run_id: runId, started_at: startedAt, status: "active", build_id: buildId, schedules_enqueued: 0 };
}

// Claim one batch for a run: reclaim rows whose claim timestamp went stale
// (their tick crashed or outlived STALE_WORKING_MS; live overlapping ticks
// keep theirs), retire rows that exhausted their attempts, then take up to
// BATCH_LIMIT pending rows stamped with this tick's claim timestamp.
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
                    ORDER BY id LIMIT ?3)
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
async function fetchPool(env: Env, items: QueueRow[]): Promise<PoolResult> {
  const result: PoolResult = { outcomes: [], blocked403: 0, blocked429: 0 };
  let next = 0;
  const worker = async () => {
    while (next < items.length && result.blocked403 + result.blocked429 < BREAKER_THRESHOLD) {
      const item = items[next++];
      try {
        const res = await proxied(env, item.url);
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
  await db
    .prepare("UPDATE runs SET status=?1, finished_at=?2, notes=?3 WHERE run_id=?4 AND status=?5")
    .bind(live === "active" ? "tripped" : "patch_tripped", new Date().toISOString(), note, run.run_id, live)
    .run();
  console.log(`run ${run.run_id} ${note}`);
  return { state: "failed", runId: run.run_id, note };
}

// Cron seeding of either run type waits out the cooldown after any trip.
async function breakerCooldownNote(db: D1Database, nowMs: number): Promise<string | null> {
  const last = await db
    .prepare(
      "SELECT run_id, finished_at FROM runs WHERE status IN ('tripped','patch_tripped') ORDER BY run_id DESC LIMIT 1",
    )
    .first<{ run_id: number; finished_at: string }>();
  if (last && nowMs - Date.parse(last.finished_at) < BREAKER_COOLDOWN_MS) {
    return `circuit breaker tripped by run ${last.run_id} at ${last.finished_at}; cooling down`;
  }
  return null;
}

// The record column is special-cased: a slow tick's writes land only when
// its runBatch finally executes, which can be after the stale-claim sweep
// handed its rows to another tick and the run moved into the schedule phase
// (whose ownerRecord updates are fresher than any rankings value). record
// therefore yields to a row whose updated_at is newer, and updated_at never
// goes backwards. The other ranking columns are identical across ticks of
// the same run, so a late rewrite of them is harmless.
function teamUpsertFromRanking(db: D1Database, runId: number, now: string) {
  return (r: import("./scrape").StateRankRow) =>
    db
      .prepare(
        `INSERT INTO teams (school_id, name, city, state, state_rank, rating, record, team_url, mascot_url, tracked_run, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(school_id) DO UPDATE SET
           name=excluded.name, city=excluded.city, state=excluded.state,
           state_rank=excluded.state_rank, rating=excluded.rating,
           record=CASE WHEN teams.updated_at IS NOT NULL AND teams.updated_at > excluded.updated_at
                       THEN teams.record ELSE excluded.record END,
           team_url=excluded.team_url,
           mascot_url=excluded.mascot_url, tracked_run=excluded.tracked_run,
           updated_at=CASE WHEN teams.updated_at IS NOT NULL AND teams.updated_at > excluded.updated_at
                           THEN teams.updated_at ELSE excluded.updated_at END`,
      )
      .bind(
        r.schoolId, r.name, r.city, r.state, r.stateRank, r.rating, r.record,
        r.teamLink, r.mascotUrl, runId, now,
      );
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
  // A raced duplicate seeder can leave an older run live behind a newer
  // finished one (seed hygiene spares live runs' queue rows, so it keeps a
  // full queue). Adopting it would re-stamp tracked_run/last_seen_run BELOW
  // the serving run and empty the board, whose joins are >= the latest done
  // run. Run ids are claimed as MAX+1, so a live run older than a done run
  // can only be that raced leftover: fail it before it can be adopted.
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
  }

  const items = await claimBatch(db, run.run_id, nowMs, nowIso);
  const pool = items.length > 0 ? await fetchPool(env, items) : EMPTY_POOL;
  const outcomes = pool.outcomes;
  const statements: D1PreparedStatement[] = [];
  const anomalies: string[] = [];
  let processed = 0;
  let notFound = 0;
  let deadSkips = 0;
  let dateSkips = 0;
  let placeholderSkips = 0;
  let tbaSkips = 0;
  let tbdSkips = 0;
  // Keyed on the run's start so every tick of a run filters identically.
  const season = seasonWindow(todayEt(Date.parse(run.started_at)));

  for (const o of outcomes) {
    if (o.kind !== "ok") {
      if (o.kind === "retry404") notFound++;
      statements.push(settleFailure(db, o.item, nowIso));
      continue;
    }
    try {
      if (o.item.kind === "state") {
        const slug = JSON.parse(o.item.payload ?? "{}").slug as string;
        const { rows } = parseStateRankings(o.payload, slug);
        statements.push(...rows.map(teamUpsertFromRanking(db, run.run_id, nowIso)));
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
        anomalies.push(...parsed.anomalies);
        deadSkips += parsed.deadSkips.length;
        dateSkips += parsed.dateSkips.length;
        placeholderSkips += parsed.placeholderSkips.length;
        tbaSkips += parsed.tbaSkips.length;
        tbdSkips += parsed.tbdSkips.length;
        // The schedule page carries the owning team's CURRENT record; the
        // rankings' overall field lags days behind. Overwrite the record
        // harvested from the rankings pass earlier in this same run. Every
        // tracked team gets a schedule fetch, so every board-visible record
        // is refreshed (both teams of a qualifying game are tracked).
        if (parsed.ownerRecord) {
          const owner = JSON.parse(o.item.payload ?? "{}").schoolId as string | undefined;
          if (owner) {
            // updated_at must not go backwards: if a stale-claim retry of
            // this page already wrote a fresher record, keep it.
            statements.push(
              db
                .prepare(
                  `UPDATE teams SET record=?2, updated_at=?3
                   WHERE school_id=?1 AND (updated_at IS NULL OR updated_at <= ?3)`,
                )
                .bind(owner, parsed.ownerRecord, nowIso),
            );
          }
        }
        for (const t of parsed.teamsSeen) {
          // Fill only missing identity fields: ranking rows are authoritative
          // and must not be clobbered by schedule-tuple data (a border school
          // keeps its ranking list's state, not its physical one).
          statements.push(
            db
              .prepare(
                `INSERT INTO teams (school_id, name, city, state, team_url, mascot_url, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(school_id) DO UPDATE SET
                   name=COALESCE(name, excluded.name),
                   city=COALESCE(city, excluded.city),
                   state=COALESCE(state, excluded.state),
                   team_url=COALESCE(team_url, excluded.team_url),
                   mascot_url=COALESCE(mascot_url, excluded.mascot_url),
                   updated_at=excluded.updated_at`,
              )
              .bind(t.schoolId, t.name || null, t.city, t.state, t.teamLink, t.mascotUrl, nowIso),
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
  if (anomalies.length > 0) console.log(`run ${run.run_id} anomalies:`, anomalies.slice(0, 20));

  if (breakerTripped(pool)) return tripRun(db, run, pool, "active");

  await maybeRecoverBuildId(env, run, notFound, outcomes.length);

  // Rankings finished: enqueue one schedule fetch per tracked team. The
  // WHERE NOT EXISTS makes this idempotent, so an overlapping tick that also
  // reaches this point cannot duplicate the ~1750 fetches (D1 serializes
  // write transactions).
  if (!run.schedules_enqueued) {
    const left = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM scrape_queue
         WHERE run_id=?1 AND kind IN ('state','natl') AND status IN ('pending','working')`,
      )
      .bind(run.run_id)
      .first<{ n: number }>();
    if (left && left.n === 0) {
      const tracked = await db
        .prepare(
          "SELECT school_id, name, team_url FROM teams WHERE tracked_run=?1 AND team_url IS NOT NULL",
        )
        .bind(run.run_id)
        .all<{ school_id: string; name: string; team_url: string }>();
      if (tracked.results.length < TRACKED_FLOOR) {
        await failRun(
          db,
          run.run_id,
          `rankings pass tracked only ${tracked.results.length} teams (floor ${TRACKED_FLOOR}); board kept on previous run`,
        );
        return {
          state: "failed",
          runId: run.run_id,
          note: `tracked ${tracked.results.length} < floor ${TRACKED_FLOOR}`,
        };
      }
      const inserts: D1PreparedStatement[] = [];
      for (const t of tracked.results) {
        try {
          inserts.push(
            db
              .prepare(
                `INSERT INTO scrape_queue (run_id, kind, url, payload)
                 SELECT ?1, 'sched', ?2, ?3
                 WHERE NOT EXISTS (SELECT 1 FROM scrape_queue WHERE run_id=?1 AND url=?2)`,
              )
              .bind(
                run.run_id,
                scheduleUrl(run.build_id, t.team_url),
                JSON.stringify({ schoolId: t.school_id, name: t.name }),
              ),
          );
        } catch (err) {
          anomalies.push(`bad team_url for ${t.school_id}: ${String(err)}`);
        }
      }
      await runBatch(db, inserts);
      const schedCount = await db
        .prepare("SELECT COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 AND kind='sched'")
        .bind(run.run_id)
        .first<{ n: number }>();
      await db
        .prepare("UPDATE runs SET schedules_enqueued=?1 WHERE run_id=?2")
        .bind(schedCount?.n ?? 0, run.run_id)
        .run();
      run.schedules_enqueued = schedCount?.n ?? 0;
    }
  }

  // Everything drained: finalize and flip the board to this run.
  let finalized = false;
  if (run.schedules_enqueued > 0) {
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
      await db.batch([
        db
          .prepare(
            `UPDATE games SET matchup_score = (
               SELECT MIN(th.rating, ta.rating) FROM teams th, teams ta
               WHERE th.school_id = games.home_id AND ta.school_id = games.away_id
                 AND th.tracked_run = ?1 AND ta.tracked_run = ?1
             ) WHERE last_seen_run = ?1`,
          )
          .bind(run.run_id),
        // Rows already NULL are skipped: without the guard every team with a
        // stale natl_run is rewritten each sweep (about 7,700 wasted writes).
        db
          .prepare(
            "UPDATE teams SET natl_rank=NULL WHERE natl_rank IS NOT NULL AND (natl_run IS NULL OR natl_run <> ?1)",
          )
          .bind(run.run_id),
        // Ghost-sweep reversal: contests a daily patch hid that this sweep
        // re-saw alive (the parser drops dead ones, so only live contests
        // get re-stamped to this run) return to the board. Still-dead rows
        // keep their stale last_seen_run, stay hidden, and age off the
        // board as they always did. This is the ONLY place hidden_at is
        // cleared; patch runs never un-hide. The EXISTS fence makes a
        // duplicate finalize a no-op: a stale tick that outlived the claim
        // window re-runs this whole batch after another tick already
        // finalized the run, and without the fence it would wipe any hide a
        // patch stamped in between. The other statements here were always
        // idempotent on re-execution; this one is destructive, so it alone
        // must check the run is still active.
        db
          .prepare(
            `UPDATE games SET hidden_at=NULL
             WHERE last_seen_run=?1 AND hidden_at IS NOT NULL
               AND EXISTS (SELECT 1 FROM runs WHERE run_id=?1 AND status='active')`,
          )
          .bind(run.run_id),
        // status='active' fence, mirroring the patch finalize: a duplicate
        // finalize must not re-stamp finished_at/pages/notes either.
        db
          .prepare(
            `UPDATE runs SET status='done', finished_at=?1,
               pages=(SELECT COUNT(*) FROM scrape_queue WHERE run_id=?2 AND status='done'),
               notes=?3
             WHERE run_id=?2 AND status='active'`,
          )
          .bind(new Date().toISOString(), run.run_id, `failed items: ${failedCount?.n ?? 0}`),
      ]);
      finalized = true;
    }
  }

  const queue = await queueCounts(db, run.run_id);
  return {
    state: finalized ? "done" : seeded ? "seeded" : "working",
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
  };
}

interface PatchTeam {
  school_id: string;
  team_url: string;
}

// Seed a patch run over the given teams' schedule pages. Same claim-by-
// primary-key race handling as seedRun: a concurrent seeder (of either run
// type) loses on the runs primary key and returns null.
async function seedPatchRun(env: Env, teams: PatchTeam[]): Promise<RunRow | null> {
  const db = env.DB;
  const buildId = await resolveBuildId(env);
  // Same distinct-id race re-check as seedRun, over the patch statuses.
  const raced = await db
    .prepare("SELECT run_id FROM runs WHERE status IN ('patch_seeding','patch_active') LIMIT 1")
    .first<{ run_id: number }>();
  if (raced) return null;
  const startedAt = new Date().toISOString();
  const next = await db
    .prepare("SELECT COALESCE(MAX(run_id), 0) + 1 AS id FROM runs")
    .first<{ id: number }>();
  const runId = next!.id;
  try {
    await db
      .prepare(
        "INSERT INTO runs (run_id, started_at, status, build_id) VALUES (?1, ?2, 'patch_seeding', ?3)",
      )
      .bind(runId, startedAt, buildId)
      .run();
  } catch {
    return null; // lost the seed race
  }
  await db.prepare(QUEUE_HYGIENE_SQL).bind(runId).run();
  const inserts: D1PreparedStatement[] = [];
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
  await db.prepare("UPDATE runs SET status='patch_active' WHERE run_id=?1").bind(runId).run();
  return {
    run_id: runId,
    started_at: startedAt,
    status: "patch_active",
    build_id: buildId,
    schedules_enqueued: 0,
  };
}

// One patch tick: seed if eligible, drain one batch, finalize when drained.
// See the PATCH_CRON block comment for the two invariants this path must
// hold (no games writes beyond the hidden_at ghost sweep, never status
// 'done'). Default seeding unions two windows: tracked teams that played
// ET-yesterday or the day before (record refresh) plus both teams of every
// board-visible game for ET-today through the day after tomorrow (the
// look-ahead ghost sweep: those teams' payloads reveal contests MaxPreps
// soft-deleted since the serving run adopted them, up to ~2 days before the
// next full sweep would). seedDates lets the admin patch explicit days
// instead, e.g. forcing a same-day ghost check or patching tonight's games
// before the ET day rolls over; the ghost sweep runs on whatever payloads
// get fetched either way.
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
  await db
    .prepare(
      "UPDATE runs SET status='patch_failed', notes='abandoned seed' WHERE status='patch_seeding' AND started_at < ?1",
    )
    .bind(new Date(nowMs - SEED_TIMEOUT_MS).toISOString())
    .run();
  await db
    .prepare(
      "UPDATE runs SET status='patch_failed', notes='patch timed out' WHERE status='patch_active' AND started_at < ?1",
    )
    .bind(new Date(nowMs - PATCH_TIMEOUT_MS).toISOString())
    .run();
  // Mirror of tick()'s superseded-run sweep: a patch outlived by a newer
  // DONE full run is moot (the full run re-harvested every record it could
  // write) and, like a raced full run, must never be adopted afterwards.
  await db
    .prepare(
      `UPDATE runs SET status='patch_failed', notes='superseded by a newer completed run'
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
    // Records only exist relative to a served board: patch teams tracked by
    // the latest done full run (>= matches the board's join semantics, so a
    // team re-tracked by an in-flight full run still qualifies) that appear
    // in a board-visible game on the target dates. All of this is decided
    // with two cheap queries BEFORE any network so empty ticks exit fast.
    const base = await db
      .prepare("SELECT run_id FROM runs WHERE status='done' ORDER BY run_id DESC LIMIT 1")
      .first<{ run_id: number }>();
    if (!base) return { state: "idle", runId: null, note: "no completed full run to patch" };
    const today = todayEt(nowMs);
    let played: { results: PatchTeam[] };
    let windowNote: string;
    if (seedDates) {
      played = await db
        .prepare(
          `SELECT DISTINCT t.school_id, t.team_url FROM games g
           JOIN teams t ON t.school_id IN (g.home_id, g.away_id)
           WHERE g.date_local IN (?1, ?2) AND g.last_seen_run >= ?3
             AND t.tracked_run >= ?3 AND t.team_url IS NOT NULL`,
        )
        .bind(seedDates[0], seedDates[1] ?? seedDates[0], base.run_id)
        .all<PatchTeam>();
      windowNote = seedDates.join(" or ");
    } else {
      // Both windows in one UNION (which dedupes): the record window keeps
      // the explicit-dates semantics above (one tracked side is enough);
      // the look-ahead window takes both teams of every not-yet-hidden
      // board-visible game, and board-visible means BOTH sides tracked.
      const record = [addDays(today, -1), addDays(today, -2)];
      const ahead = [today, addDays(today, 1), addDays(today, 2)];
      played = await db
        .prepare(
          `SELECT t.school_id, t.team_url FROM games g
           JOIN teams t ON t.school_id IN (g.home_id, g.away_id)
           WHERE g.date_local IN (?1, ?2) AND g.last_seen_run >= ?6
             AND t.tracked_run >= ?6 AND t.team_url IS NOT NULL
           UNION
           SELECT t.school_id, t.team_url FROM games g
           JOIN teams th ON th.school_id = g.home_id AND th.tracked_run >= ?6
           JOIN teams ta ON ta.school_id = g.away_id AND ta.tracked_run >= ?6
           JOIN teams t ON t.school_id IN (g.home_id, g.away_id)
           WHERE g.date_local IN (?3, ?4, ?5) AND g.last_seen_run >= ?6
             AND g.hidden_at IS NULL AND t.team_url IS NOT NULL`,
        )
        .bind(record[0], record[1], ahead[0], ahead[1], ahead[2], base.run_id)
        .all<PatchTeam>();
      windowNote = [...record, ...ahead].join(" or ");
    }
    if (played.results.length === 0) {
      return { state: "idle", runId: null, note: `no tracked teams played on ${windowNote}` };
    }
    run = await seedPatchRun(env, played.results);
    if (!run) return { state: "idle", runId: null, note: "lost seed race" };
    seeded = true;
  }

  const items = await claimBatch(db, run.run_id, nowMs, nowIso);
  const pool = items.length > 0 ? await fetchPool(env, items) : EMPTY_POOL;
  const outcomes = pool.outcomes;
  const statements: D1PreparedStatement[] = [];
  const anomalies: string[] = [];
  let processed = 0;
  let notFound = 0;
  let deadCandidates = 0;
  // Only the record and the dead skips are read here, and dead skips are
  // collected before the season filter, so the window cannot hide a ghost.
  const season = seasonWindow(todayEt(Date.parse(run.started_at)));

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
      const parsed = parseSchedule(o.payload, season);
      // Beyond the ghost sweep below, the patch path writes exactly one
      // thing: the owning team's record (and its updated_at, monotonic like
      // the full path's). games upserts, teamsSeen identity fills, and
      // every other full-path side effect are intentionally absent; see the
      // PATCH_CRON block comment.
      const owner = JSON.parse(o.item.payload ?? "{}").schoolId as string | undefined;
      if (owner && parsed.ownerRecord) {
        statements.push(
          db
            .prepare(
              `UPDATE teams SET record=?2, updated_at=?3
               WHERE school_id=?1 AND (updated_at IS NULL OR updated_at <= ?3)`,
            )
            .bind(owner, parsed.ownerRecord, nowIso),
        );
      } else {
        anomalies.push(`no record harvested from ${o.item.url}`);
      }
      // Ghost sweep: hide contests this payload marks Deleted or Canceled
      // while their games row is still board-visible. Rows that are absent
      // from games or already off the board fall through the WHERE and stay
      // untouched, and hidden_at IS NULL keeps the first hide timestamp.
      // Nothing in the patch path ever clears hidden_at; the next full
      // sweep's finalize un-hides contests it re-saw alive.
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
    // from re-finalizing and rewriting pages/notes.
    await db
      .prepare(
        `UPDATE runs SET status='patch_done', finished_at=?1,
           pages=(SELECT COUNT(*) FROM scrape_queue WHERE run_id=?2 AND status='done'),
           notes=?3
         WHERE run_id=?2 AND status='patch_active'`,
      )
      .bind(new Date().toISOString(), run.run_id, `record patch; failed items: ${failedCount?.n ?? 0}`)
      .run();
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
