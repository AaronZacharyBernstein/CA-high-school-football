import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import MaxPrepsIcon from "../web/src/MaxPrepsIcon.tsx";

// The compact row's MaxPreps arrow (web/src/MaxPrepsIcon.tsx), rendered to
// markup with the web app's own React. A .mjs test: the root tsc has no JSX
// setup, and web/'s tsc checks the component itself. scripts/ui-check.mjs
// checks it in the real board (every row, tap area, a real click).

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const require = createRequire(join(WEB, "package.json"));
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const URL_ =
  "https://www.maxpreps.com/ca/football/game/bakersfield-christian-vs-ridgeview-bakersfield/10-16-2026/?c=848f2201-9a70-492b-94d4-5d4ec02ceced";
const game = (boxUrl, neutral = false) => ({ boxUrl, neutral, away: { name: "Bakersfield Christian" }, home: { name: "Ridgeview" } });
const render = (g) => renderToStaticMarkup(createElement(MaxPrepsIcon, { g }));
const SLOT = '<span aria-hidden="true" data-maxpreps-slot="" class="w-4 shrink-0"></span>';

describe("the compact row's MaxPreps arrow", () => {
  it("links the game's own URL in a new tab, named for its game, as an arrow", () => {
    const html = render(game(URL_));
    expect(html).toMatch(
      new RegExp(`^<a href="${URL_.replace(/[.?]/g, "\\$&")}" target="_blank" rel="noreferrer" title="MaxPreps" aria-label="MaxPreps, Bakersfield Christian at Ridgeview" class="[^"]+"><svg aria-hidden="true" [^>]*><path d="M7 7h10v10"></path><path d="M7 17 17 7"></path></svg></a>$`),
    );
    expect(render(game(URL_, true))).toContain('aria-label="MaxPreps, Bakersfield Christian vs Ridgeview"');
    expect(render(game(` ${URL_} `))).toContain(`href="${URL_}"`);
  });

  it("keeps a 32 px tap area that hangs 16 px into the page's padding, its focus ring inside", () => {
    const cls = render(game(URL_)).match(/class="([^"]+)"/)[1].split(" ");
    for (const c of ["h-8", "w-8", "-mr-4", "pr-4", "-mt-0.5", "-mb-1.5", "focus-visible:-outline-offset-2"]) expect(cls, c).toContain(c);
  });

  it("is an empty slot, never a dead link, when the game has no full http(s) URL", () => {
    for (const boxUrl of [null, "", "   ", "/ca/football/game/x/?c=1", "javascript:alert(1)", "https:www.maxpreps.com/game/?c=1"]) {
      expect(render(game(boxUrl)), String(boxUrl)).toBe(SLOT);
    }
  });

  // On a game with a final, Final takes Preview's place on the row (spec
  // 2026-11-08, option B; cards keep both), so the arrow stays the line's
  // last item either way.
  it("is on every compact row, after Copy and Preview (Final in Preview's place on a game with a final)", () => {
    const app = readFileSync(join(WEB, "src", "App.tsx"), "utf8");
    const row = app.slice(app.indexOf("const GameRow = memo("), app.indexOf("function DateChip("));
    expect(row).toMatch(
      /<CopyButton g=\{g\} tight \/>\s*\{final \? \(\s*<FinalLink g=\{g\} onFinal=\{onFinal\} tight linkRef=\{linkRef\} \/>\s*\) : \(\s*<PreviewLink g=\{g\} onPreview=\{onPreview\} tight \/>\s*\)\}\s*<MaxPrepsIcon g=\{g\} \/>\s*<\/span>/,
    );
    expect(app.match(/<MaxPrepsIcon /g)).toHaveLength(1);
  });
});
