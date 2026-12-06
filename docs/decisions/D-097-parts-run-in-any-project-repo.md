# D-097 Parts run in any listed Project repo

Status: accepted 2026-12-06. Issues MET-454 and MET-455, parts of MET-360. Amends D-091, D-084 and D-051. Follows D-011, D-013, D-016, D-033, D-039, D-040, D-041, D-046, D-049, D-053, D-069 and D-071.

Owner decision, 2026-12-01: a Project spans repos, and planning decides which repos a ticket touches.

## The plan names a part's repo

The plan prompt lists each Project repo as `<name>: <path>` with its origin slug. The name is the repo folder's base name; when two repos share one, the later ones get `-2`, `-3` in `repos` order. Each plan part has an optional `repo` field with one of those names. A missing field means the working repo, `repos[0]`. A name outside the list is a `shape` error and takes the one-retry rule (D-049).

One part is one repo and one PR. Its Files entries are paths in that one repo, so a plan whose part needs two repos cannot be stated. A ticket that needs two repos splits into one part per repo, which is a reason to split under D-071. The split keeps the D-040 rule: parts run one after another, chained with `blocks` in plan order, producer repo first. Parallel cross-repo parts are out of scope.

## The brief and the split note

The split writes `**Repo**: <name> (<origin slug>)` as the first brief line, before Goal. A body with no Repo line, such as an older part, runs in the working repo. The split note line for each part adds the repo name. The builder, reviewer and QA prompts already carry the body, so they see the line.

## The working repo stays the home

`projectLoopSpec` still keeps `repos[0]` as the working repo: the grill and plan runs, the chat cwd, the task files and the self-update owner stay there. Each part runs in the repo its body names.

- `createWorktree` runs against the part's repo, under the same worktrees root, so the path holds that repo's name (D-046).
- The worktree sync uses that repo's repo layer over the Project and global layers.
- The ship step commits and pushes to that repo's `origin`, and `gh pr create` runs there. The PR title stays `<part key>: <part title>` (D-039).
- The reviewer's scratch checkout, `gh pr view`, the diff and the delta run in the part's repo. `reviewerHeads` and `reviewedHeads` stay keyed by part id, because a part has one repo.
- QA's PR-head checkout, `qa.setup_command`, `qa.test_command`, the Verify commands and the live app come from that repo's repo layer.
- The merge gate reads CI, mergeability, review threads and that repo's `[merge]` protected paths, and runs `gh pr update-branch` and `gh run rerun` there (D-013, D-069). Each repo merges its own PR; there is no cross-repo atomic merge.
- A merge starts a self-update only when it lands in harnessd's install clone: the updater compares the merged repo with the install clone, not with the working repo (D-033).

## The fourth QA scope: `project`

The QA scopes become `none`, `verify`, `repo` and `project`. `project` is agent QA with the running product, like `repo`, but it starts every Project app that has one.

Plan rule `qa_project` rejects `project` in a one-repo Project, when the Project is not known, and when fewer than two Project repos have `[qa]` with `kind`. Its fix text says to use `repo`. A `project` part also needs a non-empty `scopeReason` that says why one repo's app is not enough. A frontend part may use `project`, because it needs QA of the running product (D-016).

The split writes `**QA**: project` in the part body and shows the part's `scopeReason` next to that part in the split note, like the other scopes. A choice that falls back to `repo` keeps no project reason in the note.

`qa:project` joins the D-084 label set with the same rules: it wins over the plan and over `qa_mode`, and a conflicting `qa` label cancels it. Where `project` is not valid for the Project, or the Project is not known, the label or plan falls back to `repo` with one log line.

## Several apps in one QA round

For a `project` round:

- The part's repo app starts at the PR head, exactly as `repo` does.
- Every other Project repo with `[qa] kind` is checked out at the head of its default branch in a QA scratch checkout and starts with its own `[qa]` build, seed, start and health steps (D-051). Earlier parts have merged, so that default branch holds their change (D-040).
- Each app gets its own free port. Ports are picked before the first app starts.
- Every started app gets `HARNESSD_QA_URL_<NAME>` for every started app, with `NAME` the repo name in upper case and `-` as `_`. The QA prompt lists each url with its repo name.
- A build, seed, start or health failure in any app is a D-051 setup error whose log line names the repo. The 3-try fallback still runs the review with no live apps.
- Teardown in every D-051 path stops every app's process tree and removes every scratch checkout (D-041). A QA checkout is never kept.
- All apps share the QA sub-issue's size budget (D-014).

## Additive state

`shipped[part]` and `sessions[part]` gain an optional `repo`, the absolute repo path. The merge entry's PR (`merges[].prs[]`) records the same repo when QA or review queues it, so the gate never depends on the short-lived shipped record. A missing key means the working repo, so old `loop.json` files load unchanged, and a malformed value drops only that key. This is the same additive internal pattern as D-046, D-048, D-084 and D-095. It is not a D-011 trigger: no owner choice, no file format change the owner sees, no new data model.

## Out of scope

Parallel cross-repo parts, a cross-repo atomic merge and a board repo chip.

## No escalation

The owner decided that planning picks the repo for each part (MET-360). No money, secret, account or protected path changes. The plan's `repo` field and the two optional state keys are additive, and a one-repo Project behaves exactly as before.
