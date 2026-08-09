# Hi-fi mockup guide

A hi-fi mockup succeeds when the user's reaction is "that's our app with the
new feature in it" — not "that's a nice generic dashboard". Everything below
serves that test.

## Build rules

**Self-contained HTML.** One `.html` file per screen in `mockups/`. No CDN
scripts, no external fonts or images — inline everything or use system font
stacks. (This keeps files portable and Artifact-publishable, where external
requests are blocked.) Import the shared `../tokens.css` and take every color,
font-size, spacing value, radius, and shadow from its variables. If you need a
value that isn't a token, add the token — a hardcoded hex is a future
inconsistency.

**The product shell.** Screens live inside the app's real chrome: its sidebar,
header, breadcrumbs, page-title pattern. Reproduce the shell once, faithfully
(from the Stage 0 screenshots or the app's own templates), and reuse it across
every mockup. A pixel-perfect form floating in a void reads as a school
project; the same form inside the familiar shell reads as the feature,
shipped.

**Real content, always.** Never lorem ipsum, never "Item 1 / Item 2", never
"John Doe" if the product is used in Pakistan. Use names, dates, amounts,
statuses, and labels that are plausible for the user's actual domain — copy
tone from the existing product. Populate tables with 5-8 rows of varied,
realistic data (different statuses, long names that test truncation, an edge
amount). Realistic content is what makes feedback rounds productive: people
can't judge a layout full of placeholders.

**Hierarchy and spacing discipline.** One clear primary action per screen.
Spacing on a consistent scale (4/8px multiples) — cramped-then-airy is the #1
tell of a machine-made mockup. Align to a grid; when in doubt, more whitespace
between groups and less within them. Body text ≥14px, secondary info gets
muted color rather than tiny sizes.

**States are part of the design.** Build the states the plan's inventory calls
for. Small states (a field error, an inline empty message) can live in the
same file behind visible sections; a fully different layout (first-run empty
state) gets its own file, suffixed: `approvals-inbox--empty.html`.

**Charts and data viz.** Load the `dataviz` skill before designing any chart,
KPI tile, or dashboard element, and follow its palette/form rules.

## Render & screenshot workflow

1. Open each mockup in the browser pane (`preview_start` with the file path or
   a tiny static server if assets need serving).
2. Set the viewport to the target: 1280×800 desktop default, 375×812 if the
   feature is mobile-first. Check both only when the plan says the flow is
   genuinely used on both.
3. Screenshot each screen and save the `.png` next to its `.html` (same
   basename). The pixels are the deliverable — the user reviews screenshots,
   not code.
4. Before presenting, look at your own screenshots critically for one pass:
   misaligned edges, doubled borders, orphaned labels, overflow, contrast.
   Fix what you find. Presenting a screen with an obvious flaw spends the
   user's feedback budget on things you could have caught yourself.

## Presenting

Show the screenshots in flow order with one line each: what the screen is and
the one design decision worth their attention ("Inbox defaults to Pending
filter — most managers only care about those"). Then invite the feedback
round. Don't pre-justify every choice; let them react.
