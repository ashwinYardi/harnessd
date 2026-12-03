# D-091 A Project is a folder with its own config layer

Status: accepted 2026-12-03. Issue: MET-402, part of MET-357. Amends D-004. Follows D-005, D-010, D-022, D-086 and D-089. Follows D-011.

Owner decision, 2026-12-01: a harnessd **Project** is one product made of a group of repos. Each Project has its own team, coordinator, task source, vault and limits. "Workspace" is no longer a term.

## The Project folder

A Project lives at `<globalDir>/projects/<name>/`, where `globalDir` is `$HARNESSD_HOME` or `~/.harnessd`. A name matches `^[a-z0-9][a-z0-9._-]{0,63}$`; any other name is a usage error and no file is written.

The folder holds `config.toml`, `AGENTS.md`, `vault/`, `state/` and `coordinator/` (the coordinator thread folder). `harnessd project add <name> --repo <path>...` creates it without a running daemon, and `harnessd project list` prints one line per Project in name order.

## The config layers (amends D-004)

Config merges in four layers: global, Project, repo, then the agent. A repo's `.harnessd/config.toml` is now the **repo layer**. Within each layer, `[agents.<name>]` tables and `agents/<name>.md` give the agent layer, which merges last per agent, as before.

`ConfigScope` gains `project`; the in-code name `workspace` becomes `repo`. Wire values that already say `repo` keep that value.

Instruction layers follow the same order: global `AGENTS.md`, Project `AGENTS.md`, repo `.harnessd/AGENTS.md`, then the agent's own block.

## The Project config.toml

It takes a top-level `repos` array of absolute, resolved repo paths. `repos` is valid only in a Project `config.toml`; in any other layer it is a config error. It also takes the same tables a repo layer takes today: `[agents.*]`, `[linear]`, `task_source`, `[limits]`, `[harnesses]`, `[skills]` and `[mcp]`.

A Project layer that sets `[secrets.*]`, `[qa]` or `[merge]` is a config error. Secrets stay global (D-030). `[qa]` and the merge-gate config stay in the repo layer (D-013), so the gate config does not move and no protected path changes.

## The Project lookup

The daemon runs the one Project whose `repos` holds the daemon's repo, compared after `realpath`. A repo listed in two Projects is a config error. `harnessd run`, `doctor`, `sync` and `loop --once` find the Project the same way. When no Project lists the repo, they fall back to the old two layers, with the repo as the repo layer. Only `harnessd run` migrates, in a later part.

## The roster copy

A new Project gets its own copy of the global default roster: `DEFAULT_AGENTS` merged with the global `[agents.*]` tables at the moment of `project add`. The copy writes each agent as a full `[agents.<name>]` table: `role`, `harness`, `model`, `effort`, the fallbacks, `opencode_permission`, `skills`, `character`, `avatar` and the agent's own instructions (D-079, D-085). Each field keeps the form the global layer gave it, so the team behaves the same after the copy. A legacy `fallback_harness` pair stays a pair, so the D-085 role fallback order still applies. A built-in model the global layer cleared stays `model = ""`.

`project add` stores each repo as its canonical git worktree root. It holds one lock, `projects/.add.lock`, across the name check, the repo check and the rename, so two adds never claim one repo. An add never takes over or deletes a lock it did not make; it waits up to 10 seconds, then fails and writes nothing.

Once a Project `config.toml` has any `[agents.*]` table, global `[agents.*]` tables no longer join the team merge for that Project. A global agent added or edited later does not reach it. Global agents stay the template for new Projects (D-086, D-089). Global settings, rules, skills and `AGENTS.md` still merge.

## Surfaces

`harnessd project add` resolves each `--repo` path and checks that it is a git work tree with `git rev-parse`. At least one `--repo` is required. A missing `--repo` or a bad name exits 2. A name that exists, a repo another Project lists, or a path that is not a git repo exits 1 with one message and writes nothing. `add` builds in `<globalDir>/projects/.<name>.tmp` and renames it into place.

`harnessd project list` prints the name and then its repo paths, one Project per line. With no Projects it prints nothing and exits 0.

## Out of scope

The first-start migration, moving loop state, the coordinator thread and the vault onto the Project folder, the memory MCP `project` scope, and the `project` layer value of `POST /api/team` and `POST /api/limits/token-budget` come in a later part (D-005, D-022). There is no UI change.

## No escalation

The owner decided the Project model, folder layout and migration in MET-357. The migration backs up first and never overwrites, so it can be undone. No money, secret or account is involved. `[merge]` and `[qa]` stay in the repo layer, so no protected path changes. The local API change only adds a value.
