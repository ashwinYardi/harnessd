# D-091 A Project is a folder with its own config layer

Status: accepted 2026-12-03. Issues: MET-402 and MET-403, parts of MET-357. Amends D-004. Follows D-005, D-010, D-022, D-042, D-074, D-086, D-088 and D-089. Follows D-011. Amended by D-098: a Project owns its adopted Linear mapping (`[linear] adopted` and the mapped keys) and writes the root `task_source` on adoption.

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

## Paths on the Project (MET-403)

With a Project, the daemon keeps its files in the Project folder:

- Loop state: `<project>/state/loop.json`, `metrics.json` and `summary.json`. The global `paused.json` stays global.
- The coordinator thread: `<project>/coordinator/thread.jsonl` and `thread.json`. `thread.json` keeps the repo cwd (D-074).
- The vault: `<project>/vault/` (D-005). The memory MCP scope `project` reads it, and `workspace` stays its alias. Grill term notes and decision drafts go there (D-022).
- Task files stay in `<repo>/.harnessd/tasks/` (D-088).

With no Project, every path stays where it was.

## Save layers (MET-403)

`POST /api/team` and `POST /api/limits/token-budget` take a new `layer` value, `project`. When a Project lists the repo, `project` is the default. `repo` and `global` work as before. A global save edits only the template for new Projects. The response shape does not change, and the UI shows no label for it. The Team view and the member sheet send no `layer` until the owner picks This repo or All repos, so their ordinary saves take the default.

## The first-start migration (MET-403)

`harnessd run` migrates before the loop state, the chat store or the vault opens, in setup too. `doctor`, `sync` and `run --once` never migrate.

1. A Project that already lists the repo (after `realpath`) means nothing moves. Sources a crash left behind are logged in one line and ignored.
2. The name is the repo folder's base name, normalized to the name pattern. A Project with that name that does not list the repo means nothing moves: one log line, and the old layers run. The migration never merges into or overwrites a Project.
3. Backup: `<repo>/.harnessd/state`, `vault`, `config.toml`, `agents/` and `<home>/coordinator/<repo id>/` are copied to `<home>/backups/<ISO time>-migrate-<name>/`. Backups are never deleted automatically. A failed backup stops the migration, and the old layout runs.
4. Build `projects/.<name>.tmp`: `config.toml` with `repos`, the team, and the repo's `[linear]`, `task_source` and `[limits]`; plus `agents/*.md`, `state/`, `vault/` and `coordinator/`.
5. Rename the temp folder into place, under the add lock.
6. Remove the moved sources, and take `[agents.*]`, `[linear]`, `task_source` and `[limits]` out of the repo `config.toml` with the config text editor. Every comment, `[qa]` and `[merge]` stay.

The team in the Project is the merged roster of the old global and repo layers, in the roster-copy form, not the repo tables as written. A Project with agents leaves the global agent tables out of its merge, so a verbatim copy would lose what the global layer gave each agent. The merged roster keeps the merged config the same. A field that a moved `agents/<name>.md` sets stays in that file only, so the Project layer never sets it twice. The loader takes one instruction source per agent in a layer, so when that file has a body, the agent's other blocks join it in merge order (global first, then the repo body), and the Project `config.toml` has no `instructions` key for it.

An exit can come after the rename and before the repo `config.toml` loses the moved tables. Those tables would still win over the Project. So the backup folder holds a marker, `migration.json`, with the Project, the repo and a state: `pending` just before the rename, `done` after the cleanup, `abandoned` when the build fails. The build also writes `.migrated-from.json` into the temp Project folder, naming the backup folder, so the rename publishes it atomically with the moved files. A `pending` marker alone only proves the rename was tried. So a start resumes the cleanup only when the Project that lists the repo holds the stamp of that backup; a Project made another way, even with the same name and repo, never makes a start delete the sources. Such a start resumes the cleanup: it removes the moved sources and each moved root that still equals the backup's value, in one atomic write, then marks `done`. A root that differs from the backup is a repo override and stays. With a `done` marker or no marker (a Project made by hand), the repo config is never edited; a start only names what is left in one log line, `config.toml` included.

The edit of the tracked `.harnessd/config.toml` in the harnessd repo is a kept local change, so self-update does not block on it (D-042). The PR does not remove `[agents.*]` from the tracked file: the first start after the merge would then find no team to move. A human commits the slimmer repo config later.

## Out of scope

Running more than one Project in one daemon. A UI label for the `project` save layer.

## No escalation

The owner decided the Project model, folder layout and migration in MET-357. The migration backs up first and never overwrites, so it can be undone. No money, secret or account is involved. `[merge]` and `[qa]` stay in the repo layer, so no protected path changes. The local API change only adds a value.
