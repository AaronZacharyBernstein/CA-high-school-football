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
  BUILD_ID_SOURCE_URL,
  extractBuildId,
  parseNatlRankings,
  parseSchedule,
  parseStateRankings,
  rankingQueueItems,
  scheduleUrl,
} from "./scrape";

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
  queue?: Record<string, number>;
  note?: string;
}

// Every MaxPreps request goes through the geo-pinned Fetcher DO (see
// fetcher.ts): cron invocations run in colos whose egress MaxPreps 403s,
// so nothing here may call fetch() against MaxPreps directly. The name
// encodes the location hint; changing hints must use a fresh name so a new
// object is placed accordingly (hints only apply on first creation).
const FETCHER_NAME = "maxpreps-enam-1";

function proxied(env: Env, url: string): Promise<Response> {
  const stub = env.FETCHER.get(env.FETCHER.idFromName(FETCHER_NAME), { locationHint: "enam" });
  // The DO bounds its upstream fetch at 20s; this outer bound covers the DO
  // hop itself so no tick can stall on a single page indefinitely.
  return stub.fetch(`https://fetcher.internal/?url=${encodeURIComponent(url)}`, {
    signal: AbortSignal.timeout(25_000),
  });
}

async function fetchText(env: Env, url: string): Promise<string> {
  const res = await proxied(env, url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function resolveBuildId(env: Env): Promise<string> {
  const bid = extractBuildId(await fetchText(env, BUILD_ID_SOURCE_URL));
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
  // Ephemeral queue hygiene: only the newest run's items are ever read.
  await db.prepare("DELETE FROM scrape_queue WHERE run_id <> ?1").bind(runId).run();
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

type FetchOutcome =
  | { item: QueueRow; kind: "ok"; payload: unknown }
  | { item: QueueRow; kind: "retry" }
  | { item: QueueRow; kind: "retry404" };

async function fetchPool(env: Env, items: QueueRow[]): Promise<FetchOutcome[]> {
  const out: FetchOutcome[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        const res = await proxied(env, item.url);
        if (res.status === 404) {
          out.push({ item, kind: "retry404" });
        } else if (!res.ok) {
          out.push({ item, kind: "retry" });
        } else {
          out.push({ item, kind: "ok", payload: await res.json() });
        }
      } catch {
        out.push({ item, kind: "retry" });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return out;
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

  let run = await activeRun(db);
  let seeded = false;

  if (!run) {
    const seeding = await db
      .prepare("SELECT run_id FROM runs WHERE status='seeding' ORDER BY run_id DESC LIMIT 1")
      .first<{ run_id: number }>();
    if (seeding) return { state: "idle", runId: seeding.run_id, note: "seed in progress" };
    if (trigger === "cron") {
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

  // Reclaim only rows whose claim timestamp is stale: a live overlapping
  // tick keeps its rows. Attempts are bumped at claim time, so any row can
  // be claimed at most MAX_ATTEMPTS times.
  const staleIso = new Date(nowMs - STALE_WORKING_MS).toISOString();
  await db
    .prepare(
      `UPDATE scrape_queue SET status='pending'
       WHERE run_id=?1 AND status='working'
         AND COALESCE(json_extract(payload, '$.ts'), '') < ?2`,
    )
    .bind(run.run_id, staleIso)
    .run();
  await db
    .prepare(
      "UPDATE scrape_queue SET status='failed' WHERE run_id=?1 AND status='pending' AND attempts>=?2",
    )
    .bind(run.run_id, MAX_ATTEMPTS)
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
    .bind(run.run_id, MAX_ATTEMPTS, BATCH_LIMIT, nowIso)
    .all<QueueRow>();

  const items = claimed.results;
  const outcomes = items.length > 0 ? await fetchPool(env, items) : [];
  const statements: D1PreparedStatement[] = [];
  const anomalies: string[] = [];
  let processed = 0;
  let notFound = 0;
  let deadSkips = 0;

  // Outcome writes are fenced on still owning the claim: a tick that
  // outlived STALE_WORKING_MS has had its rows handed to another tick, and
  // its late status updates must not flip rows that tick (or a finished
  // phase) already settled. Ownership = status still 'working' with our
  // claim timestamp in the payload.
  const ownershipFence = "AND status='working' AND json_extract(payload, '$.ts') = ?3";
  for (const o of outcomes) {
    if (o.kind !== "ok") {
      if (o.kind === "retry404") notFound++;
      statements.push(
        db
          .prepare(
            `UPDATE scrape_queue
             SET status = CASE WHEN attempts >= ?2 THEN 'failed' ELSE 'pending' END
             WHERE id = ?1 ${ownershipFence}`,
          )
          .bind(o.item.id, MAX_ATTEMPTS, nowIso),
      );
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
        const parsed = parseSchedule(o.payload);
        anomalies.push(...parsed.anomalies);
        deadSkips += parsed.deadSkips.length;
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
      statements.push(
        db
          .prepare(
            `UPDATE scrape_queue SET status='done'
             WHERE id=?1 AND status='working' AND json_extract(payload, '$.ts') = ?2`,
          )
          .bind(o.item.id, nowIso),
      );
      processed++;
    } catch (err) {
      anomalies.push(`parse failed for ${o.item.url}: ${String(err)}`);
      statements.push(
        db
          .prepare(
            `UPDATE scrape_queue
             SET status = CASE WHEN attempts >= ?2 THEN 'failed' ELSE 'pending' END
             WHERE id = ?1 ${ownershipFence}`,
          )
          .bind(o.item.id, MAX_ATTEMPTS, nowIso),
      );
    }
  }

  await runBatch(db, statements);
  // Dead-contest skips are routine (most schedules carry at least one), so
  // they are logged as a count and must not consume the bounded anomaly
  // window below, which exists to surface payload drift.
  if (deadSkips > 0) console.log(`run ${run.run_id} dead-contest skips: ${deadSkips}`);
  if (anomalies.length > 0) console.log(`run ${run.run_id} anomalies:`, anomalies.slice(0, 20));

  // buildId rotation recovery: 404s on data routes mean MaxPreps deployed
  // mid-run. Trigger on 3+, or on any 404 when the whole (small tail) batch
  // 404'd. Rewrite pending URLs and refund their attempts once per rotation.
  if (notFound >= 3 || (notFound > 0 && notFound === outcomes.length)) {
    try {
      const fresh = await resolveBuildId(env);
      if (fresh !== run.build_id) {
        await db.batch([
          db
            .prepare(
              "UPDATE scrape_queue SET url=replace(url, ?1, ?2), attempts=0 WHERE run_id=?3 AND status='pending'",
            )
            .bind(run.build_id, fresh, run.run_id),
          db.prepare("UPDATE runs SET build_id=?1 WHERE run_id=?2").bind(fresh, run.run_id),
        ]);
        run.build_id = fresh;
      }
    } catch (err) {
      console.log(`buildId re-resolve failed: ${String(err)}`);
    }
  }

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
        db
          .prepare("UPDATE teams SET natl_rank=NULL WHERE natl_run IS NULL OR natl_run <> ?1")
          .bind(run.run_id),
        db
          .prepare(
            `UPDATE runs SET status='done', finished_at=?1,
               pages=(SELECT COUNT(*) FROM scrape_queue WHERE run_id=?2 AND status='done'),
               notes=?3
             WHERE run_id=?2`,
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
    queue,
  };
}

export async function queueCounts(db: D1Database, runId: number): Promise<Record<string, number>> {
  const rows = await db
    .prepare("SELECT status, COUNT(*) AS n FROM scrape_queue WHERE run_id=?1 GROUP BY status")
    .bind(runId)
    .all<{ status: string; n: number }>();
  return Object.fromEntries(rows.results.map((r) => [r.status, r.n]));
}
