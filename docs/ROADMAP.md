# Roadmap

This roadmap says what ships, what comes next and what comes later. The latest release is v0.1.1. The research behind the gap list is in [research/coding-platforms.md](research/coding-platforms.md).

## Now (shipped)

| Area | What works |
|---|---|
| Team | Coordinator, Backend, Frontend, QA and reviewer, each with its own harness, model, effort, skills and instructions |
| Harnesses | Claude Code, Codex and OpenCode run agents ([PARITY.md](PARITY.md)) |
| Tasks | Linear, and local markdown tasks in `.harnessd/tasks/` |
| Projects | Many Projects in one daemon, each with its own team, queue and repos |
| Loop | Grill, split, build, review, QA, merge gate, Needs input, pause |
| App | Studio, board, team, logs, settings and a chat with the coordinator |
| Config | One layered config, and `harnessd sync` for each harness's files |

## Next

- **More task sources.** GitHub Issues first, through the task-source interface.
- **A diff view in the app** (MET-348, parked now).
- **More harnesses.** Antigravity, Cursor and Grok are accepted as names. They have no adapter yet.
- **Junior and senior lanes.** A cheap or strong model by size and risk.
- **An npm release** of `@harnessd/cli`, so install is one line.

## Later

- Diff comments in the app.
- A live transcript of each run.
- Steering a running agent.
- A file tree and an app preview for the owner.
- Sandboxed and cloud runtimes.
- A cost figure in money, beside the token meter.
- A team canvas with personas.

The order inside Next and Later can change. A Linear milestone sets the real order.

## Gaps against similar tools

Each row is a feature that other tools document and harnessd does not ship. "Partly" means the tool documents a limited form. Each row links its sources. The full table, with all five tools, is in [research/coding-platforms.md](research/coding-platforms.md). Research date: 2026-12-08.

| Gap in harnessd | Who documents it | Source |
|---|---|---|
| Diff view | Claude Code, Codex, Conductor; OpenHands and T3 Code partly | [Claude Code desktop](https://code.claude.com/docs/en/desktop), [Codex review](https://learn.chatgpt.com/docs/code-review.md), [Conductor docs](https://www.conductor.build/llms-full.txt) |
| Live transcript | Claude Code partly (transcript view modes) | [Claude Code desktop](https://code.claude.com/docs/en/desktop) |
| Diff comments | Claude Code, Codex, Conductor | [Claude Code desktop](https://code.claude.com/docs/en/desktop), [Codex review](https://learn.chatgpt.com/docs/code-review.md), [Conductor docs](https://www.conductor.build/llms-full.txt) |
| Merge in app | Claude Code, Conductor; T3 Code partly (opens a PR) | [Claude Code desktop](https://code.claude.com/docs/en/desktop), [Conductor docs](https://www.conductor.build/llms-full.txt), [T3 Code](https://github.com/pingdotgg/t3code) |
| File tree | Claude Code and OpenHands partly | [Claude Code desktop](https://code.claude.com/docs/en/desktop), [OpenHands Agent Canvas](https://docs.openhands.dev/openhands/usage/agent-canvas/overview.md) |
| Preview | Claude Code; OpenHands and Codex partly | [Claude Code desktop](https://code.claude.com/docs/en/desktop), [OpenHands docs index](https://docs.openhands.dev/llms.txt), [Codex browser](https://learn.chatgpt.com/docs/browser.md) |
| Steering a running agent | OpenHands, Claude Code; Conductor partly | [OpenHands](https://docs.openhands.dev/sdk/guides/convo-send-message-while-running.md), [Claude Code desktop](https://code.claude.com/docs/en/desktop), [Conductor docs](https://www.conductor.build/llms-full.txt) |
| Cost in money | OpenHands, Claude Code | [OpenHands metrics](https://docs.openhands.dev/sdk/guides/metrics.md), [Claude Code costs](https://code.claude.com/docs/en/costs) |
| Sandboxes | OpenHands, Codex; Claude Code partly | [OpenHands docs index](https://docs.openhands.dev/llms.txt), [Codex sandbox](https://learn.chatgpt.com/docs/sandboxing.md), [Claude Code desktop](https://code.claude.com/docs/en/desktop) |
| Checkpoints | Claude Code; OpenHands partly (fork a conversation) | [Claude Code checkpointing](https://code.claude.com/docs/en/checkpointing), [OpenHands docs index](https://docs.openhands.dev/llms.txt) |

The research did not find these in the other tools: a Ready queue that runs from issue to merged PR with no one at the keyboard, a merge gate, and a coordinator that grills each issue against your spec. "Not found" does not prove a tool lacks them.
