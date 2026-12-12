// Schedule pages as RSC payloads (src/rsc.ts) and the Fetcher DO's schedule
// adapter (src/fetcher.ts): since about 2026-12-10 MaxPreps answers the
// schedule data routes with HTML, and the DO reads the page's RSC payload
// instead. The fixture is Valley Center's page as MaxPreps served it on
// 2026-12-12 02:18 UTC, after its CIF bowl game with King's Academy
// (contest 23d7d2ef), the Fetch final press that first showed the break.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/engine";
import { Fetcher } from "../src/fetcher";
import worker from "../src/index";
import { flightRows, scheduleRscUrl, schedulePayloadFromFlight } from "../src/rsc";
import { ORIGIN, USER_AGENT, parseSchedule, seasonWindow } from "../src/scrape";
import { FIXTURES_DIR, board, finalRow, logRows, seedFromPayload, teamUrl } from "./finals-world";

const FIXTURE = new Uint8Array(readFileSync(join(FIXTURES_DIR, "schedule-ca-valley-center.rsc")));
const VALLEY_CENTER = "673c037d-ae98-4fa1-a388-b127758ac382";
const KINGS_ACADEMY = "5e75f63f-09f0-4922-8a9d-78e239e9c1f9";
const BOWL = "23d7d2ef-4753-4b25-8b61-a404b1739e7f";
const VC_DATA_ROUTE = `${ORIGIN}/_next/data/de868864-8772fe1b/ca/valley-center/valley-center-jaguars/football/schedule/.json`;
const VC_PAGE = `${ORIGIN}/ca/valley-center/valley-center-jaguars/football/schedule/`;

const bytes = (s: string) => new TextEncoder().encode(s);
// A text row: its length is in UTF-8 bytes.
const textRow = (id: string, s: string) => `${id}:T${bytes(s).length.toString(16)},${s}`;

// Every "$" string left in a value.
function dollarStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") {
    if (v.startsWith("$")) out.push(v);
  } else if (v !== null && typeof v === "object") {
    for (const x of Object.values(v)) dollarStrings(x, out);
  }
  return out;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("scheduleRscUrl", () => {
  it("maps a schedule data route to its page, cache-busted, with _rsc last", () => {
    // A sweep's or patch's read (no cb) gets one: the bare ?_rsc is shared
    // in the CDN with browsers' navigations and can hold their 307.
    expect(scheduleRscUrl(VC_DATA_ROUTE, 7)).toBe(`${VC_PAGE}?cb=7&_rsc`);
    // A finals read keeps its own.
    expect(scheduleRscUrl(`${VC_DATA_ROUTE}?cb=1765505698630`, 7)).toBe(`${VC_PAGE}?cb=1765505698630&_rsc`);
    // Any other query is kept, after the added cb.
    expect(scheduleRscUrl(`${VC_DATA_ROUTE}?x=1`, 7)).toBe(`${VC_PAGE}?cb=7&x=1&_rsc`);
    // The buildId plays no part any more: a retired one reads the same page.
    expect(scheduleRscUrl(VC_DATA_ROUTE.replace("de868864-8772fe1b", "bid-stale-edge"), 7)).toBe(`${VC_PAGE}?cb=7&_rsc`);
  });

  it("leaves everything else alone: rankings routes, pages, other origins, junk", () => {
    expect(scheduleRscUrl(`${ORIGIN}/_next/data/x/ca/football/rankings/1/.json`, 7)).toBeNull();
    expect(scheduleRscUrl(`${ORIGIN}/pa/football/rankings/1/?cb=1`, 7)).toBeNull();
    expect(scheduleRscUrl(VC_PAGE, 7)).toBeNull();
    expect(scheduleRscUrl(VC_DATA_ROUTE.replace(ORIGIN, "https://example.com"), 7)).toBeNull();
    expect(scheduleRscUrl("not a url", 7)).toBeNull();
  });
});

describe("flightRows", () => {
  it("reads JSON rows, length-prefixed text rows (in bytes, newlines and all), and skips tagged and hint rows", () => {
    const tricky = 'Café ü\n12:[{"pageProps":{"contests":["fake"]}}]\nend';
    const payload = [
      '1:"$Sreact.fragment"',
      ':HL["https://asset.example/font.woff2","font"]',
      '4:I["123",["chunk.js"],"Thing"]',
      '15:null',
      '16:false',
      `${textRow("1c", tricky)}20:{"a":1}`,
      '21:[1,"two"]',
    ].join("\n");
    const rows = flightRows(bytes(payload))!;
    expect(rows).not.toBeNull();
    expect([...rows.keys()]).toEqual(["1", "15", "16", "1c", "20", "21"]);
    expect(rows.get("1c")).toBe(tricky);
    // The row-like line inside the text is not a row.
    expect(rows.has("12")).toBe(false);
    expect(rows.get("20")).toEqual({ a: 1 });
    expect(rows.get("15")).toBeNull();
    expect(rows.get("16")).toBe(false);
  });

  it("refuses what is not a flight payload: an HTML page (leading blank line or not), a cut text row", () => {
    expect(flightRows(bytes("<!DOCTYPE html><html></html>"))).toBeNull();
    expect(flightRows(bytes("\n<!DOCTYPE html><html></html>"))).toBeNull();
    expect(flightRows(bytes("1c:T40,short"))).toBeNull();
  });

  it("skips a JSON row that does not parse and blank lines, and reads on", () => {
    const rows = flightRows(bytes('1:{"a":\n\n2:{"b":2}\n'))!;
    expect(rows).not.toBeNull();
    expect([...rows.entries()]).toEqual([["2", { b: 2 }]]);
  });

  it("reads every row of the captured page", () => {
    const rows = flightRows(FIXTURE)!;
    expect(rows).not.toBeNull();
    expect(rows.size).toBe(77);
  });
});

describe("schedulePayloadFromFlight", () => {
  it("finds the element whose props carry pageProps and resolves its references and escapes", () => {
    const element = [
      "$",
      "$L37",
      null,
      {
        pageProps: {
          contests: [["c1"]],
          picker: [{ season: "26-27" }],
          current: "$12:props:pageProps:picker:0",
          shared: "$30",
          price: "$$5 off",
          gone: "$undefined",
          lazy: "$L41",
          dangling: "$ff",
          badPath: "$30:nope",
        },
      },
    ];
    const payload = [
      '11:["$","div",null,{"children":"$12:props:pageProps:contests"}]',
      `12:${JSON.stringify(element)}`,
      '30:{"league":"Palomar","nested":"$$money"}',
    ].join("\n");
    const out = schedulePayloadFromFlight(bytes(payload))!;
    expect(out.pageProps).toEqual({
      contests: [["c1"]],
      picker: [{ season: "26-27" }],
      current: { season: "26-27" },
      shared: { league: "Palomar", nested: "$money" },
      price: "$5 off",
      lazy: "$L41",
      dangling: "$ff",
      badPath: "$30:nope",
    });
  });

  it("resolves contests given as a reference, and skips a pageProps whose contests never become an array", () => {
    const payload = [
      '5:["$","$L1",null,{"pageProps":{"contests":"$ff","note":"no such row"}}]',
      '12:["$","$L37",null,{"pageProps":{"contests":"$40","schoolId":"s1"}}]',
      '40:[["c1"],["c2"]]',
    ].join("\n");
    expect(schedulePayloadFromFlight(bytes(payload))).toEqual({ pageProps: { contests: [["c1"], ["c2"]], schoolId: "s1" } });
  });

  it("resolves at any nesting depth, and leaves a reference cycle as its string", () => {
    // Objects and arrays, alternating, 100 levels down.
    const nest = (leaf: string) => {
      let v: unknown = leaf;
      for (let i = 0; i < 100; i++) v = i % 2 ? [v] : { d: v };
      return v;
    };
    const deep = nest("$$deep");
    const want = nest("$deep");
    const payload = [
      `12:${JSON.stringify(["$", "$L37", null, { pageProps: { contests: [], deep, loop: "$20" } }])}`,
      '20:{"next":"$21"}',
      '21:{"next":"$20"}',
    ].join("\n");
    const pp = schedulePayloadFromFlight(bytes(payload))!.pageProps;
    expect(pp.deep).toEqual(want);
    // The cycle ends in a reference string after the chain limit.
    let v = pp.loop as Record<string, unknown>;
    let hops = 0;
    while (typeof v === "object") {
      v = v.next as Record<string, unknown>;
      hops++;
    }
    expect(v).toMatch(/^\$2[01]$/);
    expect(hops).toBe(32);
  });

  it("answers null for a payload without a schedule's pageProps, and for the HTML page", () => {
    expect(schedulePayloadFromFlight(bytes('0:{"P":null}\n12:["$","$L1",null,{"pageProps":{"x":1}}]'))).toBeNull();
    expect(schedulePayloadFromFlight(bytes("<!DOCTYPE html><html><body>schedule</body></html>"))).toBeNull();
  });

  it("gives back the captured page's pageProps, which parseSchedule reads as it read the data route", () => {
    const payload = schedulePayloadFromFlight(FIXTURE)!;
    expect(payload).not.toBeNull();
    // Both references in the page (on fields the parser does not read) resolve.
    expect(dollarStrings(payload.pageProps)).toEqual([]);
    const tc = payload.pageProps.teamContext as Record<string, unknown[]>;
    expect(tc.mostRecentAdminGenderSportSeasonLevel).toEqual(tc.teamSeasonPickerData[0]);

    const parsed = parseSchedule(payload, seasonWindow("2026-12-11"));
    expect(parsed.owner?.schoolId).toBe(VALLEY_CENTER);
    expect(parsed.ownerRecord).toBe("9-6");
    expect(parsed.games).toHaveLength(15);
    expect(parsed.results.find((r) => r.contestId === BOWL)).toEqual({
      contestId: BOWL,
      state: 4,
      dead: false,
      final: { awayId: KINGS_ACADEMY, awayScore: 35, homeId: VALLEY_CENTER, homeScore: 14, winnerId: KINGS_ACADEMY, forfeitId: null },
    });
  });
});

// ---------------------------------------------------------------------------
// The Fetcher DO

const proxyRequest = (target: string, headers?: Record<string, string>) =>
  new Request(`https://fetcher.internal/?url=${encodeURIComponent(target)}`, { headers });

// MaxPreps as of 2026-12-12: a schedule page with the RSC header answers the
// fixture; anything else as the table says (default 404), looked up without
// the cache buster.
function stubMaxPreps(other: Record<string, () => Response> = {}) {
  const upstream = vi.fn(async (url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    if (url.startsWith(VC_PAGE) && url.endsWith("_rsc") && h.get("rsc") === "1") {
      return new Response(FIXTURE, { headers: { "content-type": "text/x-component" } });
    }
    const r = other[url.replace(/\?cb=\d+&/, "?")];
    return r ? r() : new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", upstream);
  return upstream;
}

describe("Fetcher DO schedule adapter", () => {
  it("reads a schedule data route from its page's RSC payload and answers the data route's JSON", async () => {
    const upstream = stubMaxPreps();
    const res = await new Fetcher().fetch(proxyRequest(`${VC_DATA_ROUTE}?cb=42`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual(schedulePayloadFromFlight(FIXTURE));
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(`${VC_PAGE}?cb=42&_rsc`);
    const sent = new Headers(init?.headers);
    expect(Object.fromEntries(sent)).toEqual({ rsc: "1", "user-agent": USER_AGENT });
  });

  it("cache-busts a sweep's read, with a new buster on every read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const upstream = stubMaxPreps();
    vi.setSystemTime(1_765_500_000_000);
    expect((await new Fetcher().fetch(proxyRequest(VC_DATA_ROUTE))).status).toBe(200);
    vi.setSystemTime(1_765_500_000_001);
    expect((await new Fetcher().fetch(proxyRequest(VC_DATA_ROUTE))).status).toBe(200);
    expect(upstream.mock.calls.map((c) => c[0])).toEqual([
      `${VC_PAGE}?cb=1765500000000&_rsc`,
      `${VC_PAGE}?cb=1765500000001&_rsc`,
    ]);
  });

  it("passes a gone page's 404 and a refusal's 403 or 429 through", async () => {
    stubMaxPreps({
      [`${ORIGIN}/ca/x/refused/football/schedule/?_rsc`]: () => new Response("no", { status: 403 }),
      [`${ORIGIN}/ca/x/limited/football/schedule/?_rsc`]: () => new Response("slow", { status: 429 }),
    });
    const route = (team: string) => `${ORIGIN}/_next/data/b/ca/x/${team}/football/schedule/.json`;
    expect((await new Fetcher().fetch(proxyRequest(route("gone")))).status).toBe(404);
    expect((await new Fetcher().fetch(proxyRequest(route("refused")))).status).toBe(403);
    expect((await new Fetcher().fetch(proxyRequest(route("limited")))).status).toBe(429);
  });

  it("answers 502 with the reason when MaxPreps sends a page without schedule data", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    stubMaxPreps({
      [`${ORIGIN}/ca/x/html/football/schedule/?_rsc`]: () =>
        new Response("<!DOCTYPE html><html></html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    });
    const res = await new Fetcher().fetch(proxyRequest(`${ORIGIN}/_next/data/b/ca/x/html/football/schedule/.json`));
    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(
      new RegExp(`^no schedule data in ${ORIGIN.replace(/\./g, "\\.")}/ca/x/html/football/schedule/\\?cb=\\d+&_rsc \\(content-type text/html; charset=utf-8\\)$`),
    );
  });

  it("leaves rankings data routes as they were: fetched as is, body passed through", async () => {
    const rankings = `${ORIGIN}/_next/data/x/ca/football/rankings/1/.json`;
    const upstream = stubMaxPreps({ [rankings]: () => new Response('{"pageProps":{}}') });
    const res = await new Fetcher().fetch(proxyRequest(rankings));
    expect(await res.text()).toBe('{"pageProps":{}}');
    expect(upstream.mock.calls[0][0]).toBe(rankings);
    expect([...new Headers(upstream.mock.calls[0][1]?.headers).keys()]).toEqual(["user-agent"]);
  });
});

// ---------------------------------------------------------------------------
// End to end: the press that failed on 2026-12-12

describe("Fetch final through the Fetcher DO", () => {
  it("answers King's Academy 35, Valley Center 14 from the RSC page", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // When the failing press was made.
    const now = new Date("2026-12-12T02:14:58.630Z");
    vi.setSystemTime(now);
    const b = board();
    const payload = schedulePayloadFromFlight(FIXTURE)!;
    seedFromPayload(b.db, payload, [VALLEY_CENTER]);
    // The board's team url for Valley Center is the test world's; MaxPreps
    // serves the fixture there.
    const page = `${teamUrl(VALLEY_CENTER)}schedule/`;
    const upstream = vi.fn(async (url: string, init?: RequestInit) =>
      url.startsWith(`${page}?cb=`) && url.endsWith("&_rsc") && new Headers(init?.headers).get("rsc") === "1"
        ? new Response(FIXTURE, { headers: { "content-type": "text/x-component" } })
        : new Response("not found", { status: 404 }),
    );
    vi.stubGlobal("fetch", upstream);
    const fetcher = new Fetcher();
    const env: Env = {
      ...b.env,
      FETCHER: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: (url: string, init?: RequestInit) => fetcher.fetch(new Request(url, init)) }),
      } as unknown as DurableObjectNamespace,
    };

    const res = await worker.fetch(
      new Request("https://hs-slate.test/api/finals/fetch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contestId: BOWL }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      contestId: BOWL,
      state: "final",
      final: { away: 35, home: 14, winner: "away", forfeit: null, at: now.toISOString() },
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    // The press's cache-busted read, on the page instead of the data route.
    expect(upstream.mock.calls[0][0]).toMatch(new RegExp(`^${page.replace(/[.?]/g, "\\$&")}\\?cb=\\d+&_rsc$`));
    expect(finalRow(b.db, BOWL)).toMatchObject({ final: 1, away_id: KINGS_ACADEMY, away_score: 35, home_id: VALLEY_CENTER, home_score: 14, winner_id: KINGS_ACADEMY });
    expect(logRows(b.db)).toMatchObject([{ kind: "fetch", contest_id: BOWL, status: "done", pages: 1, finals: 1 }]);
  });
});
