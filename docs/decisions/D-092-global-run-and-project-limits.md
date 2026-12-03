# D-092 Global run and Project limits, and one global hold store

Status: accepted 2026-12-03. Issue: MET-405, part of MET-358. Amends D-014, D-034 and D-050. Follows D-035, D-048, D-057, D-074, D-078 and D-091.

Owner decision, 2026-12-01: one daemon holds all Projects, and Projects build at the same time. Projects never share a coordinator or a team. They share the harness accounts.

## Two levels of limits (amends D-014 and D-050)

Concurrency holds at two levels. All four limits hold together.

| Key | Default | Level | Caps |
|---|---|---|---|
| `limits.max_projects` | 2 | global | Projects building at once |
| `limits.max_runs` | 4 | global | agent runs at once, in all Projects |
| `limits.max_parents` | 1 | Project | parents in flight in one Project (D-050) |
| `limits.max_concurrent` | 1 | Project | agent runs at once in one Project (D-040) |

The D-014 cap of 3 stays. It is now the per-Project bound on `max_concurrent`. `max_runs` caps the whole daemon, so its default of 4 does not conflict with D-014.

`max_projects` and `max_runs` are valid only in the global `config.toml`. A Project or repo layer that sets either key is a config error, `limits.<key>: only valid in the global config.toml`, as `repos` outside a Project is (D-091). Both take `positiveInt`, with the error text `expected an integer >= 1`. `max_parents` and `max_concurrent` keep their defaults and merge per layer.

## A building Project

A Project is building while it has an admitted parent in flight. The D-050 and D-057 rule applies: a parent is in flight from its grill until it is Done or Canceled, and a split parent in Needs input keeps its slot. So its Project keeps its Project slot.

Project slots go oldest first, by the earliest split record time of each Project's admitted in-flight parents. A new grill is the start of building, so it needs a free Project slot. A Project without a slot starts no new grill and dispatches no part, review or QA. It logs one wait line per change of the holder set: `<project> waits, <a>, <b> are building` (`is building` for one holder). A part whose parent has no split record runs as before D-050, outside the Project slots.

## Run slots

One shared run-slot counter in the daemon is checked before each start, next to the Project's `max_concurrent` and `max_parents`. A start needs a free slot in all of them.

These runs count: grill, plan, builder part, reviewer, QA agent, review decision and triage. These do not count: the coordinator chat (D-074), a tests-only QA round with no agent (D-053), the QA app process, limit reads and the Recheck probe.

One loop function admits every start: the Project's `max_concurrent` against its active runs, its Project slot and a run slot. A grill counts against `max_concurrent` too, so a tick that dispatches a builder in a Project at its cap starts no grill there.

A QA round that starts a QA agent takes its own run slot at admission. It keeps the slot through its checkout and its agent run, and gives it back when the round ends. With no free slot the round waits for a later tick. A tests-only round takes no slot and runs while `max_runs` is full.

A plan after its grill, and a review decision or triage run after the run it follows, start with no new check. They count, so they may go over the cap for a moment.

## Round robin

Projects share the run slots by round robin. On each tick, the Projects take turns in name order, starting after the Project that took the last slot. Each turn may start one run. The round goes on while free slots and eligible work exist. So no Project takes all slots while another Project has work.

The loops tick on their own, so the scheduler keeps the turns across ticks. A Project that asked for a slot and did not get one waits for its turn. A Project that took a slot less recently goes first; among equals, name order after the last taker decides. A Project drops its claim at the start of each of its ticks, so a Project with no work left blocks no one.

## One global hold store (amends D-034)

Harness holds move from each `loop.json` to one file, `<globalDir>/state/holds.json`, written with `writeJsonAtomic`. The daemon owns one hold store. Every Project loop, the limit reader (D-078) and the hold end and Recheck routes use it.

A limited run in any Project holds that harness for every Project. The D-034 rule that several limited runs during one active hold count as one now applies across Projects.

The first start moves holds from the `loop.json` `limits` key of **every** Project into `holds.json`, before any loop dispatches, even when the daemon runs one loop. Per harness, it keeps the latest end and the largest backoff step. The import reads the `state/loop.json` of each folder under `<globalDir>/projects`, from the folder list and not from the Project configs, plus `<repo>/.harnessd/state/loop.json` when no Project lists the repo. It reads every file first, merges them with the holds the store already has, and saves the store once. Only after that save does it empty each `limits` key. The loop awaits the import before its first tick does any work. While the import fails, each tick logs one line, `could not import the loop.json holds, dispatching nothing: <reason>`, retries it and dispatches nothing. The hold end and Recheck routes wait for the same import. While it fails, hold end answers 503 `holds_not_imported` and Recheck's probe fails with the reason; neither adopts, clears or ends a hold. A failed read of `holds.json` is not cached, so the next try reads the file again. After that the key stays empty and is ignored, so the import is idempotent; an old file still loads.

`harnessSwitch` stays per issue in each Project's `loop.json` (D-048). `harnessForRun` reads the global hold store (D-035, D-048). When a hold ends, every Project loop clears its own usage-limit switches from that harness. The hold end and Recheck routes stay global, with no Project prefix, because a hold belongs to the harness account.

## Not in this record

Building one loop per Project in `harnessd run` comes in a later part. Until then the daemon runs one loop, with the scheduler and the hold store wired in.
