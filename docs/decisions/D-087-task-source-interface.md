# D-087 One TaskSource interface, a task_source key and a source registry

Status: accepted 2026-12-01. Issue: MET-389, part of MET-23. Amends D-018 and D-006. Follows D-023, D-026, D-073, D-068, D-058 and D-024.

## Change

D-018 says work comes through one task-source interface with Linear as the first adapter. The interface now exists: `TaskSource` in `packages/daemon/src/tasks/source.ts`. Linear is its first source. D-006 made Linear a requirement. It is now the default source, not a requirement.

## Method set

`listBoard`, `listBoardChildren`, `listReady`, `listReadyContaining`, `listChildren`, `getIssue`, `readIssue`, `createIssue`, `updateIssue`, `updateDescription`, `moveTo`, `comment`, `createSubIssue`, `createBlocksRelation`, `probe` and the optional `resetConnections`. These are the names the Linear client and the loop fakes used before. No method takes a Linear team argument. A source gets its scope when it is built. Every source supports Backlog, Ready, In Progress, In Review, Done, Needs input and Canceled. `sortOrder` is the manual order, ascending, top first.

`probe` replaces the direct `viewer` call of the D-068 intake probe. `resetConnections` is the D-058 pool reset and is optional. The `linear:401` triage signature stays for Linear.

`findProject`, `findMilestone`, `findState` and `labelIdsAfter` are not on `TaskSource`. The board writer needs them to turn a card edit into ids (D-073). They form the separate `TaskSourceResolvers` interface, which the Linear source implements. A source without them gets identity lookups.

## Errors

`TaskSourceError` has a `code`. `LinearError` extends it. The issue routes answer `not_found` with 404 and any other source error with 502. The 502 code stays `linear_error`, so the API answer does not change. A source-neutral code is MET-26's choice.

## Selection

`task_source = "linear" | "markdown"` is a top-level key. An explicit value wins. Else the source is `linear` when the merged `[linear]` table has a `team_id` or a `project` in any layer, else `markdown`. It merges per layer, and the workspace layer wins.

## Registry and check gating

`tasks/registry.ts` maps a source id to a factory and the ids of that source's own checks. Only `linear` is registered. A selected source with no factory gives the blocking check `tasks.source` (state missing, D-023). The daemon stays in setup (D-026). The Linear checks and the Linear key and team blockers apply to the `linear` source only. For another source they are left out, and readiness builds the loop with no Linear key and no team.

## Unchanged

The 15 s board cache, the write-through upsert and the `board` event stay above the interface (D-024). No vendor SDK is added (D-002). The markdown source lands in MET-26.
