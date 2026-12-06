# D-096 A part runs in any Project repo, and project QA starts every repo app

Status: accepted 2026-12-06. Issues: MET-454 and MET-455, parts of MET-360. Amends D-084, D-051 and D-091. References D-040, D-041, D-016, D-049, D-084 and D-053.

A Project lists several repos (D-091), but its loop worked only in the first one. A ticket that changes an API repo and an app repo could not open one PR per repo, and a QA round checked only one repo's product. This record makes the plan name a repo per part, and gives a QA round a fourth scope that starts every Project app.

## A part runs in the repo its plan names

The plan prompt lists each Project repo as `<name>: <path>` plus its origin slug. The name is the repo folder's base name; when two repos share a base name, the later ones get `-2`, `-3` in `repos` order. Each plan part gets an optional `repo` field holding one of those names. A missing field means the working repo. A name not in the list is a shape error and takes the D-049 one-retry rule.

The split writes `**Repo**: <name> (<origin slug>)` as the first brief line, before Goal. A part body with no Repo line is read as the working repo, so older bodies still work.

`createWorktree`, the ship step, the PR, the reviewer's checkout, review, QA, the merge gate and the per-repo rules use the part's repo and its repo layer over the Project and global layers. The working repo stays the loop's home for grill, plan, chat, task files and self-update. Parts of one parent still run one after another, in plan order, as D-040 says.

## The fourth QA scope: `project`

The QA scopes become `none`, `verify`, `repo` and `project`. `project` is agent QA with the running product, like `repo`, but it starts every Project app that has one.

Plan rule `qa_project` rejects `project` in a one-repo Project and when fewer than two Project repos have `[qa]` with `kind`. Its fix text says to use `repo`. A `project` part also needs a non-empty `scopeReason` that says why one repo's app is not enough. A frontend part may use `project`, because it needs QA of the running product (D-016).

The split writes `**QA**: project` in the part body and shows the part's `scopeReason` next to that part in the split note, like the other scopes.

`qa:project` joins the D-084 label set with the same rules: it wins over the plan and over `qa_mode`, and a conflicting `qa` label cancels it. Where `project` is not valid for the Project, the label falls back to `repo` with one log line.

## Several apps in one QA round

For a `project` round:

- The part's repo app starts at the PR head, exactly as `repo` does.
- Every other Project repo with `[qa] kind` is checked out at the head of its default branch in a QA scratch checkout and starts with its own `[qa]` build, seed, start and health steps (D-051). Earlier parts have merged, so that default branch holds their change (D-040).
- Each app gets its own free port. Ports are picked before the first app starts.
- Every started app gets `HARNESSD_QA_URL_<NAME>` for every started app, with `NAME` the repo name in upper case and `-` as `_`. The QA prompt lists each url with its repo name.
- A build, seed, start or health failure in any app is a D-051 setup error whose log line names the repo. The 3-try fallback still runs the review with no live apps.
- Teardown in every D-051 path stops every app's process tree and removes every scratch checkout (D-041). A QA checkout is never kept.
- All apps share the QA sub-issue's size budget (D-014).

## Why

A Project spans repos, and planning decides which repos a ticket touches. Starting every app in one QA round lets a Done-when item that spans an API and its client be checked against both running products, without keeping a daemon or a checkout alive between rounds. The trade-off is a longer QA setup and one default-branch checkout per sibling repo.

## Consequences

- D-091: the loop may run a part in any repo the Project lists, not only the working repo.
- D-084: a fourth QA scope `project` and the label `qa:project`; the plan and the owner label set gain the same fallback when the Project is too small.
- D-051: one round may start several apps. The build, seed, port, start, health, setup-error, retry-cap, budget and teardown rules apply to each app, and every teardown covers all of them.
- D-016: a frontend part may use `project` as well as `repo`.
- docs/LOOP.md "Split" and "QA" describe the new scope, the plan rule, the urls and the multi-app teardown.
