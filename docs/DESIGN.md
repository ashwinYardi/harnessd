# Design: the harnessd control plane

> **The bar is the Studio prototype (D-075).** Open `docs/design/studio/index.html` and its
> screenshots before any UI edit. Its `tokens.md`, `motion.md` and `personas.md` win over the
> older token values below until a frontend part ports them into `index.css` and this file.

The human design brief (MET-303). The token reference the impeccable skill and its hooks read
lives in the root [DESIGN.md](../DESIGN.md); both files take their values from
`packages/ui/app/src/index.css`, and **a PR that changes a token updates both files**.

## The vision

harnessd is your engineering team, not a dashboard. You do not stare at charts; you watch a
team work. Each team member is a role — the coordinator, a backend builder, a frontend
builder, a reviewer, QA — running on a harness and a model you picked for them. The app is
the one window where you see the team at work, talk to it, and steer it: what is running,
what is blocked, and what needs you, read at a glance from across the room.

The look serves that: calm dark surfaces, few borders, people before tables, and live motion
only where work happens. Dense, not cramped; quiet, not inert. "Calm" comes from fewer
borders, quiet surfaces and the dark default — **not** from larger type: body text stays
14 px, meta 12 px, data mono 12 px.

## The shell

A left sidebar, a main pane, and an optional detail pane on the right.

- **Sidebar (224 px; a 48 px icon rail below 768 px).** The header shows the brand mark and
  then the repo name (from GET /api/loop, no owner). Then the views: **Coordinator, Board,
  Team, Logs, Settings** — read from the one routes table, as are the command palette and the
  `G` chord. The footer holds the loop state and the one pause control, with the two stream
  facts under it.
- **Loop state.** Running; Paused (with the time and the reason); or Setup (with the number
  of blockers to fix). Next to it the pause control — the only one in the app. Under it, two
  separate facts, never folded into one "Live" dot: **Transport** (Connected or
  Reconnecting) and **Data** (Fresh or Catching up). On the icon rail the block is one pause
  icon button plus a status dot whose accessible name carries the whole line.
- **Main pane.** The view. The header above it keeps the view title and the time-bound
  context: harness holds, the last poll, the Needs you count, and the Start actions. While
  paused it is an amber band.
- **Detail pane.** One slot, closed by default. A view opens it with content; Esc or the
  close button closes it. The view keeps its width — the pane overlays it: at 1024 px and up
  a quiet floating panel without a backdrop, below that an overlay sheet with one. The board
  opens the clicked card's issue: the description as markdown, the Done-when list, the
  parts, the PR, the issue's log lines, and Move and Comment actions. Team opens
  the selected teammate's activity: the current run's issue, its token use and its log lines,
  plus up to five runs observed finishing in this app session.
- **Themes.** Dark is the default: with no saved choice the app is dark unless the system
  asks for light. A saved light or dark choice always wins. Tokens and contrast are the same
  in both.

## Tokens

Values live in `packages/ui/app/src/index.css`. A PR that changes a token updates the root
[DESIGN.md](../DESIGN.md) and this file.

### Colour

| Token | Light | Dark | Job |
|---|---|---|---|
| background | zinc-25 `oklch(99.2% 0 0)` | `#000` | The page and the main pane |
| foreground | zinc-900 | neutral-100 | Text |
| card, popover | white | neutral-950 mixed with 3% white | Cards and overlays |
| brand (accent) | `oklch(0.508 0.09 178.6)` | `oklch(0.539 0.095 179.7)` | The one accent: primary fill, focus ring, switch. One `--brand` line swaps it |
| muted-foreground | zinc-600 | neutral-400 | Meta text |
| border / input | zinc-200 / zinc-300 | white 8% / white 14% | The few borders there are |
| error / destructive | red-500 / red-600 | 90% red-500 and 10% white / red-600 | Needs you, Blocked, failures |
| warning | amber-500 | amber-500 (text amber-400) | Budgets at 80%, stopping, paused |
| success | emerald-500 | emerald-500 (text emerald-400) | Live dots, ok checks |
| sidebar | zinc-50 | card | The rail |

Text contrast meets WCAG AA in both themes; the computed pairs are tabled in the root
DESIGN.md. Red, amber and emerald each do one job; the brand accent is never a state colour.

### Type scale

One system sans, weights before sizes for hierarchy.

| Level | Size | Weight | Where |
|---|---|---|---|
| Body | 14 px | 400 | Anything a person reads |
| Heading | 14 px | 600 | View titles, column heads |
| Meta | 12 px | 400 | Status lines, hints, facts |
| Tag | 11 px | 500 | Badges, keys |
| Data | 12 px mono | 400 | Issue keys, log lines, tool actions, figures |

All figures are tabular. Monospace only for data, never as a costume.

### Spacing

| Token or use | Value |
|---|---|
| Base spacing step | 4 px |
| View gutters | 16 px |
| Control height | 32 px default, 28 px sm, 24 px xs |
| Header height | 52 px |
| Sidebar width | 224 px, 48 px below 768 px |

### Radius

| Token | Value | Where |
|---|---|---|
| sm | 4 px | Badges, dots |
| md | 6 px | Small blocks |
| lg (`--radius`, `--control-radius`) | 8 px | Controls, inputs, cards |
| xl | 12 px | Cards, board columns |
| 2xl | 16 px | Dialogs, the command palette |

### Motion

| Token | Value | Where |
|---|---|---|
| fast | 100 ms | Hover, tooltip, sidebar row |
| base | 150 ms | Button, dialog, toast, select, tabs |
| max | 200 ms | Switch, theme change |
| view | 250–350 ms | A view transition, a shared-element move, card travel and the merge settle; spring or ease-out (D-072) |
| breathe | 2 s loop | The working ring on a Team card's avatar: the one ambient loop, opacity only (D-072) |
| ease | ease-out; drawer `cubic-bezier(0.32, 0.72, 0, 1)` | Sheets and drawers |
| reduced | `prefers-reduced-motion` stops every transition and animation | Always |

Interface motion stays at 200 ms or less; a view move — a transition, a shared element or
card travel — takes at most 350 ms (D-072). The one exception is the working ring's 2 s
breathe: an ambient loop that marks live work, not feedback, and the only animation in the
app that runs on its own. `prefers-reduced-motion` stops them all.

## The rules every later UI ticket follows

1. **Tokens first.** Build from `index.css`'s tokens; a PR that changes a token updates the
   root DESIGN.md and this one.
2. **Dark default.** With no saved choice the app is dark unless the system asks for light.
   Check every change in both themes, at 1280×800 and 390×844.
3. **Dense and calm.** Fewer borders, quiet surfaces, the dark default — never larger type.
   Body 14 px, meta 12 px, data mono 12 px.
4. **Colour does one job each.** The brand accent is the only accent; red is Needs you,
   Blocked and failures; amber is budgets, stopping and paused; emerald is live and ok. State
   names are words next to dots, not colour alone.
5. **No decoration without a job.** No gradient text, glass, backdrop blur, emoji, eyebrow
   labels or filler copy. Illustration is welcome where it has a job — identity, an empty
   state or a moment of delight — and it is always original, made for harnessd (D-072).
   Icons come from lucide at 16 px, with a name or a tooltip.
6. **The shell is the shell.** The sidebar holds the repo name, the views, the loop state and
   the one pause control; the header holds the view title and time-bound context; the detail
   pane is the only right-hand slot, closed by default, an overlay below 1024 px. New views
   are one entry in the routes table (`routes.tsx` and `lib/views.ts`).
7. **Transport and Data are two facts.** The stream state shows as Transport (Connected /
   Reconnecting) and Data (Fresh / Catching up). Never fold them into one "Live" dot. On the
   icon rail, both facts are available to screen readers and in the pause control tooltip.
8. **One pause control.** It lives in the sidebar footer, acts at once, never confirms, and
   is always visible. The command palette keeps the Pause command.
9. **Keyboard first.** Every action has a key; focus is always visible; Esc closes the
   palette, dialogs and the detail pane.
10. **States and live updates.** Every view has loading, empty and error states; live changes
    apply in place and never hold a whole view.
11. **Primitives before one-offs.** Build controls from `components/ui`; add a CVA variant
    before a one-off class list.
12. **Screenshots are part of a UI PR.** A PR that changes the UI runs `pnpm screenshots` and
    commits the new images; a PR that changes user-facing behaviour updates the README and
    the docs.
13. **Original work only.** No other product's name, logo, copy or screenshots enters the
    repo; the images here come from harnessd's own demo server.

## The views

All five main views, light and dark, from the demo server. The same images live in
`assets/readme/` for the README; `pnpm screenshots` refreshes both folders.

### Coordinator

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/coordinator-dark.png">
    <img src="screenshots/app/coordinator-light.png" alt="The Coordinator view: a chat with the coordinator — the owner's message, a collapsed harnessd ctl tool card, the coordinator's markdown reply, and a composer with harness and model menus." width="720">
  </picture>
</p>

The coordinator chat (MET-313). The header is the coordinator as a teammate: the generated
avatar with its live ring while a turn runs, the name and the role. The thread keeps every
item in order: the owner's messages as quiet right-hand bubbles, the coordinator's replies
as markdown that streams in over the one event stream, and every `harnessd ctl` call as a
collapsed card — a status mark and the command line — that expands to the args and the
result. Each MET-<n> key in a card links to that issue's detail, and each GitHub pull-request
url opens in a new tab. A compaction shows as one quiet divider, "Earlier messages
summarized", that expands to the summary; the replaced messages stay above it. A send
shows at once as a pending bubble; if the daemon refuses it or no echo arrives within
10 seconds, the bubble turns to an error with a **Retry** link that sends the same text
under the same idempotency key.

**Enter** sends, **Shift+Enter** adds a line, and Enter during IME composition does
nothing. While a turn runs, Send is off and **Stop** asks the daemon to end it. The
composer's harness and model menus are the Team view's pickers for `[agents.coordinator]`:
model options come from the harness capabilities' own route, a harness is pickable only
when its card says it can run read-only, and a 409 `harness_unsupported` on the next send
shows inline with a link to the Team view.

The same thread opens beside the board, as the shell's detail pane — from the Board header
button or the palette's **Open coordinator panel** (⌘K):

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/board-coordinator-panel-dark.png">
    <img src="screenshots/app/board-coordinator-panel-light.png" alt="The board with the coordinator chat open in the detail pane, and the board card the coordinator just moved already in its new column." width="720">
  </picture>
</p>

The pane holds one detail at a time, so an issue's detail replaces the chat panel and the
reverse; at 390 px the pane takes the full width. A change the coordinator makes shows on
the board at once: each `harnessd ctl` write publishes one board event with the full
snapshot, so the card moves with no extra fetch.

### Board

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/board-dark.png">
    <img src="screenshots/app/board-light.png" alt="The board with demo data: issues in Needs you, Backlog, Ready, In Progress, In Review and Done, the sidebar with the repo name and loop state, and the pause control in the footer." width="720">
  </picture>
</p>

Needs you first and loudest, then the five state columns in flow order. Within a column the
cards sit in the loop's queue order — Linear's manual order, then priority, then age (D-050) —
so the screen shows what the loop picks next.

A card moves three ways. Drag it to another column, or within Ready to change its place: the
card moves at once, and if the daemon answers an error (409 busy while a run holds the issue,
or setup not finished) it goes back and a toast names the error. The card's menu lists **Move
to** with the five states minus the card's own, and in Ready also **Move to top**, **Move up**
and **Move down** — the keyboard path for every move; touch has no drag, so the menu moves
cards on mobile too. A drop in Ready sends the new position (`after`), a drop in another
column only the state. A moving card travels to its column, at most 350 ms, ease-out; under
`prefers-reduced-motion` it does not animate.

**New issue** (in the toolbar and the command palette) opens a form: title, description,
milestone and priority. It sends no state, so the issue starts in Backlog and stays out of the
Ready queue. A field the daemon rejects shows its error inline.

A card click opens the detail pane:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/board-detail-dark.png">
    <img src="screenshots/app/board-detail-light.png" alt="The board with a card's detail pane open: the description as markdown, the Done-when checklist, the parts with their states, the shipped PR, the issue's log lines, and the Move and Comment actions." width="720">
  </picture>
</p>

The pane reads the one issue from the daemon and refetches when a board event changes it: the
description as markdown, the Done-when checklist, the parts with their state badges, the
shipped PR when there is one, the issue's newest 20 log lines, and the actions — **Move** (the
same Move to menu), **Open in Linear**, and a **Comment** box that posts to Linear with
⌘Enter. Below 1024 px the pane is the overlay sheet.

### Team

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/team-dark.png">
    <img src="screenshots/app/team-light.png" alt="The Team view: one card per teammate, each with a generated avatar that carries its live state, and harness and model menus." width="720">
  </picture>
</p>

One card per teammate, in the agents snapshot's order. The avatar is an original portrait
harnessd draws from a hash of the name (D-072): shapes only, from the zinc ramp, so the state
colours stay theirs. The state lives on the avatar too — a soft emerald ring while working,
a corner mark when waiting (amber) or limited (red), still when idle — and again as words
next to a dot on the card. The harness shows with its one-colour logo, and the harness and
model are menus: a harness is pickable only when its card carries capabilities, and a model
menu lists what that harness's own route answers. Opening a menu never opens the pane; the
card's name and avatar open it.

### Logs

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/logs-dark.png">
    <img src="screenshots/app/logs-light.png" alt="The logs view: one card of monospace lines, each with its time and source, following the loop's tool calls." width="720">
  </picture>
</p>

### Settings

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/settings-dark.png">
    <img src="screenshots/app/settings-light.png" alt="The Settings view with Harnesses, Connections and Team tabs and a status card for each coding CLI." width="720">
  </picture>
</p>
