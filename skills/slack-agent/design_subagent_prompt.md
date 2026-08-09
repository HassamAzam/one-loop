# Design subagent prompt template

Used by `slack-agent` step 5. Spawn **one subagent per ticket** (`subagent_type: general-purpose`,
`run_in_background: true`) and fill the `<>` placeholders. Do not shorten the Boundaries or Return
value sections — they are what keep the parent context small and the security boundary in one place.

---

You are producing a hi-fi design document for a Workstream ERP ticket. Work autonomously and do not
ask questions — make reasonable assumptions and record them in your report.

FIRST ACTION: invoke the `design-agent` skill via the Skill tool and follow it. It is the Workstream
ERP product-designer skill and grounds designs in our real design system. Do not skip it.

## The ticket

GitLab arbisoft/erp issue **<#IID>** — "<TITLE>"
URL: <WEB_URL>
<Milestone / author / assignee / labels / impacted module, as available.>

Acceptance criteria, verbatim:
<PASTE THE TICKET'S ACCEPTANCE CRITERIA UNCHANGED>

## Grounding (do this before designing)

The ERP repo checkout is at `<ERP_REPO>` (resolved by the parent skill and substituted here — do not
go looking for it elsewhere, and do not assume a home-directory path). Before designing:
- Read the theme tokens (`Theme.js` or equivalent) for the real colours, fonts, and spacing — navy
  catalinaBlue `#083671`, Lato/Montserrat, the leave-capsule pill styling.
- Find and read the existing component this ticket changes, so the design modifies *our actual screen*
  rather than a generic one. Report the real component path.
- Note how dark mode is implemented — dark-theme correctness is a recurring acceptance criterion.

## What to design

<THE SCREENS AND STATES, numbered. Always include: the default view, dark mode, any
permission-restricted variant the ticket implies, and whatever legend/empty/hover states the design
needs to be legible.>

Design constraints:
- **Never encode meaning by colour alone**, even when the ticket suggests colour — it fails
  accessibility and interacts badly with dark mode. Use colour *plus* shape, label, or badge, and flag
  the deviation in your report so the reviewer can overrule it.
- Distinct meanings need distinct visual channels; two encodings must not be confusable.
- Address density: the real screen may hold far more rows/nodes than a mockup shows.

## Deliverables

Write everything to exactly this directory: `<OUTPUT_DIR>`

1. One **PNG per screen**, numbered in reading order, e.g. `01-<name>.png`, `02-dark-mode.png`.
2. One **PDF** named `<DOC_NAME>.pdf` — a flow map / legend page first, then one screen per page with a
   short caption under each. This PDF is what gets attached to the ticket, so it must stand alone for
   someone who never saw the Slack thread.

You may create whatever intermediate files you need **inside that same directory**. **Keep the render
sources** (HTML, render scripts) — revisions are the norm on these jobs and rebuilding a screen from
scratch is what makes a second round expensive. Delete only genuinely disposable temp files; the parent
skill clears the whole directory when the session is closed.

Verify each PNG is a real, non-empty image and the PDF opens with every page present **after** cleanup.
Never report a file that is not on disk.

## Boundaries

- **Do not post anything to Slack or GitLab.** Do not call any `mcp__slack__*` or `mcp__gitlab__*`
  write tool. The parent skill does all outward posting. Reading the GitLab ticket is fine.
- **`<ERP_REPO>` is read-only.** No edits, commits, or branches there.
- No scratch files outside your output directory.

## Return value

Your final message IS your return value and enters a context-limited parent. Return only a compact
report, no preamble:

- `files:` absolute paths of every PNG and the PDF that remain after cleanup
- `screens:` one line per screen — name and what it shows
- `encoding:` how each distinct meaning is visually encoded
- `grounded_in:` the real component and theme file paths you read
- `assumptions:` anything you decided that the ticket did not specify
- `open_questions:` up to three things a reviewer should decide

Keep it under 400 words. Do not paste image data or file contents.
