// hs-slate worker entry: routing plus the scheduled handler. The queue
// engine lives in engine.ts, read queries in api.ts, parsers in scrape.ts.

import { apiDates, apiGames, apiMeta, json } from "./api";
import { queueCounts, tick, type Env } from "./engine";

export { Fetcher } from "./fetcher";
export type { Env };

async function adminStatus(env: Env): Promise<Response> {
  const run = await env.DB
    .prepare("SELECT * FROM runs ORDER BY run_id DESC LIMIT 1")
    .first<{ run_id: number; status: string }>();
  const queue = run ? await queueCounts(env.DB, run.run_id) : {};
  return json({ latestRun: run, queue });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/api/games") return apiGames(env, url.searchParams.get("date"));
    if (path === "/api/dates") {
      return apiDates(env, url.searchParams.get("from"), url.searchParams.get("to"));
    }
    if (path === "/api/meta") return apiMeta(env);

    if (path === "/admin/run" || path === "/admin/status") {
      if (!env.ADMIN_KEY || url.searchParams.get("key") !== env.ADMIN_KEY) {
        return json({ error: "unauthorized" }, 401);
      }
      if (path === "/admin/run") return json(await tick(env, "admin"));
      return adminStatus(env);
    }

    // Static assets take over here in Phase 6.
    return new Response("hs-slate API. See /api/games, /api/dates, /api/meta.", {
      headers: { "content-type": "text/plain" },
    });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      tick(env, "cron").then(
        (r) => console.log("cron tick:", JSON.stringify(r)),
        (err) => console.error("cron tick failed:", String(err)),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
