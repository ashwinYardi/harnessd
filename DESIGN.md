---
name: harnessd
description: Keyboard-first operator UI with craft and character for a local team of coding agents (D-025, D-029, D-072, D-075).
colors:
  ground: "oklch(0.165 0.008 70) dark (warm serge, never pure black), oklch(0.972 0.006 262) light"
  surface: "oklch(0.205 0.009 70) dark, oklch(1 0 0) light"
  raised: "oklch(0.245 0.01 70) dark, oklch(0.985 0.004 262) light"
  hover: "oklch(0.28 0.011 70) dark, oklch(0.935 0.012 262) light"
  line: "oklch(0.3 0.01 70) dark, oklch(0.89 0.012 262) light; line-strong one step up"
  fg: "oklch(0.955 0.006 85) dark, oklch(0.22 0.03 262) light; fg-2 and fg-3 one and two steps down"
  rail: "the desk sidebar, the ground's hue and chroma one step darker (D-082): oklch(0.135 0.008 70) dark, oklch(0.952 0.006 262) light; rail-raised, rail-hover and rail-line alias raised, hover and line; rail text reads fg, fg-2 and fg-3"
  brand-mark: "Work lamp on a fixed tungsten tile in the app and favicon, one colour in the README"
  brand-wordmark: "Bricolage Grotesque SemiBold, lowercase harnessd"
  lamp: "the one accent: oklch(0.91 0.075 85) tungsten dark, oklch(0.27 0.04 262) ink light"
  lamp-ink: "oklch(0.2 0.03 262) dark, oklch(0.98 0.005 262) light"
  focus: "the Studio focus token: oklch(0.91 0.075 85) dark, oklch(0.45 0.14 262) light"
  cue: "needs you and blocked only: cue oklch(0.68 0.2 27) dark, oklch(0.58 0.21 27) light; cue-fill oklch(0.56 0.2 27) dark, oklch(0.53 0.2 27) light, white text; cue-text oklch(0.8 0.13 27) dark, oklch(0.5 0.19 27) light; cue-ground oklch(0.245 0.055 27) dark, oklch(0.965 0.025 27) light; cue-raised oklch(0.29 0.065 27) dark, oklch(0.99 0.01 27) light; cue-line oklch(0.45 0.13 27) dark, oklch(0.8 0.08 27) light"
  go: "working, merged, ok: oklch(0.79 0.16 152) dark, oklch(0.6 0.15 152) light"
  hold: "limited, held, paused, budget at 80 percent: oklch(0.83 0.15 78) dark, oklch(0.7 0.15 70) light"
  gels: "the role colours, the same in both themes: see Role gels"
  primary: "lamp"
  primary-foreground: "lamp-ink"
  destructive: "cue-fill"
  sidebar: "rail"
  error: "cue"
  warning: "hold"
  success: "go"
typography:
  display: "Bricolage Grotesque 36 px, weight 700, stretch 82 percent; view titles"
  h2: "Bricolage Grotesque 22 px, weight 650, stretch 88 percent; section titles and teammate names"
  station: "Bricolage Grotesque 13 px, weight 650, stretch 84 percent; running-order and rail labels"
  h3: "Schibsted Grotesk 16 px, weight 600; card names"
  body: "Schibsted Grotesk 14 px, weights 400 to 550; the base face"
  meta: "Schibsted Grotesk 12 px, weights 400 to 600; facts, hints, state words"
  data: "IBM Plex Mono 12 px, weights 400 to 500; keys, PR numbers, times, logs, commands"
  tabular: "font-variant-numeric tabular-nums on figures only, never the whole body"
rounded:
  sm: "4 px (keys, tags)"
  md: "6 px (buttons, selects, --control-radius)"
  lg: "10 px (cards, rows)"
  xl: "14 px (panels, board columns, the detail pane, dialogs)"
  full: "999 px (pills, counts, avatars)"
spacing:
  base: "4 px; --space-1 to --space-10 are 4, 8, 12, 16, 20, 24, 32, 40 px"
  optical: "--space-px 1, --space-0h 2, --space-1h 6, --space-2h 10 (optical fixes only; never a bare px value)"
  view-gutter: "24 px (16 px below 768 px)"
  control-height: "32 px, 28 px small"
  header: "72 px (60 px below 768 px)"
  sidebar: "232 px (64 px icon rail below 768 px)"
motion:
  press: "100 ms, scale 0.97 (cards 0.985)"
  hover: "140 ms, colour and border"
  base: "180 ms, theme change and pane fade"
  view: "260 ms, view change, ring enter, pane slide"
  travel: "340 ms, card travel, lane grow, merge settle"
  ring: "2400 ms, the working ring; the only loop"
  ease-out: "cubic-bezier(0.22, 1, 0.36, 1) drives every move"
  ease-settle: "cubic-bezier(0.16, 1, 0.3, 1), the merge stop settle"
  ease-in-out: "cubic-bezier(0.65, 0, 0.35, 1), an actor leaving a station"
  reduced: "prefers-reduced-motion stops every transition and animation"
shadow: "neutral only: --shadow-1 resting, --shadow-2 hover and the Needs you panel, --shadow-3 floating; light --shadow-1 has two layers; no coloured glow"
components:
  button: "components/ui/button.tsx: default, outline, secondary, ghost, ghost-muted, destructive, warning-outline, link"
  service-logo: "components/service-logo.tsx: ServiceLogo and HarnessName"
  badge: "components/ui/badge.tsx"
  card: "components/ui/card.tsx"
  dialog: "components/ui/dialog.tsx"
  tooltip: "components/ui/tooltip.tsx"
  toast: "components/ui/toast.tsx"
  input: "components/ui/input.tsx"
  select: "components/ui/select.tsx"
  switch: "components/ui/switch.tsx"
  tabs: "components/ui/tabs.tsx"
  sidebar: "components/ui/sidebar.tsx"
  scroll-area: "components/ui/scroll-area.tsx"
  skeleton: "components/ui/skeleton.tsx"
  kbd: "components/ui/kbd.tsx"
  command-palette: "components/ui/command.tsx"
---

> The visual bar is the Studio prototype in `docs/design/studio/` (D-075). Its tokens live in
> `packages/ui/app/src/index.css` and in this file; the shell, the teammate characters and the
> app screenshots follow in the later parts of MET-317.


## Overview

The human design brief — the vision, the numbered rules each later UI ticket follows and the
app screenshots — lives in [docs/DESIGN.md](docs/DESIGN.md). Both files take their token
values from `packages/ui/app/src/index.css`, and **a PR that changes a token updates both**.

harnessd's UI is an Operate surface (PRODUCT.md). It answers three questions fast: what runs, what is blocked, and what needs the owner. It is keyboard-first and fast to scan, and since D-072 it also has craft and character: teammates with identity, motion that explains change, depth, and moments of delight. It is built on Tailwind v4, Base UI, CVA and lucide-react (D-025). The primitives come from the shadcn/ui Base UI registry, with harnessd's changes (D-029). One signature: **Needs you** is the only loud thing on screen.

The look is the stage manager's desk (tokens.md): in dark the stage is warm black serge, the desk rail is the same serge one step deeper and one tungsten lamp is the accent; in light the house lights are up, the ground is cool paper and the accent is ink. A red cue lamp lights only when the owner must act.

## Brand

The Work lamp from direction A sits beside the Bricolage Grotesque wordmark from
direction C (D-080). The app and favicon use the tungsten tile with lamp ink in both
themes. The README lockup uses one colour, the light-theme ink accent and the dark-theme tungsten accent.

## Colors

One colour, one job. Cue red means "needs you" or "blocked", and nothing else is red.

| Token | Light | Dark | Job |
|---|---|---|---|
| `--ground` | `oklch(0.972 0.006 262)` | `oklch(0.165 0.008 70)` | The page and the main pane. Warm serge in dark, never pure black |
| `--surface` | `oklch(1 0 0)` | `oklch(0.205 0.009 70)` | Panels, cards, rows |
| `--raised` | `oklch(0.985 0.004 262)` | `oklch(0.245 0.01 70)` | Row hover, inputs, owner chat bubbles |
| `--hover` | `oklch(0.935 0.012 262)` | `oklch(0.28 0.011 70)` | Menu and item hover |
| `--line`, `--line-strong` | `oklch(0.89 0.012 262)`, `oklch(0.8 0.016 262)` | `oklch(0.3 0.01 70)`, `oklch(0.4 0.012 70)` | The one hairline, and its hover state |
| `--fg`, `--fg-2`, `--fg-3` | `oklch(0.22 0.03 262)`, `oklch(0.42 0.03 262)`, `oklch(0.5 0.025 262)` | `oklch(0.955 0.006 85)`, `oklch(0.79 0.012 80)`, `oklch(0.68 0.012 80)` | Text, meta text, faint text. All three pass AA on `--surface` |
| `--rail` | `oklch(0.952 0.006 262)` | `oklch(0.135 0.008 70)` | The sidebar ground: the ground's hue and chroma, one step darker (D-082). In light it sits between the ground and `--hover`, so a hovered row still shows. Rail text reads `--fg`, `--fg-2` and `--fg-3` |
| `--rail-raised` | `var(--raised)` | `var(--raised)` | The current rail row. It also carries a 2 px `--lamp` bar on its left edge, at least 3:1 against the rail and the raised fill |
| `--rail-hover` | `var(--hover)` | `var(--hover)` | A hovered rail row |
| `--rail-line` | `var(--line)` | `var(--line)` | The rail's edge |
| `--lamp`, `--lamp-ink` | `oklch(0.27 0.04 262)`, `oklch(0.98 0.005 262)` | `oklch(0.91 0.075 85)`, `oklch(0.2 0.03 262)` | The accent: primary fill, focus ring, selection, the done part of a track. Ink on it is `--lamp-ink` |
| `--focus` | `oklch(0.45 0.14 262)` | `oklch(0.91 0.075 85)` | The focus token the Studio ring reads |
| `--cue` | `oklch(0.58 0.21 27)` | `oklch(0.68 0.2 27)` | Cue red, needs you and blocked only |
| `--cue-fill` | `oklch(0.53 0.2 27)` | `oklch(0.56 0.2 27)` | The cue button fill; white text passes AA |
| `--cue-text` | `oklch(0.5 0.19 27)` | `oklch(0.8 0.13 27)` | Words on cue grounds and tints |
| `--cue-ground` | `oklch(0.965 0.025 27)` | `oklch(0.245 0.055 27)` | The Needs you column tint |
| `--cue-raised` | `oklch(0.99 0.01 27)` | `oklch(0.29 0.065 27)` | A raised row on the cue ground |
| `--cue-line` | `oklch(0.8 0.08 27)` | `oklch(0.45 0.13 27)` | The cue hairline |
| `--go`, `--go-text` | `oklch(0.6 0.15 152)`, `oklch(0.45 0.12 152)` | `oklch(0.79 0.16 152)`, `oklch(0.82 0.13 152)` | Working, merged, ok |
| `--hold`, `--hold-text`, `--hold-ground` | `oklch(0.7 0.15 70)`, `oklch(0.47 0.11 62)`, `oklch(0.96 0.04 85)` | `oklch(0.83 0.15 78)`, `oklch(0.85 0.12 78)`, `oklch(0.26 0.04 78)` | Limited, held, paused, budget at 80 percent |

The shadcn names the primitives read point at these tokens: `--background` → `--ground`,
`--foreground` → `--fg`, `--card`/`--popover` → `--surface`, `--muted` → `--raised`,
`--muted-foreground` → `--fg-2`, `--border` → `--line`, `--input` → `--line-strong`,
`--primary` and `--brand` → `--lamp`, `--primary-foreground` and
`--brand-foreground` → `--lamp-ink`, `--ring` → `--focus` (the Studio focus token),
`--destructive` → `--cue-fill`, `--sidebar` → `--rail`;
success, warning and error read `--go`, `--hold` and `--cue`.

- **Service logos**: GitHub, Linear, Slack, Claude, OpenAI, OpenCode, Cursor, Google and git. Inline logos stay in the current text color. The logo tile on a Settings → Harnesses card shows the maker's logo in its brand hex when that hex keeps 3:1 on the `--raised` tile, else `--fg` (D-111). State never depends on the logo color.

Text contrast, computed from the Studio oklch values (WCAG 2.1, sRGB compositing; `lib/tokens.test.ts` checks the first five rows in both themes):

| Pair | Light | Dark |
|---|---|---|
| fg on surface | 17.3 | 15.7 |
| fg-2 on surface | 8.5 | 9.3 |
| fg-3 on surface | 6.0 | 6.2 |
| lamp-ink on lamp | 14.3 | 13.8 |
| white on cue-fill | 5.9 | 5.2 |
| gel-ink on every role gel | 9.1 to 12.0 | same (the gels never change with the theme) |
| fg-2 on rail | 7.4 | 10.4 |
| fg-3 on hover (the lowest rail pair) | 5.0 | 5.1 |
| cue-text on cue-ground | 5.9 | 8.2 |
| go-text on surface | 7.0 | 10.8 |
| hold-text on surface | 7.1 | 11.2 |

## Role gels

The role colour is a theatre-gel pastel, the same in both themes: the avatar ground and the
role chip, never a state. Mark and chip ink is `--gel-ink`.

| Role | Token | oklch |
|---|---|---|
| Coordinator | `--gel-coordinator` | `oklch(0.84 0.085 62)` apricot |
| Backend | `--gel-backend` | `oklch(0.81 0.075 265)` periwinkle |
| Frontend | `--gel-frontend` | `oklch(0.83 0.075 355)` rose |
| Reviewer | `--gel-reviewer` | `oklch(0.89 0.1 112)` citron |
| QA | `--gel-qa` | `oklch(0.85 0.08 165)` mint |
| Ink on every gel | `--gel-ink` | `oklch(0.24 0.03 262)` |

## Typography

Three self-hosted faces (SIL OFL 1.1, `packages/ui/THIRD_PARTY_NOTICES.md`): Bricolage
Grotesque for display, Schibsted Grotesk for the body — the base sans face — and IBM Plex
Mono for data. Steps: 36 / 22 / 16 / 14 / 12. Each heading step is 1.3x or more.

| Level | Size | Face and weight | Where |
|---|---|---|---|
| Display | 36 px | Bricolage Grotesque 700, stretch 82% | View title |
| H2 | 22 px | Bricolage Grotesque 650, stretch 88% | Section title, teammate name; board column heads use 16 px |
| Station | 13 px | Bricolage Grotesque 650, stretch 84% | Running-order station labels, board rail names |
| H3 | 16 px | Schibsted Grotesk 600 | Card names |
| Body | 14 px | Schibsted Grotesk 400 to 550 | Anything a person reads |
| Meta | 12 px | Schibsted Grotesk 400 to 600 | Facts, hints, state words |
| Data | 12 px | IBM Plex Mono 400 to 500 | Issue keys, PR numbers, times, tokens, logs, commands, key hints |

Tabular numbers (`font-variant-numeric: tabular-nums`) go on figures only, never the whole
body: Schibsted Grotesk then sets colons and commas at figure width.

## Layout

- **App shell:** a 232 px sidebar on the left (Studio, Coordinator, Board, Team, Workflow, Docs, Logs, Settings, then loop controls and Commands at the foot). Below 768 px it becomes a 64 px icon rail that shows the loop word under its lamp.
- **Header:** 72 px (60 px below 768 px), across the content. The view title, the last poll and the Needs you button. While paused it takes the hold tint.
- **Studio:** at 1180 px and up, Need you, In flight and Merged today in the main column; Team, Ready and Recently finished in the 300 px side column (D-105). Below that, one column in the same order.
- **Board:** six columns that share the width, live columns at least 210 px at 1280, then scroll sideways. Needs you is first. Each column scrolls inside itself. Below 768 px one column shows at a time, under a picker of six tabs with their counts in two rows of three (D-104).
- **Team:** teammate cards grouped by role, in role order, with agent runs in the optional right pane.
- **Workflow:** the current version's stages on a running-order track, with the version history beside them from 1280 px and below them under that. Undo is the one write (`U`).
- **Logs:** one card, mono lines, time and source in fixed columns.
- Spacing is the 4 px scale: `--space-1` to `--space-10` (4, 8, 12, 16, 20, 24, 32, 40 px), with `--space-px`, `--space-0h`, `--space-1h` and `--space-2h` (1, 2, 6, 10 px) for optical fixes only. Views have 24 px gutters (16 px below 768 px).

## Avatars and state treatments

Avatars come in 20, 24, 28, 32, 40, 56 and 72 px only. Size tells importance; colour does
not. The role mark hides at 20 to 24 px. 72 px is the Team card; 56 px the coordinator chat
header and the clean-day line; 32 px the current station on a running-order track; 28 px the
coordinator's message gutter; 40 px a merged PR's author and the empty Needs you column.

Every state has a shape on the avatar and a word next to a lamp. Colour is never the only
signal.

| State | On the avatar | Word and lamp |
|---|---|---|
| Working | Green ring with a turning arc (2.4 s loop, the only loop) | "Working", solid green lamp |
| Idle | No ring, slightly lower saturation | "Idle", hollow grey lamp |
| Waiting on the owner | Red cue lamp, top right, steady | "Needs you", red lamp with a soft ring |
| Limited | Dashed amber ring, still | "Limited until <time>", hollow amber lamp |
| Blocked | Solid red ring and the red cue lamp | "Blocked" or the block reason, red lamp |
| Shipped | No ring, no mark | The PR number and time, or the clean-day sentence |

## Elevation and depth

Neutral shadows only, with an offset and a soft blur; no coloured glow. `--shadow-1` rests
on panels, `--shadow-2` marks hover and the Needs you panel, `--shadow-3` marks things that
float: the detail pane and a travelling card. In light mode `--shadow-1` has two layers, a
1 px contact shadow and a 4/12 px ambient shadow, so resting panels lift off the paper.
No glass, no backdrop blur.

| Token | Dark layers | Light layers |
|---|---|---|
| `--shadow-1` | `0 1px 2px oklch(0 0 0 / 0.4), 0 1px 0 oklch(1 0 0 / 0.03) inset` | `0 1px 2px oklch(0.3 0.03 262 / 0.1), 0 4px 12px -6px oklch(0.3 0.03 262 / 0.12)` |
| `--shadow-2` | `0 2px 4px oklch(0 0 0 / 0.3), 0 12px 24px -8px oklch(0 0 0 / 0.45)` | `0 1px 2px oklch(0.3 0.03 262 / 0.06), 0 10px 24px -10px oklch(0.3 0.03 262 / 0.18)` |
| `--shadow-3` | `0 4px 8px oklch(0 0 0 / 0.3), 0 24px 48px -12px oklch(0 0 0 / 0.55)` | `0 2px 6px oklch(0.3 0.03 262 / 0.08), 0 24px 48px -16px oklch(0.3 0.03 262 / 0.25)` |

## Shapes

4 px radius on keys and tags, 6 px on buttons and selects, 10 px on cards and rows, 14 px on
panels, board columns and the detail pane, 999 px on pills, counts and avatars.

## Components

- **Button** (CVA): default (primary), outline, secondary, ghost, ghost-muted, destructive, warning-outline, link. Sizes default 32 px, sm 28 px, xs 24 px, icon 32 px. Press scales to 0.97.
- **Pause control:** always in the sidebar footer. Outline with a pause icon while running; primary "Resume" while paused. The click changes the header and the label at once (optimistic). The daemon's answer confirms it. A failure rolls back and shows an error toast. Never a confirmation.
- **Service logo** (`components/service-logo.tsx`): a 16 px Simple Icons mark in `currentColor`, before the service's name on Connections cards; 14 px before the harness id in the agent list and the Team table. The text label is always there, so the logo is `aria-hidden`; `named` gives it its own accessible name where no text sits next to it. Port and skills show text only. A harness with no mark keeps an empty 14 px slot, so every name starts at one edge. `HarnessLogoTile` is the 40 px `--raised` tile on a Harnesses card with a 24 px brand or text-color mark; Grok Build shows a lucide terminal glyph (D-111).
- **Command palette:** Cmd+K or Ctrl+K, or Commands in the sidebar. It lists every action: pause or resume, each view, run the checks again, read the board again, load the log again, and the three themes. Up, Down, Home, End, Enter, Esc.
- **Toasts:** bottom right, at most four, 5 s. Every async result gets one: pause, resume, check again. A Copy button is the one exception: its label reads "Copied" for 1.5 s, and a toast shows only when the copy fails.
- **Live updates:** they apply in place. The row under the pointer or focus keeps its place, and its contents update. Only the log holds new lines while scrolled up, and offers Jump to latest. A pinned run that ended says Ended until release. On the Board, the cards above a pinned card also keep their contents until release, so a card that grows cannot push it down. A card above it that turns Blocked or Needs input also keeps its slot, and goes to Needs you at release. The pinned row moves to its true place when both the pointer and focus leave it (`lib/pin.ts`, `hooks/usePin.ts`, `lib/log.ts`).
- **States:** every view has a skeleton for loading, a sentence for empty that says what fills it, and an error card with Retry.

## UX checklist

Each item is met where it says. Check it again on every UI change.

| Rule | Where it is met |
|---|---|
| Nielsen 1, visibility of system status | Header: last poll and paused band. Sidebar: loop, Transport, Data and attention counts. Toasts for each result. Skeletons while loading. |
| Nielsen 2, match with the real world | The words of the domain (GLOSSARY.md): Needs you, Blocked, run, budget used, check. |
| Nielsen 3, user control and freedom | Resume undoes Pause. Esc closes the palette and dialogs. Back and Forward move between views (hash routes). |
| Nielsen 4, consistency and standards | One set of primitives from shadcn/ui; the platform's own keys (Cmd+K, Esc, arrows); one density. |
| Nielsen 5, error prevention | Pause never needs a confirm, but a second click while a call is in flight does nothing (`aria-disabled`). Disabled palette items do not run. |
| Nielsen 6, recognition over recall | Sidebar with labels; palette lists every action with its group; key hints at the foot of the palette. |
| Nielsen 7, flexibility and efficiency | Cmd+K palette; skip link; every control works by keyboard. |
| Nielsen 8, aesthetic and minimal design | One loud colour for Needs you; no decoration; meta in muted text. |
| Nielsen 9, help users recover from errors | Error cards name the problem and offer Retry. Failed checks show their fix. Failed pause says the agents still run. |
| Nielsen 10, help and documentation | Tooltips on the icon rail; the Settings view states it runs the doctor checks. |
| Jakob's law | The layout developers know from their tools: a left sidebar, a header with status, Cmd+K for every action. Each service shows its own logo. |
| Fitts's law | The pause control is a 32 px button at the header's right edge, at least 112 px wide. The Needs you button sits next to it. Sidebar rows span the full rail width. On coarse pointers every control has a 44 px hit area. |
| Hick's law | Four views. The palette narrows by typed words. Each view shows one primary action at most. |
| Gestalt grouping | Board columns are bounded cards; agent rows share one table; palette items sit under group headings. |
| Progressive disclosure | Issue rows show key, title and one status line; Linear holds the rest (opens on click). The external-link icon shows only on hover. |
| All interaction states | Hover, active (scale 0.97 on buttons, row tint on nav), focus-visible (2 px ring), disabled (64 percent opacity), loading (skeletons and spinners), empty, error: in every primitive and view. |
| Motion explains change (D-072, motion.md) | Press 100 ms, hover 140 ms, theme change and pane fade 180 ms, view moves 260 ms, travel 340 ms; the 2.4 s working ring is the only loop. `prefers-reduced-motion` stops them all (`index.css`). |
| Optimistic pause with rollback | `lib/pause.ts` and `hooks/usePause.ts`; tested in `lib/pause.test.ts`. |
| Toasts for async results | `components/ui/toast.tsx`; pause, resume, check again. |
| Live updates apply in place | Board and Team pin the row under the pointer or focus (`lib/pin.ts`); the log holds new lines only while scrolled up, with Jump to latest (`lib/log.ts`). |
| WCAG AA | The contrast table above; `lib/tokens.test.ts` checks the named pairs; focus is always visible; skip link; landmarks and labels. |

## Do's and Don'ts

- Do keep cue red for Needs you, Blocked and the failures behind them (a failed write, a blocking check). Nothing else is red. A failed read is neither: it shows the cloud-off shape, a state word ("Board not read"), its words and Retry, in the neutral ink (MET-1067). Do keep hold amber for budget, stopping, warn and paused.
- Do use lucide icons at 16 px, next to a text label or with a tooltip. Inside 12 px meta lines (issue reasons, the external-link hint) they shrink to 12 px.
- Do build every new control from `components/ui`. Add a variant with CVA before a one-off class list.
- Don't add gradient text, glass, backdrop blur, coloured glow, emoji or eyebrow labels. Illustration must be original and have a job: identity, an empty state or a moment of delight (D-072).
- Don't hold a whole view or count held updates. Live updates apply in place. The row under the pointer or focus keeps its place, and its contents update. Only the log holds new lines while scrolled up, and offers Jump to latest.
- Don't add a modal or a confirmation to pause; it is the kill switch and must act at once.
- Do put a service's logo next to its name; inline logos are one color.
- Don't copy another product's name, logo, copy or screenshots into the UI or its docs (AGENTS.md, "What goes in this public repo").
- Don't color an inline service logo, and don't use a logo without its name. The Harnesses card's logo tile is the one colour exception (D-111).
