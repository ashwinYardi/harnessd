# Guide

This guide shows the flow harnessd expects, and how to change each step. The flow is opinionated. You can tune every step.

## The flow

```mermaid
flowchart TD
  S[1. Spec and decisions] --> O[2. Outcome issue with Done when]
  O --> R[3. Move to Ready]
  R --> G[4. Grill and split]
  G -->|real question| N[Needs input<br/>you answer]
  N --> G
  G --> B[5. Build<br/>one worktree and PR per part]
  B --> V[6. Review]
  V --> Q[7. QA]
  Q --> M[8. Merge gate]
  M -->|protected path| H[Waits for you]
  M --> D[Merged, Done]
```

| Step | What happens | You do |
|---|---|---|
| 1. Spec and decisions | `docs/SPEC.md`, decision records and a glossary hold what the product is and why. The coordinator reads them. | Keep them current. Add a decision when you change course. |
| 2. Outcome issue | One issue states one result. It ends with a **Done when** checklist. | Write the result, not the steps. |
| 3. Ready | The loop only takes issues in Ready. | Move an issue to Ready when it is clear enough. |
| 4. Grill and split | The coordinator checks the issue against the spec. It answers its own questions. It splits the issue into parts, each with a size and a repo. | Answer when it asks. A question moves the issue to Needs input. |
| 5. Build | Each part gets its own worktree and branch. A builder writes code and opens a PR. | Nothing. |
| 6. Review | A reviewer reads the PR like a senior developer. Blocking findings go back to the builder. | Nothing. |
| 7. QA | QA runs your test command and checks each Done when item. It can start the product. | Nothing. |
| 8. Merge gate | A PR merges when QA approved its head, CI is green and no protected path changed. | Review PRs that touch protected paths. |

Needs input is how the team asks you. Answer in the coordinator chat, or in a comment on the issue. The loop moves on to other work, and the answered issue resumes. A parent in Needs input gives its slot back (D-108).

Rules of thumb:
- Small issues merge faster. A large issue must be split.
- Put proof in Done when. QA can check "the API returns 404 for a missing key". QA cannot check "works well".
- Keep the spec current. The grill is only as good as what it reads.

## How many things run at once

harnessd runs few things at once on purpose. Parts of one ticket often touch the same files. Each merge then sends the next PR back for another build and QA round (D-040).

| Limit | Default | What it caps | Where |
|---|---|---|---|
| `limits.max_parents` | 1 | Split parents holding a slot | any layer |
| `limits.max_concurrent` | 1 (up to 3) | Agent runs of held parents at the same time | any layer |
| `limits.max_projects` | 2 | Projects building at once | global file only |
| `limits.max_runs` | 4 | Agent runs in the whole daemon | global file only |

How it works with the defaults:
- **One parent in flight** (D-050, D-108). The loop takes the top Ready issue in Linear's manual order. Other Ready issues wait. Each wait logs one line. One agent may run any number of runs at once (D-108).
- **Parts run one after another.** With `max_concurrent = 1`, one part builds, gets a PR and passes QA before the next part starts. Parts can also block each other with `blocks` relations.
- **Only a runnable parent holds a slot** (D-108). Grill and plan hold no slot. A parent in Needs input gives its slot back. A parent blocked by a file overlap holds no slot. A parent with no split record holds no slot.
- **Projects run in parallel** (D-092). Each Project has its own queue, up to `max_projects`.

How to change it:

```toml
[limits]
max_parents = 2      # two issues in flight
max_concurrent = 3   # up to three parts at once
```

- Raise `max_concurrent` to run parts of one parent at the same time. Expect more rebuilds when they touch the same files.
- Raise `max_parents` for several issues in flight. The file overlap gate applies at every value (D-108). A later issue waits when its planned files overlap an earlier one.
- Both limits hold together. Keys merge per layer, so a repo file overrides a Project or global file.
- `max_projects` and `max_runs` in a Project or repo file are a config error.

Full reference: [CONFIG.md](CONFIG.md), "Limits and token spend".

## Control a teammate

A teammate is a named agent with a role. Four things set its behaviour.

| Control | What it does |
|---|---|
| Harness and model | Which CLI runs it, and which model and effort |
| Instruction layers | The text the agent reads before it starts |
| Skills | Which skills its worktree keeps |
| Limits | Time, token and turn budgets |

### Instruction layers

An agent reads these, joined in this order with blank lines between:

1. Global `AGENTS.md`
2. Project `AGENTS.md`
3. Repo `AGENTS.md`
4. The agent's own instructions from each layer

The own instructions live in `agents/<name>.md` (the file body) or in the `instructions` key of `[agents.<name>]`. Role rules, such as the skills each role keeps, are built in. They are not config. Details: [CONFIG.md](CONFIG.md), "Merge rules", and [SYNC.md](SYNC.md).

Example member file, `.harnessd/agents/backend.md`:

```markdown
---
harness: codex
model: gpt-5
effort: high
---
Prefer small modules. Write the test first. Never touch the billing folder.
```

### Skills

- `skills` on an agent narrows the role's skill set. It never adds a skill the role leaves out.
- `[skills.<name>] enabled = false` turns a skill off for everyone. A later layer can turn it on again.
- Your own skills go in `~/.harnessd/skills/<name>/SKILL.md`. `harnessd init` installs the default pack and never edits your folders.

### Limits

```toml
[limits]
budget_minutes = { S = 30, M = 120 }
token_budget = { S = 3000000, M = 6000000 }
max_turns = { S = 80, M = 160 }   # optional builder turn cap
qa_max_failures = 2   # merge gate and failed review runs only; QA uses the stage maxRounds (default 4)
```

### Where to change it

| Where | How |
|---|---|
| Team view | Open a teammate card. Change its harness, model, effort, skills and instructions. Save to the layer you choose: global, Project or repo. |
| Settings, Team | The same fields as a table |
| Coordinator chat | Ask in plain words, such as "Give the backend teammate high effort and the tdd skill." The coordinator runs `harnessd ctl team set` and shows a result card. |
| A shell | `harnessd ctl team set backend --effort high --skills tdd --instructions-file backend.md` ([CTL.md](CTL.md)) |
| Files | Edit `config.toml`, `AGENTS.md` or `agents/<name>.md`, then run `harnessd sync` |

Change the team through the app, the chat or `ctl`, not by hand in `config.toml`. Those routes check names and keep your comments.

## Customise each step

| Step | Knob |
|---|---|
| Spec and decisions | `docs/SPEC.md`, `docs/decisions/`, `GLOSSARY.md` and your `AGENTS.md` |
| Ready | The task source: `task_source = "linear"` or `"markdown"` ([CONFIG.md](CONFIG.md)) |
| Grill and split | The coordinator's instructions and skills. Part size sets the budget. |
| Build | Builder harness, model, effort, skills and `max_turns` |
| Review | `[agents.reviewer]` harness and model. Review runs one pass; `max_review_rounds` is ignored (D-102). |
| QA | The `[qa]` table: test command and how to start the product ([CONFIG.md](CONFIG.md), "Live QA") |
| Merge gate | `[merge]` method and `protected_paths`. A set list replaces the defaults (auth, payments, secrets, release config), so copy the ones you keep. |
| Concurrency | The limits above |
| Pause | `harnessd pause`, or the button in the app |

The Workflow view (`G` then `W`) shows the stages the loop runs now, their version and the
history of changes. The coordinator changes stages from chat or `harnessd ctl`. The view has
one write: `U` undoes the last change. An undo that weakens a review, QA or merge gate needs
the owner's own confirm.

## Read the Project's docs

The Docs view (G then D) shows the Project's markdown as a tree. Each repo is one root, and the Project vault is the last root.

- A repo root lists the markdown files at the repo top level and under `docs/`.
- `/` searches titles and text. Enter opens a hit, and Esc goes back to the tree.
- A `local` chip marks a file that git shows as new or changed and not committed.
- `r` loads the tree and the open doc again. The view is read-only.

## Next steps

- Install and first run: [INSTALL.md](INSTALL.md).
- The loop in detail: [LOOP.md](LOOP.md).
- What is planned: [ROADMAP.md](ROADMAP.md).
