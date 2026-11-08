// The dead-detection proof on a capture of live schedule payloads, run by
// hand because the payloads are not in the repo. It is skipped unless both
// of these are set:
//   HS_PAYLOADS  a folder of schedule payload .json files. Other .json files
//                in it (no pageProps.contests array) are skipped and counted.
//   HS_BOARD     a D1 JSON dump ([{ results: [...] }]) of the board-visible
//                games rows (last_seen_run >= the serving run and hidden_at
//                IS NULL), of which only contest_id is read.
// HS_DATE (YYYY-MM-DD, default today in Eastern time) picks the season
// window, as a sweep started that day would. For example:
//   HS_PAYLOADS=<capture>/payloads HS_BOARD=<capture>/board-games.json
//     npx vitest run test/dead-proof.test.ts
// Every payload is parsed by the old rule (test/old-dead-rule.ts) and the
// current parser. The proof holds when no payload's stored games or team
// rows differ, every old dead skip is still one, and every board-visible
// contest seen in a payload is still stored and not dead.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSchedule, seasonWindow, type ParsedGame } from "../src/scrape";
import { todayEt } from "../src/util";
import { oldParseSchedule, type OldParsedSchedule } from "./old-dead-rule";

const PAYLOADS = process.env.HS_PAYLOADS;
const BOARD = process.env.HS_BOARD;

function boardIds(text: string): Set<string> {
  const dump = JSON.parse(text) as { results?: { contest_id?: unknown }[] }[] | { results?: { contest_id?: unknown }[] };
  const rows = (Array.isArray(dump) ? dump : [dump]).flatMap((d) => d.results ?? []);
  return new Set(rows.map((r) => String(r.contest_id)));
}

function oldClass(old: OldParsedSchedule, id: string): string {
  if (old.games.some((g) => g.contestId === id)) return "games";
  for (const k of ["deadSkips", "tbaSkips", "tbdSkips", "dateSkips", "placeholderSkips"] as const) {
    const list = old[k] as (string | { contestId: string })[];
    if (list.some((x) => (typeof x === "string" ? x : x.contestId) === id)) return k;
  }
  return "anomalies";
}

// The contest ids whose rows differ between two parses of one payload.
function gameDiff(now: ParsedGame[], old: ParsedGame[]): string {
  const key = (gs: ParsedGame[]) => new Map(gs.map((g) => [g.contestId, JSON.stringify(g)]));
  const [a, b] = [key(now), key(old)];
  const ids = new Set([...a.keys(), ...b.keys()]);
  return [...ids]
    .filter((id) => a.get(id) !== b.get(id))
    .map((id) => `${id} (${!a.has(id) ? "dropped" : !b.has(id) ? "added" : "changed"})`)
    .join(", ");
}

describe.skipIf(!PAYLOADS || !BOARD)("dead-detection proof on a capture of live payloads", () => {
  it("changes no stored game and makes no board-visible game dead", () => {
    const season = seasonWindow(process.env.HS_DATE ?? todayEt());
    const board = boardIds(readFileSync(BOARD!, "utf8"));
    const files = readdirSync(PAYLOADS!)
      .filter((f) => f.endsWith(".json"))
      .sort();

    let payloads = 0;
    let skippedFiles = 0;
    const contests = new Set<string>();
    const oldDeadIds = new Set<string>();
    const newDeadIds = new Set<string>();
    const newlyDead = new Map<string, string>();
    const boardSeen = new Set<string>();
    const finals = new Set<string>();
    const differences: string[] = [];
    const boardProblems: string[] = [];
    const drift: string[] = [];

    for (const f of files) {
      let payload: unknown;
      try {
        payload = JSON.parse(readFileSync(join(PAYLOADS!, f), "utf8"));
      } catch {
        skippedFiles++;
        continue;
      }
      const list = (payload as { pageProps?: { contests?: unknown } })?.pageProps?.contests;
      if (!Array.isArray(list)) {
        skippedFiles++;
        continue;
      }
      payloads++;
      const now = parseSchedule(payload, season);
      const old = oldParseSchedule(payload, season);

      if (JSON.stringify(now.games) !== JSON.stringify(old.games)) {
        differences.push(`${f}: games ${gameDiff(now.games, old.games)}`);
      }
      if (JSON.stringify(now.teamsSeen) !== JSON.stringify(old.teamsSeen)) differences.push(`${f}: team rows differ`);
      const oldDead = new Set(old.deadSkips.map((d) => d.contestId));
      const nowDead = new Set(now.deadSkips.map((d) => d.contestId));
      for (const id of oldDead) {
        oldDeadIds.add(id);
        if (!nowDead.has(id)) differences.push(`${f}: ${id} is dead under the old rule only`);
      }
      for (const d of now.deadSkips) {
        newDeadIds.add(d.contestId);
        if (!oldDead.has(d.contestId)) {
          newlyDead.set(d.contestId, `${oldClass(old, d.contestId)}, c[28] ${JSON.stringify(d.state)}`);
        }
      }

      const stored = new Set(now.games.map((g) => g.contestId));
      for (const c of list as unknown[][]) {
        const id = String(c?.[1]);
        contests.add(id);
        if (!board.has(id)) continue;
        boardSeen.add(id);
        if (!stored.has(id) || nowDead.has(id)) {
          boardProblems.push(
            `${f}: board-visible ${id}${stored.has(id) ? "" : " not stored"}${nowDead.has(id) ? " dead" : ""}` +
              ` (old rule: ${oldClass(old, id)})`,
          );
        }
      }
      for (const r of now.results) if (r.final) finals.add(r.contestId);
      drift.push(...now.anomalies.filter((a) => !a.startsWith("neutral ")).map((a) => `${f}: ${a}`));
    }

    const byOldClass = new Map<string, number>();
    for (const why of newlyDead.values()) byOldClass.set(why, (byOldClass.get(why) ?? 0) + 1);
    console.log(
      [
        `dead-detection proof over ${PAYLOADS} (season ${season.start}..${season.end})`,
        `payloads: ${payloads} (${skippedFiles} other .json files skipped)`,
        `distinct contests: ${contests.size}`,
        `dead contests: ${oldDeadIds.size} under the old rule, ${newDeadIds.size} under the new rule`,
        `newly dead: ${newlyDead.size}`,
        ...[...byOldClass].map(([why, n]) => `  ${n} were ${why}`),
        ...[...newlyDead].map(([id, why]) => `  ${id}: ${why}`),
        `board-visible ids: ${board.size} in the dump, ${boardSeen.size} seen in these payloads, ` +
          `${boardProblems.length} not stored or dead`,
        `contests with a final: ${finals.size}`,
        `drift anomalies: ${drift.length}`,
        ...drift.slice(0, 20).map((d) => `  ${d}`),
      ].join("\n"),
    );

    expect(payloads).toBeGreaterThan(0);
    expect(differences).toEqual([]);
    expect(boardProblems).toEqual([]);
    for (const why of newlyDead.values()) expect(why.startsWith("games")).toBe(false);
  }, 600_000);
});
