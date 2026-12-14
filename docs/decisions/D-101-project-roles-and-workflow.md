# D-101 Each Project owns its roles, agent levels and workflow

Status: accepted 2026-12-14 by the owner (MET-1035 grill). Amends
[D-010](D-010-agents.md), [D-019](D-019-seniority-lanes.md),
[D-071](D-071-coordinator-decides-the-split.md) and
[D-074](D-074-coordinator-chat.md).

## Decision

harnessd is a product for the owner's own projects. Each Project shapes its own
team and its own factory process through the coordinator.

### Three layers

| Layer | What it is | Who sets it |
|---|---|---|
| Kind | What the loop does with a run: `builder`, `reviewer`, `qa`, `advisor` or `coordinator` | Code. A new kind is a harnessd issue. |
| Role | A duty with its skills, instructions and file areas, on one kind | Project data |
| Agent | A teammate on one role, with a harness, a model and a level | Project data |

- The 5 roles of today (coordinator, backend, frontend, qa, reviewer) become
  presets. A new Project starts with them.
- A role names its kind. Example: `backend` and `docs` are both kind `builder`.
- **Agent level** is `junior` or `senior` on an agent. A junior backend is an
  agent on role `backend`, kind `builder`, level `junior`. This replaces D-019's
  three seniorities and its config map.
- Two agents on one role both get work. The loop no longer picks one agent per
  role.

### Workflow

- The **workflow** is Project data: an ordered list of **stages**.
- Each stage names a kind, a role, when it runs, what passes it, a maximum
  number of rounds and where a failure goes.
- Today's loop (grill, plan, build, review, QA, babysit, merge gate) is the
  default workflow.
- Skills are global or Project-level. A repo skill through a PR is only how we
  build harnessd itself.

### Part assignment

- The plan assigns each part to a builder role.
- Each role owns file areas. This replaces D-071's file-to-role rule.
- A `role:<name>` label on the parent overrides the plan.

### Coordinator edits

The coordinator edits roles, agents, levels, skills and the workflow from chat.
It acts, then shows the change (D-074, D-076).

Guardrails:

1. The daemon validates each workflow edit before it saves it.
2. Each saved change is a new **workflow version**. The owner can undo it.
3. The coordinator asks the owner first before a change weakens review, QA or
   the merge gate.
4. **A change never alters a parent in progress.**

### When a change takes effect

```
 edit saved as version N+1
        |
        v
 parent in progress (pinned to N) --> finishes on N
 parent in Ready queue           --> starts on N+1
 new parent                      --> starts on N+1
```

- A parent pins the current workflow version when the loop takes it from Ready.
- It keeps that pin through every stage, send-back, Needs input and retry.
- The pin clears when the parent leaves the loop: Done, Canceled or Backlog.
- With no parent in progress, the new version applies to the next pick.
- Two parents may run on different versions at the same time.

## Why

- A fixed role list and a fixed stage order make harnessd worse than one
  harness for a project that needs another shape.
- Kinds stay in code because each kind needs loop logic: a verdict parser, a
  ship step or a gate.
- A pinned version keeps a running parent's rules stable. A rule that changes
  mid-review would make verdicts and round counts mean different things.

## Consequences

- About 40 code sites read a fixed role name. They move to kind checks.
- `PART_ROLES`, `AGENT_ROLES` and the stage order in the loop become data.
- `loop.json` records the workflow version on each parent.
- D-084 scope labels and D-013 protected paths still apply on every version.
