# Studio tokens

These are the exact tokens of the Studio prototype (`index.html`).
Paste the CSS block into `packages/ui/app/src/index.css`.
Then map the shadcn names to them (table at the end).
A PR that changes a token also updates DESIGN.md and docs/DESIGN.md.

## Direction in one line

The stage manager's desk. In dark, the stage is warm black serge and the desk rail is the same serge, one step deeper. One tungsten lamp is the accent. A red cue lamp lights only when the owner must act.

The world gives four things only: type, palette, density and one signature move.
The signature move is the **running order**: each issue in flight sits on one ruled track with five stations (Plan, Build, Review, QA, Merged).
The teammate who holds the issue stands on its station.

Rules taken from the direction round (each one is a discipline, not a look):

- **One colour, one job** (from airport wayfinding). Cue red means "needs you" or "blocked". Nothing else is red.
- **Hairline density** (from high-density print grids). Rows before cards. One 1 px rule token. One screen holds the whole team.
- **A fixed size ramp** (from star atlases). Avatars come in 20, 24, 28, 32, 40, 56 and 72 px only. Size tells importance; colour does not.
- **Visible limits** (from the cassette j-card). A budget meter ends at the budget. A held run shows the time it resumes.
- **Shape plus word** (from the exposure record). Every state has a lamp shape and a word. Colour is never the only signal.

## CSS

```css
@font-face { font-family: "Bricolage Grotesque"; src: url(/fonts/bricolage-grotesque.woff2) format("woff2-variations"); font-weight: 200 800; font-stretch: 75% 100%; font-display: swap; }
@font-face { font-family: "Schibsted Grotesk"; src: url(/fonts/schibsted-grotesk.woff2) format("woff2-variations"); font-weight: 400 900; font-display: swap; }
@font-face { font-family: "IBM Plex Mono"; src: url(/fonts/ibm-plex-mono-400.woff2) format("woff2"); font-weight: 400; font-display: swap; }
@font-face { font-family: "IBM Plex Mono"; src: url(/fonts/ibm-plex-mono-500.woff2) format("woff2"); font-weight: 500; font-display: swap; }

/* ---------- Tokens (mirrored in tokens.md) ---------- */
:root {
  --font-display: "Bricolage Grotesque", ui-sans-serif, system-ui, sans-serif;
  --font-body: "Schibsted Grotesk", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, monospace;

  --text-display: 2.25rem;  /* 36 view title */
  --text-h2: 1.375rem;      /* 22 section */
  --text-h3: 1rem;          /* 16 card name */
  --text-body: 0.875rem;    /* 14 */
  --text-meta: 0.75rem;     /* 12 */
  --text-data: 0.75rem;     /* 12 mono */
  --text-count: 3rem;       /* 48 Needs you count */

  --space-px: 1px; --space-0h: 2px; --space-1: 4px; --space-1h: 6px; --space-2h: 10px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-5: 20px; --space-6: 24px; --space-8: 32px; --space-10: 40px;
  --radius-sm: 4px; --radius-md: 6px; --radius-lg: 10px; --radius-xl: 14px; --radius-full: 999px;
  --sidebar: 232px; --header: 72px; --hairline: 1px;

  --dur-press: 100ms; --dur-hover: 140ms; --dur-base: 180ms; --dur-view: 260ms; --dur-travel: 340ms; --dur-ring: 2400ms;
  --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-settle: cubic-bezier(0.16, 1, 0.3, 1);
  --ease-in-out: cubic-bezier(0.65, 0, 0.35, 1);

  /* Role gels: the avatar ground. Same in both themes. */
  --gel-coordinator: oklch(0.84 0.085 62);
  --gel-backend: oklch(0.81 0.075 265);
  --gel-frontend: oklch(0.83 0.075 355);
  --gel-reviewer: oklch(0.89 0.1 112);
  --gel-qa: oklch(0.85 0.08 165);
  --gel-ink: oklch(0.24 0.03 262);
}

/* Dark: backstage. The stage is warm black serge; the desk is the same serge one step
   deeper (D-082); one tungsten lamp is the accent. */
:root, :root[data-theme="dark"] {
  color-scheme: dark;
  --ground: oklch(0.165 0.008 70);
  --surface: oklch(0.205 0.009 70);
  --raised: oklch(0.245 0.01 70);
  --hover: oklch(0.28 0.011 70);
  --line: oklch(0.3 0.01 70);
  --line-strong: oklch(0.4 0.012 70);
  --fg: oklch(0.955 0.006 85);
  --fg-2: oklch(0.79 0.012 80);
  --fg-3: oklch(0.68 0.012 80);
  --rail: oklch(0.135 0.008 70);       /* the ground's hue and chroma, 0.03 L deeper (D-082) */
  --rail-raised: var(--raised);
  --rail-hover: var(--hover);
  --rail-line: var(--line);
  --lamp: oklch(0.91 0.075 85);
  --lamp-ink: oklch(0.2 0.03 262);
  --focus: oklch(0.91 0.075 85);

  --cue: oklch(0.68 0.2 27);
  --cue-fill: oklch(0.56 0.2 27);
  --cue-text: oklch(0.8 0.13 27);
  --cue-ground: oklch(0.245 0.055 27);
  --cue-raised: oklch(0.29 0.065 27);
  --cue-line: oklch(0.45 0.13 27);
  --go: oklch(0.79 0.16 152);
  --go-text: oklch(0.82 0.13 152);
  --hold: oklch(0.83 0.15 78);
  --hold-text: oklch(0.85 0.12 78);
  --hold-ground: oklch(0.26 0.04 78);

  --shadow-1: 0 1px 2px oklch(0 0 0 / 0.4), 0 1px 0 oklch(1 0 0 / 0.03) inset;
  --shadow-2: 0 2px 4px oklch(0 0 0 / 0.3), 0 12px 24px -8px oklch(0 0 0 / 0.45);
  --shadow-3: 0 4px 8px oklch(0 0 0 / 0.3), 0 24px 48px -12px oklch(0 0 0 / 0.55);
}

/* Light: house lights up. Cool paper ground, ink as the accent. */
:root[data-theme="light"] {
  color-scheme: light;
  --ground: oklch(0.972 0.006 262);
  --rail: oklch(0.952 0.006 262);      /* the ground's hue and chroma, between the ground and --hover (D-082) */
  --rail-raised: var(--raised);
  --rail-hover: var(--hover);
  --rail-line: var(--line);
  --surface: oklch(1 0 0);
  --raised: oklch(0.985 0.004 262);
  --hover: oklch(0.935 0.012 262);
  --line: oklch(0.89 0.012 262);
  --line-strong: oklch(0.8 0.016 262);
  --fg: oklch(0.22 0.03 262);
  --fg-2: oklch(0.42 0.03 262);
  --fg-3: oklch(0.5 0.025 262);
  --lamp: oklch(0.27 0.04 262);
  --lamp-ink: oklch(0.98 0.005 262);
  --focus: oklch(0.45 0.14 262);

  --cue: oklch(0.58 0.21 27);
  --cue-fill: oklch(0.53 0.2 27);
  --cue-text: oklch(0.5 0.19 27);
  --cue-ground: oklch(0.965 0.025 27);
  --cue-raised: oklch(0.99 0.01 27);
  --cue-line: oklch(0.8 0.08 27);
  --go: oklch(0.6 0.15 152);
  --go-text: oklch(0.45 0.12 152);
  --hold: oklch(0.7 0.15 70);
  --hold-text: oklch(0.47 0.11 62);
  --hold-ground: oklch(0.96 0.04 85);

  --shadow-1: 0 1px 2px oklch(0.3 0.03 262 / 0.1), 0 4px 12px -6px oklch(0.3 0.03 262 / 0.12);
  --shadow-2: 0 1px 2px oklch(0.3 0.03 262 / 0.06), 0 10px 24px -10px oklch(0.3 0.03 262 / 0.18);
  --shadow-3: 0 2px 6px oklch(0.3 0.03 262 / 0.08), 0 24px 48px -16px oklch(0.3 0.03 262 / 0.25);
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
```

The app picks the theme with `data-theme` on `<html>`.
With no saved choice, the app is dark unless the system asks for light.

## Colour jobs

| Token | Job |
|---|---|
| `--ground` | The page and the main pane |
| `--rail`, `--rail-*` | The sidebar: the desk, recessed into the page (D-082). `--rail` takes the ground's hue and chroma one step darker, in both themes. `--rail-raised`, `--rail-hover` and `--rail-line` alias `--raised`, `--hover` and `--line`, and rail text reads `--fg`, `--fg-2` and `--fg-3`. The rail has a `--line` edge. The current row is the `--raised` fill plus a 2 px `--lamp` bar on its left edge. No blue: the focus ring keeps `--focus`, and the loop lamp is the rail's only state signal |
| `--surface` | Panels, cards, rows |
| `--raised` | Row hover, inputs, owner chat bubbles |
| `--line`, `--line-strong` | The one hairline, and its hover state |
| `--fg`, `--fg-2`, `--fg-3` | Text, meta text, faint text. All three pass WCAG AA on `--surface` |
| `--lamp` | The accent: primary button fill, focus ring, selection, and the done part of a running-order track. Tungsten in dark, ink in light |
| `--cue*` | Needs you and Blocked only. `--cue-fill` is the button fill (white text passes AA) |
| `--go*` | Working, merged, ok |
| `--hold*` | Limited, held, paused, budget at 80 percent |
| `--gel-*` | The role colour. It is the avatar ground and the role chip. Never a state |

## Type scale

| Level | Size | Face | Weight | Where |
|---|---|---|---|---|
| Display | 36 px | Bricolage Grotesque, stretch 82% | 700 | View title |
| H2 | 22 px | Bricolage Grotesque, stretch 88% | 650 | Section title, teammate name. Board column heads use 16 px |
| Station | 13 px | Bricolage Grotesque, stretch 84% | 650 | Running-order station labels, board rail names |
| H3 | 16 px | Schibsted Grotesk | 600 | Card names |
| Body | 14 px | Schibsted Grotesk | 400 to 550 | Anything a person reads |
| Meta | 12 px | Schibsted Grotesk | 400 to 600 | Facts, hints, state words |
| Data | 12 px | IBM Plex Mono | 400 to 500 | Issue keys, PR numbers, times, tokens, logs, commands, key hints |

Steps: 36 / 22 / 16 / 14 / 12. (The 48 px count left the Need you panel; the count now sits in its heading.) Each heading step is 1.3x or more.
Use tabular numbers (`font-variant-numeric: tabular-nums`) only on figures. Do not turn it on for the whole body: Schibsted Grotesk then sets colons and commas at figure width.

## Spacing, size, radius

| Token | Value | Where |
|---|---|---|
| `--space-1` to `--space-10` | 4, 8, 12, 16, 20, 24, 32, 40 px | 4 px base |
| `--space-px`, `--space-0h`, `--space-1h`, `--space-2h` | 1, 2, 6, 10 px | Optical fixes only: key padding, avatar overlap, board gap. Use a token, never a bare px value |
| View gutter | 24 px (16 px below 768 px) | `.view` padding |
| `--header` | 72 px (60 px below 768 px) | View header |
| `--sidebar` | 232 px (64 px icon rail below 768 px; the rail shows the loop word under its lamp) | Sidebar |
| Control height | 32 px, 28 px small | Buttons, selects |
| `--radius-sm` | 4 px | Keys, tags |
| `--radius-md` | 6 px | Buttons, selects |
| `--radius-lg` | 10 px | Cards, rows |
| `--radius-xl` | 14 px | Panels, board columns, the detail pane |
| `--radius-full` | 999 px | Pills, counts, avatars |

## Shadows

Shadows are neutral, with an offset and a soft blur. No coloured glow.
In light, `--shadow-1` has two layers (a 1 px contact shadow and a 4/12 px ambient shadow), so resting panels lift off the paper.
`--shadow-1` sits on resting panels. `--shadow-2` marks hover and the Needs you panel. `--shadow-3` marks things that float: the detail pane and a travelling card.

## Motion tokens

| Token | Value | Where |
|---|---|---|
| `--dur-press` | 100 ms | Press scale (0.97) |
| `--dur-hover` | 140 ms | Hover colour and border |
| `--dur-base` | 180 ms | Theme change, pane fade |
| `--dur-view` | 260 ms | View change, ring enter, pane slide |
| `--dur-travel` | 340 ms | Card travel, lane grow, merge settle |
| `--dur-ring` | 2400 ms | The working ring. The only loop |
| `--ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` | All moves |
| `--ease-settle` | `cubic-bezier(0.16, 1, 0.3, 1)` | The merge stop settle |
| `--ease-in-out` | `cubic-bezier(0.65, 0, 0.35, 1)` | An actor leaving a station |

See motion.md for each motion.

## Map to the shadcn names

| shadcn token | Studio token |
|---|---|
| `--background` | `--ground` |
| `--foreground` | `--fg` |
| `--card`, `--popover` | `--surface` |
| `--muted` | `--raised` |
| `--muted-foreground` | `--fg-2` |
| `--border` | `--line` |
| `--input` | `--line-strong` |
| `--primary`, `--ring`, `--brand` | `--lamp` |
| `--primary-foreground` | `--lamp-ink` |
| `--destructive` | `--cue-fill` |
| `--sidebar` | `--rail` |

## Running-order track

| Part | Treatment |
|---|---|
| Done segment | Solid 2 px rule in `--lamp` |
| Done station | 18 px `--lamp` disc with a `--lamp-ink` check, time below in mono |
| Future segment | Solid 1 px `--line-strong` hairline |
| Future station | A 1 x 9 px tick in `--line-strong`. No dot |
| Merged station | 22 px `--go` disc with a check |
| Pending merge | 28 px dashed `--go` ring with the git-merge icon |
| Current station | The teammate's 32 px avatar with its state treatment |

## Board columns

Columns have no border, fill or radius. Each has a 40 px head with a hairline under it.
The Needs you column keeps a `--cue-ground` tint with no border.
Backlog and Done collapse to 56 px rails. `[` and `]` expand them. Live columns are at least 210 px at 1280.
