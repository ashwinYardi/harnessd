# D-105 Studio puts Ready and Recently finished in the side column

Status: accepted 2026-12-15 (MET-1067, QA send-back C4). Amends the MET-318 grill call
"How must Studio match screens/studio-*.png at both viewports" and the MET-1058 layout
(the queue row under In flight).

## Decision

- At 1180 px and up, Studio has two columns, as before.
  - The main column holds Need you, In flight and Merged today.
  - The 300 px side column holds Team, then Ready, then Recently finished.
- On a phone the one column reads Need you, In flight, Merged today, Team, Ready,
  Recently finished. The DOM order is the column order.
- Ready keeps its full queue, with no cap (MET-1058).
- A Ready parent that already has an In flight lane leaves the queue: it is not a next
  pick. The meta counts it: "1 already in flight".
- The panel meta may wrap, so a long meta stays inside the 300 px column.
- Ready's meta counts the Ready parents. When the Board's Ready column also holds
  parts, the meta says so: "1 part runs with its parent". The Board's count and the
  Studio's count then agree with the words beside them (QA send-back C1).

## Why

At 1280x800 the queue row started at y=878, under In flight and below the fold. The
owner could not see what runs next without a scroll. The side column puts the Ready
heading in the first view, beside the work in flight.

The rendered-page check `first-viewport-column-overflow` (CI, impeccable detect on the
static demo) fails when one opening column runs far past the fold while its sibling fits.
With Merged today also in the side column, the side ran 172% of the viewport and the main
column 76%. Merged today in the main column keeps the two near one height.

## Consequences

- The prototype's `screens/studio-*.png` shows no Ready or Recently finished panel.
  The finish pass lists the new side order as a decided difference, not a gap.
