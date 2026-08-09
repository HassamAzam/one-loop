# End-to-end prototype guide

The prototype's job is different from the mockups'. Mockups answer "does each
screen look right?"; the prototype answers "does the *workflow* feel right?" —
can a manager actually get from notification to approved-request without
getting lost. Build for walkthrough-ability, not code quality.

## Structure

- Everything in `prototype/`, entry point `index.html`, importing the same
  `../tokens.css` as the mockups. Reuse the mockup markup for screens that
  already exist — the prototype must not drift visually from what the user
  already approved.
- Single-page with hash routing (`#/inbox`, `#/request/42`) and screens as
  templates or sections. One file is fine up to ~6 screens; split into
  `screens/*.html` fragments loaded by a tiny router only if it gets unwieldy.
- No external dependencies. Vanilla JS is plenty — this is a prototype, not a
  product.

## Behavior bar

**Every screen from the plan's flow map is reachable by clicking**, the same
way a real user would reach it. Primary actions navigate; back/cancel work.

**Forms behave.** Inputs accept typing, selects select, and submitted values
carry forward into later screens (keep a single in-memory `state` object;
`sessionStorage` if reloads matter). Seeing *their own typed data* appear on
the confirmation screen is what makes a prototype feel alive.

**State transitions are simulated.** Submit → the request appears in the inbox
as Pending; approve → status flips and a confirmation appears; reject → the
rejection path plays out. Fake the backend with the seeded sample data +
in-memory mutations. Include the unhappy branches from the plan — a validation
error and at least one rejection/failure path — not just the happy line.

**Seeded, realistic data.** Start the prototype pre-populated (same content
standards as the mockup guide) so every list has rows and the flow is
demonstrable without setup. Make the happy-path story from the plan literally
playable with the seeded characters.

**Role switching.** If the flow spans roles (employee applies, manager
approves), add a small unobtrusive role switcher in the dev navigator (below)
so a reviewer can play both sides without logging in/out.

**Dev navigator.** A small collapsed overlay (bottom corner) listing every
screen for direct jumps, plus the role switcher and a reset-data button.
Clearly styled as a tool, not part of the design — it exists so feedback
rounds can jump straight to the screen under discussion.

## Verify before presenting

Drive the entire happy path yourself in the browser pane — click the actual
buttons, type into the actual fields, exactly as the persona would. Screenshot
each step. Then hit the main unhappy branch once. Fix what breaks; a prototype
that dead-ends on click two burns the user's session.

Present as a click-path: the ordered screenshots with one line per step
("1. Sana opens Leave → Encash…"). Tell the user where to open it locally,
and offer to publish it as a private Artifact if someone else needs to click
through it. Then open the feedback round.
