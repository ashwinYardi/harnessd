# Agent protocol

Agents and the coordinator talk only through typed messages (D-065, MET-207). This file is the spec. Types and validator: `packages/shared/src/protocol.ts` (`validateMessage`). The loop uses the `triage` message for its triage comments and the `notice` kind for stops that need no human (D-068); the other types are not wired yet. The owner approved this spec on 2026-11-29 (D-011).

## Flow

```
coordinator --task--> builder --report--> coordinator
coordinator --task--> reviewer --review--> coordinator
   cases? coordinator --fix--> builder --report--> (review again)
   repeat until review passes
coordinator --task--> qa --verdict--> coordinator
   cases? coordinator --fix--> builder --report--> (QA again)
   repeat until QA passes, then merge

any agent --ask--> coordinator
   coordinator --answer--> agent        (from docs, decisions, memory)
   or coordinator --escalate--> owner   (D-011 trigger only)
```

## Envelope

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Unique message id. |
| `type` | string | One of the ten types below. |
| `from` | role | `coordinator`, `builder`, `reviewer`, `qa` or `owner`. |
| `to` | role | The same set. One of `from` and `to` is always `coordinator`. |
| `issue` | string | The issue id, for example `MET-207`. |
| `part` | string or null | The sub-issue the message is about. |
| `round` | integer | Review or fix round. It starts at 0. |
| `reply_to` | string or null | The `id` of the message this one answers. |
| `body` | object | The fields of the type. |

## Case

A case is one failing check. It has the same shape in `review`, `verdict` and `fix` (MET-202).

| Field | Meaning |
|---|---|
| `id` | Case id, stable across rounds. |
| `item` | The Done-when item or file it concerns. |
| `repro` | The exact steps or command. |
| `expected` | What should happen. |
| `actual` | What happened. |

## Types

### task
Coordinator to builder, reviewer or QA. Body: `brief`, `done_when` (list), `verify` (commands), `files`, `budget` (`tokens`, `minutes`).

```json
{"id":"m1","type":"task","from":"coordinator","to":"builder","issue":"MET-207","part":null,"round":0,"reply_to":null,
 "body":{"brief":"Write the protocol spec","done_when":["PROTOCOL.md exists"],"verify":["pnpm test"],"files":["docs/PROTOCOL.md"],"budget":{"minutes":30}}}
```

### report
Builder to coordinator. Body: `status` (`done`, `blocked` or `failed`), `pr` (URL or null), `checks` (`command`, `result`), `evidence` (one entry per Done-when item).

```json
{"id":"m2","type":"report","from":"builder","to":"coordinator","issue":"MET-207","part":null,"round":0,"reply_to":"m1",
 "body":{"status":"done","pr":"https://example.com/pr/1","checks":[{"command":"pnpm test","result":"pass"}],"evidence":[{"item":"PROTOCOL.md exists","evidence":"docs/PROTOCOL.md"}]}}
```

### ask
Any agent to coordinator. Body: `question`, `blocks` (what it blocks), `options`, `pick` (the agent's own choice).

```json
{"id":"m3","type":"ask","from":"builder","to":"coordinator","issue":"MET-207","part":null,"round":0,"reply_to":null,
 "body":{"question":"Name the file PROTOCOL.md or MESSAGES.md?","blocks":"the first commit","options":["PROTOCOL.md","MESSAGES.md"],"pick":"PROTOCOL.md"}}
```

### answer
Coordinator to agent. Body: `answer`, `basis`, `source` (`docs`, `decision`, `memory` or `user`).

```json
{"id":"m4","type":"answer","from":"coordinator","to":"builder","issue":"MET-207","part":null,"round":0,"reply_to":"m3",
 "body":{"answer":"Use PROTOCOL.md","basis":"The issue names docs/PROTOCOL.md","source":"docs"}}
```

### review
Reviewer to coordinator. Body: `result` (`pass` or `cases`), `blocking` (cases that must be fixed), `non_blocking` (cases to note). `pass` needs an empty `blocking` list. `cases` needs a non-empty one.

```json
{"id":"m5","type":"review","from":"reviewer","to":"coordinator","issue":"MET-207","part":null,"round":0,"reply_to":"m2",
 "body":{"result":"cases","blocking":[{"id":"c1","item":"Done-when 1","repro":"open docs/PROTOCOL.md","expected":"one example per type","actual":"no example for triage"}],"non_blocking":[]}}
```

### verdict
QA to coordinator. Body: `result` (`pass` or `cases`), `cases`. `pass` needs an empty list. `cases` needs a non-empty one.

```json
{"id":"m6","type":"verdict","from":"qa","to":"coordinator","issue":"MET-207","part":null,"round":0,"reply_to":"m2",
 "body":{"result":"cases","cases":[{"id":"c2","item":"Done-when 3","repro":"pnpm test","expected":"all pass","actual":"1 failed"}]}}
```

### fix
Coordinator to builder. Body: `cases`, the open cases only. The list is never empty.

```json
{"id":"m7","type":"fix","from":"coordinator","to":"builder","issue":"MET-207","part":null,"round":1,"reply_to":"m6",
 "body":{"cases":[{"id":"c2","item":"Done-when 3","repro":"pnpm test","expected":"all pass","actual":"1 failed"}]}}
```

### triage
Coordinator internal record, so `from` and `to` are both `coordinator`. Body: `class` (`code`, `setup`, `flaky`, `harness`, `external` or `d011`), `evidence`, `action`.

```json
{"id":"m8","type":"triage","from":"coordinator","to":"coordinator","issue":"MET-207","part":null,"round":1,"reply_to":"m6",
 "body":{"class":"flaky","evidence":"The test passes on a rerun","action":"Rerun once, then send a fix if it fails again"}}
```

### notice
Coordinator to owner. No reply needed. Body: `stopped` (what stopped), `why`, `next_step`.

```json
{"id":"m9","type":"notice","from":"coordinator","to":"owner","issue":"MET-207","part":null,"round":2,"reply_to":null,
 "body":{"stopped":"The fix loop for MET-207","why":"The token budget is spent","next_step":"The coordinator splits the ticket and retries"}}
```

### escalate
Coordinator to owner. Body: `trigger` (a D-011 trigger: `irreversible`, `money`, `secret_or_account`, `public_api_data_model_or_protected_path` or `taste_no_precedent`), `question`, `options`, `recommendation`, `waits` (what waits for the answer).

```json
{"id":"m10","type":"escalate","from":"coordinator","to":"owner","issue":"MET-207","part":null,"round":0,"reply_to":"m3",
 "body":{"trigger":"money","question":"Buy the paid plan?","options":["yes","no"],"recommendation":"no","waits":"MET-207 part 2"}}
```

## Rules

1. Agents never message each other. Every message goes through the coordinator.
2. The coordinator answers an `ask` from docs, decision records and memory first.
3. Only the coordinator talks to the owner.
4. `escalate` needs a D-011 trigger. Every other stop is a `notice`.
5. Review rounds finish before QA starts. A re-run checks only the open cases.
6. Every message goes into the issue's message log. The chat (MET-49) and the Team view (MET-50) read it.

## Routes

`validateMessage` checks the route of each type: `task` and `answer` go to an agent. `report`, `ask`, `review` and `verdict` come from an agent. `fix` goes to the builder. `notice` and `escalate` go to the owner. `triage` stays inside the coordinator.
