# D-075 The Studio direction is the visual bar for every screen
> Amended 2026-12-17 by D-111: a Harnesses card's logo tile shows the logo in colour.

Status: accepted 2026-11-30 by the coordinator under the owner's handover. Builds on D-072. Amends D-025 (the shell look) and the MET-305 avatar rule ("harnessd's own generated shapes").

## Context

The owner, 2026-11-30: the UI, animations, transitions, graphics, icons and agent personas are "very very basic". The owner wants a product that feels never seen before and that people love at first sight, and handed the coordinator control to get there.

D-072 set the goal in words, and the builders still shipped a generic dark kit: pure black, grey blob avatars, flat cards. A written brief is not enough. Builders need a concrete visual target.

## Decision

1. **The reference prototype in `docs/design/studio/` is the bar.** `index.html` with its screenshots, `tokens.md`, `motion.md` and `personas.md` define the look. A frontend part copies it. Where the prototype and older text in DESIGN.md disagree, the prototype wins until DESIGN.md is updated.
2. **The world is a stage manager's desk.** A blue work-light ground (never pure black), one warm tungsten accent, and a red cue lamp that means only "needs you" or "blocked". The light theme uses ink as the accent and has equal quality.
3. **Teammates are characters.** Each agent is an Open Peeps character (CC0 drawings, generated with DiceBear, MIT), seeded by the agent name. Each role has a signature colour and a role mark. The face and a lamp show the state: working, idle, needs you, limited, blocked. Avatars come in fixed sizes only. This replaces the MET-305 generated shapes. The art is made for reuse, so it is not copied from another product.
4. **Type with a voice.** Bricolage Grotesque for headings, Schibsted Grotesk for body text, IBM Plex Mono for keys, data and logs. All are OFL and self-hosted, so the strict CSP stays.
5. **Studio is the home view.** It shows Needs you, the "In flight" running order (each issue on a Plan, Build, Review, QA, Merged track with its teammate on the stop), the team with live state, and Merged today. Coordinator, Board, Team, Logs and Settings follow the same system.
6. **Motion explains change.** The working ring, a new run growing in, a merge landing and a card moving between columns, with the durations and curves in `motion.md`. Reduced motion stops all of it.
7. **Kept from the real app.** Harness logos stay the one-colour Simple Icons logos (D-029), not the prototype's two-letter badges. Every view keeps its loading, empty and error states and its keys.

## What stays

D-072's limits stay: no gradient text, glass, coloured glow, radial halos, emoji or filler copy, and `impeccable detect` stays clean in CI. Every state has a shape and a word, never colour alone. WCAG AA contrast.

## How builders apply it

- Read `docs/design/studio/` before any UI edit, and open the screenshot of the view you change.
- Take tokens from `tokens.md`. Do not invent new colours, sizes or curves.
- Show your result next to the matching prototype screenshot in the PR evidence. The finish reviewer judges the gap.

## Why

A shared, visible target makes every frontend part move toward one look, instead of each part inventing its own. The owner asked for a step change in craft, and this sets it in a form builders can copy.
