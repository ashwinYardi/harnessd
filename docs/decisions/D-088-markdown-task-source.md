# D-088 The markdown task source commits to harnessd/tasks

Status: accepted 2026-12-01. Issue: MET-391, part of MET-26. Follows D-087, D-018, D-073, D-042 and D-068.

## Change

D-018 names a markdown source in `<repo>/.harnessd/tasks/`. It now exists and is registered as `markdown` (D-087). One file holds one task: `<repo>/.harnessd/tasks/<key>.md`. The format is in docs/LOOP.md.

## Where task changes commit

Every task change is one git commit on the harnessd-owned branch `refs/heads/harnessd/tasks`. It is never made in the main checkout and never mixed into a part PR. The history of the tasks stays in git.

The commit uses git plumbing and a temp `GIT_INDEX_FILE`: `git add -f` the tasks folder, `write-tree`, `commit-tree` with the branch tip as parent, then `update-ref` with the old value. A commit snapshots the whole folder, so a hand edit lands in the next commit. HEAD, the owner's index and the working branch never change. The branch is never pushed. The source adds `.harnessd/tasks/` to `.git/info/exclude` once and does not touch `.gitignore`.

Why not the main checkout: a commit there moves the owner's branch and index, and it would land in the next part PR. Why not a worktree: it needs a checkout, a lock and a cleanup for each write. Plumbing needs none of these.

## Keys and ids

The id equals the key, `T-<n>`. The next key is the highest `T-` number in the folder plus 1. A file is created with the exclusive `wx` flag, and a collision takes the next number. A key is never reused: cancel moves a task to Canceled and never deletes the file.

## Comments

A trailing `## Comments` section holds one `### <ISO time> · <author>` entry per comment. The author is `harnessd` for loop and coordinator writes and `owner` for app and ctl writes (the board writer passes `owner`). `comment` returns `<key>#<n>`. A description read and `updateDescription` leave the section out. A description that holds a `## Comments` heading is rejected.

## Errors

The source throws `MarkdownSourceError`, a `TaskSourceError`. The issue routes keep `not_found` as 404 and answer any other markdown error as 502 `task_source_error`. Linear keeps `linear_error`, so its answer does not change. A git commit failure has the code `git`. It is a code-class failure, not an external one: its message holds no transport text, so `isNetworkError` is false and the intake never pauses on it (D-068).

## Self-update

`.harnessd/tasks/` joins the kept-local-change list (D-042), so an edit to a tracked task file never blocks a self-update. The source still commits only to `harnessd/tasks`.

## Not in this decision

The loop fixture test, init, the chat prompt, the task-source config route and the UI are later parts of MET-26.
