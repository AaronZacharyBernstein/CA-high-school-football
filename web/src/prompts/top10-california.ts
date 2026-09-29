import type { FieldDef, PromptDef } from "../promptKit";

// The weekly California Top 10 graphic for ca_HSFB (spec 2026-09-28). The
// template is reproduced exactly: blank lines, the emoji and the
// capitalization all matter to the image model.

const teams: FieldDef[] = Array.from({ length: 10 }, (_, i) => ({
  key: `team${i + 1}`,
  label: `Team ${i + 1}`,
  required: true,
  caps: "words",
}));

const watch: FieldDef[] = [1, 2, 3].map((n) => ({
  key: `watch${n}`,
  label: `Team to watch ${n}`,
  caps: "words",
}));

const top10California: PromptDef = {
  id: "top10-california",
  title: "Top 10 California",
  image: {
    src: "/prompts/top10-reference.jpg",
    fileName: "top10-reference.jpg",
    alt: "Reference graphic: Top 10 California teams in two rows of five logos around a center photo",
  },
  groups: [
    {
      title: "Week",
      fields: [{ key: "week", label: "Week number", required: true, numeric: true, placeholder: "e.g. 5" }],
    },
    { title: "Top 10", columns: 2, numbered: true, fields: teams },
    { title: "Teams to watch", hint: "optional", columns: 3, fields: watch },
    {
      title: "Photo credit",
      prefix: "📸:",
      fields: [
        { key: "credit", label: "Photo credit", required: true, placeholder: "photographer's handle", caps: "none" },
      ],
    },
  ],
  slots: {
    WEEK: "week",
    ...Object.fromEntries(teams.map((t, i) => [`TEAM ${i + 1}`, t.key])),
    "TEAMS TO WATCH, comma separated": { join: watch.map((w) => w.key), separator: ", " },
    "PHOTO CREDIT": "credit",
  },
  template: `I need a graphic of the Top 10 high school football teams in California after Week {WEEK}.

Create image

The list is as follows:

1. {TEAM 1}
2. {TEAM 2}
3. {TEAM 3}
4. {TEAM 4}
5. {TEAM 5}
6. {TEAM 6}
7. {TEAM 7}
8. {TEAM 8}
9. {TEAM 9}
10. {TEAM 10}

(Small text on bottom of graphic) Teams to watch: {TEAMS TO WATCH, comma separated}

IMAGES TO INCLUDE IN THIS ORDER:
1. Reference photo
2. School logos 1-10
3. Photo to use in the middle

The attached images are: the reference photo (image 1), all 10 schools' logos in ranking order (images 2 through 11, so image 2 is Team 1's logo and image 11 is Team 10's logo), and the photo to use in the middle of the graphic (image 12). Use image 1 only as the reference for layout and style. I want the graphic to be shaped so that the image is in the middle and then the numbers are formatted horizontally in 2 rows, where row 1 goes 1, 2, 3, 4, 5 and row 2 goes 6, 7, 8, 9, 10. The last attached image (image 12) is the middle image I want you to use. Do not change any of the images in any way. Do not change or edit the logos in any way shape or form, use them exactly as seen in the attached images.

On the bottom right of the middle image in small but legible text, put "📸: {PHOTO CREDIT}"`,
  checklist: {
    title: "IMAGES TO INCLUDE IN THIS ORDER",
    items: ["Reference photo", "School logos 1-10", "Photo to use in the middle"],
  },
  carry: {
    label: "Fill last week's Top 10",
    keys: ["week", ...teams.map((t) => t.key), ...watch.map((w) => w.key)],
    advance: "week",
    name: "Week {WEEK}",
  },
};

export default top10California;
