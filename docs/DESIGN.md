# Design: the harnessd control plane

> **The bar is the Studio prototype (D-075).** Open `docs/design/studio/index.html` and its
> screenshots before any UI edit. Its tokens, type scale, role gels, avatar ramp and state
> treatments are ported into `packages/ui/app/src/index.css` and tabled below; the shell,
> the teammate characters and the screenshots refresh in the later parts of MET-317.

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

- **Sidebar (232 px; a 64 px icon rail below 768 px).** The header shows the 28 px Work lamp
  tile and the outlined Bricolage Grotesque wordmark. Under it, the Project switcher (MET-410)
  takes the repo name's place: a rail row with the Project's loop lamp, its name and its
  working repo. It opens a menu of every Project, each with its lamp (running or setup), then
  Add Project. G then P opens it. With no Project (the legacy loop) it shows the repo name. On
  the icon rail the switcher is the brand tile with the Project's first letter. At phone widths,
  the header opens the sidebar drawer. Board keeps its numeric Needs you badge on the icon rail,
  including on the current row. The current row is the raised fill plus a 2 px lamp bar on
  its left edge, with at least 3:1 contrast against the rail and the raised fill in both
  themes. Then the views: **Coordinator, Board,
  Team, Workflow, Docs, Logs, Settings** — read from the one routes table, as are the command palette and the
  `G` chord. The footer holds the loop state and the one pause control, with the two stream
  facts under it. The rail shares the ground (D-082): the ground's hue and chroma, one step
  darker, with a `--line` edge, `--fg` text and `--hover` on hover. It has no blue; the
  focus ring keeps `--focus`, and the loop lamp is its only state signal.
- **Loop state.** Running; Paused (with the time and the reason); or Setup (with the number
  of blockers to fix). Next to it the pause control — the only one in the app. Under it, two
  separate facts, never folded into one "Live" dot: **Transport** (Connected or
  Reconnecting) and **Data** (Fresh or Catching up). On the icon rail the block is one pause
  icon button plus the loop word and its lamp shape. The status uses a filled disc for
  Running, an outlined ring for Paused, and a diamond for Setup.
- **Main pane.** The view. The header above it keeps the view title and the time-bound
  context: harness holds, the last poll, the Needs you count, and the Start actions. While
  paused it takes the hold tint.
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

Values live in `packages/ui/app/src/index.css` (D-075: the Studio prototype in
`docs/design/studio/` is the source; invent no new colours, sizes or curves). A PR that
changes a token updates the root [DESIGN.md](../DESIGN.md) and this file. The dark values
sit on `:root` and `.dark`, the light values on `:root:not(.dark)`; `public/theme.js` and
`hooks/useTheme.ts` set the `.dark` class, and dark is the default.

### Colour

One colour, one job. Cue red means "needs you" or "blocked", and nothing else is red.

| Token | Light | Dark | Job |
|---|---|---|---|
| ground | `oklch(0.972 0.006 262)` | `oklch(0.165 0.008 70)` | The page and the main pane. Warm serge in dark, never pure black |
| surface | `oklch(1 0 0)` | `oklch(0.205 0.009 70)` | Panels, cards, rows |
| raised, hover | `oklch(0.985 0.004 262)`, `oklch(0.935 0.012 262)` | `oklch(0.245 0.01 70)`, `oklch(0.28 0.011 70)` | Row hover and inputs; menu and item hover |
| line, line-strong | `oklch(0.89 0.012 262)`, `oklch(0.8 0.016 262)` | `oklch(0.3 0.01 70)`, `oklch(0.4 0.012 70)` | The one hairline, and its hover state |
| fg, fg-2, fg-3 | `oklch(0.22 0.03 262)`, `oklch(0.42 0.03 262)`, `oklch(0.5 0.025 262)` | `oklch(0.955 0.006 85)`, `oklch(0.79 0.012 80)`, `oklch(0.68 0.012 80)` | Text, meta, faint. All three pass AA on surface |
| rail | `oklch(0.952 0.006 262)` | `oklch(0.135 0.008 70)` | The sidebar ground: the ground's hue and chroma, one step darker (D-082). Rail text reads fg, fg-2 and fg-3 |
| rail-raised, rail-hover, rail-line | `var(--raised)`, `var(--hover)`, `var(--line)` | the same aliases | The current row (plus a 2 px lamp bar), a hovered row, and the rail's edge |
| lamp, lamp-ink | `oklch(0.27 0.04 262)`, `oklch(0.98 0.005 262)` | `oklch(0.91 0.075 85)`, `oklch(0.2 0.03 262)` | The accent: primary fill, focus ring, selection, the done part of a track. Tungsten in dark, ink in light; `--lamp-ink` is the text on it |
| focus | `oklch(0.45 0.14 262)` | `oklch(0.91 0.075 85)` | The focus token the Studio ring reads |
| cue | `oklch(0.58 0.21 27)` | `oklch(0.68 0.2 27)` | Cue red, needs you and blocked only |
| cue-fill | `oklch(0.53 0.2 27)` | `oklch(0.56 0.2 27)` | The cue button fill, white text passes AA |
| cue-text | `oklch(0.5 0.19 27)` | `oklch(0.8 0.13 27)` | Words on cue grounds and tints |
| cue-ground | `oklch(0.965 0.025 27)` | `oklch(0.245 0.055 27)` | The Needs you column tint |
| cue-raised | `oklch(0.99 0.01 27)` | `oklch(0.29 0.065 27)` | A raised row on the cue ground |
| cue-line | `oklch(0.8 0.08 27)` | `oklch(0.45 0.13 27)` | The cue hairline |
| go, go-text | `oklch(0.6 0.15 152)`, `oklch(0.45 0.12 152)` | `oklch(0.79 0.16 152)`, `oklch(0.82 0.13 152)` | Working, merged, ok |
| hold, hold-text, hold-ground | `oklch(0.7 0.15 70)`, `oklch(0.47 0.11 62)`, `oklch(0.96 0.04 85)` | `oklch(0.83 0.15 78)`, `oklch(0.85 0.12 78)`, `oklch(0.26 0.04 78)` | Limited, held, paused, budget at 80 percent |

The shadcn names the primitives read point at these tokens (tokens.md, "Map to the shadcn
names"): `--background`→`--ground`, `--foreground`→`--fg`, `--card`/`--popover`→`--surface`,
`--muted`→`--raised`, `--muted-foreground`→`--fg-2`, `--border`→`--line`,
`--input`→`--line-strong`, `--primary`/`--brand`→`--lamp`, `--ring`→`--focus`,
`--primary-foreground`/`--brand-foreground`→`--lamp-ink`, `--destructive`→`--cue-fill`,
`--sidebar`→`--rail`; success, warning and error read `--go`, `--hold` and `--cue`.

Text contrast meets WCAG AA in both themes, computed from the oklch values; the pairs are
tabled in the root DESIGN.md, and `lib/tokens.test.ts` checks lamp-ink on lamp, white on
cue-fill, gel-ink on every gel, and fg, fg-2 and fg-3 on surface in both themes.

### Role gels

The role colour is a theatre-gel pastel, the same in both themes: the avatar ground and the
role chip, never a state. Mark and chip ink: `--gel-ink` `oklch(0.24 0.03 262)`, which
passes AA on every gel.

| Role | Token | oklch |
|---|---|---|
| Coordinator | `--gel-coordinator` | `oklch(0.84 0.085 62)` apricot |
| Backend | `--gel-backend` | `oklch(0.81 0.075 265)` periwinkle |
| Frontend | `--gel-frontend` | `oklch(0.83 0.075 355)` rose |
| Reviewer | `--gel-reviewer` | `oklch(0.89 0.1 112)` citron |
| QA | `--gel-qa` | `oklch(0.85 0.08 165)` mint |

### Type scale

Three self-hosted faces (SIL OFL 1.1, `packages/ui/THIRD_PARTY_NOTICES.md`): Bricolage
Grotesque for display, Schibsted Grotesk for the body — the base sans face — and IBM Plex
Mono for data. Steps: 36 / 22 / 16 / 14 / 12. Each heading step is 1.3x or more.

| Level | Size | Face | Weight | Where |
|---|---|---|---|---|
| Display | 36 px | Bricolage Grotesque, stretch 82% | 700 | View title |
| H2 | 22 px | Bricolage Grotesque, stretch 88% | 650 | Section title, teammate name. Board column heads use 16 px |
| Station | 13 px | Bricolage Grotesque, stretch 84% | 650 | Running-order station labels, board rail names |
| H3 | 16 px | Schibsted Grotesk | 600 | Card names |
| Body | 14 px | Schibsted Grotesk | 400 to 550 | Anything a person reads |
| Meta | 12 px | Schibsted Grotesk | 400 to 600 | Facts, hints, state words |
| Data | 12 px | IBM Plex Mono | 400 to 500 | Issue keys, PR numbers, times, tokens, logs, commands, key hints |

Use tabular numbers (`font-variant-numeric: tabular-nums`) only on figures. Do not turn it
on for the whole body: Schibsted Grotesk then sets colons and commas at figure width.

### Spacing, size, radius

| Token or use | Value |
|---|---|
| Base spacing step | 4 px. `--space-1` to `--space-10`: 4, 8, 12, 16, 20, 24, 32, 40 px |
| `--space-px`, `--space-0h`, `--space-1h`, `--space-2h` | 1, 2, 6, 10 px. Optical fixes only: key padding, avatar overlap, board gap. Use a token, never a bare px value |
| View gutter | 24 px (16 px below 768 px) |
| Header height | 72 px (60 px below 768 px) |
| Sidebar width | 232 px (64 px icon rail below 768 px; the rail shows the loop word under its lamp) |
| Control height | 32 px, 28 px small |
| `--radius-sm` | 4 px. Keys, tags |
| `--radius-md` | 6 px. Buttons, selects |
| `--radius-lg` | 10 px. Cards, rows |
| `--radius-xl` | 14 px. Panels, board columns, the detail pane |
| `--radius-full` | 999 px. Pills, counts, avatars |

### Shadows

Neutral only, with an offset and a soft blur. No coloured glow. `--shadow-1` sits on resting
panels, `--shadow-2` marks hover and the Needs you panel, `--shadow-3` marks things that
float: the detail pane and a travelling card. In light mode `--shadow-1` has two layers, a
1 px contact shadow and a 4/12 px ambient shadow, so resting panels lift off the paper.

| Token | Dark layers | Light layers |
|---|---|---|
| `--shadow-1` | `0 1px 2px oklch(0 0 0 / 0.4), 0 1px 0 oklch(1 0 0 / 0.03) inset` | `0 1px 2px oklch(0.3 0.03 262 / 0.1), 0 4px 12px -6px oklch(0.3 0.03 262 / 0.12)` |
| `--shadow-2` | `0 2px 4px oklch(0 0 0 / 0.3), 0 12px 24px -8px oklch(0 0 0 / 0.45)` | `0 1px 2px oklch(0.3 0.03 262 / 0.06), 0 10px 24px -10px oklch(0.3 0.03 262 / 0.18)` |
| `--shadow-3` | `0 4px 8px oklch(0 0 0 / 0.3), 0 24px 48px -12px oklch(0 0 0 / 0.55)` | `0 2px 6px oklch(0.3 0.03 262 / 0.08), 0 24px 48px -16px oklch(0.3 0.03 262 / 0.25)` |

### Motion

| Token | Value | Where |
|---|---|---|
| `--dur-press` | 100 ms | Press scale (0.97; cards 0.985) |
| `--dur-hover` | 140 ms | Hover colour and border |
| `--dur-base` | 180 ms | Theme change, pane fade |
| `--dur-view` | 260 ms | View change, ring enter, pane slide |
| `--dur-travel` | 340 ms | Card travel, lane grow, merge settle |
| `--dur-ring` | 2400 ms | The working ring. The only loop |
| `--ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` | All moves |
| `--ease-settle` | `cubic-bezier(0.16, 1, 0.3, 1)` | The merge stop settle |
| `--ease-in-out` | `cubic-bezier(0.65, 0, 0.35, 1)` | An actor leaving a station |

Interface motion stays at 340 ms or less; hover and press stay at 100 to 150 ms. The one
exception is the working ring's 2.4 s loop: an ambient arc that marks live work, not
feedback, and the only animation that runs on its own. `prefers-reduced-motion` stops every
animation and transition; the end state shows at once.

### Avatars and state treatments

Avatars come in 20, 24, 28, 32, 40, 56 and 72 px only. Size tells importance; colour does
not. The role mark hides at 20 to 24 px. 72 px is the Team card; 56 px the coordinator chat
header and the clean-day line; 32 px the current station on a running-order track; 28 px the
coordinator's message gutter; 40 px a merged PR's author and the empty Needs you column.

Every state has a shape on the avatar and a word next to a lamp. Colour is never the only
signal (personas.md).

| State | On the avatar | Word and lamp |
|---|---|---|
| Working | Green ring with a turning arc (2.4 s loop) | "Working", solid green lamp |
| Idle | No ring. Slightly lower saturation | "Idle", hollow grey lamp |
| Waiting on the owner | Red cue lamp, top right, steady | "Needs you", red lamp with a soft ring |
| Limited | Dashed amber ring, still | "Limited until <time>", hollow amber lamp |
| Blocked | Solid red ring and the red cue lamp | "Blocked" or the block reason, red lamp |
| Shipped | No ring, no mark | The PR number and time, or the clean-day sentence |

## The rules every later UI ticket follows

1. **Tokens first.** Build from `index.css`'s tokens; a PR that changes a token updates the
   root DESIGN.md and this one.
2. **Dark default.** With no saved choice the app is dark unless the system asks for light.
   Check every change in both themes, at 1280×800 and 390×844.
3. **Dense and calm.** Fewer borders, quiet surfaces, the dark default — never larger type.
   Body 14 px, meta 12 px, data mono 12 px.
4. **Colour does one job each.** The lamp is the only accent; cue red is Needs you and
   Blocked; go green is working, merged and ok; hold amber is budgets, stopping and paused.
   The role gels mark roles, never states. State names are words next to lamps, not colour
   alone.
5. **No decoration without a job.** No gradient text, glass, backdrop blur, emoji, eyebrow
   labels or filler copy. Illustration is welcome where it has a job — identity, an empty
   state or a moment of delight — and it is always original, made for harnessd (D-072).
   Icons come from lucide at 16 px, with a name or a tooltip.
6. **The shell is the shell.** The sidebar holds the Project switcher, the views, the loop state and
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

All six main views, light and dark, from the demo server. The same images live in
`assets/readme/` for the README; `pnpm screenshots` refreshes both folders.

### Studio

The home view (MET-326, D-075): an empty or unknown hash opens it, and `G` then `S` goes
to it (Settings moved to `G` then `,`). Need you lists every Needs input or Blocked issue,
oldest first, with its teammate, its reason and its actions; row 1 takes `R` and `O`, row 2
`Shift+R` and `Shift+O`. Unmodified `A` is the All projects toggle (MET-411), never a row key. With nothing open it shows the clean day: two happy faces and one
sentence from real counts. In flight is the running order from `GET /api/studio`; Team
and Merged today sit on the side, and below 1180 px the panels stack in one column.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/studio-dark.png">
    <img src="screenshots/app/studio-light.png" alt="The Studio home view: the Need you panel, the In flight running order with teammates on their stops and one held lane, the Team panel and Merged today." width="720">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/studio-dark-mobile.png">
    <img src="screenshots/app/studio-light-mobile.png" alt="The Studio at 390 px: one column, Need you first, then the running order with five stops on every lane." width="240">
  </picture>
</p>

### Coordinator

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/coordinator-dark.png">
    <img src="screenshots/app/coordinator-light.png" alt="The Coordinator view: a chat with the coordinator — the owner's message, a folded thinking line and ctl result cards, the coordinator's markdown reply, and a composer with harness and model menus." width="720">
  </picture>
</p>

The coordinator chat (MET-313). The header is the coordinator as a teammate: the generated
avatar with its live ring while a turn runs, the name and the role. The thread keeps every
item in order: the owner's messages as quiet right-hand bubbles, the coordinator's replies
as streaming markdown, and tool calls behind one thinking line per turn. The line shows
elapsed time and flags tool errors. Expand it to see each command, status and result.
Each `harnessd ctl` write has its own result card with the change, while issue creation
appears in the plan card. Move cards include the requested placement. Team cards name the
agent and changed settings, and a failed team write shows the error message. The thread follows the latest reply while you are at the bottom. Each MET-<n> key in a card links to that issue's detail, and each GitHub pull-request
url opens in a new tab. A compaction shows as one quiet divider, "Earlier messages
summarized", that expands to the summary; the replaced messages stay above it. A send
shows at once as a pending bubble; if the daemon refuses it or no echo arrives within
10 seconds, the bubble turns to an error with a **Retry** link that sends the same text
under the same idempotency key.

**Enter** sends and keeps focus in the composer. **Shift+Enter** adds a line. Enter
during IME composition leaves the draft in place. While a turn runs, Send is off and **Stop** asks the daemon to end it. The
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
    <img src="screenshots/app/team-light.png" alt="The Team view: one card per teammate, each with its character at 72 px carrying its live state, the role chip and state word, the current run with its elapsed time and token budget meter, today's wins, and harness and model menus." width="720">
  </picture>
</p>

One card per teammate, grouped by role (MET-1081): one group per role that has a teammate, in
the order of `GET /api/roles` (the presets first, then the custom roles by name). Each group's
heading names the role, its kind in words when it differs (`docs · builder`) and its agent
count. The coordinator keeps its own group. Inside a group the agents snapshot's order holds.
The groups stack in one list for the pin rule, so the card under the pointer or focus keeps its
place, and an agent that changes role moves to its new group only when the pin clears. While a
card is pinned, each group keeps its column span (new cards wrap inside it), and a group that
gains its first agent above the pinned card waits for the release. Next to
the role chip, one plain word shows the agent's level, Junior or Senior, in the meta ink; a
missing level reads Senior (D-090, D-101). With no teammates, the empty state lists the roles
there are to staff. Each teammate is a character
(personas.md): the avatar is an original Open Peeps portrait drawn from a hash of the name,
sitting on the role gel disc, so the state colours stay theirs. The state lives on the
avatar too, per the state treatments table above — the turning green ring while working, the
red cue lamp when the issue needs the owner, a dashed amber ring while limited, still when
idle — and again as words next to a lamp on the card. The harness shows with its one-colour
logo, and the harness and model are menus: a harness is pickable only when its card carries
capabilities, and a model menu lists what that harness's own route answers. Opening a menu
never opens the pane; the card's name and avatar open it.

The card follows the Studio comp (MET-330) in three parts. The head holds the character at
72 px, the name in the display face, the role chip (gel fill, gel ink, lucide mark) and the
state lamp with its word. The run slot shows the newest run: its key, its elapsed time in the
mono face, its title, and a meter of the parent's weighted tokens against its size budget
(D-043). The meter ends at the budget, pins at 100 percent, and turns hold amber from 90
percent; it is never red. An older daemon sends no budget, so the slot shows the raw count.
Under it sit up to three issues the teammate helped merge today, from the Studio read model.
The slot keeps its height, so the grid never jumps. The foot holds the pickers with each
harness's full name; on a phone the model menu wraps to its own row rather than truncate.
A state change from the stream moves the character: the ring enters from 85 percent (260 ms)
or leaves to it (180 ms), and the face and the cue lamp crossfade (180 ms). Lamps never pulse.


### Workflow

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/app/workflow-dark.png">
    <img src="screenshots/app/workflow-light.png" alt="The Workflow view: the current version's header with its time, author and owner-confirmed mark, the seven stages on a ruled track with their kind, role, when, pass, rounds and on-fail, and the version history newest first." width="720">
  </picture>
</p>

The workflow the loop runs (D-101, D-103, MET-1081), read-only except for undo. The header
names the current version, its time and author, and an Owner confirmed mark (a shield and
the words) when the owner confirmed a weakening. Version 1 reads Built-in default. The stage
list follows the Studio running order: one station per stage on a hairline track, in the
fixed order. Each row shows the stage, its kind and role (the preset role of its kind when the
stage names none), and four facts: when (Always, or By part scope, D-084), pass, rounds (when
set) and on fail. A removed review or QA stage keeps its slot as one muted Not in this version
row, so the order reads the same across versions. One line says that parents in progress keep
the version they started on.

The history lists every version newest first, with its time, author, basedOn and changed stage
ids; an undo entry reads Undo: restores version N, and the current version carries a Current
mark. A click, Enter or Space expands an entry's stages (the card expand motion); Up, Down,
Home and End move between entries. From 1280 px the history sits beside the stages; below it
goes under them, in one column.

Undo is the one write. `U`, the Undo button (a 44 px target) or the palette's Undo workflow
change open one dialog. It names the version it makes and the stages it changes back; Enter
confirms and Esc cancels. The undo names the version the owner saw when the dialog opened, also
for the owner confirm, so a change saved meanwhile gets `409 stale_workflow`, not a silent undo. At version 1 the button and the command are off, with the line
Nothing to undo; a `409 nothing_to_undo` says the same. A `409 weakens_gate` lists the weakened
stages and offers a separate Confirm as owner, which sends the undo again with
`ownerConfirmed: true`; Enter never confirms a weakening. A `409 stale_workflow` reads again and
says which version shows. A network or 5xx error shows the view's error state, and its Retry
reads the workflow again; it never sends the undo again. The view reads on open, on a Project
switch, after an undo and on window focus; no stream event carries a workflow change.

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
    <img src="screenshots/app/settings-light.png" alt="The Settings view in its Project scope, with Global and Project views, a project switcher, and Connections and Team tabs." width="720">
  </picture>
</p>
