# Feature plan template

The plan's job is to make the whole feature visible before any pixels exist —
so disagreements happen on a cheap markdown file, not on finished mockups.
Keep it skimmable: a busy reviewer should get the shape of the feature in
under two minutes.

Write `plan.md` with these sections:

## 1. Problem & goal
Two or three sentences: who hurts today, what this feature changes, and how
we'd know it worked. If the feature came from a ticket, link it.

## 2. Actors & roles
Every kind of person who touches this flow (e.g. employee, line manager, HR
admin, payroll). For each: what they can see and do. Features fail in review
most often because a role was forgotten — check approvers, admins, and
read-only viewers explicitly.

## 3. Happy-path story
The single most common journey, told as a short numbered narrative with a
named persona and realistic data ("Sana applies to encash 6 unused leaves…").
This is the spine of the prototype later, so make every step concrete: which
screen, which action, what they see next.

## 4. Flow map
Every screen and decision point, including the unhappy branches. Use a mermaid
flowchart or an indented outline — whichever reads clearer for this feature.
Each node should name the screen it happens on. If a step happens outside the
UI (email notification, cron job), show it but mark it as off-screen.

## 5. Screen & state inventory
A table — this becomes the work list for Stages 2 and 3:

| Screen | Purpose | States to design | Key components |
|---|---|---|---|
| Approvals inbox | Manager reviews pending requests | default, empty, error | table, status chips, bulk actions |

"States to design" must consider: empty (first use / no data), loading,
error, success/confirmation, and permission-denied where relevant. Not every
screen needs all of them — but say which ones and why not.

## 6. Data on each screen
For each screen: what fields are displayed, what's editable, where the data
comes from, and any derived values (totals, statuses, countdowns). This is
what keeps mockups honest — no inventing fields the backend doesn't have.

## 7. Edge cases & rules
Business rules and awkward cases: limits, validation, concurrent edits,
what's reversible vs final, timezone/date quirks, notifications. One line
each, with how the UI handles it.

## 8. Out of scope
What this feature deliberately does NOT do in this iteration. Prevents scope
creep during feedback rounds.

## 9. Open questions
Anything you need the user to decide. Put your recommended answer next to
each — a question with a default gets answered fast.

## 10. Hi-fi shortlist
The 3-6 screens that get full hi-fi treatment in Stage 2, and why those.
Usually: the screen used most often, the hardest/densest screen, and the one
a stakeholder will judge the feature by. The rest get built directly in the
prototype at slightly lower polish.
