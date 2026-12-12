// MaxPreps team schedule pages as React Server Components payloads.
//
// Between 2026-12-09 14:00 and 2026-12-10 12:30 UTC MaxPreps moved its team
// schedule pages to the Next.js App Router. Their data routes
// (/_next/data/<buildId>/<team>/schedule/.json) stopped answering JSON: they
// answer HTTP 200 with the full HTML page, so every sweep, patch, finals
// check and Fetch final failed on res.json(). The same page asked for with
// `?_rsc` and the header `RSC: 1` answers its RSC ("flight") payload
// (text/x-component), and one of its rows is the client component that
// receives the page's old getServerSideProps result: its props carry
// `pageProps`, with the same keys and the same positional contest tuples as
// the data route did (measured on 6 teams 2026-12-12; only teamAdConfig and
// isBsnDarkReleaseEnabled are gone, and parseSchedule never read them).
//
// The Fetcher DO (src/fetcher.ts) uses this to keep answering a schedule
// data route with {pageProps}, so the engine, the finals code and their
// queue rows are unchanged. Rankings data routes still answer JSON and are
// not touched. Pure and runtime agnostic, so it is fixture-tested.

import { ORIGIN } from "./scrape";

// A schedule data route, any buildId, with its query string if any (the
// finals reads carry a ?cb= cache buster).
const SCHEDULE_DATA_ROUTE = /^\/_next\/data\/[^/]+(\/.+\/schedule)\/\.json$/;

// The page whose RSC payload carries a schedule data route's pageProps, or
// null when the url is not a schedule data route. Its query string is kept
// with `_rsc` last: MaxPreps answers any `_rsc=<value>` with a 307 to a bare
// `_rsc`, and a cache buster before it survives (probed live: `?cb=3&_rsc`
// is served, MISS at every cache tier).
//
// Every read is cache-busted: a url without a `cb` gets `cb=<cbMs>`. The
// CDN keys `?_rsc` on the url alone (Vary: Accept-Encoding,Origin), so a
// browser's client navigation, whose router headers MaxPreps answers with a
// 307 to `?_rsc&_rsc=<hash>`, is cached under the bare `?_rsc` and served to
// every later reader for up to 10 minutes; following it loops back (probed
// live 2026-12-12: X-Cache HIT on the 307 right after one navigation, while
// a cache-busted read answered 200 with the payload). Sweeps and patches
// used to read the data route through the CDN; they now read fresh, as the
// finals reads always did.
export function scheduleRscUrl(dataUrl: string, cbMs: number): string | null {
  let u: URL;
  try {
    u = new URL(dataUrl);
  } catch {
    return null;
  }
  if (u.origin !== ORIGIN) return null;
  const m = SCHEDULE_DATA_ROUTE.exec(u.pathname);
  if (!m) return null;
  const params = u.search.slice(1);
  const query = u.searchParams.has("cb") ? params : params ? `cb=${cbMs}&${params}` : `cb=${cbMs}`;
  return `${ORIGIN}${m[1]}/?${query}&_rsc`;
}

// The request header that makes MaxPreps answer the RSC payload; without it
// the same url answers the HTML page.
export const RSC_HEADERS: Record<string, string> = { rsc: "1" };

// ---------------------------------------------------------------------------
// Flight rows

const COLON = 0x3a;
const COMMA = 0x2c;
const NEWLINE = 0x0a;

const isHex = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66) || (b >= 0x41 && b <= 0x46);
const isLetter = (b: number) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);

// The payload's rows by id: JSON rows parsed, text rows (tag T) as strings.
// A row is `<hex id>:` (hint rows `:HL[...]` have no id) and then either a
// tag letter with a hex byte length, a comma and that many bytes (T text,
// and the typed array tags; these end without a newline, and text rows can
// hold newlines and anything that looks like a row), or a line up to the
// next newline: JSON (no tag), or a tag letter and its data (I module
// imports, HL hints, E errors and the like, which are skipped). Lengths
// count bytes, so this reads bytes, not a string. Null when the bytes are
// not a flight payload (an HTML page).
export function flightRows(bytes: Uint8Array): Map<string, unknown> | null {
  const rows = new Map<string, unknown>();
  const text = new TextDecoder();
  let i = 0;
  while (i < bytes.length) {
    // A blank line is no row.
    if (bytes[i] === NEWLINE) {
      i++;
      continue;
    }
    let j = i;
    while (j < bytes.length && isHex(bytes[j])) j++;
    if (bytes[j] !== COLON) return null;
    const id = text.decode(bytes.subarray(i, j));
    const start = j + 1;

    // A length-prefixed row: a tag letter, a hex length, a comma.
    if (isLetter(bytes[start])) {
      let k = start + 1;
      while (k < bytes.length && isHex(bytes[k])) k++;
      if (k > start + 1 && bytes[k] === COMMA) {
        const len = parseInt(text.decode(bytes.subarray(start + 1, k)), 16);
        const end = k + 1 + len;
        if (end > bytes.length) return null;
        if (bytes[start] === 0x54 /* T */) rows.set(id, text.decode(bytes.subarray(k + 1, end)));
        i = end;
        continue;
      }
    }

    let end = bytes.indexOf(NEWLINE, start);
    if (end < 0) end = bytes.length;
    // A tag letter starts a tagged line; JSON starts otherwise (its
    // literals null, true and false start with a letter but are not
    // followed by a hex length).
    // A JSON row that does not parse is skipped, not fatal: only the row
    // with the pageProps matters, and schedulePayloadFromFlight answers null
    // when that one is missing.
    if (!isLetter(bytes[start]) || /^(null|true|false)$/.test(text.decode(bytes.subarray(start, end)))) {
      try {
        rows.set(id, JSON.parse(text.decode(bytes.subarray(start, end))));
      } catch {
        // Skipped.
      }
    }
    i = end + 1;
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Reference resolution

// A reference to a row, or to a path inside one: "$12",
// "$12:props:pageProps:teamContext:teamSeasonPickerData:0". The
// schedule pageProps carries a few (two in each of the 6 pages measured,
// both on fields parseSchedule does not read); they are resolved so the
// payload is the data route's JSON whatever field one lands on.
const ROW_REF = /^\$([0-9a-f]+)((?::[^:]+)*)$/;
// How many references one chain may follow: a bound on reference cycles.
// Plain nesting does not count against it.
const MAX_REF_CHAIN = 32;

// One step into a value. An element row ["$", type, key, props] is read as
// React does: its "props" is index 3.
function step(v: unknown, key: string): unknown {
  if (Array.isArray(v)) {
    if (v[0] === "$" && v.length === 4) {
      if (key === "type") return v[1];
      if (key === "key") return v[2];
      if (key === "props") return v[3];
    }
    return /^\d+$/.test(key) ? v[Number(key)] : undefined;
  }
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined;
}

// The value with its references resolved, "$$" strings unescaped (React
// escapes a string that starts with "$" by doubling it) and "$undefined"
// dropped. Other "$" values (lazy components, dates, and the like) are
// left as they are: none is data the parser reads. A reference that cannot
// be followed, or one past MAX_REF_CHAIN in a chain, is left as its string.
function resolve(v: unknown, rows: Map<string, unknown>, chain: number): unknown {
  if (typeof v === "string") {
    if (!v.startsWith("$")) return v;
    if (v.startsWith("$$")) return v.slice(1);
    if (v === "$undefined") return undefined;
    const m = ROW_REF.exec(v);
    if (!m || !rows.has(m[1]) || chain >= MAX_REF_CHAIN) return v;
    let target: unknown = rows.get(m[1]);
    for (const key of m[2].split(":").slice(1)) {
      target = step(target, key);
      if (target === undefined) return v;
    }
    return resolve(target, rows, chain + 1);
  }
  if (Array.isArray(v)) return v.map((x) => resolve(x, rows, chain));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const r = resolve(x, rows, chain);
      if (r !== undefined) out[k] = r;
    }
    return out;
  }
  return v;
}

// ---------------------------------------------------------------------------
// The schedule payload

type PageProps = Record<string, unknown>;

// Every object at most `depth` levels into v whose pageProps has contests
// (an array, or a reference that may resolve to one), in order: the
// page's element props, before references resolve.
function* pagePropsIn(v: unknown, depth: number): Generator<PageProps> {
  if (v === null || typeof v !== "object" || depth < 0) return;
  const pp = (v as { pageProps?: unknown }).pageProps;
  if (!Array.isArray(v) && pp !== null && typeof pp === "object" && !Array.isArray(pp)) {
    const contests = (pp as PageProps).contests;
    if (Array.isArray(contests) || (typeof contests === "string" && contests.startsWith("$"))) yield pp as PageProps;
  }
  for (const x of Object.values(v)) yield* pagePropsIn(x, depth - 1);
}

// A schedule page's RSC payload as its data route answered it:
// {pageProps}, for parseSchedule: the first pageProps whose contests is an
// array once its references resolve. Null when the bytes are not a flight
// payload or no row carries a schedule's pageProps.
export function schedulePayloadFromFlight(bytes: Uint8Array): { pageProps: Record<string, unknown> } | null {
  const rows = flightRows(bytes);
  if (!rows) return null;
  for (const row of rows.values()) {
    for (const pp of pagePropsIn(row, 6)) {
      const resolved = resolve(pp, rows, 0) as PageProps;
      if (Array.isArray(resolved.contests)) return { pageProps: resolved };
    }
  }
  return null;
}
