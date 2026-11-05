// hs-slate worker entry: routing plus the scheduled handler. The queue
// engine lives in engine.ts, read queries in api.ts, parsers in scrape.ts.

import { alertSweep, testAlert, type AlertSweepReport } from "./alerts";
import { apiDates, apiGames, apiMarks, apiMeta, apiSetMark, json } from "./api";
import { PATCH_CRON, patchTick, queueCounts, tick, type Env } from "./engine";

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

    if (path === "/admin/run" || path === "/admin/status" || path === "/admin/alert-test") {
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
      if (path === "/admin/alert-test") return json(await testAlert(env));
      return adminStatus(env);
    }

    // Static assets take over here in Phase 6.
    return new Response("hs-slate API. See /api/games?scope=ca|natl, /api/dates, /api/meta, /api/marks?date=YYYY-MM-DD.", {
      headers: { "content-type": "text/plain" },
    });
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Six cron windows share this handler; event.cron carries the exact
    // expression that fired (the documented way to tell triggers apart).
    // The daily PATCH_CRON window runs the record patch, the three weekly
    // and two November-December windows run full scrapes. Every tick ends
    // with the alert sweep, after
    // the tick settled (it never throws; src/alerts.ts).
    const isPatch = event.cron === PATCH_CRON;
    const label = isPatch ? "patch tick" : "cron tick";
    ctx.waitUntil(
      (isPatch ? patchTick(env, "cron") : tick(env, "cron"))
        .then(
          (r) => console.log(`${label}:`, JSON.stringify(r)),
          (err) => console.error(`${label} failed:`, String(err)),
        )
        .then(() => alertSweep(env, "cron"))
        .then((a) => {
          if (a.sent.length > 0 || a.failed.length > 0) console.log("alerts:", JSON.stringify(a));
        }),
    );
  },
} satisfies ExportedHandler<Env>;
