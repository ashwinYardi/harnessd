# D-104 On a phone the Board shows one column under a picker

Status: accepted 2026-12-15 (MET-1067, QA send-back C2). Replaces the MET-319 grill
call "At 390x844, how does the board fit" (the prototype's sideways scroll-snap rule).

## Decision

Below 768 px the Board shows one column at a time.

- A picker above the grid lists all six columns as tabs, in board order: Needs you,
  Backlog, Ready, In Progress, In Review, Done. Each tab shows its count.
- The tabs sit in two rows of three, so all six show at 390 px with no sideways
  scroll. Each tab is 44 px tall.
- Needs you opens first while it holds a card. Otherwise Ready opens first.
- The Needs you tab carries the cue lamp while it holds a card.
- The picked column is one full-width track. A column that is a closed rail on the
  desktop (Backlog, Done) opens as a full column on a phone.
- The grid has no negative margin and no sideways scroll on a phone.
- Arrow keys move between the tabs (Base UI tabs).
- At 768 px and up the Board is unchanged: six columns, the rails and their keys.

## Why

QA measured the phone Board at 390x844. The scroll track was 406 px wide, so it ran
past the screen and clipped the Ready cards. A sideways track also hides five of the six
columns and gives no sign of what is off screen. One column with a picker shows every
column's count at once and keeps each card whole.

## Consequences

- A card moved on a phone (with the card menu) leaves the shown column. The picker
  count shows where it went.
- `screens/board-*-mobile.png` in the prototype no longer matches the phone Board. The
  finish pass lists this as a decided difference, not a gap.
