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
//
// It also answers schedule data routes, which MaxPreps retired around
// 2026-12-10, from the schedule page's RSC payload (src/rsc.ts), so its
// callers still get the data route's JSON.

import { RSC_HEADERS, scheduleRscUrl, schedulePayloadFromFlight } from "./rsc";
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
    const headers = new Headers({ "user-agent": USER_AGENT });
    for (const name of FORWARDED_HEADERS) {
      const value = req.headers.get(name);
      if (value) headers.set(name, value);
    }
    const rscUrl = scheduleRscUrl(target, Date.now());
    if (rscUrl) return fetchSchedule(rscUrl, headers);
    // Bound every upstream fetch: a hung MaxPreps response must not let a
    // tick outlive the queue's stale-claim window and write late.
    const res = await fetch(target, { headers, signal: AbortSignal.timeout(20_000) });
    // Re-wrap so the worker sees a plain response with the upstream status;
    // the engine's 404/!ok handling works unchanged.
    return new Response(res.body, { status: res.status });
  }
}

// A schedule data route, read from its page's RSC payload and answered as
// the data route did: 200 with {pageProps} JSON. Any other upstream status
// passes through as it is (404 for a team page that is gone, 403 and 429
// for refusals, which the breakers count). A 200 that carries no schedule
// pageProps (an HTML page, or a payload MaxPreps changed again) answers
// 502, which the engine retries and the finals code reports as an error;
// the reason goes to the log and the body.
async function fetchSchedule(rscUrl: string, headers: Headers): Promise<Response> {
  for (const [name, value] of Object.entries(RSC_HEADERS)) headers.set(name, value);
  const res = await fetch(rscUrl, { headers, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return new Response(res.body, { status: res.status });
  const payload = schedulePayloadFromFlight(new Uint8Array(await res.arrayBuffer()));
  if (!payload) {
    const why = `no schedule data in ${rscUrl} (content-type ${res.headers.get("content-type") ?? "none"})`;
    console.log(`fetcher: ${why}`);
    return new Response(why, { status: 502 });
  }
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}
