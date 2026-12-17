# Config reference

Config merges in four layers (D-004, D-091): **global**, then **Project**, then **repo**, then the **agent** layer. The first three are folders with the same shape; the agent layer is each layer's `[agents.<name>]` tables and `agents/<name>.md` files, merged last per agent. Any folder may be missing. Types and the validator live in `packages/shared/src/config.ts`; loading and merging in `packages/daemon/src/config/`.

```
~/.harnessd/                         global (or $HARNESSD_HOME when set)
  config.toml                        settings, all optional
  AGENTS.md                          instructions for every agent
  rules/<name>.md                    one rule per file; the name is the file name
  skills/<folder>/SKILL.md           plus any other files the skill uses
  agents/<name>.md                   one agent per file
  vault/                             memory notes, served over MCP (docs/MEMORY.md)
  projects/<name>/                   one Project
    config.toml                      repos, team, task source and limits
    AGENTS.md                        Project instructions
    vault/                           the Project's memory notes
    state/                           the Project's loop state
    coordinator/                     the coordinator thread

<repo>/.harnessd/                    the repo layer
  config.toml                        repo settings, such as [qa] and [merge]
  AGENTS.md                          repo instructions
  rules/, skills/, agents/           as in the global folder
```

## Project folder (D-091)

A **Project** is one product made of a group of repos. It lives at
`<globalDir>/projects/<name>/`, where `globalDir` is `$HARNESSD_HOME` or `~/.harnessd`.
A name matches `^[a-z0-9][a-z0-9._-]{0,63}$`; any other name is a usage error and writes
nothing.

A Project `config.toml` holds a top-level `repos` array of absolute, resolved repo paths,
plus the same tables a repo layer takes today: `[agents.*]`, `[roles.*]`, `[linear]`,
`task_source`, `[limits]`, `[harnesses]`, `[skills]` and `[mcp]`.

```toml
repos = ["/Users/you/Projects/app", "/Users/you/Projects/api"]

[linear]
team_id = "MET"
project = "app"
```

- **`repos` is Project-only.** In the global file or a repo `.harnessd/config.toml` it is a
  config error. Paths must be absolute; `project add` resolves them.
- **A Project may not set `[secrets.*]`, `[qa]` or `[merge]`.** Secrets stay global
  (D-030). `[qa]` and the merge-gate config stay in the repo layer (D-013), so the gate
  config does not move and no protected path changes.
- **The Project lookup.** The daemon runs the one Project whose `repos` holds its repo,
  compared after `realpath`. A repo listed in two Projects is a config error. When no
  Project lists the repo, `harnessd run`, `doctor`, `sync` and `loop --once` fall back to
  the old two layers with the repo as the repo layer.
- **The roster copy.** A new Project gets its own copy of the global default roster:
  `DEFAULT_AGENTS` merged with the global `[agents.*]` tables at the moment of `project
  add`. The copy writes each agent as a full `[agents.<name>]` table: `role`, `harness`,
  `model`, `effort`, the fallbacks, `opencode_permission`, `skills`, `character`, `avatar`
  and the agent's own instructions. Each field keeps the form the global layer gave it, so
  the team behaves the same after the copy: a legacy `fallback_harness` pair stays a pair
  and keeps the role fallback order (D-085), and a cleared built-in model stays `model = ""`.
  Once a Project `config.toml` has any `[agents.*]` table, global `[agents.*]` tables no
  longer join the team merge for that Project, so a global agent added or edited later
  does not reach it. Global agents stay the template for new Projects.
- **Where the Project keeps its files.** With a Project, the loop state (`loop.json`,
  `metrics.json`, `summary.json`) is in `<project>/state/`, the coordinator thread
  (`thread.jsonl`, `thread.json`) in `<project>/coordinator/`, and the vault in
  `<project>/vault/`. The global `paused.json` stays in `<globalDir>/state/`. Task files stay
  in `<repo>/.harnessd/tasks/` (D-088). With no Project, the old repo paths stay.
- **Save layers.** `POST /api/team` and `POST /api/limits/token-budget` take `layer:
  "project"`, the default when a Project lists the repo. `repo` and `global` work as before.
  A global save edits only the template for new Projects (docs/API.md). The Team view and
  the member sheet send no `layer` until the owner picks This repo or All repos, so their
  saves reach the Project.

### First-start migration (MET-403)

`harnessd run` moves today's repo into a Project the first time it starts, before the loop
state, the chat store or the vault opens. It runs in setup too. `harnessd run --once`,
`doctor` and `sync` never migrate.

1. **The second-start rule.** When a Project already lists the repo (after `realpath`),
   nothing moves. If a crash left old sources behind, the start logs them in one line and
   ignores them. A repo `config.toml` that still holds a moved table equal to the backup is
   named in that line too; a finished move never edits it again.
   The backup folder holds `migration.json`: `pending` just before the Project goes live,
   `done` after step 6. The build also writes `.migrated-from.json` into the temp folder,
   naming the backup, so the rename publishes it with the moved files. If an exit came
   between, and the live Project holds the stamp of that backup, the next start resumes
   step 6. A Project without that stamp never triggers it. The resume removes
   the moved sources and each moved root that still equals the backup's value, in one atomic
   write, then marks `done`. A root that differs from the backup is a repo override and stays.
   A Project made by hand has no marker, so its repo config is never edited.
2. **The name.** The Project name is the repo folder's base name in lower case, with other
   characters made `-`, cut to 64. For this repo it is `harnessd`. When a Project with that
   name exists and does not list the repo, nothing moves: one log line, and the old layers run.
   The migration never merges into or overwrites a Project.
3. **Backup.** It copies `<repo>/.harnessd/state`, `vault`, `config.toml` and `agents/`, and
   `<globalDir>/coordinator/<repo id>/`, to `<globalDir>/backups/<ISO time>-migrate-<name>/`
   (`repo/` and `coordinator/` inside). Backups are never deleted automatically. A failed
   backup stops the migration, and the old layout runs.
4. **Build.** It writes `projects/.<name>.tmp/`: `config.toml` with `repos` = the repo's
   `realpath`, the team, and the repo's `[linear]`, `task_source` and `[limits]` as written;
   plus `agents/*.md`, `state/`, `vault/` and `coordinator/`. The team is the merged roster
   of the old global and repo layers in the roster-copy form, so the merged config stays the
   same; with no repo team it is the plain roster copy. A field that a moved
   `agents/<name>.md` sets stays in that file only. A layer takes one instruction source, so
   when that file has a body, the agent's other blocks join it in merge order (global first,
   then the repo body) and the Project `config.toml` has no `instructions` key for it.
5. **Rename.** It renames the temp folder into place under the add lock.
6. **Remove.** It removes the moved sources and takes `[agents.*]`, `[linear]`, `task_source`
   and `[limits]` out of `<repo>/.harnessd/config.toml` with the config text editor. Every
   comment, `[qa]`, `[merge]` and every other table stays. In the harnessd repo this edit of
   a tracked file is a kept local change, so a self-update does not block on it (D-042).

### `harnessd project add` and `harnessd project list`

```
harnessd project add <name> --repo <path>...
harnessd project list
```

Both work without a running daemon and write files only.

- `add` stores each `--repo` path as its git worktree root (`git rev-parse
  --show-toplevel`, exactly as git prints it, then `realpath`), so a subdirectory or a symlink still matches the
  lookup from the repo root. At least one `--repo` is required. A missing `--repo` or a bad name exits 2.
  A name that exists, a repo another Project lists, or a path that is not a git repo exits
  1 with one message and writes nothing.
- `add` builds the folder in `<globalDir>/projects/.<name>.tmp` and renames it into place.
  It holds the lock `<globalDir>/projects/.add.lock` for the name check, the repo check and
  the rename, so two adds never claim one repo. An add waits up to 10 seconds for the lock,
  then exits 1 and writes nothing. No add takes over a lock it did not make. When a stopped
  add left the lock, the error names it; remove the folder by hand.
  It writes `config.toml` with `repos` and the roster copy, an `AGENTS.md` with a heading,
  and empty `vault/`, `state/` and `coordinator/` folders.
- `list` prints one line per Project in name order: the name, then its repo paths. With no
  Projects it prints nothing and exits 0.

The daemon's `POST /api/projects` (docs/API.md, MET-409) runs the same add, so the name,
repo, lock and rename rules above hold for both. It also takes the task source and writes it
to the new Project `config.toml`, after `repos`:

```toml
repos = ["/Users/me/code/app"]
task_source = "linear"   # or "markdown": local tasks in <repo>/.harnessd/tasks/ (D-088)

[linear]                 # only with task_source = "linear"
team_id = "MET"
project = "harnessd"     # optional
adopted = false          # a new Project waits for the owner's confirmation (MET-460 R3)
```

With `task_source = "markdown"` it writes no `[linear]` table. `project add` on the command
line writes neither key, as before. These keys are valid in the Project layer today.

## config.toml
```toml
# task_source = "linear"   # "linear" or "markdown" (D-087); see "Task source" below
[limits]
max_projects = 2   # global config.toml only: Projects building at once (D-092)
max_runs = 4   # global config.toml only: agent runs at once in the daemon (D-092)
max_concurrent = 1
max_parents = 1   # issues in flight in slots while runnable (D-108, D-110); the overlap gate applies at every value (D-096)
budget_minutes = { S = 30, M = 120 }   # L has no budget: split it (D-014)
token_budget = { S = 3000000, M = 6000000 }   # weighted; an unknown size counts as M (D-043)
cached_token_weight = 0.1   # a cached token counts this much of a new input token (D-043)
# max_turns = { S = 80, M = 160 }   # optional builder turn cap per size; no default, so builders have no cap (D-070). QA (S 40, M 80), reviewer (S 30, M 60) and grill/plan 50 are in code (D-045, D-047, D-094)
qa_max_failures = 2   # merge gate and failed review runs only (D-014, D-108); the QA stage maxRounds defaults to 4
# max_review_rounds = 6   # deprecated and ignored: review runs one pass (D-102)

[linear]
team_id = "MET"
project = "harnessd"
# The adoption keys are optional (D-096). The coordinator writes them after the owner confirms.
# milestone = "v1"
# area_labels = ["area:api", "area:ui"]
# adopted = true            # false on a new Project until the owner confirms
# adopted_at = "2026-12-06T10:00:00.000Z"
# [linear.states]            # a harnessd state to the workspace's state name
# ready = "Todo"
# in_progress = "Doing"
# needs_input = "Blocked"
# done = "Shipped"

[slack]                     # Slack #harnessd (D-015, D-021, docs/INSTALL.md "Slack")
channel = "#harnessd"       # a label only: the webhook fixes the channel
summary_time = "21:00"      # the daily summary, 24-hour "HH:MM"
time_zone = "Asia/Kolkata"  # an IANA time zone

[daemon]
port = 4747                 # the local API on 127.0.0.1 (docs/API.md); 0 picks a free port
self_update = true          # rebuild and restart after a merge into harnessd's own repo (docs/LOOP.md "Self-update")

[harnesses.claude-code]     # Settings → Harnesses writes this in ~/.harnessd/config.toml
bin = "/opt/homebrew/bin/claude"   # absolute path; wins over HARNESSD_CLAUDE_BIN and PATH

[harnesses.codex]
bin = "/opt/homebrew/bin/codex"    # absolute path; wins over HARNESSD_CODEX_BIN and PATH
model = "gpt-6.2-sol"       # optional: the harness default model (MET-343)
effort = "high"             # optional: the harness default effort, from the effort list

[secrets.linear]            # ~/.harnessd/config.toml only; a reference, never a value (D-030)
api_key = "op://Private/Linear/credential"   # or "env:MY_LINEAR_KEY"

[secrets.slack]
webhook_url = "env:MY_SLACK_HOOK"

[merge]                     # the merge gate (D-013, docs/LOOP.md "Merge")
protected_paths = ["**/auth/**"]   # replaces the default list below
label = "needs-human"       # put on a PR that waits for a human
method = "squash"           # squash | merge | rebase

[qa]
# Run in a fresh worktree at the PR head before the QA agent starts (docs/LOOP.md "QA").
setup_command = "pnpm install --frozen-lockfile --prefer-offline"   # "" skips it
test_command = "pnpm test"   # a failure means changes requested, whatever the agent says
# Optional: how QA runs the product. Unset means QA judges the tests and the diff only.
# kind, start, url, health, seed, build and env are described under "Live QA".

[roles.docs]                # optional: adds a role or overrides a preset by name (D-101)
kind = "builder"            # builder | reviewer | qa | advisor | architect | coordinator
skills = ["tdd", "domain-modeling"]  # optional: allowed pack skills; unset uses the backend set
instructions = """Write in STE."""   # optional: role instructions
areas = ["docs/**", "README.md"]     # optional: repo-relative globs; a leading ! excludes

[agents.backend]
role = "backend"            # a role name from [roles.*] or a preset
harness = "claude-code"     # claude-code | codex | antigravity | opencode | cursor | grok
model = "opus"              # optional, passed to the harness
level = "senior"            # optional: junior | senior; default senior (D-101)
effort = "high"             # optional: a level from the harness's effort list (MET-343)
skills = ["tdd", "codebase-design"]  # optional: narrows the role skill set
character = "peep-07"          # optional: saved Open Peeps preset ID
avatar = "avatars/backend.png"  # optional: path in this .harnessd/ folder, or a URL
instructions = "..."        # optional

[skills.tdd]                # one table per skill; see "Skills" below
upstream = "mattpocock/skills"    # written by harnessd init for each default skill
commit = "abeeaf95660ba9e8b7c753eb38f441ca707a8823"
enabled = false             # optional: drop the skill from this layer on

[mcp.docs]                  # a stdio MCP server for every harness (see docs/SYNC.md)
command = "npx"             # required
args = ["-y", "docs-mcp"]   # optional
env = { DOCS_MODE = "ro" }  # optional, string values
```
`merge.protected_paths` globs are matched against each changed file's repo path, ignoring case. `**` spans directories, `*` and `?` stay within one, `{a,b}` is either, and a glob without a `/` matches the file name at any depth. A PR that touches one is never merged by harnessd. The default list:

| Area | Globs |
|---|---|
| auth | `**/auth/**`, `**/auth.*` |
| payments | `**/payments/**`, `**/billing/**` |
| secrets | `**/secrets/**`, `**/*secret*`, `**/.env`, `**/.env.*`, `**/*.pem`, `**/*.key` |
| release config, and the CI the gate trusts | `.github/workflows/**`, `docs/RELEASING.md`, `**/.releaserc*`, `**/release.config.*` |
| merge-gate config | `.harnessd/config.toml` (holds `[merge]`), `**/CODEOWNERS`, `.github/settings.yml`, `.github/rulesets/**` |

Setting `protected_paths` replaces the whole list, so copy the defaults you want to keep.

## Roles (D-101)

Roles are Project data on fixed **kinds**. A kind is code: `builder`, `reviewer`, `qa`,
`advisor`, `architect` and `coordinator`. A new kind is a harnessd change, not a config key.
Five roles are presets; config adds roles or overrides a preset by name:

| Role | Kind | Allowed pack skills | Areas |
|---|---|---|---|
| `coordinator` | `coordinator` | all except `impeccable`, `code-review` | none |
| `backend` | `builder` | all except `impeccable`, `grilling`, `research`, `prototype`, `grill-with-docs`, `code-review` | `**`, `!packages/ui/**`, `packages/ui/**/*.md` |
| `frontend` | `builder` | all except `grilling`, `research`, `prototype`, `grill-with-docs`, `code-review` | `packages/ui/**`, `!**/*.md` |
| `qa` | `qa` | same as `backend` | none |
| `reviewer` | `reviewer` | all except `impeccable`, `grilling`, `research`, `prototype`, `grill-with-docs` | none |

`[roles.<name>]` takes `kind` (required), `skills`, `instructions` and `areas`. A role name
matches `^[a-z][a-z0-9-]{0,31}$`; any unknown key or kind is a config error. `skills` is
the allowed set of pack skills: every pack skill outside it is withheld from that role's
worktree, and an agent's own `skills` narrows the set further. A new role with no `skills`
gets the `backend` preset set. `areas` are repo-relative globs, with a leading `!` excluding;
a file under `packages/ui/` that is not markdown is the UI area. `instructions` are inserted
between the repo `AGENTS.md` and the agent's own instructions.

`architect` is the kind that grills and plans (D-109). Grill and plan use the first agent of
kind `architect` in name order, else the coordinator agent. A grill or plan stage `role`
still wins and may be kind `architect` or `coordinator`. The architect is not a preset role.
It uses the coordinator harness order, turn cap and metrics. The coordinator keeps the
review decision, triage, babysit, the merge gate and the chat.

A role's `areas` also pick each part's builder role (D-101). For one file, the owning builder
role is the role whose matching positive area glob is most specific: specificity is the length
of the glob's literal prefix before its first wildcard, and a tie goes to role order, then
name. A part takes the role that owns most of its files, with ties in role order; a part with
any UI-area file takes a role whose areas match that file (D-071). The plan rule `area_role`
rejects any other role and its fix names the owning role. The plan rule `no_agent` rejects a
part whose role has no agent, or a senior part whose role has no senior agent, naming the role
and the level. A `role:<name>` label on the parent overrides the plan at split (case and
surrounding whitespace ignored); it must name a role of kind `builder`, or the parent moves to
Needs input before any plan run.

The presets are the base under every config layer. Each layer's `[roles.<name>]` table
merges by name field by field, and the repo layer wins. Once a Project defines any
`[agents.*]` table, the global `[roles.*]` tables stop joining that Project's role merge,
as global agents do (D-091). The effective role set is the valid list for `[agents.<name>]`
`role` and for Team validation; an agent's role must exist there.

The loop, adapters and prompts ask the role's **kind**, not its name: turn caps,
reviewer/QA behavior, the advisor read-only mode, the plan's accepted builder roles, QA's
UI area, and skill withholding all follow the role record. Grill and plan use one planning
agent: the first architect, else the coordinator (D-109). Review and QA each pick the first
agent of the matching kind in name order, with the agent named after the role first. Busy state does not matter: one agent may run any number of runs at once (D-108).
A Project can use any role name of the right kind. `harnessd ctl role` and
`GET/POST /api/roles` read and edit `[roles.<name>]` tables (docs/CTL.md, docs/API.md).

## Agent levels (D-101)

Each agent has a level: `junior` or `senior`. Set it in `[agents.<name>]` (or the same key in
the `agents/<name>.md` frontmatter):

```toml
[agents.backend]
role = "backend"
harness = "claude-code"
level = "junior"
```

`level` is optional and merges per layer like `model`: a later layer overrides an earlier
one. A missing level means `senior`, so the default roster and every agent configured
before levels stays senior. Any other value is a config error. `GET /api/team` returns the
level of every agent, with `senior` when config sets none; `harnessd ctl team set <name>
--level junior|senior` writes it.

The plan also assigns each part a level: `junior` only for an S part with a narrow change
and no protected path, `senior` otherwise. The split writes `**Level**: junior|senior` in
the part body; a body with no Level line reads as senior. A junior part that lists a file
matching its repo's `merge.protected_paths` becomes senior at split, with the log line
`<key>: protected path <file>, level senior`. See docs/LOOP.md "Split".

Dispatch assigns each part to the first agent on its role in name order. Junior parts take
the first junior agent, or fall back to the first senior agent with one log line. Senior
parts require a senior agent. An agent is a config, not a seat: one agent may run any
number of runs at once, and busy state is not a criterion (D-108). When no agent matches,
the part stays in Ready and logs `<part key> waits, no <level> <role> agent` once per
change. A counted failure on a junior part makes its next run a senior retry (D-014). A
send-back keeps the part's level and uses its previous agent so it can resume the session
(docs/LOOP.md "Dispatch").

## Task source (D-087)
`task_source` is a top-level key. It takes `"linear"` or `"markdown"`. Any other value is a config error.

- **Default.** An explicit `task_source` always wins. Without it, the source is `linear` when the merged `[linear]` table has a `team_id` or a `project` in any layer, else `markdown`.
- **Layers.** It merges like the other scalar keys: the repo file wins over the Project and global files.
- **Linear checks.** `linear.key`, `linear.team`, `linear.states` and `linear.adopted` run only for the `linear` source. For another source they are left out, and the loop needs no Linear key or team.
- **Picking it.** Settings, Connections writes it through `POST /api/task-source` (docs/API.md) to the repo `.harnessd/config.toml`, as a text edit that keeps comments. `harnessd init` writes `task_source = "markdown"` to the global config when no Linear key is found (docs/INSTALL.md). A change applies when the loop is next built, at daemon start or Start. Tasks are not copied between sources.
- **Factory.** Both sources have a factory (docs/LOOP.md "The markdown source"). A selected source with none gives the blocking check `tasks.source`.

The interface and how to add a source are in docs/LOOP.md "Task source".

## Linear adoption (D-096, D-098)
A Project connects one Linear workspace: the organization one key reaches. It uses one team (`team_id`). On connect, the coordinator reads the workspace through `GET /api/projects/<name>/linear/survey` (docs/API.md) and proposes the structure in chat: the team, the state mapping, the area labels, the milestone, the title pattern and the body template. It asks the owner with a question card for every unsure point, through `harnessd ctl question` (docs/CTL.md). The owner's confirmation is saved in the Project `config.toml` and sets `adopted_at`.

`[linear] adopted` and the mapped `[linear]` keys are a Project-layer choice (D-098, an exception to D-091): a repo `[linear]` may be merged for validation, but it cannot mark the Project adopted or override the confirmed mapping. A pending `adopted = false` in any layer wins.

The `[linear]` table takes these optional keys, valid in the Project and repo layers like the rest of the table:

- `milestone`: the project milestone new issues use.
- `area_labels`: the labels that name an area in this workspace.
- `states`: a table that maps each harnessd state (`backlog`, `ready`, `in_progress`, `in_review`, `done`, `needs_input`, `canceled`) to the workspace's state name. An unknown key or a non-string value is a config error.
- `adopted`: `false` on a newly connected Project, so it stays pending until the owner confirms; `true` after adoption. Absent on a config that predates the marker. It is the Project's own confirmation record, so only the Project `config.toml` sets it: a global or repo value is ignored. Every other `[linear]` key keeps the normal layer order.
- `adopted_at`: an ISO time. It records that the owner confirmed the proposal.
- `title_pattern`: the confirmed pattern for a new issue's title; `""` means none.
- `body_template`: the confirmed sections of a new issue's body, as markdown; `""` means none.

An adoption writes explicit "none" values, so a global value the owner did not confirm cannot come back: `project = ""`, `milestone = ""` and `area_labels = []`. The source reads an empty project or milestone as no filter and an empty list as no area labels. The adopt route also accepts an omitted, null or empty `project` or `milestone` in its body.

The Linear source resolves each harnessd state through `[linear.states]`, and keeps today's name when the map does not set it: Backlog, Ready, In Progress, In Review, Done, Needs input, Canceled. The mapping covers the Ready read, the Needs input filter, the board filter and tick read, moves, state lookups and issue creation. Every Linear read returns harnessd's name in `state` and the raw Linear name in `linearState`. The `linear.states` check verifies the mapped names. A config with no marker and none of the mapping keys loads unchanged and counts as adopted, so an older Project never stops.

`linear.adopted` is a blocking check: a Project with a key and a `team_id` and `adopted = false`, or with a `team_id` but no `adopted_at` and at least one of the mapping keys, stays in setup with the fix `Confirm the Linear proposal in the coordinator chat`. Set `adopted = true` and `adopted_at` (the adopt route writes both) only after the owner confirms. Adopting moves, edits and relabels no existing issue; the loop takes only the mapped Ready issues, in manual order.

A Project takes its own key from the app's Add Project dialog, or from `harnessd project connect-linear <name> --key-stdin` (or `--key-ref op://…|env:NAME`). The key value is never an argv item. The command posts to the Project secret route; with no running daemon it exits 1 with `start harnessd run first`. A save posts one notice to the coordinator chat and starts the survey turn; a running turn leaves only the notice, and `POST /api/projects/<name>/linear/propose` starts the turn later. A Project added from the app or API starts with `[linear] adopted = false`, so Start waits for the owner's confirmation.

The owner's confirmation is written only by `POST /api/projects/<name>/linear/adopt`, through `harnessd ctl linear adopt --json <file|->`. The route merges the repo layer's `[linear]` over the confirmed body and validates that effective mapping against a fresh survey. A repo key that would replace the confirmed choice is refused with 409 `linear_mapping_conflict` before any write, because D-096 saves the owner's choice. The route creates only the states the owner named in `createStates`, and writes only the Project `config.toml` `[linear]` table with the config text editor. It writes the canonical effective team, project, milestone, states and labels, so the saved choice matches the queue the loop polls (MET-460 R1). It also writes the root `task_source = "linear"`, so a Markdown Project that adopts Linear keeps the source after a restart (MET-460 R4), and `adopted = true`. Every comment and every other table stays, and the config validator runs before the write. If the repo layer's `.harnessd/config.toml` sets another `task_source`, the route refuses with 409 `task_source_conflict` before any write, because that layer merges last and would leave the live and saved sources disagreeing. It sets `adopted_at` to the current ISO time. The queue reservation is committed and the task source swaps at the next tick boundary, after an in-flight tick settles but without waiting for the agent runs it dispatched; the route answers only after the switch, so the next issue filing uses the new defaults (MET-460 R2, R4). A mismatch is 400 `invalid_body` with the unknown names, and nothing is written. The coordinator never edits config.toml by hand. New issues created through the task source (`ctl create`, the board writer, review follow-ups and coordinator filing) default to the adopted team, project, milestone and area labels when the caller does not set them.

## Limits and token spend
`limits.max_concurrent` defaults to **1** (D-040). A user may set 1 to 3 (D-014 cap). Parallel parts of one parent touched the same files, and each merge sent the next PR back for another build and QA round. With 1, a ticket's parts run one after another: one part, one PR, one QA pass at a time.

`limits.max_parents` defaults to **1** and caps the parent slots (D-108). Since D-110 an issue in flight is an issue built on itself, or a split parent from before D-110. Grill and plan hold no slot. A split parent takes a slot only when it passes the overlap gate and is not in Needs input. It keeps the slot until it is Done, Canceled, in Needs input or blocked by an overlap, then gives the slot back and keeps its split record. `loop.json` keeps the holders in `parentSlots`. A free slot goes to the waiting parent with the oldest split record, and a holder is never preempted. A new grill starts only when a slot is free, fewer than `max_parents` split parents wait, and the run admission allows it. It is a positive integer that merges per layer like the other `limits` keys, so a repo layer overrides a Project or global one. Zero, a negative number or a non-integer is a config error. It sits next to `max_concurrent` and does not replace it: `max_concurrent` still caps agent runs at the same time, and both limits hold.

The file overlap gate applies at every `max_parents` value (D-108). A split parent takes a slot only when its planned files do not overlap the files an earlier in-flight parent still holds or any current holder. A folder or glob entry in a Files list counts as an area. A split record with no `files`, from before D-096, counts as overlapping everything and fails closed. A build-time overlap gives the later parent its slot back until the earlier one is Done or Canceled. A parent that overlaps keeps no slot, and its parts log `<part key> waits, <parent> overlaps <with> on <file list>`.

`limits.max_runs` defaults to **4** and caps every agent run in the daemon, in all Projects (D-092). Grill, plan, builder part, reviewer, QA agent, review decision and triage runs count. The coordinator chat, a tests-only QA round, the QA app and limit reads do not. `limits.max_projects` defaults to **2** and caps the Projects building at once. A Project is building while it has a split parent that holds a slot (D-108). Both keys are valid **only in the global `config.toml`**: a Project or repo layer that sets either one is a config error, `limits.<key>: only valid in the global config.toml`. Both are positive integers; zero, a negative number or a non-integer is a config error with the text `expected an integer >= 1`. They sit next to `max_parents` and `max_concurrent`, which stay per layer, and all four limits hold together.

`limits.max_review_rounds` is **deprecated and ignored** (D-102). Each part gets one review pass: the builder fixes the findings once, and the part goes to QA with no re-review. So no round cap applies. The key still parses, so an old config loads with no error. It must still be a positive integer when set, and it changes nothing. Remove it from your config when you next edit it. `qa_max_failures` now caps only the merge gate and a review run that gives no verdict (D-108). QA uses the QA stage's `maxRounds`, default 4. A QA round escalates when the failing case count did not drop since the previous failed round, or on the fourth failed round (D-108).

`limits.token_budget` is the **weighted** tokens one parent may spend across its grill, plan, part and QA runs, keyed by size like `budget_minutes`: `S = 3000000`, `M = 6000000`. An unknown size counts as M, and so does L, which never runs.

The weighted sum is `input + output + round(cached × limits.cached_token_weight)`. `cached` is cache read plus cache write; the weight applies to both together. `cached_token_weight` is a number from 0 to 1, default `0.1`, and merges per layer like the other `limits` keys. At `1` the budget is the old raw count. Before a part run, QA run or rework round starts, the loop compares the parent's weighted sum with the budget. At or over it the loop starts nothing, moves the parent to Needs input, posts one comment with the weighted total, the budget and the raw input, cached and output parts, and sends one notice (D-011). A run in flight finishes. When a human moves the parent back to Ready, the count starts again from the escalation point.

`loop.json` keeps the raw sums under `usage` (input, cached and output), so a restart does not lose them, an old file still loads, and the board's token count stays the raw sum. Only the budget comparison and the Needs-input comment use the weight.

**Why weighted tokens, not cost per harness (D-043).** Codex reports no cost (D-032), and OpenCode reports cost only for some providers (D-036). A price table would go stale, and a missing cost would make the budget unlimited. A weight applies to every harness and needs no pricing data. Cached input is billed far below new input, so counting it in full made one 13-minute MET-128 build look like 12.5M tokens and trip the old M default before QA. At `0.1` that build is 1,470,055 weighted tokens. The weight treats cache writes as cheap too; that error is small where it matters because Codex reports `cacheWrite` 0, and OpenCode's providers mostly report 0 or a write at or below input. Claude Code reports the most cache writes.

**The defaults fit one M ticket (D-043).** Two MET-128-sized builds (2 × 1,470,055), one QA round (335,000 weighted) and 540,000 raw grill and plan tokens total 3,815,110 of 6,000,000. S is half of M.

### Turn caps and tool output (D-045)
`limits.max_turns` is the model turns one **builder** part run may take, keyed by size like `budget_minutes`, for example `S = 80`, `M = 160`. It has **no default**: a builder run has no turn cap unless the config sets a value for its size (D-070). A value is a positive integer per size, and an unknown size counts as M. It is optional and merges per layer like the other `limits` keys. Zero, a negative number, a non-integer or a size key other than S or M is a config error. The loop reads the part's size before it starts the run.

The other kinds have caps in code, not in config: **QA S 40 and M 80** for the parent's size, **reviewer S 30 and M 60** for the part's size, and **grill and plan 50** (D-109). QA judges one PR against a checklist, and grill and plan write one reply. A QA cap of 40 for every size stopped the QA of a 17-file M PR twice with no verdict (D-047).

A turn-capped review retries once at double the cap (S 60, M 120), and a second capped run goes to Needs input (D-094).

A run at its cap ends `error` with `turn cap (<n> turns)` and no failure reason. It is not shipped; it follows the normal error rule: one attempt is counted, the worktree is kept when it holds unshipped work, and the next attempt resumes the same branch (D-039). A turn-capped QA run is not judged, so it counts no QA failure (D-052). A turn-capped grill or plan run is an error run; the plan retries once, and a second bad plan moves the parent to Needs input (D-049).

**Sizing, if you set a cap.** The numbers come from MET-131 and D-043.
- A MET-128 build averaged about **22.6k weighted tokens per turn** (1,470,055 weighted tokens over about 65 turns). 80 turns is about **1.8M** weighted tokens, under the S budget of 3M. 160 turns is about **3.6M**, under the M budget of 6M.
- A 65-turn MET-128 build fits S with room to spare. The 190-turn builds measured on 2026-11-22 are the runaway case that the cap stops.
- With no builder cap, the wall-clock budget (S 30 minutes, M 120 minutes) is the only mid-run stop on a running builder. The stall check stops a silent run. The token budget gates the next start, not the running one; a mid-run token stop is an open follow-up (D-070). These still apply when a cap is set. The first limit that a run hits stops it. A time-budget stop stays `timeout`; a turn-cap stop is `error`.

**The tool-output cap per harness.** Each cap keeps one tool result near 5k tokens (20,000 bytes is about 5k tokens). One 50 KiB result is about 12.8k tokens, and every later turn sends it again. These values were checked on the versions named here:
- **Claude Code 2.1.329:** `BASH_MAX_OUTPUT_LENGTH=20000` in the child's environment, about 5k tokens of one Bash result. The default is 30,000 characters.
- **Codex 0.171.0 or later:** `-c tool_output_token_limit=5000` in the argv, with the other `-c` options and before `--`.
- **OpenCode 2.3.2:** the documented `tool_output` key. Builder worktree sync writes `tool_output.max_bytes = 20000`, about 20 KiB, and `max_lines = 2000`, the documented default. Owner sync, QA sync and coordinator sync leave `tool_output` alone. The schema documents `tool_output.max_lines` (default 2,000) and `max_bytes` (default 51,200, about 50 KiB).

**OpenCode compaction for builder runs (D-045).** Builder worktree sync writes `compaction` into `opencode.json` on OpenCode 2.3.2:
- `auto = true`;
- `keep.tokens = 20000`, above the documented default of 15,000, so the recent tail keeps more exact detail;
- `buffer = "50%"`. The docs define `buffer` as the share of the model's context window kept free, so on a 200k window compaction starts at about 100k tokens.

The 190k average turn is close to a 200k window, so the 100k target leaves room for a summary plus the 20k tail. Owner sync, QA sync and coordinator sync do not write `compaction`. Sync replaces `compaction` and `tool_output` as whole keys, as it does for `permission` (D-038).

A Codex `exec` prompt sends one `turn.completed`. The Codex adapter therefore counts each completed tool item as one turn (a command run, a file change, an MCP tool call or a web search), and uses that count in both the cap and the run log line. A `todo_list` item is not a turn.

### Which model for QA, and which for builders
- **QA:** a fast, low-cost model at medium effort. QA reads one PR diff against a checklist, and harnessd runs the tests itself, so it needs little reasoning. Example: an OpenCode flash model.
- **Builders:** a capable model, because a builder run is a long agent loop and tool turns resend the context. Use a top model only for an M part or after a QA failure. Examples: a top Codex or Claude model as the fallback.
- Set these per agent in `[agents.<name>]` with `harness` and `model`; docs/CONFIG.md "OpenCode agents" and "Codex agents" show the ids. A hold on the main harness uses `fallback_harness` and `fallback_model`.

### Per-issue model label
A Linear label on a part, or on its parent, sets the harness, model and effort of the builder runs of that issue only (MET-387). The prefix `model:` is matched ignoring case, with surrounding spaces trimmed. The harness id follows in lowercase: `claude-code`, `codex` or `opencode`. Model text keeps its case.

| Harness | Grammar | Example |
|---|---|---|
| `codex` | `model:codex/<model>` or `model:codex/<model>/<effort>`, split on the last slash | `model:codex/gpt-6.2-sol/high` |
| `claude-code` | `model:claude-code/<model>` or `model:claude-code/<model>/<effort>` | `model:claude-code/opus` |
| `opencode` | `model:opencode/<provider>/<model>[#variant]`; no effort segment, because the `#variant` is the effort (D-036) | `model:opencode/deepseek/deepseek-chat#high` |

- **Precedence.** The loop reads the labels of the part and its parent at every dispatch. A valid label on the parent applies to every part of that parent. A valid label on the part wins over the parent's for that part. A label added later applies from the next run; a run in flight finishes as it started. A label with no effort runs the harness's `[harnesses.<id>] effort` default, if one is set. The split copies only area labels to sub-issues.
- **Reach.** Builder part runs only (backend and frontend), first runs and send-backs. Grill, plan, the review decision, triage, review and QA keep their own agent config.
- **Invalid labels.** An unknown harness id, an empty model, an effort outside the harness's effort list, an extra segment, and two different `model:` labels on one issue are invalid. The label is ignored and the agent's own config applies. The loop logs `<key>: model label "<label>" ignored (<reason>)` once per issue and label set; a restart may log it once more. Model ids are not checked against the live model list: a model the CLI refuses fails the run like any bad model.
- **Fallbacks.** The label replaces only the main harness, model and effort. The agent's `fallbacks` list, or the role order, still follows (D-085). A held, missing or signed-out harness is still dropped and the run switches as D-048 says. A step after the main one uses its own model, not the label's. A send-back resumes the stored session only when its harness equals the harness the run starts on; otherwise it runs cold with `session on <harness>, run on <harness>` (D-046).

## Live QA
Live QA is off by default. `qa.kind` turns it on: harnessd starts the product the PR builds, and QA checks each Done-when item against it (D-013, MET-169). With no `kind`, QA reads the diff, the CI result and the test output, as before. Any run key below set without `kind` is a config error, so a stray `start` never starts an app.

| Key | Type | Meaning |
|---|---|---|
| `kind` | `web`, `api` or `cli` | How QA runs the product. Required to turn live QA on. |
| `start` | command | Required. Starts the product. `{port}` is replaced with a free port for `web` and `api`. For `cli` it is the command QA calls; harnessd does not run it as a server. |
| `url` | string | Required for `web` and `api`; must contain `{port}`. Not allowed for `cli`. Where the product answers. |
| `health` | path or command | Required for `web` and `api`: a path resolved against `url` that must answer before QA starts. Optional for `cli`: one command run after `build` and `seed`. |
| `seed` | command | Optional. Runs once after `build` and before health checks. |
| `build` | command | Optional. Runs before `start`, e.g. to build the product. |
| `env` | array of names | Optional. Names of variables passed from the daemon's environment to the product's commands. Names only, never values; each matches `^[A-Z_][A-Z0-9_]*$`. |

Every kind requires `start`. `web` and `api` also require `url` and `health`. `cli` forbids `url`. Optional commands are non-empty strings when set.

harnessd reads this table from the **main checkout's** repo layer, never from the PR head's `.harnessd/config.toml`. QA runs before the merge gate, so a PR must not be able to change the commands harnessd runs. The PR's code still builds and runs, through `setup_command`, `build`, `start` and `test_command`.

A web app:
```toml
[qa]
kind = "web"
setup_command = "pnpm install --frozen-lockfile"
test_command = "pnpm test"
build = "pnpm build"
seed = "pnpm db:seed"
start = "pnpm preview --port {port}"
url = "http://127.0.0.1:{port}"
health = "/"
env = ["DATABASE_URL"]
```

An API:
```toml
[qa]
kind = "api"
test_command = "go test ./..."
start = "go run ./cmd/server -addr 127.0.0.1:{port}"
url = "http://127.0.0.1:{port}"
health = "/healthz"
env = ["DATABASE_URL", "REDIS_URL"]
```

A CLI. It has no URL: QA calls `start` for each check, and `health` is one command that must exit 0 after the build.
```toml
[qa]
kind = "cli"
test_command = "pnpm test"
build = "pnpm build"
start = "node dist/cli.js"
health = "node dist/cli.js --version"
```

## Secrets
The Linear key and the Slack webhook url are secrets (D-030). Settings, Connections saves them; docs/INSTALL.md "Secrets" has the steps.

| Id | Reference key | Fallback variable |
|---|---|---|
| `linear.api_key` | `[secrets.linear] api_key` | `LINEAR_API_KEY` |
| `slack.webhook_url` | `[secrets.slack] webhook_url` | `HARNESSD_SLACK_WEBHOOK_URL` |

**Lookup order**, for each secret:
1. A saved value in `~/.harnessd/secrets/<id>` (folder `0700`, file `0600`).
2. Else a reference in `[secrets.<service>]` of `~/.harnessd/config.toml`.
3. Else the fallback variable.

**A Project's own Linear key (MET-409).** A Project may save its own `linear.api_key` value in
`~/.harnessd/secrets/project.<name>.linear.api_key` (same folder and modes), through
`POST /api/projects/<name>/secrets/linear.api_key`. For that Project's loop and checks, it
comes before step 1. It is a value only: references stay global, and a Project layer may not
set `[secrets.*]` (D-091). Status names its source `saved (Project)`.

A value and a reference are never both set: saving one removes the other.

**References.** `op://vault/item/field` (or `op://vault/item/section/field`) is read with `op read --no-newline <reference>`, with no shell, at use time. `env:NAME` reads the variable `NAME`; `NAME` is letters, digits and `_`. A reference that cannot be read is an error, not a fall-through to the next step: `linear.key` fails and names the reason.

**Rules.**
- `[secrets]` is allowed only in the global config.toml. In a Project or repo config.toml it is an error, so a Project or repo cannot point your secrets elsewhere.
- A value in `[secrets]` that is not a reference is an error. The error never repeats the value.
- `webhook_url` under `[slack]` is still an unknown-key error.

**Fallback harness.** `fallback_harness` (a harness id) and `fallback_model` (a string) are optional. Default: no fallback (D-035).
- While a usage limit holds the agent's `harness` (docs/LOOP.md "Usage limits"), its runs use the fallback harness and model.
- The loop uses the fallback only when it has an adapter and no hold of its own. Otherwise the run waits in Ready.
- Without `fallback_model`, the fallback harness uses its own default model.
- A `fallback_harness` equal to `harness` is ignored.
```toml
[agents.backend]
harness = "claude-code"
model = "opus"
fallback_harness = "codex"   # while Claude Code is limited
fallback_model = "gpt-5"
```

**Fallback list (D-085).** `fallbacks` is an ordered array of inline tables on `[agents.<name>]`. Each step has a required `harness` (a harness id) and an optional `model` (a string). With no model, a step runs the harness default (`[harnesses.<id>] model`), then the CLI's own pick. A step takes the `[harnesses.<id>] effort` default; it has no `effort` key.
- A set `fallbacks` replaces the fixed role order (D-048). A run uses the agent's own `harness` with its model and effort, then each step in order. The role order is not added.
- `fallbacks = []` means the main harness only. An agent with no `fallbacks` and no legacy pair keeps the role order. The two are different.
- `fallback_harness` and `fallback_model` still work. They are a one-item list that the role order follows, as before.
- One `[agents.<name>]` table that sets `fallbacks` and `fallback_harness` or `fallback_model` is an error.
- A harness twice in one list is an error. An unknown key in a step, a missing or unknown `harness`, and a `model` that is not a string are errors. A step equal to the agent's own `harness` (it can come from another layer) is dropped with no error.
- Layers: the highest layer that sets either form wins as a whole. Lists are never joined. A repo `fallbacks` overrides a Project or global `fallback_harness`, and a repo `fallback_harness` overrides a Project or global `fallbacks`.
```toml
[agents.backend]
harness = "claude-code"
fallbacks = [{ harness = "codex", model = "gpt-6.2-sol" }, { harness = "opencode" }]
```

### Effort, skills and harness defaults (MET-343)

**Effort list.** Each harness has an effort list. A run passes the agent's `effort` to the
harness CLI:

| Harness | Levels | Flag |
|---|---|---|
| `claude-code` | low, medium, high, xhigh, max | `--effort <level>` |
| `codex` | none, minimal, low, medium, high, xhigh, max, ultra | `-c model_reasoning_effort=<level>` |
| `opencode` | none | the model's `#variant` suffix (D-036) |

An `effort` outside the harness's list is a config error. The error names the file and the
key. A Codex model can take fewer levels. `GET /api/harnesses/codex/models` names the levels
of each model (docs/API.md).

**Harness default.** `[harnesses.<id>] model` and `effort` set the harness default. An agent
on that harness with no `model` (or `model = ""`) runs the default model. An agent with no
`effort` runs the default effort. A run on the fallback harness takes `fallback_model`, else
that harness's default model, and that harness's default effort. Without a harness default,
the harness CLI picks.

**Skills.** `skills` is a list of skill names. It narrows the role skill set (D-044) for this
agent: a worktree run gets only the skills in both. It never adds a skill that the role
leaves out. `enabled = false` in `[skills.<name>]` still turns a skill off for everyone. No
`skills` key means the whole role set. Settings → Team and `harnessd ctl team set` check the
names against the installed pack.

**Old configs.** All three keys are optional. A config without them loads as before.

### Where each model list comes from (MET-1040)

The model menus in the Team view, the member sheet and the chat composer list what each
harness CLI offers (D-002, D-077):

| Harness | Source |
|---|---|
| `codex` | `codex app-server`, `model/list` with `includeHidden: true`, every page by `nextCursor` (at most 20, all in one 5 s budget). Visible models first, then hidden ones. |
| `claude-code` | The aliases that `claude --help` names, then the full ids in `CLAUDE_CODE_KNOWN_MODELS` (`packages/shared/src/index.ts`). |
| `opencode` | `opencode models`. |

The Claude Code full ids are a documented fallback, checked 2026-12-14 on Claude Code
2.1.346. The CLI has no command that lists models. It ships no settings schema with a model
list. The docs' list needs an HTTP fetch, and D-002 allows CLIs only. A newer model still
works as a typed id until the list is updated.

**Custom model id.** "Other model…" in a menu takes a typed id. Before the save, the daemon
checks it with one short test run on that harness (`POST /api/harnesses/<id>/models/check`,
docs/API.md). The check runs in the repo of the Project the menu saves to. The run is
read-only, takes one turn and 60 s at most, and costs a few tokens.
The check has three outcomes:

- `ok`: the menu saves the id.
- `unknown_model`: the menu does not save. The harness's message shows under the field,
  and the field stays open.
- `not_checked`: a usage limit, a sign-in error, a timeout, a missing CLI, or a run that
  ended before the model replied. The menu saves the id. Once the save went through, it
  shows "Saved, not checked: <reason>." A failed save keeps the field open.

A pick from the list runs no check. An id that starts with `-` is refused, here and in a team
save. The check never runs from doctor, start or `GET /api/status` (D-023).

**Freshness.** The daemon keeps each list for 5 minutes (`MODELS_CACHE_MS`). A Recheck on
a harness card reads it again with the cache skipped (`fresh`). A new CLI version or sign-in
shows up then, with no restart.

Default agents: coordinator, backend, frontend, qa and reviewer. The first four are on `claude-code` (D-010). The reviewer is on `codex` with `model = "gpt-6.2-sol"` (MET-222), so Claude quota stays with the coordinator.

A new Project gets `[roles.architect]` with kind `architect` and the coordinator's skills, and `[agents.architect]` on `claude-code` with `model = "opus"` and `effort = "high"` (D-109). An existing config gets no architect, and its grill and plan stay on the coordinator. Settings → Team and `harnessd ctl team` edit the `[agents.<name>]` tables of the repo file and nothing else; comments and other tables stay (D-026). A Project's copied roster lives in its own `config.toml`, so a later global agent edit does not reach it (D-091). They write `role`, `harness`, `model`, `level`, `effort`, `skills` and `instructions`, and assign `character` to new teammates. Instructions go in as a TOML multi-line string. They can remove the repo table of a default agent, but the default comes back after the merge (D-010). The agent's name is its table key or file name. The UI renders the saved `character` preset, with the agent name as the seed when the ID is missing or unknown. The `avatar` field is reserved for an image path or URL. Any other agent name must set `role` to a name in the merged roles (the presets plus `[roles.*]`). MCP server names use letters, digits, `_` and `-`. Unknown keys are errors.

At startup the daemon fills missing `character` values with mixed random picks from `peep-01` through `peep-12`. It saves the picks to the repo config when the repo already has a `.harnessd/` folder, or to the global config otherwise. Startup adds picks to regular agent tables, dotted keys, and inline agent definitions while preserving existing values and comments. Renaming a teammate gives it a different preset even when all twelve are in use. Unknown IDs are accepted and logged once per daemon process.

**Reviewer.** The reviewer role reads a PR's code like a senior developer. Its default is Codex on `gpt-6.2-sol`. Each `[agents.<name>]` layer can override `harness`, `model`, `fallback_harness` and `fallback_model`, as for every role (D-035). The role's harness order is `codex`, then `claude-code` (D-048). `gpt-6.2-sol` goes only to Codex; another harness gets no `--model`.
```toml
[agents.reviewer]
harness = "codex"            # default; a layer may change it
model = "gpt-6.2-sol"        # default; a layer may change it
fallback_harness = "claude-code"   # optional
fallback_model = "opus"            # optional
```
A reviewer worktree keeps `code-review`, `codebase-design`, `tdd`, `diagnosing-bugs` and `domain-modeling` from the pack. It withholds `impeccable`, `grilling`, `research`, `prototype` and `grill-with-docs`. QA no longer keeps `code-review`; its worktree withholds it too (MET-222). These are the `reviewer` and `qa` presets' `skills`; a `[roles.<name>] skills` override changes the allowed set, and `enabled = false` still turns a skill off for everyone (D-101).

## agents/<name>.md
Optional frontmatter with `role` (a merged role name), `harness`, `model`, `level`, `fallback_harness`, `fallback_model`, `avatar`, `character`, `effort` and `skills`; the body is the agent's instructions.
```markdown
---
harness: codex
model: gpt-5
---
You own the API layer.
```
An agent may be defined in both config.toml and `agents/<name>.md` of the same folder, but each field (and the instructions) only once per folder. A Team save of a member's own instructions goes to the file that holds them in the chosen layer: the body of `agents/<name>.md` when that file has the instructions (the frontmatter stays as it is), else the `[agents.<name>] instructions` key of config.toml (MET-395, D-089). The token budget save writes only `[limits] token_budget` (D-089).

## Codex agents
Set `harness = "codex"` to run an agent on Codex (D-032).
```toml
[agents.backend]
harness = "codex"
model = "gpt-5"             # optional, passed as --model
```
- `model` is optional. Without it, Codex uses its built-in default model. The run ignores your Codex user config (D-032), so a model set there does not apply.
- harnessd finds the `codex` binary in this order:
  1. `[harnesses.codex] bin` in the config;
  2. else `$HARNESSD_CODEX_BIN`;
  3. else `codex` on PATH.
- docs/INSTALL.md "Codex" has the install and sign-in steps.

## OpenCode agents
Set `harness = "opencode"` to run an agent on OpenCode (D-036).
```toml
[agents.backend]
harness = "opencode"
model = "opencode-go/deepseek-v4.1-flash#high"   # optional, passed as -m
```
- `model` is `<provider>/<model>`, with an optional `#variant`. The variant sets the thinking level, such as `#high`. `opencode models` lists the models you can use.
- Without `model`, OpenCode uses its default model. The run ignores your OpenCode user config (D-036), so a model set there does not apply.
- harnessd finds the `opencode` binary in this order:
  1. `[harnesses.opencode] bin` in the config;
  2. else `$HARNESSD_OPENCODE_BIN`;
  3. else `opencode` on PATH.
- Sign in to each provider with `opencode auth login`. The minimum tested version is 2.0.20.

Set `[agents.<name>.opencode_permission]` to override the OpenCode permissions for one run agent.

```toml
[agents.backend.opencode_permission]
websearch = "deny"
bash = { "npm publish *" = "deny" }
```

Each tool takes `"allow"`, `"deny"`, or a table of patterns with those actions. Config rejects `"ask"`. Repo values override Project and global values. Pattern tables merge by pattern. Worktree sync merges the result over the defaults. A plain `harnessd sync` uses the defaults.

## skills/<folder>/SKILL.md
Optional frontmatter with `name` (defaults to the folder name) and `description`. Sync copies other frontmatter keys (such as `disable-model-invocation`) as they are. The frontmatter is flat `key: value` lines; indented lines continue the previous value. Sync copies every other file in the folder too.

## Skills
`harnessd init` installs the default skill pack (D-016) into `~/.harnessd/skills/`. The pack is part of the `@harnessd/cli` package, so init needs no network.

| Skills | Upstream | Licence |
|---|---|---|
| code-review, codebase-design, diagnosing-bugs, domain-modeling, grill-with-docs, grilling, implement, improve-codebase-architecture, prototype, research, tdd, to-spec, to-tickets | mattpocock/skills | MIT |
| impeccable | pbakaus/impeccable | Apache 2.0 |

The commits are in `.claude/skills/VENDORED.md`. Each folder is the whole upstream skill: SKILL.md, reference files, scripts and `agents/`. Each folder has its upstream licence as `LICENSE` (impeccable also has `NOTICE.md`). Each folder also has a `.harnessd-pack` marker with the upstream, the commit and the pack format. Sync does not copy the marker.

**Hooks and subagents.** impeccable also has a `.harnessd-native/` folder, from the same upstream commit (D-028):
- `hooks.json`: the design hook for Claude Code and Codex.
- `claude-agents/`: the five Impeccable subagents, such as `impeccable-finish-reviewer.md`.

They are part of the skill folder, so the pin covers them. Sync merges the hooks into `.claude/settings.json` and `.codex/hooks.json`, and writes the subagents to `.claude/agents/` (docs/SYNC.md "Hooks and subagents"). `enabled = false` turns off the skill, its hooks and its subagents. Your own skill can ship the same folder.

**Pins.** For each default skill without a `[skills.<name>]` table, init appends one to the global config.toml, with `upstream` and `commit`. init adds only new tables; it never changes your text. init installs or replaces a skill folder only when the pin names the commit that this harnessd ships. So a newer `@harnessd/cli` never changes a skill until you change its pin. One exception keeps the commit: when the marker names an older pack format, init copies the folder again at the same commit. This adds `.harnessd-native/` to an impeccable folder from before MET-30.
- If the pin is older than the shipped commit, init keeps the folder and prints the `commit` to set.
- To update, set `commit` to the printed value and run `harnessd init` again.
- init reads pins from the global file only.
- A table without `commit` (only `enabled = false`, say) gets no pin. init then installs nothing for that skill and prints the `commit` to add.

**Your own folders.** A folder in `~/.harnessd/skills/` without the marker is yours. init never changes it and gives it no pin.

**Turn a skill off.** Set `enabled = false` in `[skills.<name>]`. A later layer can set `enabled = true` again. Use the repo file to turn off a default skill in one repo, or the Project file for every repo in the Project. A table for a skill that is not installed is not an error, because the global pack can differ between machines.

`[skills.<name>]` keys: `enabled` (true or false), `upstream`, `commit` and `version` (strings). Each key is optional.

## Merge rules
Order: defaults, then global, then Project, then repo, then the agent.
- Scalars override. Arrays (such as `protected_paths`) replace. Tables deep-merge.
- Agent fields (`role`, `harness`, `model`, `effort`, `skills`, `fallback_harness`, `fallback_model`, `fallbacks`, `avatar`, `character`) override per layer. An empty `model` or `effort` clears a lower layer's value. A layer that changes `harness` without `effort` drops the inherited effort, as for `model`.
- Roles: the five presets are the base under every layer. `[roles.<name>]` tables merge by name field by field, the repo layer winning. A Project with any `[agents.*]` table ignores global `[roles.*]` tables (D-101).
- Rules, skills and MCP servers merge by name; the repo wins. A skill with `enabled = false` in the last layer that sets `enabled` is dropped. An `[mcp.<name>]` table is replaced whole, not deep-merged.
- An agent's instruction text is global AGENTS.md, Project AGENTS.md, repo AGENTS.md, then its role's `instructions`, then the agent's own instructions from each layer, joined by blank lines.
- Once a Project defines any `[agents.*]` table, the global agent tables stop joining that Project's team merge (D-091). Global settings, rules, skills and AGENTS.md still merge.

Errors name the file and the key: `~/.harnessd/config.toml: agents.backend.harness: expected one of claude-code, codex, antigravity, opencode, cursor, grok, got "vim"`.
