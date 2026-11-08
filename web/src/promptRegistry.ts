import type { PromptDef } from "./promptKit";

// Every prompt is one file in ./prompts/ whose default export is its
// PromptDef; adding a prompt means adding a file there (plus its reference
// image under web/public/prompts/).
const modules = import.meta.glob<PromptDef>("./prompts/*.ts", { eager: true, import: "default" });

// The Prompts page's selector lists these first, in this order (spec
// 2026-11-07); any other prompt follows them, by file name.
const ORDER = ["game-preview", "final-score", "top10-california"];

// byPath: each prompt file's default export by its path, as
// import.meta.glob gives them. Exported for test/prompt-route.test.ts.
export function orderPrompts<T extends { id: string }>(byPath: Record<string, T>): T[] {
  const rank = (id: string) => (ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length);
  // Sorted by file name first: the sort by rank is stable, so the prompts
  // ORDER leaves out keep that order.
  return Object.keys(byPath)
    .sort()
    .map((path) => byPath[path])
    .sort((a, b) => rank(a.id) - rank(b.id));
}

export const PROMPTS: PromptDef[] = orderPrompts(modules);

// The ids, in the selector's order: the prompts a URL can name.
export const PROMPT_IDS: string[] = PROMPTS.map((def) => def.id);

// What a bare ?page=prompts shows (the URL rules live in promptRoute.ts).
export { DEFAULT_PROMPT } from "./promptRoute";
