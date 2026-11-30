# Studio personas

Each teammate is a character. The character comes from the agent name, so it never changes.
The role gives a colour and a mark. The state shows on the character itself.

## The style: Open Peeps (DiceBear)

| | |
|---|---|
| Style | Open Peeps, through `@dicebear/open-peeps` 9.x and `@dicebear/core` 9.x |
| Design | Open Peeps by Pablo Stanley, CC0 1.0 (public domain) |
| Code | DiceBear by Florian Körner, MIT |
| Checked in | Each package's `LICENSE` file and the `license` field in `lib/index.js` (npm, 2026-11-30) |

### Why Open Peeps

We compared three CC0 DiceBear styles on a dark and a light ground, with the role colour as the disc.

| Style | Result |
|---|---|
| Open Peeps | Full colour skin and clothes. It reads on both grounds. It has 30 named faces, so a state can change the expression |
| Notionists | Charming line art, but white bodies only. On a pastel disc it reads as a sticker. The expression options are not named by mood |
| Lorelei | Clean faces, but monochrome. The six teammates look too alike at 28 px |

Open Peeps won on identity at small sizes and on expression by state.

## Seed rule

```js
import { createAvatar } from '@dicebear/core';
import * as openPeeps from '@dicebear/open-peeps';

const FACE = { working: 'driven', idle: 'calm', waiting: 'concerned', limited: 'tired', blocked: 'solemn', won: 'smile' };

export function avatarSvg(agentName, state) {
  return createAvatar(openPeeps, {
    seed: agentName,                 // the [agents.<name>] key, for example "backend"
    face: [FACE[state] ?? 'calm'],   // the state picks the expression
    accessories: ['glasses', 'glasses2', 'glasses3', 'glasses4', 'glasses5'], // no sunglasses: the eyes stay visible
    maskProbability: 0,
    size: 128,
  }).toString();
}
```

- The seed is the agent name only. A rename makes a new character, on purpose.
- The SVG has no background. The app draws the role colour disc behind it, so the disc follows the theme tokens.
- Render each avatar as an `<img>` (file or data URI), not as inline SVG. Inline copies share element ids and break each other's clip paths.
- The prototype ships the exported files: `avatars/<name>-<state>.svg`, for six demo names and six states.

## Role colours and marks

The role colour is a theatre-gel pastel. It is the avatar disc and the role chip, never a state.
The mark is a lucide icon on a small disc at the bottom right of the avatar (40 px and up).

| Role | Gel token | oklch | Mark (lucide) |
|---|---|---|---|
| Coordinator | `--gel-coordinator` | `oklch(0.84 0.085 62)` apricot | `compass` |
| Backend | `--gel-backend` | `oklch(0.81 0.075 265)` periwinkle | `server` |
| Frontend | `--gel-frontend` | `oklch(0.83 0.075 355)` rose | `app-window` |
| Reviewer | `--gel-reviewer` | `oklch(0.89 0.1 112)` citron | `scan-eye` |
| QA | `--gel-qa` | `oklch(0.85 0.08 165)` mint | `flask-conical` |

Mark and chip ink: `--gel-ink` `oklch(0.24 0.03 262)`. It passes AA on every gel.
Two agents with one role share the gel. The seed still gives each its own face (see `frontend` and `docs` in the demo).

## State treatments

Every state has a face, a shape on the avatar, and a word next to a lamp. Colour is never the only signal.

| State | Data that drives it | Face | On the avatar | Word and lamp |
|---|---|---|---|---|
| Working | Agent snapshot `state: working` (a live run or turn) | `driven` | Green ring with a turning arc (2.4 s loop) | "Working", solid green lamp |
| Idle | `state: idle` | `calm` | No ring. Slightly lower saturation | "Idle", hollow grey lamp |
| Waiting on the owner | The agent's issue is in Needs you (needs input) | `concerned` | Red cue lamp, top right, steady | "Needs you", red lamp with a soft ring |
| Limited | The harness reports a rate limit, with a reset time | `tired` | Dashed amber ring, still | "Limited until 09:50", hollow amber lamp |
| Blocked | The run stopped on a block (for example protected paths) | `solemn` | Solid red ring and the red cue lamp | "Blocked" or the block reason, red lamp |
| Shipped | Merged work only: the newest merge in "Merged today" (author, 40 px), the avatar stacks on merged PRs and the Done rail (20 to 24 px), the clean-day line (two most recent authors, 56 px), and the empty Needs you column (40 px) | `smile` | No ring, no mark | The PR number and time, or the clean-day sentence |

## Sizes

20, 24, 28, 32, 40, 56 and 72 px only.
20 to 24 px hide the role mark. 72 px is the Team card. 56 px is the coordinator chat header and the clean-day line.
28 px is the coordinator's message gutter. It stays sticky beside its cards while the thread scrolls.

## Harness marks

The Team pickers and the composer show the harness mark at 16 px, in the text colour.

| Harness | Mark | Source |
|---|---|---|
| claude-code | Claude Code | Simple Icons 16.39.0 (`claudecode`) |
| opencode | OpenCode | Simple Icons 16.39.0 (`opencode`) |
| codex | A plain rounded square with a prompt chevron | Authored for harnessd. Simple Icons has no Codex or OpenAI mark |
