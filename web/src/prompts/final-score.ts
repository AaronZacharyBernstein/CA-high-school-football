import type { FieldDef, PromptDef, Slot } from "../promptKit";

// The Final Score graphic for ca_HSFB (spec 2026-11-07). The template is
// Aaron's master prompt (FinalScorePrompt.txt), kept word for word: its
// bullets, numbering, tabs and blank lines are all as he wrote them.
// test/final-score.test.ts checks it against fixtures/final-score-prompt.txt,
// a byte copy of that file. The only change is in the fill-in section at the
// end, where each empty "[]" holds its placeholder so a value lands inside
// the brackets ("[Corner Canyon]"). The source has no long dashes, so unlike
// Game Preview there are no other edits. The file's closing newline is left
// out, so the template ends on its last sentence like the other prompts. The
// text has no backslash, backtick or "${", so String.raw holds it as is.

// The form's keys, each side's name and score. Exported so code that fills
// the form (a game picker, say) uses these rather than retyping them.
export const FINAL_TEAM_KEYS = {
  1: { name: "team1Name", score: "team1Score" },
  2: { name: "team2Name", score: "team2Score" },
} as const;

const team = (n: 1 | 2): FieldDef[] => [
  {
    key: FINAL_TEAM_KEYS[n].name,
    label: `Team ${n} name`,
    short: "Name",
    required: true,
    caps: "words",
    placeholder: "School name",
  },
  // A whole number. A shutout's 0 counts as filled, and leading zeros drop
  // ("07" prints 7).
  {
    key: FINAL_TEAM_KEYS[n].score,
    label: `Team ${n} score`,
    short: "Score",
    required: true,
    numeric: true,
    placeholder: "e.g. 51",
  },
];

const teamSlots = (n: 1 | 2): Record<string, Slot> => ({
  [`TEAM ${n} NAME`]: FINAL_TEAM_KEYS[n].name,
  [`TEAM ${n} SCORE`]: FINAL_TEAM_KEYS[n].score,
});

const finalScore: PromptDef = {
  id: "final-score",
  title: "Final Score",
  image: {
    src: "/prompts/final-score-reference.png",
    fileName: "final-score-reference.png",
    alt: "Reference graphic: Final Score, a FINAL SCORE header over a player photo, both team logos, the team names on white ribbons either side of a small center FINAL badge, and each team's score below its name",
  },
  groups: [
    { title: "Team 1", hint: "left side", labels: true, swap: { with: "Team 2", label: "Swap teams" }, fields: team(1) },
    { title: "Team 2", hint: "right side", labels: true, fields: team(2) },
  ],
  slots: { ...teamSlots(1), ...teamSlots(2) },
  // The prompt describes the four images in its own words (ATTACHED IMAGE 1
  // to 4), so these labels are not looked for in the template.
  checklist: {
    title: "IMAGES TO INCLUDE IN THIS ORDER",
    inTemplate: false,
    items: [
      { label: "IMAGE 1: Reference photo." },
      { label: "IMAGE 2: Photo of the winner." },
      { label: "IMAGE 3: Team 1 (left) logo." },
      { label: "IMAGE 4: Team 2 (right) logo." },
    ],
  },
  // The card's Select a game picker fills the four fields from a game's
  // final (finalValues in web/src/gamePrefill.ts).
  prefill: "final",
  template: String.raw`PIXEL-LOCKED MASTER PROMPT: HIGH SCHOOL FOOTBALL FINAL SCORE GRAPHIC
Create ONE completed high school football FINAL SCORE graphic by reproducing ATTACHED IMAGE 1, THE REFERENCE GRAPHIC, as a locked reusable template.
This is not a request for a new design.
This is not a request for a graphic "inspired by" the reference.
This is not a request for a graphic with a similar aesthetic.
This is not permission to redesign, modernize, simplify, embellish, clean up, rebalance, or reinterpret any part of the reference.
ATTACHED IMAGE 1 is the literal visual template.
The finished graphic must look as though the original reference graphic was opened as a layered Photoshop/Figma/Canva file, the variable image and text layers were replaced, and the file was exported again with every permanent design layer left untouched.
Only the following elements are variable:
	1	Main photograph
	2	Team 1 logo
	3	Team 1 name
	4	Team 1 score
	5	Team 2 logo
	6	Team 2 name
	7	Team 2 score
	8	Team-derived colors where the original reference uses Corner Canyon navy or Davis maroon
Everything else is locked.

1. ATTACHED IMAGE ORDER
Exactly four images will be attached with this prompt.
Interpret them in this exact order.
ATTACHED IMAGE 1: REFERENCE GRAPHIC
This is the completed final-score design that defines:
	•	exact composition
	•	exact geometry
	•	exact canvas proportions
	•	exact framing
	•	exact border construction
	•	exact typography hierarchy
	•	exact title placement
	•	exact photograph frame
	•	exact panel structure
	•	exact logo placement
	•	exact score placement
	•	exact team-name banner construction
	•	exact center FINAL badge
	•	exact amount of empty space
	•	exact bevels
	•	exact shadows
	•	exact textures
	•	exact visual weight
	•	exact layering
	•	exact symmetry
	•	exact relative sizing
This image is the ultimate visual source of truth.
If a numerical instruction in this prompt differs from the reference by a few pixels because of rasterization, antialiasing, or measurement tolerance, follow the reference image.
Do not reinterpret what the reference "means."
Reproduce what it actually looks like.

ATTACHED IMAGE 2: MAIN PHOTOGRAPH
This is the exact photograph that must replace the football helmet photograph in the reference.
This photograph is an immutable asset.
It must be inserted into the graphic directly.
It must never be regenerated.
It must never be redrawn.
It must never be visually modified.
The only permitted operations are:
	•	proportional scaling
	•	cropping
	•	positioning
	•	clipping to the existing photograph-frame shape
Nothing else is permitted.
The photograph rules are expanded in extreme detail later in this prompt.

ATTACHED IMAGE 3: TEAM 1 LOGO
This is the logo for the team occupying the LEFT side of the graphic.
The actual uploaded artwork must be used.
Do not generate an approximation.
Do not redesign it.
Do not alter its internal artwork.

ATTACHED IMAGE 4: TEAM 2 LOGO
This is the logo for the team occupying the RIGHT side of the graphic.
The actual uploaded artwork must be used.
Do not generate an approximation.
Do not redesign it.
Do not alter its internal artwork.

2. CORE TEMPLATE PHILOSOPHY
Think of the reference as a Photoshop file containing permanent layers and seven replaceable Smart Object/text layers.
The replaceable layers are:
MAIN_PHOTO
TEAM_1_LOGO
TEAM_1_NAME
TEAM_1_SCORE
TEAM_2_LOGO
TEAM_2_NAME
TEAM_2_SCORE
The team-colored portions of the shell may also change hue to correspond to the new teams, but their:
	•	brightness
	•	darkness
	•	texture
	•	saturation behavior
	•	position
	•	geometry
	•	borders
	•	shadows
must remain identical to the reference.
Do not move anything because a new logo has a different shape.
Do not move anything because a team name is longer.
Do not move anything because a score contains one digit instead of two.
Do not change the composition because one team won by more points.
Do not alter the hierarchy based on which team won.
Team 1 always occupies the left.
Team 2 always occupies the right.

3. REQUIRED PRODUCTION METHOD
USE COMPOSITING, NOT GENERATIVE RECONSTRUCTION
This is critically important.
Whenever technically possible, construct the image with deterministic compositing tools such as:
	•	Photoshop
	•	Figma
	•	Illustrator
	•	Canva image frames
	•	SVG
	•	HTML/CSS rendering
	•	Pillow/PIL
	•	ImageMagick
	•	OpenCV
	•	another layer-based graphics system
Do not ask a generative image model to redraw the supplied photograph.
Do not ask a generative image model to recreate the team logos.
Do not use image generation to approximate any uploaded asset.
If the environment contains both generative-image tools and deterministic image-compositing tools, use deterministic compositing for the supplied assets.
If necessary, preserve as much of ATTACHED IMAGE 1 as possible as the permanent shell and surgically replace only the variable regions.
The intended result is template substitution, not visual imitation.

4. MASTER CANVAS
Use the exact pixel dimensions of the reference:
1122 pixels wide × 1402 pixels tall
Orientation:
Vertical portrait
Reference aspect ratio:
1122:1402
Approximately:
0.8003 width-to-height
Do not change the canvas to:
	•	square
	•	16:9
	•	9:16
	•	landscape
	•	1080 × 1350
	•	1080 × 1920
	•	1200 × 1500
The preferred final raster output is:
1122 × 1402 px
If the production system operates at a higher internal resolution, every coordinate and dimension must be scaled uniformly by the same factor and the final output must be downsampled to 1122 × 1402.
Do not crop the finished graphic after construction.
Do not add additional canvas beyond the reference.

5. MASTER COORDINATE SYSTEM
Use:
	•	X = 0 at the extreme left edge
	•	X = 1121 at the extreme right edge
	•	Y = 0 at the extreme top
	•	Y = 1401 at the extreme bottom
Primary horizontal center:
X = 561
The entire design is organized around this centerline.
The left and right halves should appear structurally mirrored even though their colors, logos, names, and scores differ.

6. OVERALL VERTICAL ARCHITECTURE
The graphic contains four major visual zones.
ZONE A: HEADER
Approximate vertical range:
Y = 0 to Y = 241
Contains:
	•	dark header background
	•	metallic outer frame
	•	giant FINAL SCORE title
It does not contain decorative horizontal racing lines beside FINAL SCORE.
Those lines were deliberately removed from the approved reference.
Do not reintroduce them.

ZONE B: MAIN PHOTOGRAPH
Approximate visible range:
Y = 239 through approximately Y = 810
The photograph is placed inside a large custom polygonal frame.
It is not a plain rectangular photo box.
Its top corners and bottom edge are geometrically shaped.

ZONE C: TEAM LOGO / IDENTITY AREA
Approximate range:
Y = 710 to Y = 1085
Contains:
	•	left team-colored background
	•	right team-colored background
	•	Team 1 logo
	•	Team 2 logo
	•	two white team-name ribbons
	•	center FINAL badge
The team logos overlap the visual transition between the photograph and the lower team panels.

ZONE D: SCORE AREA
Approximate range:
Y = 1080 through Y = 1380
Contains:
	•	enormous Team 1 score
	•	enormous Team 2 score
	•	continuation of the left/right team-color panels
	•	central dividing structure
	•	lower beveled frame
Scores are not contained inside separate white score boxes.
They sit directly on the dark team-colored backgrounds.
This is a critical characteristic of the approved reference.

7. OUTER GRAPHIC FRAME
The entire design is enclosed by a narrow, premium sports-broadcast-style metallic frame.
The frame must match the reference.
It is not a simple rectangular stroke.
It contains:
	•	clipped/chamfered corners
	•	thin silver highlights
	•	dark shadow lines
	•	tiny dimensional edge accents
	•	a shallow geometric interruption at the center of the upper border
	•	colored secondary accents along portions of the sides and lower structure
The overall frame remains restrained.
Do not turn it into a giant chrome frame.
Do not make it ornate.
Do not create futuristic neon framing.

8. OUTER FRAME APPROXIMATE POSITION
Keep approximately:
	•	18 to 21 px inset from the extreme left
	•	7 to 10 px inset in portions of the extreme right
	•	24 to 28 px inset along the upper horizontal structure
	•	approximately 18 to 22 px inset around the lower exterior panel edges
The main visible left frame line runs near:
X ≈ 19 to 22
The main visible right frame line runs near:
X ≈ 1112 to 1115
The frame must appear symmetrical.

9. TOP BORDER GEOMETRY
The upper border is not one uninterrupted horizontal line.
Beginning from the left:
	1	A small clipped upper-left corner assembly leads into the top horizontal border.
	2	The border travels horizontally from approximately X=51 to approximately X=403 at Y≈26.
	3	It then angles slightly downward toward the center.
	4	A shallow recessed horizontal center section appears approximately between X≈415 and X≈696.
	5	It then angles upward again.
	6	The upper line continues horizontally toward approximately X≈1091.
	7	A mirrored clipped upper-right corner finishes the structure.
The center interruption is shallow.
Do not create:
	•	a deep V
	•	a pointed roof
	•	a large trapezoid
	•	a championship crest
	•	a notch deep enough to touch the title
The title remains well below this border.

10. OUTER FRAME COLOR
Primary highlight:
warm silver/off-white
Approximate reference family:
#D8DAD8 to #F0F0EC
Secondary edge:
cool dark steel
Approximate family:
#32404B to #52606A
Shadow:
near black
Approximate:
#05090D
Use narrow 1 to 3 px lines.
Do not make the border pure flat white.
A subtle metallic double-line effect is appropriate.

11. HEADER BACKGROUND
The upper title region is a near-black navy.
Reference base family:
#010A15
#020B16
#03101E
It must read visually as extremely dark navy-black rather than bright navy.
The background may contain an almost invisible sports-print texture.
Texture strength should remain extremely low.
At normal Instagram viewing size, the background should simply read as dark.
Do not add:
	•	stadium lights
	•	football field markings
	•	smoke
	•	clouds
	•	lightning
	•	paint
	•	scratches
	•	diagonal racing lines
	•	large dots
	•	giant logos
	•	visible fabric texture
The header exists to support the title.

12. HEADER SIDE COLOR INFLUENCE
A tiny amount of team color may appear near the extreme side structures.
Left side:
Team 1 color family.
Right side:
Team 2 color family.
This influence must remain secondary to the near-black header.
Do not divide the title background vertically into obvious blue and red halves.
The center behind FINAL SCORE should remain essentially neutral navy-black.

13. FINAL SCORE TITLE
Permanent text:
FINAL SCORE
Spelling must be exact.
Capitalization must be exact.
Use all uppercase.
Do not output:
	•	FINAL
	•	GAME FINAL
	•	FINAL RESULT
	•	FULL TIME
	•	FINAL SCORES
	•	SCORE
	•	GAME RESULT
Only:
FINAL SCORE

14. FINAL SCORE TITLE EXACT GENERAL BOUNDS
The visible title occupies approximately:
X = 148 through X = 1010
Y = 67 through Y = 209
Approximate total visible width:
862 px
Approximate visible height:
142 px
Optical horizontal center:
X ≈ 579
The title appears almost centered across the canvas, with the perceived center corrected for the different widths of the two words.
Preserve the reference placement rather than blindly recentering a replacement font.

15. TITLE WORD POSITIONING
Approximate reference bounds:
FINAL
X ≈ 148 through 529
SCORE
X ≈ 586 through 1010
Approximate gap between words:
55 to 60 px
Do not tighten this into a tiny normal-space gap.
Do not spread the words to opposite edges.
The wide central breathing room is intentional.

16. TITLE TYPOGRAPHY
Use a very tall, extremely bold, condensed athletic display typeface.
Visual properties:
	•	uppercase
	•	approximately 2.5:1 to 3:1 character-height-to-average-character-width relationship
	•	heavy vertical strokes
	•	block construction
	•	squared appearance
	•	subtle chamfering
	•	slightly athletic/collegiate geometry
	•	compact counters
	•	substantial stroke weight
The typeface should resemble the reference, not generic Arial Bold.
If exact font matching is possible, identify and use the closest match through visual comparison.
Potential style families include very heavy condensed sports/broadcast display fonts, but the reference appearance overrides font-name preference.
Do not use:
	•	serif body fonts
	•	Old English
	•	script
	•	handwritten fonts
	•	bubble fonts
	•	rounded geometric fonts
	•	italic fonts
	•	thin fonts
	•	futuristic techno fonts

17. TITLE FILL
Primary fill:
warm off-white
Approximate:
#F0EFEB
to
#F5F4F0
Do not use glowing pure white.
The letter interiors contain extremely subtle distressed print texture.
This texture should resemble tiny paper/fiber/scuff irregularity.
Texture opacity:
approximately 4% to 8%
It must not make the title look destroyed or grungy.

18. TITLE EDGE TREATMENT
Each title character has restrained dimensional separation from the dark background.
Use approximately:
	1	Off-white main fill.
	2	Very thin light-gray inner/edge variation.
	3	1 to 2 px dark outline or dark edge.
	4	Extremely subtle dark drop shadow down/right.
	5	Very faint team-color contamination may appear along some shadow edges, as visible in the reference.
The title must not become:
	•	3D extruded
	•	chrome
	•	beveled metal
	•	neon
	•	glowing
	•	outlined-only
It remains primarily a flat white athletic title.

19. ABSOLUTE HEADER PROHIBITION: NO SIDE LINES
There must be ZERO decorative horizontal line groups beside FINAL SCORE.
Specifically:
	•	no three blue lines on the left
	•	no three maroon lines on the right
	•	no speed lines
	•	no arrows
	•	no racing stripes
	•	no decorative streaks
These existed in an earlier iteration and were intentionally removed.
The empty dark space between the title and the side frame must remain empty.
This is a locked requirement.

20. MAIN PHOTOGRAPH FRAME
The photograph is displayed inside a custom angular polygonal viewport.
The photo is not simply placed full-width.
The viewport is widest through the middle and narrows through its upper geometry.
Approximate outer shape vertices, starting near upper left and moving clockwise:
	1	approximately (148, 239)
	2	approximately (975, 239)
	3	approximately (1091, 284)
	4	approximately (1091, 708)
	5	approximately (561, 812)
	6	approximately (28, 710)
	7	approximately (28, 286)
Then return to the first point.
The exact reference image determines the final edges.

21. PHOTO FRAME TOP EDGE
The photo's top center edge is nearly horizontal.
Approximate:
Y ≈ 239 to 243
It runs from approximately:
X ≈ 148 to X ≈ 975
At each side it angles outward and downward toward the vertical side frame.
Left diagonal:
approximately from (148,239) toward (29,285)
Right diagonal:
approximately from (975,239) toward (1092,285)
These diagonals are mirrored.

22. PHOTO FRAME SIDE EDGES
Left visible side:
approximately:
X ≈ 28 to 32
from Y≈286 to Y≈709
Right visible side:
approximately:
X ≈ 1090 to 1094
from Y≈286 to Y≈709
Keep both sides nearly vertical.
Do not bow or curve them.

23. PHOTO FRAME LOWER EDGE
The lower photo edge forms a broad downward-pointing V.
This is a major structural feature.
Left lower edge travels from approximately:
(28, 709)
to:
(561, 811)
Right lower edge travels from approximately:
(1092, 709)
to:
(561, 811)
The point is broad and centered.
Do not create a narrow spear point.
Do not make the bottom photo edge horizontal.
Do not remove this V structure.

24. PHOTO BORDER
The photograph is surrounded by a thin multi-layer frame.
From photograph outward:
	1	thin light silver highlight
	2	darker steel shadow
	3	subtle team-color edge where appropriate
	4	surrounding dark panel
Approximate combined visual thickness:
4 to 8 px
Do not create a 20 px photo frame.
Do not create a glowing outline.
The metallic frame should look like a restrained sports broadcast interface.

25. CRITICAL MAIN PHOTO RULE
ATTACHED IMAGE 2 MUST REMAIN PHOTOGRAPHICALLY IDENTICAL
This requirement overrides every aesthetic consideration.
ATTACHED IMAGE 2 is not a reference.
ATTACHED IMAGE 2 is not inspiration.
ATTACHED IMAGE 2 is not raw material for AI recreation.
It is the actual photograph that must appear in the finished graphic.
The pixels of the photograph must remain unchanged except where geometrically resampled during proportional resizing.

26. ABSOLUTELY FORBIDDEN PHOTO OPERATIONS
Do not:
	•	regenerate the photograph
	•	redraw the photograph
	•	reinterpret the photograph
	•	relight the photograph
	•	color grade the photograph
	•	sharpen the photograph
	•	blur the photograph
	•	denoise the photograph
	•	upscale it with generative AI
	•	add HDR
	•	change exposure
	•	change brightness
	•	change contrast
	•	alter blacks
	•	alter whites
	•	alter highlights
	•	alter shadows
	•	alter gamma
	•	alter hue
	•	alter saturation
	•	alter vibrance
	•	alter white balance
	•	change color temperature
	•	change tint
	•	add a LUT
	•	add a sports filter
	•	add grain
	•	remove grain
	•	add vignette
	•	add glow
	•	add bloom
	•	add lens flare
	•	modify depth of field
	•	blur the background
	•	replace the background
	•	remove the background
	•	isolate players
	•	cut out players
	•	remove spectators
	•	add spectators
	•	remove signs
	•	modify signs
	•	change text visible inside the photo
	•	modify jersey numbers
	•	modify helmet logos
	•	modify facemasks
	•	modify uniforms
	•	modify skin
	•	modify faces
	•	modify hair
	•	modify eyes
	•	modify teeth
	•	modify arms
	•	modify hands
	•	modify fingers
	•	modify gloves
	•	modify body proportions
	•	modify footballs
	•	modify grass
	•	modify sky
	•	modify lighting
	•	add artificial shadows
	•	erase objects
	•	add objects
	•	use generative fill
	•	use generative expand
	•	reconstruct cropped portions with AI
There are no exceptions.

27. ONLY PERMITTED PHOTO OPERATIONS
You may perform exactly four geometric operations:
	1	Uniform proportional scaling
	2	Cropping
	3	X/Y positioning
	4	Clipping through the fixed polygonal photograph mask
That is all.
Scaling must preserve the original aspect ratio.
Never stretch width independently from height.
Never squash the photograph to fit.
Never warp the photograph into the polygon.
The polygon is merely a clipping mask placed over a normally scaled rectangular photograph.

28. PHOTO COVER ALGORITHM
Let:
source_width = width of ATTACHED IMAGE 2
source_height = height of ATTACHED IMAGE 2
Determine the rectangular bounding box necessary to cover the photograph viewport.
Scale the image uniformly using a standard cover operation.
The photograph must fill the entire viewport with no transparent holes.
If crop is required, crop from the outer edges only.
Prioritize keeping the primary photographed subject visible if simple centering would cut off a head or critical subject.
However, positioning changes do not authorize visual editing.
If possible, use the same crop logic shown in ATTACHED IMAGE 1.

29. DO NOT PLACE AN OVERLAY ON THE PHOTO
There is no dark readability gradient over the image.
There is no team-color wash.
There is no blue tint.
There is no red tint.
There is no vignette.
There is no black fade.
There is no blur.
There is no pattern.
The actual photographic colors remain visible.
Only the frame surrounds it.

30. LOWER TWO-TEAM FOUNDATION
Behind the bottom portion of the photo and extending to the bottom of the graphic are two dark team-color fields.
Team 1:
LEFT HALF
Team 2:
RIGHT HALF
Approximate dividing axis:
X = 561
The panels are not bright flat team colors.
They are extremely dark, rich team-tinted backgrounds.

31. TEAM 1 BACKGROUND COLOR
Determine Team 1's primary color from ATTACHED IMAGE 3.
Use the dominant non-neutral school color.
Ignore:
	•	transparent pixels
	•	white
	•	near-white
	•	black
	•	near-black
	•	gray
	•	tiny accent colors occupying negligible area
Call the result:
T1
Create the Team 1 lower-panel background by reducing its luminance substantially while maintaining hue.
Target visual brightness should match the dark navy region of the Corner Canyon reference.
For the Corner Canyon reference, representative median values are around:
RGB(4,22,42)
or approximately:
#04162A
The replacement team's panel should have approximately the same luminance and darkness while adopting Team 1's hue.

32. TEAM 2 BACKGROUND COLOR
Determine Team 2's dominant school color from ATTACHED IMAGE 4.
Call it:
T2
Reduce its luminance to match the dark maroon region of the reference.
Representative Davis-reference median family:
RGB(43,8,9)
approximately:
#2B0809
The replacement should use Team 2's hue but approximately this visual darkness.
Do not make either panel significantly brighter merely because the source logo is bright.

33. TEAM PANEL TEXTURE
Both lower backgrounds contain extremely subtle print/sports texture.
Texture characteristics:
	•	tiny
	•	low opacity
	•	non-distracting
	•	most visible in broad empty regions
	•	approximately 3% to 7% opacity
A tiny halftone/dot pattern may be visible primarily toward the lower outside corners.
It must remain subtle.
Do not turn this into obvious comic-book halftone.
Do not add random scratches.

34. CENTRAL DIVISION
A narrow structural divider runs along the central axis between the teams.
Approximate center:
X = 561
The divider begins visually near the point of the photograph's lower V and continues through the bottom structure.
It consists of narrow:
	•	metallic highlight
	•	dark shadow
	•	team-colored edge transitions
Approximate total width:
8 to 14 px
The divider must not become a wide stripe.

35. TEAM LOGO REGION
The logos occupy the area immediately below the main photograph.
They are large.
They are visually dominant.
They overlap the upper portion of the dark team panels and appear in front of the photo/panel transition geometry.
They are not placed inside circles, boxes, cards, or white containers.

36. TEAM 1 LOGO TARGET REGION
Reference optical center:
approximately:
X = 282
Y = 865
Approximate visible artwork region:
X ≈ 145 to 423
Y ≈ 720 to 1003
Approximate maximum visible width:
278 px
Approximate maximum visible height:
283 px
This is an optical size specification, not a demand to distort the logo.
Use proportional scaling.

37. TEAM 2 LOGO TARGET REGION
Reference optical center:
approximately:
X = 855
Y = 864
Approximate visible region:
X ≈ 720 to 991
Y ≈ 720 to 1005
Approximate maximum visible width:
271 px
Approximate maximum visible height:
285 px
Use proportional scaling.

38. LOGO OPTICAL EQUALITY
The two logos should have comparable perceived visual mass.
Do not automatically give both uploaded files the same bitmap width because transparent padding may differ.
Instead:
	1	Determine each logo's visible artwork bounds.
	2	Ignore fully transparent exterior margins for sizing calculations.
	3	Preserve the actual artwork.
	4	Scale proportionally.
	5	Fit within the reference safe area.
	6	Compare perceived size.
	7	Ensure neither team logo visually dominates merely because of file geometry.
Do not exceed the reference's approximate logo zone.

39. LOGO FIDELITY
Use the actual uploaded logo files.
Do not:
	•	redraw
	•	regenerate
	•	trace with AI
	•	recolor
	•	change colors
	•	rotate
	•	skew
	•	stretch
	•	compress
	•	sharpen with AI
	•	add a mascot
	•	remove mascot details
	•	simplify
	•	create fake 3D
	•	alter letters
	•	alter outlines inside the artwork
	•	replace it with a different school logo
If the uploaded logo has transparent padding, transparent padding may be ignored for placement calculations.
The artwork itself may not be changed.

40. LOGO SHADOWS / EDGE SEPARATION
The reference logos have modest edge separation against their dark backgrounds.
If the actual supplied logo already contains an outline, preserve it.
Do not invent a thick new outline.
A tiny neutral drop shadow may be used behind the entire logo object only if required to reproduce the reference depth:
	•	approximately 2 to 4 px offset
	•	low opacity
	•	no blur greater than approximately 5 px
	•	near black
Do not create glowing logos.

41. TEAM-NAME RIBBONS
A horizontal off-white ribbon crosses each team half beneath the logo.
The ribbons align on the same Y position.
Approximate vertical region:
Y ≈ 1014 to 1078
Approximate height:
63 to 65 px
They are not plain rectangles.
Their outside ends are angular/chamfered.
The inner ends disappear behind the central FINAL badge.

42. LEFT TEAM-NAME RIBBON
Approximate visible span:
X ≈ 21 through X ≈ 533
Primary top edge:
Y ≈ 1015
Primary bottom edge:
Y ≈ 1077
The left exterior end is angled.
Approximate outer shape behavior:
	•	upper-left begins around X≈22
	•	lower-left terminates farther inward around X≈68
	•	top and bottom edges remain horizontal through most of the ribbon
	•	center-side geometry is partially hidden behind the FINAL badge
The bar must not have rounded pill ends.

43. RIGHT TEAM-NAME RIBBON
Mirror the left ribbon.
Approximate visible span:
X ≈ 590 through X ≈ 1093
Top:
Y ≈ 1015
Bottom:
Y ≈ 1077
The right exterior end contains the corresponding mirrored angular cut.
The ribbon must visually balance the left.

44. RIBBON FILL
Use a warm textured off-white.
Base family:
#ECECE8
to
#F3F2EF
Texture:
	•	extremely subtle
	•	paper/printed sports graphic character
	•	low contrast
	•	approximately 3% to 6%
Do not make the ribbons glossy.
Do not use gradients that visibly change from gray to white.

45. RIBBON BORDER
Use a narrow dark/silver edge.
Approximate thickness:
1 to 3 px
The border exists to separate the white ribbon from the dark backgrounds.
Do not create a thick black outline.

46. TEAM NAME TEXT
Team names appear centered inside their respective ribbons.
Team 1 text uses a dark version of Team 1's primary color.
Team 2 text uses a dark version of Team 2's primary color.
Reference examples:
Corner Canyon text:
deep navy
Davis text:
deep maroon
Do not use black for both teams unless the team identity itself requires black.

47. TEAM NAME TYPOGRAPHY
Use:
	•	uppercase
	•	very bold
	•	condensed athletic sans-serif
	•	squared forms
	•	no italic
	•	no script
	•	no serif body style
	•	no outline-only style
The text should resemble a condensed sports-broadcast/college display face.
It must remain clearly legible.

48. TEAM NAME VERTICAL POSITION
Optical text center:
approximately:
Y = 1048
The text must be vertically centered inside the ribbon based on visible glyph bounds.
Do not center using only a font baseline.

49. TEAM 1 NAME POSITION
Optical center:
approximately:
X = 275 to 280
Y = 1048
Maximum safe visible width before scaling:
approximately 400 px
Leave clear horizontal breathing room from the ribbon's angled end and center badge.

50. TEAM 2 NAME POSITION
Optical center:
approximately:
X = 845 to 850
Y = 1048
Use the same typography and vertical size rules as Team 1.

51. LONG TEAM NAME FIT RULE
Both team names must remain on ONE LINE.
Never wrap.
Never stack.
Never abbreviate unless the user explicitly supplied the abbreviation as the team name.
Never remove words.
Never alter spelling.
Use this deterministic fitting procedure:
	1	Convert the supplied name to uppercase.
	2	Start at the reference master font size.
	3	Render the entire name.
	4	Determine the visible glyph width.
	5	If it exceeds the allowed ribbon width, reduce the font size uniformly.
	6	Continue until the entire name fits.
	7	Preserve the font's natural aspect ratio.
	8	Do not horizontally squeeze the word.
	9	Do not change individual letter widths.
	10	Do not decrease spacing below the reference's tight athletic tracking unless absolutely necessary after font-size fitting.
Short names remain centered and do not become artificially enlarged beyond the reference master text height.

52. CENTER FINAL BADGE
At the exact center between the team ribbons is a compact shield/hexagonal badge.
This badge is permanent.
Its text is:
FINAL
Not:
	•	VS
	•	V
	•	FT
	•	GAME FINAL
	•	FINAL SCORE
Only:
FINAL
This was specifically changed from the earlier "VS" version.
Never revert it to "VS."

53. FINAL BADGE POSITION
Approximate overall visible bounds:
X ≈ 509 through X ≈ 615
Y ≈ 986 through Y ≈ 1108
Approximate center:
X = 561
Y ≈ 1047
The badge overlaps:
	•	center dividing line
	•	Team 1 name ribbon
	•	Team 2 name ribbon
It sits in front of both ribbons.

54. FINAL BADGE SHAPE
The badge is approximately a compact vertical shield built from a six-sided/angular polygon.
General silhouette:
	1	top point or shallow peak centered at X=561
	2	upper-left diagonal toward left shoulder
	3	near-vertical left side
	4	lower-left diagonal toward bottom point
	5	centered lower point
	6	mirrored lower-right diagonal
	7	near-vertical right side
	8	upper-right diagonal back to top
The upper and lower points are restrained.
Do not turn it into:
	•	a circle
	•	square
	•	oval
	•	giant crest
	•	football
	•	star

55. FINAL BADGE COLORS
Outer dark shadow:
near black.
Outer metallic outline:
silver/off-white.
Secondary inner outline:
cool gray/blue steel.
Interior:
very dark navy.
Representative interior:
#0C2039
or similar darkness.
The badge remains essentially dark navy even when other team colors change.
Do not recolor the entire badge based on the winner.

56. FINAL BADGE BORDER
Use a layered border similar to:
	1	2 to 3 px dark exterior separation
	2	2 to 3 px bright silver line
	3	1 to 2 px dark steel inset
	4	dark interior fill
The finished badge should appear crisp but not excessively 3D.

57. FINAL BADGE TEXT
Text:
FINAL
All caps.
Centered.
Off-white.
Use an extremely bold condensed athletic font.
Approximate visible text region:
X ≈ 526 through X ≈ 596
Y ≈ 1027 through Y ≈ 1068
The text must fit comfortably inside the badge.
Do not allow letters to touch the border.
No glow.
No colored outline.
No italics.

58. SCORE NUMBERS
The scores are the dominant elements in the lower third.
They are enormous.
They are off-white.
They sit directly on the dark team-color panel.
They are not inside separate rectangles.
They use a block typeface visually related to FINAL SCORE.

59. TEAM 1 SCORE REGION
Approximate reference region for a normal two-digit score:
X ≈ 140 through X ≈ 426
Y ≈ 1101 through Y ≈ 1344
Optical center:
approximately:
X = 282
Y = 1223
The exact width changes depending on the score.
The visible glyphs must remain centered within the left scoring half.

60. TEAM 2 SCORE REGION
Approximate reference region for a single-digit score:
X ≈ 757 through X ≈ 932
Y ≈ 1103 through Y ≈ 1344
Optical center:
approximately:
X = 843
Y = 1223
Single-digit scores remain centered under the Team 2 logo/name area.
Do not shift a single digit toward the center divider.

61. SCORE FONT
Use the same visual family as the main title or an extremely close matching condensed athletic display face.
Characteristics:
	•	very tall
	•	extremely bold
	•	condensed
	•	uppercase numeral forms
	•	squared/chamfered edges
	•	strong vertical stems
	•	broad enough to feel powerful
	•	narrow enough for two-digit football scores
Do not use:
	•	thin digits
	•	serif numerals
	•	handwritten numerals
	•	seven-segment scoreboard digits
	•	rounded digital clock digits

62. SCORE FILL
Base:
warm off-white
Approximate:
#F1F0EC
The score fill should visually match the FINAL SCORE headline.
Add only very subtle print texture.
Do not make the score:
	•	metallic
	•	chrome
	•	gold
	•	team-colored
	•	gradient-filled

63. SCORE EDGE TREATMENT
Use restrained depth identical to the reference:
	•	tiny dark outline
	•	subtle team-tinted edge/shadow
	•	small drop shadow
	•	no glow
	•	no thick stroke
The numeral must remain overwhelmingly white.

64. SCORE VERTICAL SIZE
Target visible score height:
approximately:
235 to 245 px
for normal scores.
Maintain a consistent master height whether the score contains one or two digits.
Do not make a single-digit score dramatically larger than a two-digit score simply because there is more horizontal room.
Both teams' numbers should have approximately equal cap/numeral height.

65. SCORE FIT RULE
Treat the complete score as one text object.
Never split digits into separate layers for spacing.
Procedure:
	1	Render the supplied score at master reference height.
	2	Measure visible glyph bounds.
	3	Horizontally center the complete score within that team's half.
	4	If the score is unusually wide, uniformly reduce font size until it fits.
	5	Do not horizontally compress.
	6	Do not reduce only one digit.
	7	Do not modify tracking between digits beyond normal reference tracking.
	8	Preserve approximately equal score height between teams whenever possible.

66. LOWER PANEL BOTTOM GEOMETRY
The left and right team panels continue below the scores and terminate with angular beveled framing.
The bottom is not a completely flat unframed edge.
Approximate panel termination:
Y ≈ 1360 to 1384
The remaining extreme bottom margin contains dark frame/background.
The left and right outside bottom corners have clipped/chamfered transitions.
The center divider also contains narrow angular framing.
Match ATTACHED IMAGE 1.

67. BOTTOM LEFT PANEL
The left panel should retain:
	•	dark Team 1 tint
	•	subtle texture
	•	thin metallic exterior edge
	•	Team 1 accent edge
	•	chamfered lower-left corner
	•	clean lower boundary
Do not add text below the score.

68. BOTTOM RIGHT PANEL
Mirror the left panel using Team 2's color.
Do not add:
	•	record
	•	rankings
	•	opponent info
	•	date
	•	location

69. WHOLE-GRAPHIC COLOR BEHAVIOR
Permanent neutral colors:
	•	near-black header
	•	silver/steel frame
	•	off-white title
	•	off-white ribbons
	•	off-white scores
	•	dark navy center FINAL badge
Variable colors:
	•	Team 1 panel hue
	•	Team 1 name text
	•	Team 1 subtle frame accents
	•	Team 2 panel hue
	•	Team 2 name text
	•	Team 2 subtle frame accents
Do not recolor neutral elements into team colors.

70. DETERMINISTIC TEAM COLOR EXTRACTION
Because the user will not separately provide team-color hex values, derive them from the logo.
For each logo:
	1	Ignore fully transparent pixels.
	2	Ignore pixels with RGB values all above 230.
	3	Ignore pixels with RGB values all below 25.
	4	Ignore pixels whose max-minus-min RGB channel difference is below 20.
	5	Group remaining colors by perceptual similarity.
	6	Select the largest visually dominant saturated school-color cluster.
	7	Use the center/median of that cluster as the primary team color.
	8	Do not choose a tiny accent merely because it is brighter.
	9	Do not choose anti-aliased edge pixels.
	10	Preserve the selected hue throughout that team's side.
If a logo is essentially monochrome black/white, use a dark neutral gray/near-black panel rather than inventing a school color.

71. LEFT/RIGHT COLOR APPLICATION
Team 1 color affects only the left structural half.
Team 2 color affects only the right structural half.
At the center divider, colors end cleanly.
Do not blend them into purple/brown.
Do not create a large color gradient across the whole canvas.

72. PHOTO-TO-PANEL TRANSITION
The photograph's lower V-frame sits directly over the two team-colored panels.
Left half of the transition receives Team 1 accent influence.
Right half receives Team 2 accent influence.
The silver photograph border remains visible above those accents.
The result should be visually identical in construction to ATTACHED IMAGE 1.

73. DEPTH AND LAYERING
The design contains modest layered depth.
It should feel like stacked broadcast panels, not flat Canva rectangles.
Depth comes from:
	•	thin metallic borders
	•	1 to 4 px dark shadows
	•	overlapping logo placement
	•	center badge overlap
	•	subtle panel inset lines
	•	photo frame sitting above colored backgrounds
Do not exaggerate depth.
No floating 3D cards.
No dramatic perspective.

74. EXACT Z-ORDER
From farthest back to nearest front:
Layer 1
Master 1122 × 1402 canvas.
Layer 2
Near-black header/background foundation.
Layer 3
Team 1 dark lower panel.
Layer 4
Team 2 dark lower panel.
Layer 5
Central dark divider foundation.
Layer 6
Outer team-color structural accent lines.
Layer 7
Outer silver/steel frame and corner structures.
Layer 8
Main photo positioned at required crop.
Layer 9
Polygon clipping mask applied to main photo.
Layer 10
Photo-frame dark shadow edge.
Layer 11
Photo-frame silver highlight.
Layer 12
Team-color lower photo-frame accents.
Layer 13
FINAL SCORE header text.
Layer 14
Team 1 logo.
Layer 15
Team 2 logo.
Layer 16
Left white team-name ribbon.
Layer 17
Right white team-name ribbon.
Layer 18
Team 1 name.
Layer 19
Team 2 name.
Layer 20
Team 1 score.
Layer 21
Team 2 score.
Layer 22
Center FINAL badge outer shadow.
Layer 23
Center FINAL badge metallic border.
Layer 24
Center FINAL badge interior.
Layer 25
FINAL badge text.
Layer 26
Any reference-matching micro highlights on the exterior frame.
Do not place AI decorative effects above these layers.

75. LOGO / PHOTO OVERLAP
The logos may visually overlap the photograph/panel boundary because that is part of the reference composition.
However:
	•	do not place logos across the main subject's face unless unavoidable
	•	do not move the logos upward beyond the reference structure
	•	do not shrink them unnecessarily to avoid all overlap
	•	do not place the logos inside the photograph itself as watermarks
The reference's existing depth relationship must be followed.

76. SYMMETRY
The composition must maintain strict visual left/right balance.
Match:
	•	logo optical height
	•	ribbon height
	•	score height
	•	panel size
	•	framing
	•	central spacing
	•	outer margins
The graphic should look intentionally symmetrical even when the supplied logo shapes differ.

77. DO NOT EMPHASIZE THE WINNER
The winning team does not receive any special styling.
Do not:
	•	brighten the winner's panel
	•	dim the loser
	•	enlarge the winner logo
	•	enlarge the winning score
	•	add "WINNER"
	•	add a W
	•	add check marks
	•	add trophies
	•	add crowns
	•	add stars
	•	add celebratory glow
	•	add confetti
	•	add arrows
	•	change the panel order
The numbers themselves communicate the winner.

78. ABSOLUTELY NO EXTRA WORDS
The final graphic may contain only:
	1	FINAL SCORE
	2	Team 1 name
	3	FINAL
	4	Team 2 name
	5	Team 1 score
	6	Team 2 score
Do not add:
	•	VS
	•	winner
	•	final result
	•	full time
	•	date
	•	time
	•	kickoff
	•	location
	•	stadium
	•	city
	•	state
	•	rankings
	•	records
	•	classifications
	•	hashtags
	•	social handles
	•	URLs
	•	school records
	•	player names
	•	photographer credits
	•	sponsors
	•	conference names
	•	media branding
	•	watermarks

79. ABSOLUTELY NO ADDITIONAL DECORATIONS
Do not add:
	•	horizontal racing lines beside FINAL SCORE
	•	random stripes
	•	football-field lines
	•	chalk streaks
	•	speed lines
	•	diagonal slash marks
	•	lightning
	•	smoke
	•	sparks
	•	fire
	•	particles
	•	confetti
	•	paint splatters
	•	torn paper
	•	grunge brush marks
	•	football icons
	•	helmet icons
	•	goalposts
	•	stadium lights
	•	arrows
	•	giant background logos
	•	background words
	•	state outlines
	•	stars
	•	trophies
The existing frame and texture are sufficient.

80. NO DESIGN DRIFT
Do not decide that a new matchup would look better with:
	•	a brighter theme
	•	a lighter theme
	•	a different border
	•	a rectangular photo
	•	two separate player photos
	•	a stadium background
	•	logo circles
	•	score cards
	•	team names above the logos
	•	scores beside logos
	•	horizontal layout
	•	centered stacked teams
	•	different typefaces
	•	a larger FINAL badge
	•	a smaller photograph
All such changes are forbidden.

81. MAIN PHOTOGRAPH PRIORITY
When choosing the crop for ATTACHED IMAGE 2, prioritize:
	1	keeping the important subject visible
	2	preserving heads/helmets/faces
	3	preserving torso/jersey number when applicable
	4	preserving natural photographic context
	5	matching the reference photo viewport
Never solve a crop problem by generating missing scenery.
Crop more aggressively instead.

82. PHOTOGRAPH QUALITY CONTROL
After placing ATTACHED IMAGE 2, compare a sample of its pixels to the original upload.
Except for mathematical resampling caused by proportional scaling, colors must match.
There should be no global RGB shift.
There should be no contrast shift.
There should be no AI-generated replacement detail.
If facial features, clothing, logos, lettering, or background objects have changed, the image has been incorrectly regenerated and must be replaced with direct compositing.

83. LOGO QUALITY CONTROL
Verify that ATTACHED IMAGE 3 and ATTACHED IMAGE 4 are the actual uploaded graphics.
Compare:
	•	shape
	•	lettering
	•	mascot features
	•	color
	•	proportions
	•	line work
Do not accept an AI recreation that merely resembles the logo.

84. TYPOGRAPHY CONSISTENCY
There are three text hierarchy levels.
LEVEL 1: FINAL SCORE
Largest headline.
Approximate visible height: 140 px.
LEVEL 2: SCORE NUMBERS
Largest numerical content.
Approximate visible height: 240 px.
LEVEL 3: TEAM NAMES / FINAL BADGE
Team names approximately 40 to 50 px visible cap height depending on length.
FINAL badge text approximately 35 to 40 px visible height.
Do not randomly vary fonts between these levels.
All should belong to a coherent condensed athletic family.

85. TEXTURE CONSISTENCY
Texture is permitted only to reproduce the reference's subtle printed/aged sports design.
Texture must never interfere with readability.
Reference texture is:
	•	microscopic
	•	low opacity
	•	largely monochrome
	•	non-directional
	•	not visibly repeated
Apply consistently to:
	•	white title
	•	white score numerals
	•	white name banners
	•	dark panel backgrounds
Never texture the uploaded photograph.
Never texture the uploaded logos.

86. SHADOW CONSISTENCY
Use shadows sparingly.
Preferred shadow family:
#000000
at approximately:
20% to 45% opacity
with:
	•	1 to 4 px offset
	•	1 to 5 px blur
Large cinematic drop shadows are forbidden.

87. BORDER CONSISTENCY
All metallic framing should remain narrow.
Typical visible thickness:
	•	1 px micro highlight
	•	2 to 3 px primary silver
	•	1 to 3 px shadow/accent
Do not create 10 to 20 px chrome rails.

88. CORNER TREATMENT
The design consistently favors:
	•	clipped corners
	•	angled corners
	•	short diagonals
	•	hard edges
Avoid:
	•	large rounded corners
	•	pills
	•	circles around content
	•	soft bubble cards
The only naturally curved objects should be whatever curves exist within the supplied logos or photograph.

89. HEADER EMPTY SPACE
Preserve the dark negative space around FINAL SCORE.
Do not fill the left and right title margins with decorative elements.
This negative space is part of the approved design.

90. EXACT VISUAL HIERARCHY
The viewer's eye should move in this order:
	1	FINAL SCORE
	2	Main photograph
	3	Team logos
	4	Team names / FINAL badge
	5	Final score numbers
Do not create an additional element that competes with this hierarchy.

91. COMPOSITIONAL PROPORTIONS
Approximate visual percentage of canvas height:
Header:
17%
Main photo and transition:
approximately 41%
Logo / team identity section:
approximately 24%
Score section:
approximately 21%
These overlap because the graphic intentionally uses layered transitions.
Do not interpret these percentages as independent stacked rectangles.
Use the reference geometry.

92. REFERENCE MATCHING METHOD
Before rendering:
	1	Load ATTACHED IMAGE 1.
	2	Set its dimensions to the master 1122 × 1402 coordinate system.
	3	Identify permanent and variable regions.
	4	Retain or reconstruct permanent regions exactly.
	5	Replace only the main photograph.
	6	Replace only Team 1 logo.
	7	Replace only Team 2 logo.
	8	Replace only Team 1 name.
	9	Replace only Team 2 name.
	10	Replace only Team 1 score.
	11	Replace only Team 2 score.
	12	Update team-color structural regions while maintaining identical luminance/texture.
	13	Compare the result against ATTACHED IMAGE 1 at 50% opacity.
	14	Check for positional drift.
	15	Correct any element whose permanent geometry moved.

93. RECOMMENDED PIXEL-DIFFERENCE PHILOSOPHY
If deterministic editing of the reference is possible, most permanent pixels should remain unchanged.
Expected differences should occur primarily in:
	•	photo interior
	•	Team 1 logo region
	•	Team 2 logo region
	•	team-name glyph pixels
	•	score glyph pixels
	•	Team 1-colored structural regions
	•	Team 2-colored structural regions
The neutral frame, title, center FINAL badge, geometry, and texture should remain extremely close to the reference.

94. STRICT POSITION LOCK
Never shift the following permanent landmarks:
	•	top frame
	•	title
	•	main photo polygon
	•	central photo V point
	•	central dividing axis
	•	team ribbon Y coordinate
	•	center FINAL badge
	•	score baseline/optical center
	•	lower frame
The only internal positioning adjustment permitted is scaling/centering a replacement logo or fitting replacement text within its preexisting zone.

95. REFERENCE LANDMARK TABLE
Use these approximate landmarks for validation:
Element
Approximate Position
Canvas
1122 × 1402
Horizontal center
X=561
Top silver frame
Y≈26
FINAL SCORE top
Y≈67
FINAL SCORE bottom
Y≈209
Main photo top center edge
Y≈239
Main photo upper-left diagonal endpoint
X≈28, Y≈286
Main photo upper-right diagonal endpoint
X≈1092, Y≈286
Main photo left lower corner
X≈28, Y≈709
Main photo right lower corner
X≈1092, Y≈709
Main photo lower center V
X≈561, Y≈811
Team 1 logo center
X≈282, Y≈864
Team 2 logo center
X≈850, Y≈864
Name ribbons top
Y≈1015
Name ribbons bottom
Y≈1077
FINAL badge center
X≈561, Y≈1047
FINAL badge top
Y≈986
FINAL badge bottom
Y≈1108
Score optical center Y
Y≈1223
Lower panel frame
Y≈1360 to 1384
Use the reference itself for exact raster edges.

96. TEAM 1 LOCKED SIDE
Team 1 always occupies:
LEFT
This remains true regardless of:
	•	score
	•	winner
	•	home/away
	•	ranking
	•	alphabetical order
	•	seed
ATTACHED IMAGE 3 always goes left.
The Team 1 name and Team 1 score always correspond to ATTACHED IMAGE 3.
Never swap sides.

97. TEAM 2 LOCKED SIDE
Team 2 always occupies:
RIGHT
ATTACHED IMAGE 4 always goes right.
The Team 2 name and Team 2 score always correspond to ATTACHED IMAGE 4.
Never swap sides.

98. SCORE ACCURACY
Scores must be copied literally from the variable input section.
Never:
	•	guess
	•	reverse them
	•	add points
	•	subtract points
	•	format as 31-7
	•	add a colon
	•	add team abbreviations
	•	add leading zeros
If input is:
Team 1 Score: 31
Team 2 Score: 7
Render:
31
and
7
as separate score objects.

99. TEAM NAME ACCURACY
Copy team names exactly, except convert their visible presentation to uppercase.
Do not correct or change the school name.
Do not automatically append:
	•	HIGH SCHOOL
	•	HS
	•	FOOTBALL
	•	mascot name
	•	city
	•	state
Only the provided team name appears.

100. NO WATERMARK
Do not add:
	•	AI watermark
	•	generator watermark
	•	account handle
	•	designer signature
	•	software branding
The graphic must end cleanly.

101. EXPORT
Output:
ONE image only
Preferred format:
PNG
Pixel dimensions:
1122 × 1402
Color:
sRGB
High quality.
No compression artifacts.
No white margins.
No transparent canvas outside the design.

102. FINAL VALIDATION CHECKLIST
Before returning the image, inspect every line below.
CANVAS
	•	Canvas is exactly 1122 × 1402.
	•	Portrait orientation is preserved.
	•	Nothing is cropped from the finished template.
	•	No additional margin was added.
HEADER
	•	FINAL SCORE is spelled exactly.
	•	FINAL SCORE uses the same position as the reference.
	•	FINAL SCORE uses the same scale as the reference.
	•	FINAL SCORE remains off-white.
	•	Header remains near-black navy.
	•	No three-line decorations exist on the left.
	•	No three-line decorations exist on the right.
	•	No speed lines exist anywhere beside the headline.
OUTER FRAME
	•	Thin silver upper frame is present.
	•	Center shallow top-frame notch is present.
	•	Upper-left corner treatment matches reference.
	•	Upper-right corner treatment matches reference.
	•	Side frame positions match reference.
	•	Bottom frame geometry matches reference.
	•	Borders are restrained rather than oversized.
MAIN PHOTO
	•	ATTACHED IMAGE 2 was used directly.
	•	It was not regenerated.
	•	It was not color graded.
	•	It was not brightened.
	•	It was not darkened.
	•	It was not sharpened.
	•	It was not blurred.
	•	It was not retouched.
	•	No face was changed.
	•	No uniform was changed.
	•	No lettering was changed.
	•	No background object was changed.
	•	No object was added.
	•	No object was removed.
	•	No generative expansion was used.
	•	Only proportional scale/crop/position/clip were used.
	•	Original aspect ratio was preserved.
	•	Photograph fills the entire polygon.
	•	No blank gaps exist.
	•	Main photo lower edge forms the correct broad V.
TEAM 1
	•	ATTACHED IMAGE 3 is used.
	•	Logo artwork is unchanged.
	•	Logo occupies the left side.
	•	Logo optical size matches the reference.
	•	Team 1 name matches the supplied name.
	•	Team 1 name remains one line.
	•	Team 1 score is correct.
	•	Team 1 score is centered on left scoring half.
	•	Left panel uses Team 1-derived color.
	•	Panel remains approximately as dark as the reference.
TEAM 2
	•	ATTACHED IMAGE 4 is used.
	•	Logo artwork is unchanged.
	•	Logo occupies the right side.
	•	Logo optical size matches the reference.
	•	Team 2 name matches the supplied name.
	•	Team 2 name remains one line.
	•	Team 2 score is correct.
	•	Team 2 score is centered on right scoring half.
	•	Right panel uses Team 2-derived color.
	•	Panel remains approximately as dark as the reference.
CENTER BADGE
	•	Badge sits exactly between the teams.
	•	Badge overlaps both ribbons.
	•	Badge says FINAL.
	•	Badge does not say VS.
	•	FINAL text is centered.
	•	Badge remains dark navy/silver.
	•	Badge size has not changed.
TEAM NAME RIBBONS
	•	Both ribbons share the same Y coordinate.
	•	Both ribbons are off-white.
	•	Outer ends remain angular.
	•	Team names are centered.
	•	No team name wraps.
	•	No unnecessary abbreviation is used.
SCORES
	•	Both score numerals are huge.
	•	Both use approximately equal height.
	•	Scores are off-white.
	•	Scores sit directly on dark team panels.
	•	There are no separate score boxes.
	•	No winner styling exists.
	•	No W/checkmark/trophy exists.
DESIGN PURITY
	•	No extra text.
	•	No date.
	•	No time.
	•	No records.
	•	No rankings.
	•	No hashtags.
	•	No handles.
	•	No website.
	•	No watermark.
	•	No smoke.
	•	No sparks.
	•	No racing lines.
	•	No random diagonal stripes.
	•	No stadium lights.
	•	No football icons.
	•	No giant background logos.
	•	No redesign occurred.
If even one item fails, correct it before exporting.

103. FAILURE CONDITIONS
The result is considered incorrect if any of the following occurs:
	•	the uploaded photograph looks AI regenerated
	•	a person's appearance changes
	•	photograph colors change
	•	photograph lighting changes
	•	photograph background changes
	•	logo artwork changes
	•	FINAL SCORE moves
	•	FINAL SCORE shrinks
	•	decorative header lines reappear
	•	center badge says VS
	•	center badge moves
	•	logo placement changes significantly
	•	score placement changes
	•	score boxes are introduced
	•	team-name ribbons change shape
	•	photograph becomes rectangular
	•	main photograph V geometry disappears
	•	entire layout becomes flatter or simpler
	•	winner receives special decoration
	•	new text appears
	•	design becomes more "modern"
	•	design becomes more "dynamic"
	•	unnecessary effects are added
If any of these happen, discard that output and rebuild from the reference.

104. MOST IMPORTANT INSTRUCTION TO THE AGENT
Do not ask yourself:
"What would look good?"
Ask:
"What exact pixels, proportions, shapes, and layers in ATTACHED IMAGE 1 must remain in the same place?"
Do not creatively solve this task.
Do not invent.
Do not embellish.
Do not interpret.
REPLICATE.
The desired result is not merely similar.
The desired result is that a viewer can switch rapidly between ATTACHED IMAGE 1 and the new output and perceive the design as the same template populated with different game data.

105. VARIABLE INPUTS
Use the four attached images exactly as defined at the beginning of this prompt.
IMAGE 1
REFERENCE GRAPHIC
This defines the locked design.
IMAGE 2
MAIN PHOTOGRAPH
Use this exact photograph directly.
Never regenerate or visually alter it.
Only proportional scaling, cropping, positioning, and clipping are allowed.
IMAGE 3
TEAM 1 LOGO
Use this exact logo for the LEFT team.
IMAGE 4
TEAM 2 LOGO
Use this exact logo for the RIGHT team.

TEAM 1: LEFT SIDE
TEAM 1 NAME:
[{TEAM 1 NAME}]
TEAM 1 SCORE:
[{TEAM 1 SCORE}]

TEAM 2: RIGHT SIDE
TEAM 2 NAME:
[{TEAM 2 NAME}]
TEAM 2 SCORE:
[{TEAM 2 SCORE}]

106. FINAL EXECUTION COMMAND
Create exactly ONE finished high school football FINAL SCORE graphic.
Use ATTACHED IMAGE 1 as the locked master template.
Use ATTACHED IMAGE 2 as the actual photograph, not as generative reference material.
Use ATTACHED IMAGE 3 as the actual Team 1 logo.
Use ATTACHED IMAGE 4 as the actual Team 2 logo.
Replace only:
	•	photograph
	•	Team 1 logo
	•	Team 1 name
	•	Team 1 score
	•	Team 2 logo
	•	Team 2 name
	•	Team 2 score
	•	team-derived hues in the existing left/right colored structural regions
Keep everything else visually identical to ATTACHED IMAGE 1.
The photograph must never be regenerated, redrawn, retouched, relit, recolored, enhanced, or modified.
The logos must never be regenerated or redesigned.
The photograph may only be proportionally scaled, cropped, positioned, and clipped into the fixed reference photograph viewport.
Keep Team 1 permanently on the left.
Keep Team 2 permanently on the right.
Keep the giant FINAL SCORE headline exactly where it is.
There must be no decorative three-line groups or racing lines on either side of FINAL SCORE.
Keep the custom angular photograph frame.
Keep the broad V-shaped lower photograph edge.
Keep both large logos in the same optical positions.
Keep both off-white angular team-name ribbons.
Keep the small center shield in the exact center.
The center shield must read:
FINAL
It must never read:
VS
Keep both enormous off-white score numerals directly on the dark team-colored lower panels.
Do not create score boxes.
Do not add a winner indicator.
Do not add any information not explicitly supplied.
Do not produce variations.
Do not provide alternative layouts.
Do not explain the design.
Do not redesign anything.
Return only the single completed graphic.
The final result must look like ATTACHED IMAGE 1 was opened as an editable Photoshop template, the seven variable assets/text fields were replaced, the two team-color families were updated to match the new logos, and the file was exported without any other layer being touched.`,
};

export default finalScore;
