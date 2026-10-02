import { matchupName } from "./gamePrefill";
import { maxprepsUrl, type Game } from "./lib";

// A compact row's link to the game's MaxPreps page (the cards' link): an
// arrow, since the row has no room for the word. Its tap area is 32 x 32 px
// but takes only 16 x 24 px of the line: it hangs 16 px into the page's
// right padding (GameRow reaches into it, so .lazy-row's clipping keeps it
// tappable), 2 px up into the gap under the score and 6 px down into the
// row's bottom padding. Its focus ring is drawn inside it: the row's
// clipping would cut one drawn outside at the row's right and bottom edges.
// A game without a URL keeps the slot, empty, so Copy and Preview line up
// with the rows around it.
export default function MaxPrepsIcon({ g }: { g: Game }) {
  const url = maxprepsUrl(g);
  if (!url) return <span aria-hidden data-maxpreps-slot="" className="w-4 shrink-0" />;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title="MaxPreps"
      aria-label={`MaxPreps, ${matchupName(g)}`}
      className="-mt-0.5 -mr-4 -mb-1.5 flex h-8 w-8 shrink-0 items-center justify-center pr-4 pb-1 text-amber-400/90 hover:text-amber-300 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-amber-400"
    >
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-3.5 shrink-0"
      >
        <path d="M7 7h10v10" />
        <path d="M7 17 17 7" />
      </svg>
    </a>
  );
}
