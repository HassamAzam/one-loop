# Design-system notes

Persistent memory for the `designer` skill. Rules the user has taught through
feedback rounds land here, dated, with a one-line why. Read this at Stage 0 of
every run; append during feedback rounds when an item is classified SYSTEM.
Never delete a rule silently — if the user reverses one, replace it and note
the reversal.

## Token sources
<!-- Where the canonical tokens live, once discovered. -->
- Workstream ERP (~/Documents/erp): `frontend/src/jss/Theme.js` (getColors /
  getPalateColors), `frontend/src/jss/style.js` (fonts Lato/Montserrat),
  `frontend/src/scss/_variables.scss`, leaves pills in
  `frontend/src/scss/_leaves.scss`. Distilled copy:
  `~/Documents/erp/design/maternity-leave-flow/tokens.css` (2026-07-20).
- Claude Design project "Design System" (projectId
  185d170d-05f6-406a-b52c-3a020a15c177): empty as of 2026-07-20 — being
  seeded by the maternity-leave-flow staging.

## Rules
<!-- Format — always date + who said it + why:
- 2026-07-20 — Primary buttons are green (#1a7f37), not blue. (Nouman;
  client brand; applies product-wide.)
-->
- 2026-07-20 — Sensitive leave types (maternity) display as generic
  "On leave" on team-facing surfaces (team calendar, team leaves list);
  the actual type is visible only to the person themself, their lead/PM,
  and POD (HR). (Nouman; privacy; applies to any team-visible leave
  surface in Workstream.)
- 2026-07-20 — Long-cycle entitlements (maternity's 90-day / rolling
  12-month cycle) are visualized on their own cycle timeline, decoupled
  from the fiscal-year calendar/selector — never forced into the yearly
  view. Same span view is shown to the employee, lead/PM, and POD.
  (Nouman; the yearly-calendar coupling was the core complaint.)
- 2026-07-31 — Every design must manage **dark theme**, not just light. The
  app ships both (`getColors(isDark)` in Theme.js: dark bg #121212, surfaces
  #1F1F1F/#353434, catalinaBlue accent lightens to #2F6CB9). Make tokens.css
  theme-aware (light `:root` defaults + `prefers-color-scheme: dark` + a
  `[data-theme]` override) and render/verify each screen in dark as well as
  light. (Hassam; the app has dark mode — a light-only design is incomplete.)

## Component conventions
<!-- Recurring component decisions: table density, chip shapes, modal vs page
for forms, toast vs inline confirmation… -->
- 2026-07-31 — Balance / impact bars reuse the leave-capsule colour language:
  green = availed, yellow = pending/this-request, grey = remaining. Don't
  invert (e.g. green for "remaining"). (Established in apply-leave; grounded
  in `_leaves.scss` pill colours.)
- Theme-aware tokens: the newest distilled, dark-mode-ready token set lives at
  `~/Documents/erp/design/apply-leave/tokens.css` (2026-07-31) — prefer it over
  the earlier `maternity-leave-flow/tokens.css` as the starting point.

## Words
<!-- Terminology the product uses: "colleague" not "employee", "authorise"
spelling, date format dd MMM yyyy… -->
_None recorded yet._
