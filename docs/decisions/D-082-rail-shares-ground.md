# D-082 The rail shares the ground

Status: accepted 2026-12-01. Issue: MET-375, part of MET-370. Amends D-075 point 2. Builds on D-072 and D-080.

D-075 point 2 lit the desk rail with blue running light: hue 258 at chroma 0.045 in dark. The page and the cards are warm near-black at hue 70 and chroma about 0.008. The rail sat at the same lightness as the cards and differed only by colour, so it read as a second app. The warm tungsten mark A (D-080) also clashed with the navy.

## The rule

The desk rail has no blue running light. One rule holds in both themes:

- `--rail` takes the theme ground's hue and chroma, one step darker. Dark: `oklch(0.135 0.008 70)` on the ground `oklch(0.165 0.008 70)`. Light: `oklch(0.952 0.006 262)` on the ground `oklch(0.972 0.006 262)`. Only the lightness may change.
- In light, a full step down would equal `--hover` (0.935), and a hovered row would not show. So the light rail sits between the ground and `--hover`.
- `--rail` is the only rail token with a value of its own. `--rail-raised`, `--rail-hover` and `--rail-line` alias `--raised`, `--hover` and `--line`. The rail-only text colours and the current-row hairline token are gone.
- Rail text reads `--fg`, `--fg-2` and `--fg-3`. The rail has a 1 px `--line` edge.
- The current row is the `--raised` fill plus a 2 px `--lamp` bar on its left edge, in place of the full hairline. This holds on the 232 px rail and on the 64 px icon rail. `--lamp` is tungsten in dark and ink in light (D-080).

The craft floor refuses a bar down one side of a rounded box. The owner asked for this bar in words (MET-370), so this record makes it a named exception, for the current rail row only. The bar is its own element on the menu item (`SidebarCurrentBar`), not a border or pseudo-element of the row.

`lib/tokens.test.ts` keeps the rule: the same hue and chroma as the ground, a lower lightness, `--hover` and `--raised` distinct from the rail, the fg steps at 4.5:1 on the rail, hover and raised, and the lamp bar at 3:1 on the rail and raised.

## What keeps its colour

- The keyboard focus ring keeps `--focus`, blue ink in light. Visible focus is an accessibility rule, so "no blue" covers the rail's ground, rows, text, hover and current row, not the ring.
- The loop lamp keeps its shape, its word and its state colours. It is the only state signal in the rail.
- The cue-red waiting dot on the icon rail stays, because cue red means "needs you" (D-075).

## The prototype

`docs/design/studio/index.html` and `tokens.md` carry the new rail tokens and `.side` styles. The prototype's rendered screenshots still show the blue rail. For the rail, this record supersedes them; they are not rendered again. The direction B brand assets keep their rail blue, because they record the unpicked direction (D-080).
