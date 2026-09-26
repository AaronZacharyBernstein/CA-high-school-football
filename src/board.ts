// What the board shows, shared by the read API (api.ts) and the daily
// patch (engine.ts), which must agree on it: the patch fetches the teams of
// displayed games only.
//
//   California list  every is_ca game, sorted by avg_score.
//   National list    is_ca = 0 games between two national-pool teams,
//                    sorted by matchup_score and cut to natlCut(date).

// The national list shows the top 20 on Fridays and the top 10 on other
// days, or fewer when fewer qualify. Friday is the weekday of the games'
// venue-local date.
export function natlCut(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 5 ? 20 : 10;
}

// The national list's order over games aliased g; the API's LIMIT and the
// patch's ROW_NUMBER both rank by it, so their top N match exactly.
export const NATL_ORDER_SQL =
  "(g.matchup_score IS NULL) ASC, g.matchup_score DESC, g.kickoff_est ASC, g.contest_id ASC";
