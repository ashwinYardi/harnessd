# D-072 The app feels like a crafted team you enjoy working with, not only a quiet tool

Status: accepted 2026-11-29 by the owner. Amends D-025 (the shell look) and the pinned aesthetic in PRODUCT.md, DESIGN.md, AGENTS.md and CLAUDE.md. D-029 (the shadcn/ui Base UI primitives) does not change.

## Decision

The owner, 2026-11-29: the UI, design, graphics, animation, transitions and UX should feel like an art, and users should have fun using it. The bar is the best consumer AI-team products, where each agent feels like a teammate.

The operator core stays. harnessd still answers three questions fast: what runs, what is blocked, and what needs the owner. Every action still has a key, focus is always visible, and Needs you stays the loudest thing on screen. What changes is the layer on top: the app gains character, depth and motion.

## What the app gains

- **Teammates with identity.** Each agent has an original illustrated avatar, a name and a role. The avatar shows up in the Team view, the board cards, the chat and the activity feed. Its state shows on the avatar: a soft live ring while it works, a calm still face when idle, a clear mark when it is blocked. Avatars are made for harnessd (generated or drawn), never taken from another product.
- **The coordinator chat is the front door.** You talk to the coordinator, and it shows its work as cards: the plan, the parts, the review and the merge. The board stays one key away.
- **Motion with a purpose.** Motion explains change: a card that moves between columns travels there, a new run grows in, a merge lands with a short, satisfying settle. View transitions and shared-element moves may take up to 350 ms with a spring or ease-out curve. Hover and press stay at 100 to 150 ms. `prefers-reduced-motion` still stops every animation.
- **Depth and light.** Layered surfaces, soft shadows and a gentle glow on live states give the app depth, mostly in the dark theme. Light and dark stay equal in quality.
- **Moments of delight.** Empty states, first run, a finished ticket and a clean day get small, original illustrations or animations and a short, warm line. The copy stays plain and true: no filler and no emoji.
- **Type with a voice.** Display headings may use a larger, more expressive type size. Data, logs and code stay in the mono face, dense and easy to scan.

## What stays

- Keyboard-first, visible focus, WCAG AA contrast, loading, empty and error states for every view.
- No emoji and no filler copy.
- No gradient text, no glass or backdrop blur, and no other pattern that `impeccable detect` fails in CI. CI config is a protected path (D-011), so expression comes from character, illustration, motion and depth, not from those patterns.
- No code, assets, copy or screenshots copied from another product (AGENTS.md).

## How builders apply it

- A frontend part follows DESIGN.md and this record. `impeccable-motion-reviewer` reviews every new motion.
- The finish reviewer judges against this bar: the screen must feel crafted and alive, not only correct.
- The structural UX tickets of v0.1.1 (shell, board, chat, team) build the layout and the state first. Character and motion land in the same ticket where the ticket touches that surface.

## Why

The owner wants harnessd to feel like a team you enjoy, at the level of the best AI-team apps. The quiet operator look made the app correct but flat. Identity, motion and delight make the team visible and the work satisfying to watch, while the operator core keeps it fast to use.
