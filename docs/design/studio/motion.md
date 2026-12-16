# Studio motion

Motion explains a change in real data. Nothing moves for decoration.
Each motion below starts from a daemon event, not from a timer.
In the prototype, the "Prototype motion" bar (or Shift+R, Shift+L, Shift+M) plays the three event motions.
Shift+D toggles the clean-day state. It is a data state, not a motion: the views re-render with no animation.

All values come from the motion tokens in tokens.md.
`prefers-reduced-motion: reduce` stops every animation and transition. The end state then shows at once.

| Motion | Trigger (real data) | Duration | Curve | What moves | Reduced motion |
|---|---|---|---|---|---|
| Working ring | An agent's state is `working` (a run or a coordinator turn is live) | 2400 ms loop | linear | A 34 percent arc turns around the avatar, over a faint full ring. Only while the run lives | The ring shows, still. The arc does not turn |
| Ring enter | An agent goes from idle to working | 260 ms | `--ease-out` | The ring fades in from 85 percent scale | The ring shows at once |
| Ring leave | A run ends, or the state leaves working, limited or blocked for a state with no ring | 180 ms | `--ease-in-out` | The ring shrinks to 85 percent and fades. The arc keeps turning until it is gone | The ring goes at once |
| State crossfade | An agent's state changes in the agents snapshot (Team card) | 180 ms | `--ease-out` | The new face shows underneath at full ink, and the old face fades out on top from full, under any face still fading, so a fast change never dips or jumps. The corner lamp and the state lamp cross their colours | The new face and lamp show at once |
| New run grows in | A run starts on an issue (board event: issue enters Build, or a new run id) | 340 ms row, then 340 ms track after 120 ms | `--ease-out` | The lane opens from zero height (grid rows 0fr to 1fr). Then the done part of its track (the 2 px tungsten rule) draws from the left | The lane and the track show at once |
| Merge lands | A PR merges (board event: issue moves to Done with a merged PR) | 260 ms exit, 420 ms settle, 520 ms ripple, 340 ms win in | exit `--ease-in-out`, settle `--ease-settle`, ripple and win `--ease-out` | The pending merge mark shrinks and fades. The Merged stop fills green and settles (0.4, 1.08, 1.0 scale; one small overshoot, no bounce). One green hairline ring expands and fades. The win slides into the top of "Merged today" from the left, with the author's smiling face at 40 px | The stop shows merged and the win shows at the top. Nothing moves |
| Card travel | An issue changes state on the board (drag, Move to menu, or a coordinator `harnessd ctl move`) | 340 ms | `--ease-out` | FLIP: the card starts at its old place, tilted 1.5 degrees at 102 percent scale, and travels to its new place. The cards under it in the new column slide down 300 ms | The card shows in its new column at once |
| View change | The owner picks a view (G then a key, or the sidebar) | 260 ms | `--ease-out` | The view fades in and rises 6 px | The view shows at once |
| Detail pane | The owner opens a card (click or Enter) or closes it (Esc) | 260 ms slide, 180 ms fade | `--ease-out` | The pane slides 16 px from the right and fades in | The pane shows at once |
| New message | A coordinator item or a pending owner message arrives live (a `coordinator.*` stream event or a send). The first history read, a snapshot refill and each streaming delta show at once | 260 ms | `--ease-out` | The message, card or new group fades in and rises 6 px (the View change values). An item already on screen never starts it again | The item shows at once |
| Card expand | The owner opens a tool card, the compaction summary or a plan card row (click, Enter or Space) | 260 ms | `--ease-out` | The body opens from grid rows 0fr to 1fr (the New run technique); the chevron turns 180 degrees. Collapsed, the body is inert | The body shows open at once |
| Copy confirm | The owner copies a code block (click, Enter or Space on Copy; MET-377) | 180 ms | `--ease-out` | The check icon grows in from 60 percent scale and fades in; the label reads Copied in `--go-text` for 1.5 s, then returns to Copy | The check and the word show at once |
| Hover | Pointer over a row, card, button or select | 140 ms | `--ease-out` | Background and border colour; cards gain `--shadow-2` | No transition; the colour changes at once |
| Press | Pointer down on a button or card | 100 ms | `--ease-out` | Scale to 0.97 (cards 0.985) | No scale |
| Busy spinner | A job the owner started runs: a button's write, a harness install or sign-in, a live tool call (MET-1069) | 1000 ms turn, only while that job runs | linear | The loader icon turns beside the words that say what runs. It goes when the job ends. It is a wait mark, not ambient motion: nothing turns while no job runs | The icon shows, still. The words keep the meaning |
| Theme change | The owner presses T | 180 ms | `--ease-out` | Background and text colour | Changes at once |

## Rules

- One ambient loop only: the working ring. It runs only while the agent state is `working`. The busy spinner is not ambient: it turns only while the job it names runs.
- No pulsing dots. Lamps are still. A lit cue lamp is steady, like a real cue light.
- No bounce or elastic curves. The merge settle has one 8 percent overshoot, then rests.
- View moves stay at 350 ms or less. Hover and press stay at 100 to 150 ms.
- A live update applies in place. The row under the pointer keeps its place.

## Where the code is

- Working ring: `.av-ring .arc` and `@keyframes ring-run`.
- New run: `motionRun()` and `.lane-wrap.is-new`, `.is-grown`, `@keyframes fill-grow`.
- Merge: `motionMerge()`, `.stop.is-landing`, `@keyframes settle`, `@keyframes ripple`, `.win.is-new`.
- Card travel: `motionMove()` (Web Animations API FLIP).
- New message and card expand (the app, MET-332): `--animate-chat-entry` and `.coord-thread` in `packages/ui/app/src/index.css`; `useEntrances()` in `coordinator-thread.tsx` and `Expand` in `coordinator-tool-card.tsx`.
