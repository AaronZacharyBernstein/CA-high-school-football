// Failure alerts (docs/ca-focus-report.md, G Phase 7; design approved
// 2026-09-26). A Discord webhook hears about:
//   - a full run that ends failed (finalize guard, abandoned seed, timeout,
//     superseded) or tripped (circuit breaker), a tripped patch run, and a
//     finals check or Fetch final press that tripped the breaker;
//   - a full run still seeding or active STUCK_MS after it started, so a
//     wedged run surfaces the same day instead of at the 24-hour timeout;
//   - a dead man: no full run finished in DEAD_MAN_MS, once per UTC day.
//     It runs only inside a tick, so it catches the full-run crons stopping
//     while the daily patch cron still sweeps, and seeds that keep failing
//     before they create a run row. Measured from the last finish, a failed
//     Thursday sweep shows up at the Friday sweep, and a failed Friday
//     sweep can go unreported until Tuesday (Thursday 19 UTC to Monday 03
//     UTC is 3.3 days). It cannot see total silence (every trigger gone, the account
//     suspended, a Worker that throws at startup); only a monitor outside
//     the Worker can;
//   - low priority, once per finished run: California teams with two games
//     on one upcoming date. MaxPreps keeps such stale or duplicate contests
//     live, so the board serves them; this lists them before a slate is
//     posted;
//   - once ever, from the first cron tick with a webhook: "alerts armed".
//     Cron invocations egress differently from fetch-triggered ones, and
//     MaxPreps once refused every cron-context request (src/fetcher.ts), so
//     this proves the path alerts actually use before a real failure does.
// Only runs of the California-first engine alert, and only runs started
// within LOOKBACK_MS, so history never fires.
//
// Delivery is an outbox. index.ts ends every tick (cron or admin, both run
// types, and the hourly finals check's cron) with alertSweep, which
// collects what is alert-worthy, claims each
// alert once in the alerts table (keyed, so overlapping ticks cannot send
// twice), posts it, and releases the claim when the post fails so the next
// tick retries. A post the invocation dies after, before sent_at is
// written, goes out again 10 minutes later: at least once, since Discord
// webhooks take no idempotency key. The sweep never throws into the
// scraper. Without ALERT_WEBHOOK_URL (local dev, most tests) it only logs.

import { ENGINE, queueCounts, type Env } from "./engine";
import { todayPt } from "./util";

export const STUCK_MS = 3 * 60 * 60 * 1000;
export const DEAD_MAN_MS = 4 * 24 * 60 * 60 * 1000;
// Runs started longer ago than this never alert, so a first deploy, or a
// webhook set long after a failure, does not replay history.
export const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
// A claim whose post never completed (the invocation died mid-sweep) is
// retried after this long.
export const CLAIM_STALE_MS = 10 * 60 * 1000;
const POST_TIMEOUT_MS = 5000;
// Discord rejects content over 2,000 characters.
const MAX_TEXT = 1900;
// Posts per sweep; the rest wait for the next tick (Discord allows about 5
// webhook posts per 2 seconds).
export const MAX_POSTS = 4;
// Double-booking lines per post; about 15 fit in MAX_TEXT.
const MAX_DOUBLES = 15;
const BOARD_URL = "https://hs-slate.aaronbernstein2005.workers.dev";

export interface Alert {
  key: string;
  // null: nothing to post (a finished run with no double bookings); the
  // key is recorded as handled so the check does not repeat every tick.
  text: string | null;
}

export interface AlertSweepReport {
  sent: string[];
  failed: string[];
}

const utc = (iso: string | null | undefined) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "unknown");

interface RunRow {
  run_id: number;
  status: string;
  started_at: string;
  notes: string | null;
}

// Every alert that is due and not yet handled. The checks are cheap reads
// of runs. The double-booking query runs only with a webhook set, for a
// finished run not yet handled.
export async function collectAlerts(
  db: D1Database,
  nowMs: number,
  opts: { doubles: boolean; armed: boolean },
): Promise<Alert[]> {
  const since = new Date(nowMs - LOOKBACK_MS).toISOString();
  const serving = await db
    .prepare("SELECT run_id, finished_at, engine FROM runs WHERE status='done' ORDER BY run_id DESC LIMIT 1")
    .first<{ run_id: number; finished_at: string | null; engine: string | null }>();
  // The API shows games only while the serving run is California-first
  // (api.ts pivotReady); before the first one is done the board is empty.
  const board = !serving
    ? "No finished run is being served."
    : serving.engine === ENGINE
      ? `The board keeps serving run ${serving.run_id}.`
      : `The board is empty ("waiting for the first California-first sweep"); the latest done run, ${serving.run_id}, is pre-pivot.`;
  const alerts: Alert[] = [];

  const ended = await db
    .prepare(
      `SELECT run_id, status, started_at, notes FROM runs
       WHERE engine = ?1 AND status IN ('failed', 'tripped', 'patch_tripped') AND started_at >= ?2
       ORDER BY run_id`,
    )
    .bind(ENGINE, since)
    .all<RunRow>();
  for (const r of ended.results) {
    const why = r.notes ?? "no notes";
    const started = `started ${utc(r.started_at)}`;
    const text =
      r.status === "failed"
        ? `hs-slate: full run ${r.run_id} FAILED (${started}): ${why}. ${board}`
        : r.status === "tripped"
          ? `hs-slate: circuit breaker tripped full run ${r.run_id} (${started}): ${why}. ${board}`
          : `hs-slate: circuit breaker tripped patch run ${r.run_id} (${started}): ${why}.`;
    alerts.push({ key: `run:${r.run_id}:${r.status}`, text });
  }

  // A finals check or Fetch final press that tripped the breaker (src/
  // finals.ts) holds every cron fetcher for the same cooldown as a tripped
  // run: sweep and patch seeding, and the check itself. A database without
  // migration 0006 has no finals_log, which is no finals trip.
  const finalTrips = await db
    .prepare(
      `SELECT id, kind, contest_id, started_at, notes FROM finals_log
       WHERE kind IN ('check', 'fetch') AND started_at >= ?1 AND status = 'tripped'
       ORDER BY id`,
    )
    .bind(since)
    .all<{ id: number; kind: string; contest_id: string | null; started_at: string; notes: string | null }>()
    .then(
      (r) => r.results,
      (err) => {
        if (!/no such table: finals_log/.test(String(err))) throw err;
        return [];
      },
    );
  for (const f of finalTrips) {
    const what = f.kind === "check" ? `finals check ${f.id}` : `Fetch final press ${f.id} (game ${f.contest_id ?? "?"})`;
    alerts.push({
      key: `finals:${f.id}:tripped`,
      text:
        `hs-slate: circuit breaker tripped by ${what} (started ${utc(f.started_at)}): ${f.notes ?? "no notes"}. ` +
        `Cron sweeps, patches and finals checks idle for 2 hours. ${board}`,
    });
  }

  const stuck = await db
    .prepare(
      `SELECT run_id, status, started_at, notes FROM runs
       WHERE engine = ?1 AND status IN ('seeding', 'active') AND started_at < ?2 AND started_at >= ?3
       ORDER BY run_id`,
    )
    .bind(ENGINE, new Date(nowMs - STUCK_MS).toISOString(), since)
    .all<RunRow>();
  for (const r of stuck.results) {
    const hours = Math.floor((nowMs - Date.parse(r.started_at)) / 3_600_000);
    alerts.push({
      key: `run:${r.run_id}:stuck`,
      text:
        `hs-slate: full run ${r.run_id} is still ${r.status} ${hours}h after it started (${utc(r.started_at)}). ` +
        `Queue ${JSON.stringify(await queueCounts(db, r.run_id))}. ${board}`,
    });
  }

  const lastDone = serving?.finished_at ?? null;
  if (!lastDone || nowMs - Date.parse(lastDone) > DEAD_MAN_MS) {
    const days = lastDone ? Math.floor((nowMs - Date.parse(lastDone)) / 86_400_000) : 0;
    alerts.push({
      key: `deadman:${new Date(nowMs).toISOString().slice(0, 10)}`,
      text:
        (lastDone
          ? `hs-slate: no full run has finished in ${days} days (last ${utc(lastDone)}). `
          : "hs-slate: no full run has ever finished. ") +
        "The full-run crons may have stopped firing, or every seed fails before creating a run. Check /admin/status.",
    });
  }

  if (opts.armed) {
    alerts.push({
      key: "armed:cron",
      text: "hs-slate: failure alerts are armed. This message was posted from a cron tick, the path real alerts use.",
    });
  }

  const latest = opts.doubles
    ? await db
        .prepare("SELECT run_id FROM runs WHERE status='done' AND engine = ?1 ORDER BY run_id DESC LIMIT 1")
        .bind(ENGINE)
        .first<{ run_id: number }>()
    : null;
  const doublesKey = latest ? `doubles:${latest.run_id}` : null;

  const handled = await handledKeys(db, [...alerts.map((a) => a.key), ...(doublesKey ? [doublesKey] : [])], nowMs);
  const due = alerts.filter((a) => !handled.has(a.key));
  if (latest && doublesKey && !handled.has(doublesKey)) {
    due.push({ key: doublesKey, text: await doublesText(db, latest.run_id, nowMs) });
  }
  return due;
}

// Keys already sent, or claimed recently enough that their post may still
// be in flight. A stale unsent claim is due again.
async function handledKeys(db: D1Database, keys: string[], nowMs: number): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await db
    .prepare(
      `SELECT key FROM alerts WHERE key IN (SELECT value FROM json_each(?1))
         AND (sent_at IS NOT NULL OR created_at >= ?2)`,
    )
    .bind(JSON.stringify(keys), new Date(nowMs - CLAIM_STALE_MS).toISOString())
    .all<{ key: string }>();
  return new Set(rows.results.map((r) => r.key));
}

// California teams with two or more games on one upcoming (Pacific) date
// on the list the given run serves, hidden rows excluded; null when none.
// Teams carry their city: school names repeat across the state (three
// Arroyos).
export async function doublesText(db: D1Database, runId: number, nowMs: number): Promise<string | null> {
  const rows = await db
    .prepare(
      `SELECT t.name || COALESCE(' (' || t.city || ')', '') AS team, g.date_local AS day,
              COUNT(*) OVER () AS total,
              group_concat(ta.name || CASE WHEN g.neutral = 1 THEN ' vs ' ELSE ' at ' END || th.name
                           || ' ' || substr(g.kickoff_local, 12, 5), '; ') AS games
       FROM games g
       JOIN teams t ON t.school_id IN (g.home_id, g.away_id) AND t.home_state = 'CA'
       JOIN teams th ON th.school_id = g.home_id
       JOIN teams ta ON ta.school_id = g.away_id
       WHERE g.is_ca = 1 AND g.date_local >= ?2 AND g.last_seen_run >= ?1 AND g.hidden_at IS NULL
       GROUP BY t.school_id, g.date_local
       HAVING COUNT(*) > 1
       ORDER BY g.date_local, t.name
       LIMIT ?3`,
    )
    .bind(runId, todayPt(nowMs), MAX_DOUBLES)
    .all<{ team: string; day: string; total: number; games: string }>();
  if (rows.results.length === 0) return null;
  const total = rows.results[0].total;
  const shown = total > rows.results.length ? ` (the first ${rows.results.length} below)` : "";
  return [
    `hs-slate (low priority): run ${runId} lists ${total} California team-date(s) with two games${shown}; ` +
      "MaxPreps still lists both, so check before posting:",
    ...rows.results.map((r) => `- ${r.team}, ${r.day}: ${r.games}`),
  ].join("\n");
}

export interface PostResult {
  ok: boolean;
  status: number | null;
}

// The webhook URL is the credential. Runtime URL errors quote it verbatim
// ("Invalid URL: <url>", "Fetch API cannot load: <url>"), so it is checked
// up front, and nothing logged here ever contains it.
export async function postAlert(url: string, text: string): Promise<PostResult> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    console.error("alert post failed: ALERT_WEBHOOK_URL is not a valid URL (pasted with quotes or spaces?)");
    return { ok: false, status: null };
  }
  if (target.protocol !== "https:") {
    console.error("alert post failed: ALERT_WEBHOOK_URL is not an https URL");
    return { ok: false, status: null };
  }
  try {
    const res = await fetch(target.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text,
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 200);
      console.error(`alert post HTTP ${res.status} retry-after=${res.headers.get("retry-after") ?? "-"}: ${body}`);
    }
    return { ok: res.ok, status: res.status };
  } catch (err) {
    const name = err instanceof Error ? err.name : "error";
    console.error(`alert post failed: ${name}`);
    return { ok: false, status: null };
  }
}

// Claim a key: insert it, or take over a claim whose post never finished.
async function claim(db: D1Database, key: string, nowIso: string, staleIso: string): Promise<boolean> {
  const fresh = await db
    .prepare("INSERT INTO alerts (key, created_at) VALUES (?1, ?2) ON CONFLICT(key) DO NOTHING RETURNING key")
    .bind(key, nowIso)
    .first<{ key: string }>();
  if (fresh) return true;
  const retaken = await db
    .prepare("UPDATE alerts SET created_at=?2 WHERE key=?1 AND sent_at IS NULL AND created_at < ?3 RETURNING key")
    .bind(key, nowIso, staleIso)
    .first<{ key: string }>();
  return !!retaken;
}

export async function alertSweep(
  env: Env,
  trigger: "cron" | "admin",
  nowMs: number = Date.now(),
): Promise<AlertSweepReport> {
  const report: AlertSweepReport = { sent: [], failed: [] };
  try {
    const db = env.DB;
    const webhook = env.ALERT_WEBHOOK_URL;
    const due = await collectAlerts(db, nowMs, { doubles: !!webhook, armed: !!webhook && trigger === "cron" });
    const nowIso = new Date(nowMs).toISOString();
    const staleIso = new Date(nowMs - CLAIM_STALE_MS).toISOString();
    if (!webhook) {
      const pending = due.map((a) => a.key);
      if (pending.length > 0) console.log("alerts pending (ALERT_WEBHOOK_URL not set):", pending);
      return report;
    }
    let posts = 0;
    for (const a of due) {
      if (a.text !== null && posts >= MAX_POSTS) continue;
      if (!(await claim(db, a.key, nowIso, staleIso))) continue;
      let ok = true;
      if (a.text !== null) {
        posts++;
        ok = (await postAlert(webhook, a.text)).ok;
      }
      if (ok) {
        await db.prepare("UPDATE alerts SET sent_at=?2, text=?3 WHERE key=?1").bind(a.key, nowIso, a.text).run();
        if (a.text !== null) report.sent.push(a.key);
      } else {
        await db.prepare("DELETE FROM alerts WHERE key=?1 AND sent_at IS NULL").bind(a.key).run();
        report.failed.push(a.key);
      }
    }
  } catch (err) {
    console.error(`alert sweep failed: ${String(err)}`);
  }
  return report;
}

// For /admin/alert-test: one unrecorded post that proves the webhook works
// from a fetch-triggered invocation (the "alerts armed" alert proves the
// cron path).
export async function testAlert(
  env: Env,
  nowMs: number = Date.now(),
): Promise<{ configured: boolean; sent: boolean; status: number | null }> {
  if (!env.ALERT_WEBHOOK_URL) return { configured: false, sent: false, status: null };
  const r = await postAlert(
    env.ALERT_WEBHOOK_URL,
    `hs-slate: test alert from /admin/alert-test at ${utc(new Date(nowMs).toISOString())} (${BOARD_URL}).`,
  );
  return { configured: true, sent: r.ok, status: r.status };
}
