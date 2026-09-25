// Geo-pinned egress for MaxPreps fetches.
//
// Cron invocations run wherever Cloudflare has spare capacity, and MaxPreps
// rejects that egress: on 2026-08-11 and 2026-08-12 every cron-context fetch
// failed (403 on the rankings HTML page, all 250 queue fetches per tick
// failing) while the identical code succeeded from fetch-triggered
// /admin/run invocations. The engine therefore routes every MaxPreps
// request through this stateless Durable Object, whose stub is created with
// a North America location hint so egress always matches the context that
// works. The object keeps no state; it exists purely as a placement anchor.

import { NO_CACHE_HEADERS, ORIGIN, USER_AGENT } from "./scrape";

// Request headers the engine may set that ride along upstream: only the
// cache directives of the buildId lookup. Everything else stays behind.
const FORWARDED_HEADERS = Object.keys(NO_CACHE_HEADERS);

export class Fetcher {
  async fetch(req: Request): Promise<Response> {
    const target = new URL(req.url).searchParams.get("url");
    if (!target || !target.startsWith(`${ORIGIN}/`)) {
      return new Response("bad target", { status: 400 });
    }
    // Bound every upstream fetch: a hung MaxPreps response must not let a
    // tick outlive the queue's stale-claim window and write late.
    const headers = new Headers({ "user-agent": USER_AGENT });
    for (const name of FORWARDED_HEADERS) {
      const value = req.headers.get(name);
      if (value) headers.set(name, value);
    }
    const res = await fetch(target, { headers, signal: AbortSignal.timeout(20_000) });
    // Re-wrap so the worker sees a plain response with the upstream status;
    // the engine's 404/!ok handling works unchanged.
    return new Response(res.body, { status: res.status });
  }
}
