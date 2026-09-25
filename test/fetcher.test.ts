import { afterEach, describe, expect, it, vi } from "vitest";
import { Fetcher } from "../src/fetcher";
import { NO_CACHE_HEADERS, ORIGIN, USER_AGENT, buildIdSourceUrl } from "../src/scrape";

// The Fetcher DO forwards the buildId lookup's cache directives upstream
// alongside its own user agent, and nothing else the caller sent.
describe("Fetcher DO", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubUpstream() {
    const upstream = vi.fn(async (_url: string, _init?: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", upstream);
    return upstream;
  }

  const proxyRequest = (target: string, headers?: Record<string, string>) =>
    new Request(`https://fetcher.internal/?url=${encodeURIComponent(target)}`, { headers });

  it("forwards only the cache directives, with its own user agent", async () => {
    const upstream = stubUpstream();
    const target = buildIdSourceUrl(1790000000000);
    const res = await new Fetcher().fetch(
      proxyRequest(target, { ...NO_CACHE_HEADERS, cookie: "a=b", "user-agent": "spoof" }),
    );
    expect(res.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(target);
    const sent = new Headers(init?.headers);
    expect(sent.get("cache-control")).toBe("no-cache");
    expect(sent.get("pragma")).toBe("no-cache");
    expect(sent.get("user-agent")).toBe(USER_AGENT);
    expect(sent.get("cookie")).toBeNull();
  });

  it("sends only the user agent on ordinary data-route fetches", async () => {
    const upstream = stubUpstream();
    await new Fetcher().fetch(proxyRequest(`${ORIGIN}/_next/data/x/pa/football/rankings/1/.json`));
    const sent = new Headers(upstream.mock.calls[0][1]?.headers);
    expect([...sent.keys()]).toEqual(["user-agent"]);
  });

  it("still refuses targets outside MaxPreps", async () => {
    const upstream = stubUpstream();
    const res = await new Fetcher().fetch(proxyRequest("https://example.com/"));
    expect(res.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });
});
