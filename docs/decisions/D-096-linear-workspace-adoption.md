# D-096 A Project adopts one Linear workspace's structure

Status: accepted 2026-12-06. Issue: MET-459, part of MET-362. Follows D-002, D-011, D-023,
D-026, D-073, D-084, D-085, D-087, D-091, D-093 and D-094.

Owner decision, 2026-12-01: a Project can connect a Linear workspace. The workspace may
hold existing issues, projects and milestones. The coordinator takes them over and continues
in their pattern, or confirms with the owner first. Linear stays the source of truth. No fixed
mapping rules.

## One workspace, one team

A Project connects at most one Linear **workspace**: the Linear organization that one Linear
API key reaches. It is not a harnessd Project or repo layer, and "workspace" stays retired as a
harnessd term (D-091). That organization can hold many teams. A Project uses one team, because
`linear.team_id` is single and the board, the Ready queue and the loop scope to it (D-087).
When the organization has more than one team, the coordinator proposes one and asks the owner
with a question card.

## The `[linear]` mapping keys

The Project config.toml `[linear]` table gains four additive, optional keys. They are valid in
the Project and repo layers, like the rest of `[linear]` (D-091):

```toml
[linear]
team_id = "MET"
project = "harnessd"        # optional, as before
milestone = "v1"            # optional: the project milestone new issues use
area_labels = ["area:api", "area:ui"]   # optional: the labels that name an area
adopted_at = "2026-12-06T10:00:00.000Z" # the owner confirmed the proposal

[linear.states]             # optional: a harnessd state to a workspace state name
backlog = "Backlog"
ready = "Todo"
in_progress = "Doing"
in_review = "In Review"
done = "Shipped"
needs_input = "Blocked"
canceled = "Dropped"
```

`linear.states` maps the seven harnessd states `backlog`, `ready`, `in_progress`,
`in_review`, `done`, `needs_input` and `canceled` to names in the team. An unknown key or a
non-string value is a config error, like every other table. None of the keys is required. A
config written before this change loads unchanged.

## Mapped states

The Linear source resolves each harnessd state name through `[linear.states]`, and falls back
to today's name when the map does not set it: Backlog, Ready, In Progress, In Review, Done,
Needs input, Canceled. The mapping applies in `listReady` and `readyFilter`, the Needs input
filter of `listReadyContaining`, `boardFilter` and the tick read, `moveTo`, `findState` and
issue creation. The board columns keep harnessd's names and show the mapped Linear state on
each card. A name that is not a harnessd state is used as sent, so a board move to a custom
column still works.

The `linear.states` check verifies the mapped names when `[linear.states]` is set, so it
names a missing `Todo` instead of a missing `Ready`.

## Adoption is a setup gate

`linear.adopted` is a status check (D-023): a Project with a Linear key and a `team_id` but no
`adopted_at` is `missing`, with detail `Linear workspace not adopted yet` and fix `Confirm the
Linear proposal in the coordinator chat`. A blocking check keeps the Project in setup, so no
grill or dispatch starts (D-026). The check belongs to the Linear source's check list, so it
runs only for that source.

A Project whose config sets `team_id` but has no `[linear.states]`, no `milestone`, no
`area_labels` and no `adopted_at` counts as adopted: it predates this change, and it must not
stop. A config that sets any of the new keys but not `adopted_at` waits for the owner's
confirmation.

## The survey, the proposal and the adopt route

`GET /api/projects/<name>/linear/survey` is a read-only survey of the workspace the Project's
key reaches. Its key chain is the Project's own key first, then the global key. It answers the
teams, and for each team its workflow states (`id`, `name`, `type`, `position`), labels, Linear
projects with their milestones, the count of open issues per state and per label, and up to 50
sample open issues (`key`, `title`, `state`, `labels`, `project`, `milestone`, and the markdown
headings of the body). `harnessd ctl linear survey` prints the route body.

The route is scoped under `/api/projects/<name>/` like the status and task-source reads
(D-093). It answers 404 `unknown_project` for an unknown Project, 409 `linear_key_missing`
when no key resolves, and 502 `linear_error` for a Linear error or a closed limit gate.

The coordinator reads the survey on connect and proposes how the Project will use the
workspace: the team, the state mapping, the area labels, the milestone and the issue pattern.
It asks the owner where it is unsure. After the owner confirms, the propose route and the adopt
route save the choice as the `[linear]` mapping and set `adopted_at`; the loop then works from
that structure, and new issues follow its pattern. They are additive routes on the same path
family; the survey is the read-only first part (MET-459), and propose and adopt follow in the
next backend part.

Every survey call is a raw GraphQL request through the existing `LinearClient` request path, so
it waits on the shared Linear limit gate (D-002, D-094). The survey writes nothing and keeps no
copy of the workspace beyond the saved mapping.

## Linear stays the source of truth

The loop only takes the Ready issues (the mapped state) of the adopted team and project, in
manual order (D-050). Adopting moves, edits and relabels no existing issue. Issues in other
states stay on the board, as Linear shows them. An adopted Ready issue that breaks the filing
rules is grilled as usual, and its Done when can be normalized (D-063). Every write after
adoption goes through the TaskSource Linear source and the board writer with the write-through
cache (D-023, D-087). There is no fixed template engine: the coordinator proposes from the
survey, and the mapping is data in the Project config.

## No escalation

The config keys and routes are additive (precedent D-084, D-085, D-093). The secret store does
not change. A Linear state is created only after the owner picks that option in chat, and it
can be deleted in Linear. No money or account is involved, so this is not a D-011 trigger.
