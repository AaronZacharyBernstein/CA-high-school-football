// Final scores for scripts/ui-check.mjs (spec 2026-11-07). The worker
// stores each game's final (game_finals, src/finals.ts) and serves it in
// /api/games next to startsAt, finalMade and finalChanged, with four more
// endpoints for the site. ui-check reads the live board, which may not
// store finals yet, and must never write to it, so this module plays the
// worker's part for them:
//   - the finals come from real MaxPreps schedule payloads (a folder of
//     them, one per team, as a capture saved them), read with the repo's
//     own parser (src/scrape.ts); without a folder, from the live lists
//     themselves (a board that stores finals already);
//   - every list game gets its final mapped onto the board's own away and
//     home teams, and its effective kickoff, with the worker's own
//     functions (finalJson and effectiveKickoffMs in src/api.ts), so the
//     site is shown what the worker would serve for those payloads;
//   - GET and PUT /api/final-marks, GET /api/finals/latest and POST
//     /api/finals/fetch are answered here, in memory, by the worker's rules:
//     a Final made mark's updated_at moves only when made changes, so its
//     changed flag clears only by unchecking and checking again, and a
//     check from a page that showed another score than the stored final
//     counts as made just before that final, so it is changed at once
//     (spec 2026-11-08, STALE_MARK_AT_SQL); a press on
//     a game with a final returns it at no cost, a game that has not started
//     is refused, and any other press answers what the check queued for
//     that game (MaxPreps' state from the payload otherwise).
// The .ts modules load through tsx (a devDependency), as the tests do.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const loadTs = (rel) => tsImport(pathToFileURL(join(ROOT, rel)).href, import.meta.url);

const { MARK_BODY_MAX, MARK_ID_RE, effectiveKickoffMs, finalJson, readShown } = await loadTs("src/api.ts");
const { CONTEST_STATE, parseSchedule, seasonWindow } = await loadTs("src/scrape.ts");
const { FETCH_BODY_MAX } = await loadTs("src/finals.ts");

// Every final in a folder of schedule payloads, by contest id: the final as
// the parser read it (its own away and home school ids), with when its file
// was saved, which stands in for game_finals.fetched_at. Also each contest's
// state, for the presses' "pending" answers, and each game's date, so a
// check can find the dates of the kinds of finals it needs (a tie, a
// forfeit). todayEt picks the season.
export function readPayloads(dir, todayEt) {
  const season = seasonWindow(todayEt);
  const out = { files: 0, finals: new Map(), states: new Map(), dates: new Map() };
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const file = join(dir, name);
    const parsed = parseSchedule(JSON.parse(readFileSync(file, "utf8")), season);
    out.files++;
    const at = statSync(file).mtime.toISOString();
    // A contest shared by two tracked teams is in both payloads, as the
    // same copy: the first one read stands.
    for (const r of parsed.results) {
      if (r.final && !out.finals.has(r.contestId)) out.finals.set(r.contestId, { ...r.final, at });
      if (!out.states.has(r.contestId)) out.states.set(r.contestId, { state: r.state, dead: r.dead });
    }
    for (const g of parsed.games) if (!out.dates.has(g.contestId)) out.dates.set(g.contestId, g.dateLocal);
  }
  return out;
}

// A stored final (the parser's shape plus at) as the list query reads
// game_finals' columns.
const storedCols = (f) => ({
  f_final: 1,
  f_away_id: f.awayId,
  f_away_score: f.awayScore,
  f_home_id: f.homeId,
  f_home_score: f.homeScore,
  f_winner_id: f.winnerId,
  f_forfeit_id: f.forfeitId,
  f_fetched_at: f.at,
});

// A list game's effective kickoff in ms, as the worker computes startsAt.
export const startsAtMs = (g) =>
  effectiveKickoffMs({ date_local: g.dateLocal, kickoff_local: g.kickoffLocal, kickoff_est: g.kickoffEt, venue_state: g.venueState });

// The pending answer's gameState for a contest state, as the worker words it.
function gameStateOf(s) {
  if (!s) return "missing";
  if (s.state === CONTEST_STATE.pregame) return "pregame";
  if (s.state === CONTEST_STATE.inProgress) return "in progress";
  return "no result";
}

const iso = (ms) => new Date(ms).toISOString();

export class FinalsStub {
  // payloads: readPayloads' result, or null to keep the finals the live
  // lists carry. now: the clock (ms) the stub judges kickoffs and limits by.
  constructor(payloads, now = Date.now) {
    this.payloads = payloads;
    this.now = now;
    // Every game a list brought, by contest id (the worker's games table, as
    // far as the site can ask about it).
    this.games = new Map();
    // Finals the live lists carried (no payload folder), by contest id.
    this.listed = new Map();
    // Finals a check planted (see plant), by contest id. They outlast reset.
    this.planted = new Map();
    this.reset();
  }

  // Back to no marks, no fetched finals, no queued answers and no presses.
  reset() {
    // contest id -> { made, updatedAt } (final_marks)
    this.marks = new Map();
    // contest id -> a final a press stored, in the parser's shape plus at
    this.fetched = new Map();
    // contest id -> answers to its next presses, in order (see press)
    this.queued = new Map();
    // Every press that reached the stub: { contestId, at }
    this.presses = [];
    // Contest ids whose Final made writes fail (500), for the revert check.
    this.failPut = new Set();
  }

  // The stored final of a contest (game_finals), in the parser's shape plus
  // at: one a press stored, else the payload's (or the live list's).
  stored(id) {
    return this.fetched.get(id) ?? this.planted.get(id) ?? this.payloads?.finals.get(id) ?? this.listed.get(id) ?? null;
  }

  // A final on a game's board sides ({ away, home, winner, forfeit }) in the
  // stored shape, read now.
  storedFrom(g, f) {
    const side = (s) => (s === "away" ? g.away.schoolId : s === "home" ? g.home.schoolId : null);
    return { awayId: g.away.schoolId, awayScore: f.away, homeId: g.home.schoolId, homeScore: f.home, winnerId: side(f.winner), forfeitId: side(f.forfeit), at: iso(this.now()) };
  }

  // Gives a game a final of a kind the board lacks (a forfeit, a tie), for
  // the whole run: unlike a press's, it outlasts reset.
  plant(g, f) {
    this.planted.set(g.contestId, this.storedFrom(g, f));
  }

  // The final /api/games carries for a game: the stored one on the board's
  // teams (finalJson), or null.
  finalFor(g) {
    const f = this.stored(g.contestId);
    return f ? finalJson(g.away.schoolId, g.home.schoolId, storedCols(f)) : null;
  }

  // The changed flag of a contest's mark, as FINAL_CHANGED_SQL has it.
  changed(id) {
    const m = this.marks.get(id);
    const f = this.stored(id);
    return !!m && m.made && !!f && f.at > m.updatedAt;
  }

  // Fills a list's games in place with what the worker would add: startsAt,
  // final, finalMade and finalChanged.
  inject(games) {
    for (const g of games) {
      if (!this.payloads && g.final && g.away && g.home && !this.listed.has(g.contestId)) {
        // Back to the stored shape, so presses and marks read it the same way.
        const away = g.away.schoolId;
        const home = g.home.schoolId;
        const side = (s) => (s === "away" ? away : s === "home" ? home : null);
        this.listed.set(g.contestId, { awayId: away, awayScore: g.final.away, homeId: home, homeScore: g.final.home, winnerId: side(g.final.winner), forfeitId: side(g.final.forfeit), at: g.final.at });
      }
      this.games.set(g.contestId, g);
      const starts = startsAtMs(g);
      g.startsAt = starts === null ? g.kickoffEt : iso(starts);
      g.final = this.finalFor(g);
      const m = this.marks.get(g.contestId);
      g.finalMade = !!m?.made;
      g.finalChanged = this.changed(g.contestId);
    }
  }

  // GET /api/finals/latest: the latest date on or before today of a listed
  // game with a final on its own teams.
  latest(today) {
    let date = null;
    for (const g of this.games.values()) {
      if (g.dateLocal <= today && (date === null || g.dateLocal > date) && this.finalFor(g)) date = g.dateLocal;
    }
    return date;
  }

  // GET /api/final-marks?date=: the marks of that date's listed games.
  marksOn(date) {
    const made = [];
    const unmade = [];
    const changed = [];
    for (const [id, m] of [...this.marks].sort(([a], [b]) => a.localeCompare(b))) {
      if (this.games.get(id)?.dateLocal !== date) continue;
      (m.made ? made : unmade).push(id);
      if (this.changed(id)) changed.push(id);
    }
    return { date, made, unmade, changed };
  }

  // Sets a mark as PUT /api/final-marks does: updatedAt moves only when made
  // changes. Also how a check seeds one (updatedAt given).
  setMark(id, made, updatedAt = iso(this.now())) {
    const m = this.marks.get(id);
    this.marks.set(id, { made, updatedAt: m && m.made === made ? m.updatedAt : updatedAt });
    return this.marks.get(id);
  }

  // Queues the answers to a game's next presses, each one of:
  //   { final: { away, home, winner, forfeit } }  MaxPreps has the final
  //       (board sides; it is stored, so later lists carry it)
  //   { state: "pending", gameState }   { state: "deleted" }
  //   { status, body }                  any other answer, as given
  //   { drop: true }                    the connection dies unanswered
  // with an optional delayMs before it is sent.
  queue(id, ...answers) {
    this.queued.set(id, [...(this.queued.get(id) ?? []), ...answers]);
  }

  // POST /api/finals/fetch, by the worker's rules and in its order.
  press(body) {
    const id = body.contestId;
    if (typeof id !== "string" || !MARK_ID_RE.test(id)) return { status: 400, body: { error: "bad contestId" } };
    const g = this.games.get(id);
    if (!g) return { status: 404, body: { error: "unknown contestId" } };
    const final = this.finalFor(g);
    if (final) return { status: 200, body: { contestId: id, state: "final", final } };
    const starts = startsAtMs(g);
    if (starts === null || this.now() < starts) {
      return { status: 409, body: { error: "the game has not started yet", startsAt: starts === null ? g.kickoffEt : iso(starts) } };
    }
    this.presses.push({ contestId: id, at: this.now() });
    const next = this.queued.get(id)?.shift();
    if (!next) return { status: 200, body: { contestId: id, state: "pending", final: null, gameState: gameStateOf(this.payloads?.states.get(id)) } };
    const delayMs = next.delayMs ?? 0;
    if (next.drop) return { drop: true, delayMs };
    if (next.final) {
      this.fetched.set(id, this.storedFrom(g, next.final));
      return { status: 200, body: { contestId: id, state: "final", final: this.finalFor(g) }, delayMs };
    }
    if (next.state === "deleted") return { status: 200, body: { contestId: id, state: "deleted", final: null }, delayMs };
    if (next.state === "pending") return { status: 200, body: { contestId: id, state: "pending", final: null, gameState: next.gameState ?? "no result" }, delayMs };
    return { status: next.status, body: next.body, delayMs };
  }

  // PUT /api/final-marks's answer for a parsed body. A check whose shown
  // score is not the stored final on the board's teams counts as made one
  // second before that final was stored, as STALE_MARK_AT_SQL has it.
  putMark(body) {
    const { contestId, made } = body;
    if (typeof contestId !== "string" || !MARK_ID_RE.test(contestId)) return { status: 400, body: { error: "bad contestId" } };
    if (typeof made !== "boolean") return { status: 400, body: { error: "made must be true or false" } };
    const shown = readShown(body.shown);
    if (shown === "bad") return { status: 400, body: { error: "shown must be {away, home} in whole points" } };
    if (!this.games.has(contestId)) return { status: 404, body: { error: "unknown contestId" } };
    if (this.failPut.has(contestId)) return { status: 500, body: { error: "a write the check set to fail" } };
    const final = made && shown ? this.finalFor(this.games.get(contestId)) : null;
    const stale = final && (final.away !== shown.away || final.home !== shown.home);
    const m = stale
      ? (this.marks.set(contestId, { made: true, updatedAt: iso(Date.parse(final.at) - 1000) }), this.marks.get(contestId))
      : this.setMark(contestId, made);
    return { status: 200, body: { contestId, made: m.made, updatedAt: m.updatedAt, changed: this.changed(contestId) } };
  }

  // Answers the stub's endpoints (true), or leaves the request alone (false).
  async handle(req, res, url) {
    const send = (a, extra = {}) => {
      res.writeHead(a.status, { "content-type": "application/json", "cache-control": "no-store", ...extra });
      res.end(JSON.stringify(a.body));
    };
    const notAllowed = (allow) =>
      send({ status: 405, body: { error: `method not allowed, expected ${allow.replace(", ", " or ")}` } }, { allow });
    const path = url.pathname;
    if (path === "/api/final-marks") {
      if (req.method === "GET") {
        const date = url.searchParams.get("date");
        send(date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? { status: 200, body: this.marksOn(date) } : { status: 400, body: { error: "bad date, expected YYYY-MM-DD" } });
      } else if (req.method === "PUT") {
        const b = await readBody(req, MARK_BODY_MAX);
        send(b.refused ?? this.putMark(b.json));
      } else notAllowed("GET, PUT");
      return true;
    }
    if (path === "/api/finals/latest") {
      if (req.method !== "GET") notAllowed("GET");
      else send({ status: 200, body: { date: this.latest(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(this.now())) } });
      return true;
    }
    if (path === "/api/finals/fetch") {
      if (req.method !== "POST") {
        notAllowed("POST");
        return true;
      }
      const b = await readBody(req, FETCH_BODY_MAX);
      const a = b.refused ?? this.press(b.json);
      if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
      if (a.drop) res.destroy();
      else send(a);
      return true;
    }
    return false;
  }
}

// A small JSON write's body as the worker reads it (readJsonObject in
// src/api.ts): 415 without content-type application/json, 413 past max
// bytes, 400 for anything but a JSON object.
async function readBody(req, max) {
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
    return { refused: { status: 415, body: { error: "expected content-type application/json" } } };
  }
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) return { refused: { status: 413, body: { error: `body over ${max} bytes` } } };
    chunks.push(c);
  }
  let json;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { refused: { status: 400, body: { error: "bad JSON" } } };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { refused: { status: 400, body: { error: "expected a JSON object" } } };
  return { json };
}
