// Shared test world for the final scores (src/finals.ts and its callers):
// the node:sqlite D1 adapter and fake Fetcher DO of test/engine.test.ts,
// a schedule fetch log that keeps the query string (the finals fetches'
// cache buster), contest tuples in MaxPreps' positional shape with results,
// and a served board to check finals on. Used by test/finals.test.ts and
// test/finals-api.test.ts; not a test file itself.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Env } from "../src/engine";
import { BUILD_ID_SOURCE_URL, ORIGIN, parseSchedule, seasonWindow } from "../src/scrape";
import { toEtIso } from "../src/util";

export { ORIGIN };

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..");
export const FIXTURES_DIR = join(REPO, "fixtures");
const MIGRATIONS_DIR = join(REPO, "migrations");

// Every migration in order, as the engine tests apply them.
export const MIGRATION = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(join(MIGRATIONS_DIR, f), "utf8"))
  .join("\n");

export const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES_DIR, name), "utf8"));

// ---------------------------------------------------------------------------
// D1 adapter over node:sqlite (the engine tests' own).

class FakeStatement {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private params: unknown[] = [],
  ) {}
  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params);
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...(this.params as never[])) ?? null) as T | null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] };
  }
  async run(): Promise<{ success: boolean }> {
    this.db.prepare(this.sql).run(...(this.params as never[]));
    return { success: true };
  }
}

class FakeD1 {
  constructor(public db: DatabaseSync) {}
  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.db, sql);
  }
  async batch(statements: FakeStatement[]): Promise<{ success: boolean }[]> {
    this.db.exec("BEGIN");
    try {
      const out: { success: boolean }[] = [];
      for (const s of statements) out.push(await s.run());
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Fake Fetcher DO. Routes see the target URL without its query string, so a
// route serves a page whatever cache buster it carries; the log keeps the
// full URL. A route may return a promise, to hold a fetch open.

export type RouteResult = { status: number; body: string };
export type Routes = (url: string) => RouteResult | Promise<RouteResult>;
export type FetchLog = { url: string }[];

export function makeEnv(db: DatabaseSync, routes: Routes, opts: { adminKey?: string; log?: FetchLog } = {}): Env {
  return {
    DB: new FakeD1(db) as unknown as D1Database,
    ADMIN_KEY: opts.adminKey,
    FETCHER: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (proxyUrl: string) => {
          const target = new URL(proxyUrl).searchParams.get("url") ?? "";
          opts.log?.push({ url: target });
          const r = await routes(target.startsWith(`${BUILD_ID_SOURCE_URL}?`) ? target : target.split("?")[0]);
          return new Response(r.body, { status: r.status });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
}

export const BID = "bid-fresh-1";
export const STALE_BID = "bid-stale-edge";
export const teamUrl = (id: string) => `${ORIGIN}/ca/city/${id}/football/`;
export const schedPath = (id: string, bid = BID) => `${ORIGIN}/_next/data/${bid}/ca/city/${id}/football/schedule/.json`;

// The buildId page: a cache-busted lookup reads BID (or what fresh says),
// a bare one the stale id, and stale data routes 404 (test/engine.test.ts
// models the 2026-09-25 stale CDN edge the same way).
export function makeRoutes(
  schedules: Record<string, RouteResult | (() => RouteResult | Promise<RouteResult>)>,
  fresh: () => string = () => BID,
): Routes {
  return (url) => {
    if (url === BUILD_ID_SOURCE_URL) return { status: 200, body: `<script>{"buildId":"${STALE_BID}","x":1}</script>` };
    if (url.startsWith(`${BUILD_ID_SOURCE_URL}?cb=`)) return { status: 200, body: `<script>{"buildId":"${fresh()}","x":1}</script>` };
    if (url.includes(`/_next/data/${STALE_BID}/`)) return { status: 404, body: "not found" };
    const r = schedules[url];
    if (typeof r === "function") return r();
    if (r) return r;
    if (url.includes("/rankings/")) {
      return { status: 200, body: JSON.stringify({ pageProps: { rankingsListData: { rankings: [], totalCount: 0 } } }) };
    }
    return { status: 404, body: "not found" };
  };
}

// The schedule fetches in a log (not the buildId lookups or rankings).
export const scheduleFetches = (log: FetchLog) => log.filter((r) => r.url.includes("/schedule/.json"));

// ---------------------------------------------------------------------------
// Contest tuples (41 slots) and team tuples (32 slots), as src/scrape.ts
// reads them.

export interface Side {
  id: string;
  result?: "W" | "L" | "T" | null;
  score?: number | null;
  forfeit?: boolean;
  state?: string;
}

export function teamTuple(s: Side, isAway: 0 | 1 | 2): unknown[] {
  const t: unknown[] = new Array(32).fill(null);
  t[1] = s.id;
  t[5] = s.result ?? null;
  t[6] = s.score ?? null;
  t[8] = s.forfeit ?? false;
  t[11] = isAway;
  t[13] = teamUrl(s.id);
  t[14] = `School ${s.id}`;
  t[15] = "City";
  t[16] = s.state ?? "CA";
  t[18] = null;
  return t;
}

export interface ContestOpts {
  state?: number;
  deleted?: boolean;
  hasResult?: boolean;
  reason?: string;
  neutral?: boolean;
}

export function contestTuple(id: string, home: Side, away: Side, kickoff: string, o: ContestOpts = {}): unknown[] {
  const c: unknown[] = new Array(41).fill(null);
  c[0] = [teamTuple(home, o.neutral ? 2 : 0), teamTuple(away, o.neutral ? 2 : 1)];
  c[1] = id;
  c[3] = o.deleted ?? false;
  c[4] = o.hasResult ?? false;
  c[11] = kickoff;
  c[15] = o.state ?? 2;
  c[18] = o.deleted ? null : `${ORIGIN}/games/${id}`;
  c[21] = "Game";
  c[28] = o.reason ?? (o.deleted ? "ContestState is Deleted." : (o.state ?? 2) === 2 ? "ContestState is Pregame." : "");
  return c;
}

// A final: letters from the points (or T and T on a tie) unless given.
export function finalTuple(
  id: string,
  home: [string, number],
  away: [string, number],
  kickoff: string,
  o: { forfeit?: "home" | "away"; homeResult?: "W" | "L" | "T"; neutral?: boolean } = {},
): unknown[] {
  const letter = (a: number, b: number) => (a > b ? "W" : a < b ? "L" : "T");
  const homeResult = o.homeResult ?? letter(home[1], away[1]);
  const awayResult = homeResult === "W" ? "L" : homeResult === "L" ? "W" : "T";
  return contestTuple(
    id,
    { id: home[0], score: home[1], result: homeResult, forfeit: o.forfeit === "home" },
    { id: away[0], score: away[1], result: awayResult, forfeit: o.forfeit === "away" },
    kickoff,
    { state: 4, hasResult: true, reason: "", neutral: o.neutral },
  );
}

export function schedulePayload(owner: string, contests: unknown[][], record = "1-0"): RouteResult {
  return {
    status: 200,
    body: JSON.stringify({
      pageProps: {
        contests,
        teamContext: {
          data: { teamId: owner, schoolName: `School ${owner}`, stateCode: "CA" },
          standingsData: { overallStanding: { overallWinLossTies: record } },
        },
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// A served board: run 1 done ('ca-first', on BID), teams with pages, and
// games rows the finals code reads.

export interface GameSeed {
  id: string;
  home: string;
  away: string;
  date: string;
  // Venue-local wall time, "19:00" (or "00:00" for a time-TBA game).
  time?: string;
  venueState?: string;
  zone?: string;
  isCa?: 0 | 1;
  lastSeenRun?: number;
  hidden?: string | null;
  matchup?: number | null;
  neutral?: boolean;
}

export const PT_ZONE = "America/Los_Angeles";

export function newDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(MIGRATION);
  return db;
}

export function addRun(
  db: DatabaseSync,
  id: number,
  status: string,
  startedAt: string,
  o: { finishedAt?: string | null; buildId?: string; engine?: string | null } = {},
): void {
  db.prepare(
    `INSERT INTO runs (run_id, started_at, finished_at, status, build_id, schedules_enqueued, engine)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
  ).run(id, startedAt, o.finishedAt === undefined ? startedAt : o.finishedAt, status, o.buildId ?? BID, o.engine === undefined ? "ca-first" : o.engine);
}

export function addTeam(db: DatabaseSync, id: string, o: { url?: string | null; pool?: boolean; rating?: number } = {}): void {
  db.prepare(
    `INSERT INTO teams (school_id, name, city, state, home_state, rating, record, team_url, tracked_run, natl_pool_run, ranked_run, updated_at)
     VALUES (?, ?, 'City', 'CA', 'CA', ?, '1-0', ?, 1, ?, 1, '2026-01-01T00:00:00.000Z')
     ON CONFLICT(school_id) DO NOTHING`,
  ).run(id, `School ${id}`, o.rating ?? 50, o.url === undefined ? teamUrl(id) : o.url, o.pool ? 1 : null);
}

export function addGame(db: DatabaseSync, g: GameSeed): void {
  const local = `${g.date}T${g.time ?? "19:00"}:00`;
  db.prepare(
    `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                        venue_city, venue_state, box_url, status, matchup_score, avg_score, is_ca, last_seen_run, hidden_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'City', ?, ?, 'Pregame', ?, 50, ?, ?, ?)`,
  ).run(
    g.id, g.date, local, toEtIso(local, g.zone ?? PT_ZONE), g.home, g.away, g.neutral ? 1 : 0,
    g.venueState ?? "CA", `${ORIGIN}/games/${g.id}`, g.matchup ?? null, g.isCa ?? 1, g.lastSeenRun ?? 1, g.hidden ?? null,
  );
}

// Every games row of a parsed fixture payload, as the board would store
// them (is_ca 1, seen by run 1), plus a teams row for every team in them
// (with a page only for the given owners).
export function seedFromPayload(db: DatabaseSync, payload: unknown, pagedOwners: string[]): string[] {
  const parsed = parseSchedule(payload, seasonWindow("2026-11-07"));
  for (const t of parsed.teamsSeen) addTeam(db, t.schoolId, { url: null });
  for (const owner of pagedOwners) {
    addTeam(db, owner);
    db.prepare("UPDATE teams SET team_url = ? WHERE school_id = ?").run(teamUrl(owner), owner);
  }
  for (const g of parsed.games) {
    db.prepare(
      `INSERT INTO games (contest_id, date_local, kickoff_local, kickoff_est, home_id, away_id, neutral,
                          venue_city, venue_state, box_url, status, is_ca, last_seen_run)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)
       ON CONFLICT(contest_id) DO NOTHING`,
    ).run(g.contestId, g.dateLocal, g.kickoffLocal, g.kickoffEt, g.homeId, g.awayId, g.neutral ? 1 : 0,
      g.venueCity, g.venueState, g.boxUrl, g.status);
  }
  return parsed.games.map((g) => g.contestId);
}

// The served board of the finals tests: run 1, Thursday 2026-11-05's
// sweep, done on BID (or the given id), with a page table the fake DO
// serves and a log of what it fetched. fresh.id is what a cache-busted
// buildId lookup reads.
export interface Board {
  db: DatabaseSync;
  env: Env;
  log: FetchLog;
  pages: Record<string, RouteResult | (() => RouteResult | Promise<RouteResult>)>;
  fresh: { id: string };
}

export function board(o: { buildId?: string } = {}): Board {
  const db = newDb();
  addRun(db, 1, "done", "2026-11-05T19:00:00.000Z", { finishedAt: "2026-11-05T19:20:00.000Z", buildId: o.buildId });
  const pages: Board["pages"] = {};
  const log: FetchLog = [];
  const fresh = { id: BID };
  const env = makeEnv(db, makeRoutes(pages, () => fresh.id), { log, adminKey: "k" });
  return { db, env, log, pages, fresh };
}

// A board game with its teams, and its home team's page listing it as the
// given contest tuple (default: pregame; null: no page).
export function game(b: Board, g: GameSeed, tuple?: unknown[] | null, o: { pool?: boolean } = {}): void {
  addTeam(b.db, g.home, { pool: o.pool });
  addTeam(b.db, g.away, { pool: o.pool });
  addGame(b.db, g);
  if (tuple !== null) {
    const local = `${g.date}T${g.time ?? "19:00"}:00`;
    b.pages[schedPath(g.home)] = schedulePayload(g.home, [tuple ?? contestTuple(g.id, { id: g.home }, { id: g.away }, local)]);
  }
}

export type Row = Record<string, unknown>;
export const finalRow = (db: DatabaseSync, id: string) =>
  db.prepare("SELECT * FROM game_finals WHERE contest_id = ?").get(id) as Row | undefined;
export const finalRows = (db: DatabaseSync) => db.prepare("SELECT * FROM game_finals ORDER BY contest_id").all() as Row[];
export const logRows = (db: DatabaseSync) => db.prepare("SELECT * FROM finals_log ORDER BY id").all() as Row[];

// Every write to the given tables from here on, even one rewriting the same
// values, lands in table_writes.
export function logWrites(db: DatabaseSync, tables: string[]): () => { op: string; tbl: string; id: string }[] {
  db.exec("CREATE TEMP TABLE IF NOT EXISTS table_writes (op TEXT, tbl TEXT, id TEXT)");
  for (const t of tables) {
    const key = t === "finals_log" ? "id" : t === "teams" ? "school_id" : t === "runs" ? "run_id" : t === "scrape_queue" ? "id" : "contest_id";
    db.exec(`
      CREATE TEMP TRIGGER ${t}_ins AFTER INSERT ON ${t} BEGIN INSERT INTO table_writes VALUES ('insert', '${t}', new.${key}); END;
      CREATE TEMP TRIGGER ${t}_upd AFTER UPDATE ON ${t} BEGIN INSERT INTO table_writes VALUES ('update', '${t}', old.${key}); END;
      CREATE TEMP TRIGGER ${t}_del AFTER DELETE ON ${t} BEGIN INSERT INTO table_writes VALUES ('delete', '${t}', old.${key}); END;
    `);
  }
  return () => db.prepare("SELECT op, tbl, id FROM table_writes ORDER BY rowid").all() as { op: string; tbl: string; id: string }[];
}

// The tables only the read API, the engine and the finals code may write,
// for snapshots.
export const snapshot = (db: DatabaseSync) => ({
  games: db.prepare("SELECT * FROM games ORDER BY contest_id").all(),
  teams: db.prepare("SELECT * FROM teams ORDER BY school_id").all(),
  runs: db.prepare("SELECT * FROM runs ORDER BY run_id").all(),
  queue: db.prepare("SELECT * FROM scrape_queue ORDER BY id").all(),
});

export async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return JSON.parse(await res.text()) as Record<string, unknown>;
}
