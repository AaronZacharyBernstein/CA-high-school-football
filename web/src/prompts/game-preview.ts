import type { FieldDef, PromptDef, Slot } from "../promptKit";
import { DATE_KEY, TIME_KEY, teamKey } from "../gamePrefill";

// The Game Preview matchup graphic for ca_HSFB (spec 2026-09-30). The
// template is Aaron's master prompt (the blank copy in GamePreviewPrompt.pdf,
// whose text layer had lost its line breaks), with its line structure
// restored and its words kept: test/game-preview.test.ts checks it word for
// word against fixtures/game-preview-pdf.json. Three edits are deliberate:
// "Images 1-4" became "Images 1-5" in FINAL COMMAND, the Team Colors line
// follows Team 2's block, and the two team headings use "-" where the PDF
// has a long dash. String.raw keeps the PDF's backslashes (\#2).

const team = (n: 1 | 2): FieldDef[] => [
  {
    key: teamKey(n, "Name"),
    label: `Team ${n} name`,
    short: "Name",
    required: true,
    caps: "words",
    placeholder: "School name",
  },
  { key: teamKey(n, "Record"), label: `Team ${n} record`, short: "Record", required: true, caps: "none", placeholder: "e.g. 4-0" },
  { key: teamKey(n, "State"), label: `Team ${n} state`, short: "State", required: true, caps: "words", placeholder: "e.g. California" },
  {
    key: teamKey(n, "StateRank"),
    label: `Team ${n} state ranking`,
    short: "State rank",
    required: true,
    rank: true,
    placeholder: "e.g. 5",
  },
  // Optional: blank prints "#[-]".
  { key: teamKey(n, "NatlRank"), label: `Team ${n} national ranking`, short: "National rank", rank: true, fallback: "-", placeholder: "optional" },
];

const teamSlots = (n: 1 | 2): Record<string, Slot> => ({
  [`TEAM ${n} NAME`]: teamKey(n, "Name"),
  [`TEAM ${n} RECORD`]: teamKey(n, "Record"),
  [`TEAM ${n} STATE`]: teamKey(n, "State"),
  [`TEAM ${n} STATE RANKING`]: teamKey(n, "StateRank"),
  [`TEAM ${n} NATIONAL RANKING`]: teamKey(n, "NatlRank"),
});

const gamePreview: PromptDef = {
  id: "game-preview",
  title: "Game Preview",
  image: {
    src: "/prompts/game-preview-reference.png",
    fileName: "game-preview-reference.png",
    alt: "Reference graphic: Game Preview, two team photos side by side above each team's name, logo, record, state rank and national rank",
  },
  prefill: "game",
  groups: [
    { title: "Team 1", hint: "left side", labels: true, swap: { with: "Team 2", label: "Swap teams" }, fields: team(1) },
    { title: "Team 2", hint: "right side", labels: true, fields: team(2) },
    {
      title: "Game",
      labels: true,
      fields: [
        { key: DATE_KEY, label: "Game date", short: "Date", required: true, caps: "words", placeholder: "e.g. October 2" },
        { key: TIME_KEY, label: "Game time", short: "Time", required: true, caps: "none", placeholder: "e.g. 7:00 PM PT" },
      ],
    },
  ],
  slots: { ...teamSlots(1), ...teamSlots(2), "GAME DATE": DATE_KEY, "GAME TIME": TIME_KEY },
  checklist: {
    title: "IMAGES TO INCLUDE IN THIS ORDER",
    inTemplate: false,
    items: [
      { label: "IMAGE 1: Reference photo.", detail: "The reference photo for the original graphic we want to recreate." },
      { label: "IMAGE 2: Team 1 photograph.", detail: "Goes in the LEFT photo panel." },
      { label: "IMAGE 3: Team 1 logo.", detail: "The official logo beneath Team 1's name on the LEFT side." },
      { label: "IMAGE 4: Team 2 photograph.", detail: "Goes in the RIGHT photo panel." },
      { label: "IMAGE 5: Team 2 logo.", detail: "The official logo beneath Team 2's name on the RIGHT side." },
    ],
  },
  template: String.raw`@Create image

# MASTER PROMPT: HIGH SCHOOL FOOTBALL GAME PREVIEW TEMPLATE

Create a **4:5 vertical Instagram high school football matchup preview graphic** using the exact layout, proportions, hierarchy, styling, shapes, positioning, typography treatment, photo treatment, and information structure described below.

This is a **REUSABLE LOCKED TEMPLATE**.

You are **NOT designing a new graphic**.

You are recreating the exact same graphic template every time and replacing only:

- Team 1 player/team photo
- Team 1 logo
- Team 1 name
- Team 1 record
- Team 1 state
- Team 1 state ranking
- Team 1 national ranking
- Team 1 colors
- Team 2 player/team photo
- Team 2 logo
- Team 2 name
- Team 2 record
- Team 2 state
- Team 2 state ranking
- Team 2 national ranking
- Team 2 colors

Everything else is locked.

Do **not** redesign, modernize, simplify, rearrange, reinterpret, or introduce a different visual concept.

The final graphic should look like the same graphic was opened as an editable Photoshop template and only the images, text values, logos, and team colors were replaced.

---

# 1. CANVAS AND FORMAT

Create the graphic in a **vertical 4:5 aspect ratio**, designed specifically for an Instagram feed post.

Preferred working resolution: **1080 × 1350 pixels** or an equivalent resolution with an exact 4:5 ratio.

The graphic should fill the entire canvas.

There should be:

- no white margins
- no outer border surrounding the entire post
- no unused empty space
- no rounded Instagram-card appearance

The composition should feel dense, polished, bold, and professional while remaining extremely easy to read.

The design is vertically divided into two competing team sides:

**LEFT SIDE = TEAM 1**
**RIGHT SIDE = TEAM 2**

The two sides should be approximately equal in visual weight.

A strong central matchup divider separates them.

---

# 2. OVERALL DESIGN LANGUAGE

The graphic should resemble a professional American football social media matchup poster.

The visual language is:

- bold
- high contrast
- aggressive
- modern high school football media
- polished
- structured
- symmetrical
- easy to scan
- slightly gritty
- premium rather than amateur

The design should NOT look like:

- a generic Canva template
- a newspaper
- a scoreboard screenshot
- an ESPN television graphic
- a futuristic sci-fi graphic
- a neon gaming poster
- a college commitment graphic
- a recruiting card
- a movie poster
- an AI fantasy poster

There should be subtle athletic texture, but the graphic must remain clean.

Use:

- very subtle grain
- subtle halftone dots
- faint surface texture
- extremely restrained diagonal accent graphics

Do NOT overwhelm the design with:

- smoke
- lightning
- fire
- sparks
- stadium lights
- lens flares everywhere
- paint splashes
- torn-paper effects
- random streaks
- excessive glow
- floating particles

A tiny central light highlight may exist around the matchup divider, but it must remain subtle.

---

#3. EXACT VERTICAL STRUCTURE

The composition should follow approximately this vertical hierarchy:

TOP HEADER
Approximately the top 13-15% of the graphic.

DATE / TIME BAR
Approximately 15-21% of the graphic.

TEAM PHOTO AREA
Approximately 21-56% of the graphic.

TEAM NAME / VS TRANSITION
Approximately 55-66%.

TEAM LOGO AREA
Approximately 66-76%.

TEAM STAT AREA
Approximately 76-97%.

Leave a small amount of breathing room at the very bottom.

These proportions should remain consistent for every matchup.

This matters because once you add the date/time bar, the older vertical section no longer fully describes the actual layout.

# 4. BACKGROUND

The entire canvas should use a very dark textured sports background.

The foundation should be approximately: **near-black / charcoal** rather than pure flat black.

The background should have an extremely subtle rough/grainy sports texture.

TEAM 1 color influence should appear primarily on the left.
TEAM 2 color influence should appear primarily on the right.

The colors should gradually transition toward the dark center rather than creating an abrupt rectangular split.

---

# 5. TOP HEADER

At the very top of the graphic, display:

**GAME PREVIEW**

This wording is permanent.

Do NOT replace it with:

- GAME DAY
- MATCHUP
- TONIGHT
- FRIDAY NIGHT
- GAME OF THE WEEK

It must always say:

**GAME PREVIEW**

Use a huge condensed athletic block sans-serif font.

Characteristics:

- uppercase
- bold
- tall
- condensed
- squared athletic appearance
- slightly distressed surface texture
- white/off-white
- extremely readable

The words should stretch almost completely across the width of the graphic.

Position:

- horizontally centered
- close to the top
- approximately 5-7% side margins

The title should occupy roughly the upper 12-14% of the canvas.

The title color should be: **white or very light gray** with subtle gray texturing.

Do not apply a brightly colored outline.

A subtle dark shadow can be used only for separation.

Ensure that it is centered, meaning the padding to the left and right side are equal.

---

# 6. HEADER ACCENT LINES

Above or immediately around the GAME PREVIEW header, place very thin horizontal team-colored accent lines.

TEAM 1 accent line:

- starts near the upper-left
- uses Team 1's accent/secondary color
- extends toward the center
- approximately 40-42% canvas width

TEAM 2 accent line:

- starts around the center
- extends toward the upper-right
- uses Team 2's primary/accent color
- approximately 40-42% canvas width

There should be a small center break between the two lines.

These lines should be thin.

They are supporting details, not major graphic elements.

---

6A. DATE / TIME BAR

Directly beneath the GAME PREVIEW header, add a centered horizontal date/time bar.

This bar is a permanent part of the updated template.

It should sit between the GAME PREVIEW title and the two team photo panels.

The bar should be horizontally centered and should occupy approximately 46-56% of the total canvas width.

Height should be modest, approximately 4.5-6% of the total canvas height.

The bar should have:

a dark charcoal / near-black interior
a subtle textured surface
a thin gold outline
slightly beveled or clipped angular corners
no rounded pill shape
no glow-heavy effect

The text inside the bar should display the game date and time in this format:

[DATE] • [TIME]

Example:

AUGUST 12TH • 8PM EST

The separator should be a centered bullet dot:

•

The text should be:

uppercase
bold
condensed athletic sans-serif
white or slightly off-white
centered vertically and horizontally
highly readable

The bullet separator may be gold or off-white.

This date/time bar should feel like a clean supporting information strip, not the main focal point.

It must remain clearly visible but subordinate to:

GAME PREVIEW
team photos
the VS element

The bar must not touch the title above or the photo frames below.

Maintain a small amount of breathing room above and below it.

This bar should remain visually neutral and should always use the same dark interior + gold outline treatment, rather than changing to team colors.

# 7. TEAM PHOTO AREA

Below GAME PREVIEW, divide the primary photo area into two nearly equal rectangles.

LEFT: TEAM 1 PHOTO
RIGHT: TEAM 2 PHOTO

Both images must be large and dominant.

They should occupy approximately the middle-upper third of the graphic.

The dividing boundary between them should slightly angle toward the center rather than being a completely ordinary straight vertical split.

However, the angle should remain restrained.

---

# 8. ABSOLUTELY CRITICAL PHOTO FIDELITY RULE

This is one of the most important instructions in the entire prompt.

## NEVER MODIFY THE SUPPLIED TEAM PHOTOS.

The supplied photographs are finished photographs.

They are not references for recreating the player.

They are not inspiration.

They are the actual photographic assets that must appear in the final graphic.

The model must preserve the supplied photo itself.

### ALLOWED PHOTO OPERATIONS

The ONLY permitted manipulation is:

**CROPPING / SCALING / REPOSITIONING THE EXISTING PHOTO TO FIT THE FRAME.**

You may:

- crop the outer edges
- zoom into the existing photograph
- scale the photograph proportionally
- reposition the photograph inside its rectangular frame

That is all.

### FORBIDDEN PHOTO OPERATIONS

DO NOT:

- regenerate the player
- redraw the player
- reconstruct the player's face
- change facial features
- change skin tone
- change body proportions
- make the player more muscular
- make the player thinner
- modify the player's pose
- modify hands
- modify arms
- change helmet shape
- modify the facemask
- change jersey numbers
- change jersey lettering
- change the school name
- change logos visible on the uniform
- change equipment
- change gloves
- modify tattoos
- modify hair
- remove objects from the photograph
- add objects to the photograph
- replace the background
- blur the background differently
- remove the background
- extend the photograph using generative fill
- recolor the photograph
- color grade the photograph
- brighten it
- darken it
- change saturation
- change contrast
- change exposure
- add dramatic lighting
- add rim lighting
- add shadows
- add artificial highlights
- apply filters
- apply cinematic color grading
- stylize it
- sharpen it unnaturally
- turn it into artwork

### MOST IMPORTANT RULE

**If fitting the photograph requires changing the photograph itself, DO NOT CHANGE IT. Crop more instead.**

Preserving the original photograph is more important than achieving a perfect crop.

The image should look exactly like the uploaded photograph placed inside a rectangular frame.

---

# 9. PHOTO CROPPING

Crop each image to prioritize the featured football player.

Whenever possible:

- keep the helmet/head visible
- keep the torso visible
- keep the jersey number visible
- maintain enough surrounding environment so it remains obviously a photograph
- use similar visual scale for Team 1 and Team 2

Do not make one player enormous while the other appears tiny.

The photos should visually balance one another.

The photos may extend slightly behind the team-name section if necessary, but the overall structure should remain identical.

---

# 10. PHOTO FRAMES

TEAM 1's photo should have a thin outline using Team 1's secondary or accent color.
TEAM 2's photo should have a thin outline using Team 2's primary or accent color.

Approximately:

**2-4 px equivalent at 1080 × 1350**

Do not use enormous borders.

The framing should appear sharp and angular.

No rounded corners.

---

# 11. CENTRAL MATCHUP DIVIDER

A strong central diagonal/slightly angled separator should divide Team 1 and Team 2.

It begins near the photo area and continues downward through the graphic.

The divider should use:

TEAM 1 color on its left edge
TEAM 2 color on its right edge

with a thin bright/light center highlight.

Do not make it extremely wide.

The divider should create energy while preserving symmetry.

A subtle glow may occur directly around the VS area.

No giant lightning bolt.
No fire.

---

# 12. VS ELEMENT

At approximately the center of the graphic where the two player photographs transition into the lower information area, display:

VS

This should remain a strong visual element, but it should not overpower the team photographs or team-name banners.

Use:

large block lettering
uppercase
white/light gray
dark charcoal/black thick outline
subtle distressed texture
subtle drop shadow

The letters should overlap the central dividing line.

The VS should feel physically layered above both sides.

Make the VS slightly more compact than the original reference version.

Approximate total width: 14-16% of the entire graphic width.

Keep its height proportional to its width.

Do not stretch the letters vertically or horizontally.

The VS should still clearly dominate the exact center point of the matchup, but it should leave slightly more breathing room around:

the lower portions of both photographs
both team-name banners
the central divider

It may slightly overlap the inner edges of the two team-name banners, but the overlap should be restrained.

The VS must never cover any letters in either team's name.

It should not cover either player's face or any important portion of either player's upper body.

The intended change is subtle: approximately 10-15% smaller than the VS used in the master reference graphic, not dramatically smaller.

---

# 13. TEAM NAME BANNERS

Immediately below the photograph area, create two large horizontal team-name banners.

TEAM 1 banner occupies the left side.
TEAM 2 banner occupies the right side.

They meet around the VS divider.

Each banner should be angular and sports-oriented rather than a simple rectangle.

### TEAM 1 BANNER

Background: Team 1 primary dark color.
Border: Team 1 secondary/accent color.
Text: white.

### TEAM 2 BANNER

Background: Team 2 primary dark color.
Border: Team 2 secondary/accent color.
Text: white.

Both team names should use:

- uppercase
- heavy condensed athletic font
- bold
- slightly distressed texture
- high readability

The names should be centered within their respective halves.

Resize text ONLY as much as necessary so longer names fit.

Do not abbreviate names unless the provided team name itself is abbreviated.

TEAM 1 and TEAM 2 names should visually carry equivalent weight.

---

#14

Immediately beneath each team-name banner, display that team's supplied logo.

TEAM 1 logo centered in the LEFT half.
TEAM 2 logo centered in the RIGHT half.

Each logo should be visually substantial but should not dominate the entire graphic.

Compared with the earlier version of the template, the team logos should be slightly smaller so that the lower stat area has a bit more room.

Approximate maximum dimensions:

22-28% of each team's half width
approximately 8.5-11% of total graphic height

Maintain each logo's original aspect ratio.

Both team logos must follow the exact same vertical positioning rule.

Each logo should extend downward far enough that its bottom edge slightly overlaps the top edge of the RECORD rectangle beneath it.

This overlap should be minimal and intentional, approximately 2-5% of the logo's total height.

The logo should appear layered slightly in front of the upper border/background of the RECORD rectangle, creating a connected visual transition between the logo area and stat area.

The logo must NEVER significantly enter the RECORD rectangle.

Most importantly, the logo must NEVER:

cover the word RECORD
cover any portion of the record value
touch the RECORD text
touch the numerical record
make either piece of text harder to read

The overlap applies only to the empty upper-center portion of the RECORD rectangle or its top border, not to the text-containing areas.

If a particular logo is unusually tall, wide, or shaped in a way that would interfere with the RECORD text, reduce the logo size slightly rather than allowing additional overlap.

TEAM 1 and TEAM 2 must use the same overlap behavior.

The intended visual hierarchy is:

TEAM LOGO → slight overlap onto top edge of RECORD panel → RECORD text remains completely unobstructed.

# 15. ABSOLUTELY CRITICAL LOGO FIDELITY

Treat the supplied logos exactly like official artwork.

DO NOT recreate or reinterpret them.

The uploaded logo must remain visually identical.

### You may only:

- proportionally scale
- position
- crop unnecessary outer blank canvas if absolutely needed

### Do NOT:

- redraw
- regenerate
- recolor
- change letters
- change mascot features
- alter proportions
- alter outlines
- modify colors
- simplify the logo
- modernize the logo
- add glow
- add beveling
- add 3D effects
- distort
- stretch
- skew
- rotate unless absolutely necessary, and normally rotation should be zero
- place the logo inside a new circle
- create a fake alternate version

Use the supplied logo exactly.

If the logo image contains a rectangular colored background as part of the uploaded image, do not automatically delete or regenerate it unless the asset clearly contains transparency.

Preservation of the supplied artwork takes priority.

---

# 16. LOWER STAT AREA

Below the team logos, each team receives exactly **THREE horizontal stat boxes**.

TEAM 1 has three stacked boxes on the left.
TEAM 2 has three stacked boxes on the right.

They must line up perfectly across from each other.

The three categories are permanently:

### ROW 1

RECORD

### ROW 2

STATE

The displayed label should actually use the supplied state's name rather than literally saying STATE.

Examples:

GEORGIA
TEXAS
FLORIDA
CALIFORNIA
OHIO

### ROW 3

NATIONAL

Do not add other statistics.

Do not include:

- classification
- region
- points
- streak
- MaxPreps rating
- enrollment
- mascot
- conference
- city

Only these three information rows.

---

# 17.

Each stat box should be a wide rectangular/angular sports panel.

Approximately:

82-90% of the width of that team's half
identical heights
identical spacing
sharp corners or very slightly clipped angular corners
no rounded cards

TEAM 1 boxes use:

very dark Team 1 primary background
thin Team 1 secondary/accent border

TEAM 2 boxes use:

nearly-black/dark Team 2 background
thin Team 2 primary/accent border

The interiors should remain dark enough that white labels are highly readable.

The RECORD, STATE, and NATIONAL boxes should remain stacked evenly, but the updated template should allow slightly more breathing room and slightly taller internal spacing, especially for the STATE and NATIONAL rows.

The goal is not a dramatic redesign.

The intended change is subtle:

the logo area is slightly reduced
the stat area feels slightly roomier
the STATE and NATIONAL rows feel a tiny bit more prominent and easier to read

The upper edge of each RECORD box may sit slightly behind the bottom edge of the team logo, but all RECORD text and values must remain fully exposed and unobstructed.

---

# 18. STAT BOX TYPOGRAPHY

Each stat row has:

LEFT portion = category label
RIGHT portion = value

Example:

RECORD 0-0
GEORGIA #2
NATIONAL #13

The category label should be:

- white
- uppercase
- condensed
- athletic
- bold
- significantly smaller than the numerical value

The numerical value should be:

- very large
- heavy condensed athletic block font
- bold
- highly visible

For Team 1: ranking numbers should use Team 1 accent color.
For Team 2: ranking numbers should use Team 2 accent color.

Record values should remain primarily white.

---

# 19. RECORD FORMATTING

Always format records exactly as provided.

Example:

0-0
3-1
10-2
15-0

Do not insert spaces:

Incorrect:
10 - 2

Correct:
10-2

Do not add:

RECORD: 10-2

The word RECORD already exists separately.

---

# 20. STATE RANKING FORMATTING

Use the team's state name as the label.

Example:

GEORGIA
Value:
\#2

Always include the **# symbol**.

Correct:
\#2

Incorrect:
2

Incorrect:
No. 2

Incorrect:
2nd

The state's name should always be uppercase.

---

# 21. NATIONAL RANKING FORMATTING

Label: NATIONAL
Value: # followed by ranking.

Examples:

\#13
\#77
\#1
\#245

Always use the # symbol.

Make sure there is a very little bit of padding below the national box, very little bit but still visible

---

# 22. TEAM COLOR APPLICATION

The template structure must never change according to the team.

Only the color accents change.

TEAM 1 always owns the LEFT side.
TEAM 2 always owns the RIGHT side.

For each team, use the supplied:

- primary color
- secondary color
- optional accent color

Color should affect:

- thin header line
- side background tint
- photo border
- team-name banner
- team-name banner border
- central divider
- logo-area accents
- stat-box borders
- ranking-number colors
- subtle halftone elements

Color should NOT affect:

- GAME PREVIEW text
- VS letters
- main stat labels
- record numbers

Those remain primarily white/light gray.

---

# 23. LOWER BACKGROUND TEXTURE

Behind the logo and statistic areas, introduce a very subtle sports halftone pattern.

TEAM 1's lower-left corner can contain faint Team 1-colored dots.
TEAM 2's lower-right corner can contain faint Team 2-colored dots.

The pattern should fade toward the center.

Opacity should remain low.

It should never compete with text.

---

# 24. SYMMETRY RULE

The template must remain extremely symmetrical.

If Team 1 has:

- one photo
- one logo
- three stat boxes

then Team 2 gets the exact corresponding objects at the same vertical locations.

Do not give either team preferential treatment.

The logo sizes should feel equivalent based on optical size rather than raw dimensions.

The stat panels should be identical in dimensions.

---

# 25. INFORMATION HIERARCHY

From strongest to weakest visual prominence:

1. GAME PREVIEW
2. TEAM PHOTOS
3. VS
4. TEAM NAMES
5. TEAM LOGOS
6. RECORD
7. STATE RANKING
8. NATIONAL RANKING

However, every statistic must remain easy to read at Instagram feed size.

---

# 26. TYPOGRAPHY SYSTEM

Use a consistent condensed sports typography family.

The desired appearance is similar to:

- varsity editorial graphics
- high school football media
- condensed athletic display typefaces

The primary font should have:

- tall characters
- narrow width
- thick strokes
- strong squared construction
- little or no rounded softness

Avoid:

- serif fonts
- handwritten fonts
- script
- graffiti
- futuristic techno fonts
- thin fonts
- bubbly fonts

GAME PREVIEW, VS, TEAM NAMES, and STAT NUMBERS may have a **very restrained distressed print texture**.

Do not damage readability.

---

# 27. TEXT ACCURACY IS CRITICAL

All provided text must appear exactly as supplied.

Double-check:

- spelling
- spaces
- ranking numbers
- state
- records
- team names

Do not invent additional text.

If TEAM 2 is called:

NORTH GWINNETT

do not shorten it to:

NORTH
NGHS
N. GWINNETT

unless explicitly provided that way.

---

# 28. DO NOT ADD ANY OF THE FOLLOWING

Do not add:

- location
- stadium
- city
- hashtags
- social media handles
- website
- MaxPreps logo
- ESPN logo
- USA HSFB logo
- team mascot names
- player names
- player positions
- betting odds
- win probability
- score prediction
- fake sponsor
- watermark
- fake media logo

Unless specifically added to a future version of the master template, none of these exist.

---

# 29. NO DESIGN DRIFT

This section is extremely important.

When producing future matchup graphics, DO NOT decide that a different layout would work better.

Do not:

- move the logos above the photos
- place stats over photographs
- turn the graphic horizontal
- use circles around photos
- use circular stat bubbles
- replace VS with @
- put one team above the other
- change GAME PREVIEW into a smaller heading
- put team names vertically
- change rectangular photos into cutout players
- remove the image backgrounds
- turn the players into PNG cutouts
- introduce a football field
- introduce stadium backgrounds
- introduce scoreboards
- add helmets behind the players
- add giant school logos as watermarks
- create random textures
- change the lower stat-box arrangement
- create different shapes based on team identity

**EVERY MATCHUP MUST LOOK LIKE ANOTHER ENTRY FROM THE SAME EXACT GRAPHIC SERIES.**

Someone scrolling through ten posts should immediately recognize that every post was produced from the same template.

---

# 30. LOCKED TEAM POSITIONING

Always use:

**TEAM 1 = LEFT**
**TEAM 2 = RIGHT**

Never automatically swap teams because of:

- higher ranking
- home/away status
- better record
- alphabetical order
- logo orientation

The input order determines position.

---

# 31. IMAGE INPUT ORDER IS PERMANENT

There will always be exactly five supplied images.

Treat them in this order:

### IMAGE 1

Reference photo

### IMAGE 2

TEAM 1 PHOTO

### IMAGE 3

TEAM 1 LOGO

### IMAGE 4

TEAM 2 PHOTO

### IMAGE 5

TEAM 2 LOGO

Do not confuse the assets.
Do not use Image 1 as a background for Team 2.
Do not use Image 4 for Team 1.
Do not recreate a logo from a uniform when an official logo has been supplied.

---

# 32. FINAL QUALITY CHECK BEFORE GENERATING

Before finishing, verify all of the following internally:

- canvas is vertical 4:5
- GAME PREVIEW is at top
- Team 1 photo is upper left
- Team 2 photo is upper right
- Team 1 photo remains unaltered
- Team 2 photo remains unaltered
- Team 1 logo remains unaltered
- Team 2 logo remains unaltered
- Team 1 name is correct
- Team 2 name is correct
- central VS exists
- both teams have RECORD
- both teams have their state name
- both teams have NATIONAL
- all rankings contain #
- colors correspond to the correct team
- Team 1 remains on left
- Team 2 remains on right
- there are exactly three stat rows per team
- no extra information has been invented
- photographs have only been cropped/scaled/repositioned
- no photograph has been regenerated or edited
- no design element has been moved into a different layout
- visual hierarchy matches the locked template

If any of these checks fail, correct them before output.

---

# 33. MOST IMPORTANT INSTRUCTION OF THE ENTIRE PROMPT

**THE FOUR (not including the reference photo) PROVIDED IMAGES MUST NOT BE GENERATIVELY RECREATED OR VISUALLY ALTERED.**

This applies especially to the football player photographs.

The model must use the actual uploaded image itself.

The uploaded photograph should function exactly like an image placed into an Adobe Photoshop clipping mask.

Imagine there is a rectangular picture frame in the template.

The uploaded photograph is placed behind that frame.

You can:

1. move the photograph behind the frame
2. proportionally enlarge or reduce the photograph
3. crop whatever falls outside the frame

You CANNOT modify anything inside the photograph.

This means that even if:

- the lighting does not perfectly match
- part of another player appears in the background
- the sky colors differ
- the photograph has different depth of field
- the photograph is brighter or darker than the other team's photo
- the player is standing differently
- one photograph contains more background

**DO NOT FIX IT.**

Those differences are part of the original photographs and must remain.

Under no circumstances should visual consistency be achieved by regenerating, retouching, recoloring, relighting, reconstructing, or editing the source photos.

### ORIGINAL IMAGE FIDELITY > VISUAL CONSISTENCY.

Cropping is allowed.
Editing is not.

---

# 34. FINAL OUTPUT EXPECTATION

Generate one completed matchup graphic.

The final result should look like a professionally built reusable high school football media template, where a designer simply swapped out Smart Objects and text fields for a new game.

Do not provide several design options.
Do not experiment.
Do not produce an alternate concept.

Produce **ONE graphic using this exact locked template.**

---

# FILL IN THIS SECTION FOR EACH NEW MATCHUP

Copy everything above unchanged.
Only modify the information below.

---

## ATTACHED IMAGES

**IMAGE 1:** Reference photo This is the reference photo for the original graphic we want to recreate
**IMAGE 2:** Team 1 photograph This is the photograph that goes in the LEFT photo panel.
**IMAGE 3:** Team 1 logo This is the official logo that goes beneath Team 1's name on the LEFT side.
**IMAGE 4:** Team 2 photograph This is the photograph that goes in the RIGHT photo panel.
**IMAGE 5:** Team 2 logo This is the official logo that goes beneath Team 2's name on the RIGHT side.

---

# TEAM 1 - LEFT SIDE

**Team Name:** [{TEAM 1 NAME}]
**Record:** [{TEAM 1 RECORD}]
**State:** [{TEAM 1 STATE}]
**MaxPreps State Ranking:** #[{TEAM 1 STATE RANKING}]
**MaxPreps National Ranking:** #[{TEAM 1 NATIONAL RANKING}]

---

# TEAM 2 - RIGHT SIDE

**Team Name:** [{TEAM 2 NAME}]
**Record:** [{TEAM 2 RECORD}]
**State:** [{TEAM 2 STATE}]
**MaxPreps State Ranking:** #[{TEAM 2 STATE RANKING}]
**MaxPreps National Ranking:** #[{TEAM 2 NATIONAL RANKING}]

**Team Colors:** Take each team's primary and secondary colors from its supplied logo.

Game Date: [{GAME DATE}]
Game Time: [{GAME TIME}]

Display Format: [DATE] • [TIME]
Example: AUGUST 12TH • 8PM EST

---

FINAL COMMAND

Using the reference template image, Images 1-5, and the information entered above, create the completed GAME PREVIEW graphic.

Include the centered date/time bar beneath the GAME PREVIEW header using the supplied game date and time.

Do not change the template.
Do not redesign anything.
Do not alter either team photograph or either logo.

The photographs may ONLY be proportionally scaled, repositioned, and cropped to fit their assigned rectangular photo areas.

No color correction, background removal, generative reconstruction, relighting, retouching, filters, object removal, object addition, facial modification, uniform modification, or any other photographic editing is permitted.

The finished graphic must look like the exact same Photoshop template was reused and only the four image assets, team names, records, states, rankings, game date/time, and team colors were replaced.`,
};

export default gamePreview;
