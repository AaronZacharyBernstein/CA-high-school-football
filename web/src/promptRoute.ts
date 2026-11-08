// The Prompts page's part of the URL (spec 2026-11-07): the prompt its
// selector shows, and the game that prompt's form was filled from.
//   ?page=prompts&prompt=<id>
//   ?page=prompts&prompt=game-preview&date=YYYY-MM-DD&game=<contest id>
// A selection belongs to one prompt and rides only with it: date= and game=
// follow prompt=<its id>. Only Game Preview has one so far (the deep link of
// 2026-09-30, unchanged); a prompt that gains a game picker later (Final
// Score) uses the same two params. The date is also the board's: the board
// lists that date (a Preview tap comes from its list, and a pick moves the
// board there), so the URL holds one date. Pure, so the root test suite
// covers it (test/prompt-route.test.ts).

import { isRealDate } from "./lib";

// What a bare ?page=prompts shows, as do an unknown prompt= and every link
// from before the selector.
export const DEFAULT_PROMPT = "game-preview";

// The game a prompt's form was filled from, as the URL keeps it: the list
// date it was picked from and its contest id. (App adds a nonce, see
// Selection in GamePicker.tsx.)
export interface PromptSelection {
  date: string;
  game: string;
}

// Each prompt's selection, by prompt id; a prompt with none is left out or
// null.
export type Selections = Readonly<Record<string, PromptSelection | null | undefined>>;

const CONTEST_ID = /^[0-9a-f-]{8,64}$/i;

// The prompt a query shows: the one prompt= names when it is one of ids
// (the registry's), else the default. Null off the Prompts page, where App
// keeps the prompt last shown.
export function readPrompt(search: string, ids: readonly string[]): string | null {
  const p = new URLSearchParams(search);
  if (p.get("page") !== "prompts") return null;
  const id = p.get("prompt");
  return id !== null && ids.includes(id) ? id : DEFAULT_PROMPT;
}

// The selection a query carries for prompt id: its date= and game=, only
// when prompt= names that same prompt and both are well formed.
export function readSelection(search: string, id: string): PromptSelection | null {
  const p = new URLSearchParams(search);
  if (p.get("page") !== "prompts" || p.get("prompt") !== id) return null;
  const date = p.get("date") ?? "";
  const game = p.get("game") ?? "";
  return isRealDate(date) && CONTEST_ID.test(game) ? { date, game } : null;
}

// Adds the Prompts page's params to a query that already holds the board's:
// prompt=<id>, then that prompt's own selection when it has one, whose date
// takes the board's date's place. Any other prompt's selection stays out.
export function addPromptParams(p: URLSearchParams, id: string, selections: Selections): void {
  p.set("prompt", id);
  const s = selections[id];
  if (!s) return;
  p.set("date", s.date);
  p.set("game", s.game);
}

// A prompt's deep link, with its own selection when it has one. Game
// Preview's is the link the Games tab's Preview has always written.
export function promptHref(id: string, selections: Selections = {}): string {
  const p = new URLSearchParams({ page: "prompts" });
  addPromptParams(p, id, selections);
  return `?${p.toString()}`;
}

// The board part of a query: everything but the pages' own params (the
// page, the prompt and its selection's game, the open logo). The date stays,
// since the board shares it.
export function boardQuery(search: string): string {
  const p = new URLSearchParams(search);
  for (const k of ["page", "prompt", "game", "logo"]) p.delete(k);
  return p.toString();
}
