# D-106 In flight uses dense rows, with Space to peek the last action

Status: accepted 2026-12-15 (MET-1067, QA send-back C1). Amends D-075 point 5 for the
In flight panel.

## Decision

- In flight is one dense row per parent, not a five-column stage table.
- Each row shows, in order: one status mark (one colour and one glyph per state), the
  parent's title and state word, the current stage in words, the time in that stage, and
  the teammate's small 28 px avatar. A lane with no agent keeps the pending mark in the
  avatar slot.
- The row is a focusable button. Space on the focused row toggles an in-place peek at the
  agent's last action; it changes no route and opens no pane. Enter activates the button.
- The row keeps the 2 px progress rule at its foot, so the new-run grow and stop-advance
  motions in `motion.md` still read from the real snapshot.
- The status mark uses only the token states: cue fill for needs you and blocked (two
  glyphs), hollow hold for limited, solid go for working and merged, hollow grey for
  waiting. Cue red stays for needs you and blocked.

## Why

The owner design audit (2026-12-15) found the five-column table too wide for the main
column at 1280 and for a phone row, and the parent row had no keyboard focus target for
the last-action peek. The dense row keeps the whole running order scannable and gives the
keyboard a way to read the run's last action without leaving Studio.

## Consequences

- The prototype `screens/studio-*.png` and D-075 point 5 show the five-stop track. For
  In flight, this record supersedes them; the finish pass lists this as a decided
  difference, not a gap.
- All projects shares `FlightBody`, so its per-Project In flight rows use the same dense
  shape.
