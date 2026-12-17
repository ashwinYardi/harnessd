# Product: harnessd

Read by the impeccable skill before any UI work. Source: docs/SPEC.md and docs/decisions/.

## What it is
A local daemon and desktop app that runs a team of coding agents (coordinator, Backend, Frontend, QA) on autopilot. The agents use the harness CLIs the user already pays for (Claude Code first). They pull Ready issues, work in isolated git worktrees, and auto-merge PRs that pass CI and QA.

## Who uses it
One developer, or a small team lead, who runs harnessd on their own Mac. They are technical. They check in a few times a day, and they want to know three things fast: what is running, what is blocked, and what needs them.

## Mode
**Operate, with craft (D-072).** It is a tool first: scanability, consistency and keyboard speed come first. On top of that core, the app should feel like a crafted team you enjoy working with: teammates with identity, motion that explains change, depth, and moments of delight.

## The surfaces in v0.1
- The board: issues by state.
- The agent list: each agent's current task, elapsed time and budget used.
- A live log pane.
- A pause and resume control. It is the kill switch (D-014), so it must always be visible and must give feedback within 1 second.
- Settings pages. They make setup a few clicks:
  - **Harnesses:** a compact grid of cards, one per harness CLI, in Global settings. Each card shows the maker's logo tile, version, state and one main action. The details open on demand in the shell's detail pane: found, version, binary path, signed-in state, limits and hold, the one command to copy, and the job output. A known-bad version warns and offers Update now. During a sign-in the pane shows the login link and device code to copy.
  - **Connections:** one row per connection (GitHub, Linear, Slack). Each row shows a live check result from `harnessd doctor` and the fix for a failure.
  - **Team:** the agents. The user adds an agent, picks its role, and assigns it a harness and a model.

## Setup pattern
Settings has two views, Global and Project, with a project switcher in the Project view. A page's cards show the service's logo and name, a state badge, what was found, the fix for a failure, and its actions. A Connection card answers "does this work, and if not, what do I do" without a click; a Harnesses card shows its state and one main action, and opens its details in the shell's detail pane.

## Pinned aesthetic
- Keyboard-first and fast to scan, with craft and character (D-072). Data rows stay tight, so one screen holds the whole team. Needs you stays the loudest thing on screen. Every action has a key.
- Each agent is a teammate: an original illustrated avatar, a name and a role, with its live state shown on the avatar.
- Motion explains change: cards travel, runs grow in, a merge settles. Depth and a gentle glow mark live work. Empty states, first run and finished work get small, original moments of delight.
- Real service logos (GitHub, Linear, Slack, Claude, OpenAI, OpenCode, Cursor, Google and git) next to their names, so the eye finds a service by its shape first. Inline logos are one color; the Harnesses logo tile shows the maker's brand colour when it keeps 3:1 on the raised tile (D-111).
- No emoji, no filler copy, no gradient text, no glass or backdrop blur (AGENTS.md, `impeccable detect`). Illustration is original and has a job: identity, an empty state or a moment of delight.
- Light and dark themes. Text contrast meets WCAG AA.

## UX rules
- Every view has loading, empty and error states.
- Every action works by keyboard, and focus is always visible.
- Live updates apply in place. The row under the pointer or focus keeps its place, and its contents update. Only the log holds new lines while scrolled up, and offers Jump to latest.
- Blocked and Needs input items are the loudest things on screen, because they are the only things that need the human.
