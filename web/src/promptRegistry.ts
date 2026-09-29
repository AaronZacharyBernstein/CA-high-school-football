import type { PromptDef } from "./promptKit";

// Every prompt is one file in ./prompts/ whose default export is its
// PromptDef; adding a prompt means adding a file there (plus its reference
// image under web/public/prompts/). Cards show in file-name order.
const modules = import.meta.glob<PromptDef>("./prompts/*.ts", { eager: true, import: "default" });

export const PROMPTS: PromptDef[] = Object.keys(modules)
  .sort()
  .map((path) => modules[path]);
