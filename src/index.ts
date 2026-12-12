// hs-slate worker entry: routing plus the scheduled handler. The queue
// engine lives in engine.ts, read queries in api.ts, parsers in scrape.ts,
// and final scores (the hourly finals check and the Fetch final button) in
// finals.ts.

import { alertSweep, testAlert, type AlertSweepReport } from "./alerts";
import {
  apiDates,
  apiFinalMarks,
  apiFinalsLatest,
  apiGames,
  apiMarks,
  apiMeta,
  apiSetFinalMark,
  apiSetHide,
  apiSetMark,
  json,
} from "./api";
import { PATCH_CRON, patchTick, queueCounts, tick, type Env } from "./engine";
import { FINALS_CRON, fetchFinal, finalsTick } from "./finals";

export { Fetcher } from "./fetcher";
export type { Env };

async function adminStatus(env: Env): Promise<Response> {
  const run = await env.DB
    .prepare("SELECT * FROM runs ORDER BY run_id DESC LIMIT 1")
    .first<{ run_id: number; status: string }>();
  const queue = run ? await queueCounts(env.DB, run.run_id) : {};
  // The status page must answer even if migration 0004 (alerts) is missing.
  const alerts = await env.DB
    .prepare("SELECT key, created_at, sent_at FROM alerts ORDER BY created_at DESC LIMIT 5")
    .all<{ key: string; created_at: string; sent_at: string | null }>()
    .then((r) => r.results, (err) => ({ error: String(err) }));
  return json({ latestRun: run, queue, alerts });
}

// Admin tick responses name any alert the tick sent or failed to send.
function withAlerts<T extends object>(report: T, alerts: AlertSweepReport): T | (T & { alerts: AlertSweepReport }) {
  return alerts.sent.length > 0 || alerts.failed.length > 0 ? { ...report, alerts } : report;
}

const ADMIN_PATHS = new Set(["/admin/run", "/admin/status", "/admin/alert-test", "/admin/finals"]);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/api/games") {
      return apiGames(env, url.searchParams.get("date"), url.searchParams.get("scope"));
    }
    if (path === "/api/dates") {
      return apiDates(env, url.searchParams.get("from"), url.searchParams.get("to"));
    }
    if (path === "/api/meta") return apiMeta(env);
    // Shared "Preview made" marks: GET a date's marked games, PUT one
    // game's state. Open to anyone, like the board itself.
    if (path === "/api/marks") {
      if (req.method === "GET") return apiMarks(env, url.searchParams.get("date"));
      if (req.method === "PUT") return apiSetMark(env, req);
      return json({ error: "method not allowed, expected GET or PUT" }, 405, { allow: "GET, PUT" });
    }
    // Shared "Final made" marks, the same way.
    if (path === "/api/final-marks") {
      if (req.method === "GET") return apiFinalMarks(env, url.searchParams.get("date"));
      if (req.method === "PUT") return apiSetFinalMark(env, req);
      return json({ error: "method not allowed, expected GET or PUT" }, 405, { allow: "GET, PUT" });
    }
    // The shared Hide: take an upstream duplicate off the board, or put it
    // back. Open to anyone, like the marks.
    if (path === "/api/hides") {
      if (req.method === "PUT") return apiSetHide(env, req);
      return json({ error: "method not allowed, expected PUT" }, 405, { allow: "PUT" });
    }
    // The latest date with a final on the board (the Final Score picker's
    // default day).
    if (path === "/api/finals/latest") {
      if (req.method === "GET") return apiFinalsLatest(env);
      return json({ error: "method not allowed, expected GET" }, 405, { allow: "GET" });
    }
    // The Fetch final button: anyone may press, within the press limits
    // (src/finals.ts).
    if (path === "/api/finals/fetch") {
      if (req.method === "POST") return fetchFinal(env, req);
      return json({ error: "method not allowed, expected POST" }, 405, { allow: "POST" });
    }

    if (ADMIN_PATHS.has(path)) {
      if (!env.ADMIN_KEY || url.searchParams.get("key") !== env.ADMIN_KEY) {
        return json({ error: "unauthorized" }, 401);
      }
      if (path === "/admin/run") {
        const mode = url.searchParams.get("mode") ?? "full";
        if (mode === "patch") {
          // Optional explicit seed dates for manual patches, e.g. forcing a
          // same-day ghost check (dates=today) or patching tonight's games
          // before the ET day rolls over. Explicit dates fetch every
          // displayed team on those days, with neither skip rule. The ghost
          // sweep runs on whatever payloads get fetched, explicit dates or
          // not. Cron patches use the default window: the last two ET days
          // for records plus the next three for the look-ahead ghost sweep.
          const datesParam = url.searchParams.get("dates");
          let dates: string[] | undefined;
          if (datesParam) {
            dates = datesParam.split(",");
            if (dates.length > 2 || dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
              return json({ error: "bad dates, expected 1-2 comma-separated YYYY-MM-DD" }, 400);
            }
          }
          return json(withAlerts(await patchTick(env, "admin", dates), await alertSweep(env, "admin")));
        }
        if (mode !== "full") return json({ error: "bad mode, expected full or patch" }, 400);
        return json(withAlerts(await tick(env, "admin"), await alertSweep(env, "admin")));
      }
      // One finals check now, as the hourly cron runs it except that it
      // ignores the breaker's cooldown (as admin runs do).
      if (path === "/admin/finals") return json(await finalsTick(env, "admin"));
      if (path === "/admin/alert-test") return json(await testAlert(env));
      return adminStatus(env);
    }

    // Static assets take over here in Phase 6.
    return new Response(
      "hs-slate API. See /api/games?scope=ca|natl, /api/dates, /api/meta, /api/marks?date=YYYY-MM-DD, " +
        "/api/final-marks?date=YYYY-MM-DD, /api/finals/latest.",
      { headers: { "content-type": "text/plain" } },
    );
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Seven crons share this handler; event.cron carries the exact
    // expression that fired (the documented way to tell triggers apart).
    // FINALS_CRON (minute 30 of every hour) runs the finals check, a short
    // job that writes only score data. The daily PATCH_CRON window runs the
    // record patch, and the three weekly and two November-December windows
    // run full scrapes. Each tick ends with the alert sweep, after the tick
    // settled (it never throws; src/alerts.ts): the finals check's too, since
    // a check or press that trips the breaker holds every cron fetcher, and
    // outside the windows no other cron would report it.
    const job: { label: string; run: () => Promise<unknown> } =
      event.cron === FINALS_CRON
        ? { label: "finals tick", run: () => finalsTick(env, "cron") }
        : event.cron === PATCH_CRON
          ? { label: "patch tick", run: () => patchTick(env, "cron") }
          : { label: "cron tick", run: () => tick(env, "cron") };
    ctx.waitUntil(
      job
        .run()
        .then(
          (r) => console.log(`${job.label}:`, JSON.stringify(r)),
          (err) => console.error(`${job.label} failed:`, String(err)),
        )
        .then(() => alertSweep(env, "cron"))
        .then((a) => {
          if (a.sent.length > 0 || a.failed.length > 0) console.log("alerts:", JSON.stringify(a));
        }),
    );
  },
} satisfies ExportedHandler<Env>;
