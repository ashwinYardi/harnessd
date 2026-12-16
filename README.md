<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/lockup-dark.svg">
    <img src="assets/brand/lockup.svg" alt="harnessd" height="64">
  </picture>
</p>

<h3 align="center">One harness to rule them all.</h3>

<p align="center">
  Coordinate many coding harnesses from one place.<br>
  Set config and skills once. Build your dev team. Give it roles and tasks. Run your own software factory.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-16171A"></a>
  <a href="https://github.com/ashwinYardi/harnessd/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ashwinYardi/harnessd/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 24 or newer" src="https://img.shields.io/badge/node-%E2%89%A524-16171A">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/studio-dark.png">
    <img src="assets/readme/studio-light.png" alt="The Studio home view with demo data: what needs you, the running order of issues through Plan, Build, Review, QA and Merged, the team, and today's merges." width="880">
  </picture>
  <br><sub>Studio, the home view, with demo data.</sub>
</p>

> [!NOTE]
> harnessd is pre-release (v0.1 beta). It runs on macOS first. `@harnessd/cli` is not on npm yet, so [build it from source](#install).

harnessd is a local daemon. It drives the coding-agent CLIs you already pay for. You write the spec and the issues. Your team of agents plans, builds, reviews, tests and merges them.

## Tasks: Linear and local files
- **Linear** works today. The author uses it, so it came first.
- **Local markdown tasks** work too. One file per task in `.harnessd/tasks/`. No tracker and no Linear key.
- Other trackers, such as GitHub Issues, are next. See the [roadmap](docs/ROADMAP.md).

## What you get
- **A team with roles.** A coordinator, Backend, Frontend, QA and a reviewer. Each has its own harness, model, skills and instructions. An agent is a config, so one agent may run any number of runs at once. Builder parts are assigned by role and level.
- **Four harnesses.** Claude Code, Codex, OpenCode and Google Antigravity. Mix them per teammate.
- **One config, in layers.** Global, Project and repo files merge. `harnessd sync` writes each harness's native files.
- **Grilled issues.** The coordinator checks each issue against your spec before any code.
- **Isolation.** Each part runs in its own git worktree, branch and PR.
- **Real QA, then a gate.** QA checks the "Done when" list. Only approved, green PRs merge.
- **Your subscriptions.** harnessd drives each CLI. No vendor SDK and no model API key.
- **A control plane.** A local web UI with a board, a team view, logs and a chat with the coordinator.
- **Named chat threads.** Keep each topic in its own coordinator thread. Each thread has its own live session, so two threads run at once and a message during a turn steers it. A background subagent keeps working and reports into its thread after the turn.

## How it works
```mermaid
flowchart LR
  I[Ready issue] --> G[Grill and split]
  G -->|real question| N[Needs input<br/>you answer]
  G --> B[Build<br/>one worktree per part]
  B --> R[Review]
  R --> Q[QA<br/>Done when + tests]
  Q --> M{Merge gate}
  M -->|protected path| H[Waits for you]
  M -->|CI green, QA approved| D[Merged, issue Done]
```

The full method, and how to tune each step, is in the [guide](docs/GUIDE.md).

## Install
You need macOS (or Linux, without the background service), Node 24 or newer and the `gh` CLI signed in to GitHub. Linear needs an API key. Local tasks do not.

Until `@harnessd/cli` is on npm, build it from source with pnpm 10, and put a `harnessd` command on your PATH. Run the block with Node 24 active, for example `nvm use 24`. The wrapper names that Node by its full path, so the launchd service runs it too:

```bash
node -e 'process.exit(+process.versions.node.split(".")[0] < 24 ? 1 : 0)' || { echo 'harnessd needs Node 24 or newer'; exit 1; }
git clone https://github.com/ashwinYardi/harnessd.git && cd harnessd
corepack enable && pnpm install && pnpm build
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec "%s" "%s/packages/cli/dist/bin.js" "$@"\n' "$(command -v node)" "$PWD" > ~/.local/bin/harnessd
chmod +x ~/.local/bin/harnessd   # ~/.local/bin must be on your PATH
```

Flags, paths, the service and uninstall: [docs/INSTALL.md](docs/INSTALL.md).

## Quick start
In the repo you want the team to work on:

```bash
harnessd init     # finds or installs the harness CLIs, writes config, installs the skill pack
harnessd doctor   # one row per check, each failure prints its fix
harnessd run      # starts the daemon and the app
```

Open [http://127.0.0.1:4747](http://127.0.0.1:4747). Settings shows anything that still blocks. For Linear, paste your API key in Settings, Connections, and set `team_id` in `.harnessd/config.toml`. For local tasks, set `task_source = "markdown"`. Press **Start**, then move an issue to Ready. Details: [docs/INSTALL.md](docs/INSTALL.md) and [docs/CONFIG.md](docs/CONFIG.md).

## Safety
- **Merge gate.** A PR merges only when QA approved its head, CI is green and no protected path changed. A protected PR waits for you.
- **Limits.** Each task has a time and token budget. Large tasks must be split. By default one issue is in flight and one part runs at a time.
- **Kill switch.** `harnessd pause`, or the button in the UI, stops every agent.
- **Local only.** The API and UI listen on `127.0.0.1`.

## Roadmap and guide
- [Roadmap](docs/ROADMAP.md): what ships now, next and later, and the gaps against similar tools.
- [Guide](docs/GUIDE.md): the opinionated flow and how to change each step.

## Docs
| Doc | What is in it |
|---|---|
| [GUIDE.md](docs/GUIDE.md) | The method, and how to customise it |
| [ROADMAP.md](docs/ROADMAP.md) | Now, next, later |
| [SPEC.md](docs/SPEC.md) | What v0.1 is and is not |
| [INSTALL.md](docs/INSTALL.md) | Install, `init`, `doctor`, the service, Slack, uninstall |
| [LOOP.md](docs/LOOP.md) | The autonomy loop |
| [COORDINATOR.md](docs/COORDINATOR.md) | How the coordinator grills an issue |
| [CONFIG.md](docs/CONFIG.md) | Every config key and the merge rules |
| [SYNC.md](docs/SYNC.md) | The files `harnessd sync` writes |
| [MEMORY.md](docs/MEMORY.md) | The vaults and the memory MCP server |
| [API.md](docs/API.md) | The local HTTP API |
| [CTL.md](docs/CTL.md) | `harnessd ctl`: read and change the board from a shell |
| [PARITY.md](docs/PARITY.md) | What works through harnessd for each harness |
| [decisions/](docs/decisions) | Every design decision, with its reason |

## Contributing
The goal of v0.1.0 is that harnessd builds itself: its own agents take its Linear issues. People are welcome too. Read [CONTRIBUTING.md](CONTRIBUTING.md), then:

```bash
pnpm i && pnpm build && pnpm test
```

## License
[MIT](LICENSE). The brand files in [assets/brand](assets/brand) come with their own [rules](assets/brand/README.md).

## Credits
- Engineering skills from [mattpocock/skills](https://github.com/mattpocock/skills), MIT.
- The Impeccable design skill from [pbakaus/impeccable](https://github.com/pbakaus/impeccable), Apache 2.0.
- The wordmark is drawn from Inter, SIL Open Font License 1.1.
- Third-party UI code and its licences: [packages/ui/THIRD_PARTY_NOTICES.md](packages/ui/THIRD_PARTY_NOTICES.md).
